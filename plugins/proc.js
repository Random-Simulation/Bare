/* ------------------------------------------------------------------
 * proc — run a command in the background and read its output incrementally.
 *
 * Why this exists
 * ---------------
 * `bash` blocks until the command exits (3 s by default) and returns the
 * whole buffer. A dev server, a build or a test run is therefore either a
 * timeout or a wall of text, and the agent has no cheap way to ask "has it
 * finished yet?" without spending a whole turn on it.
 *
 * proc splits that in two: start returns immediately, read returns only the
 * output produced since the last read, and wait blocks until a pattern
 * appears so a single call replaces a polling loop.
 *
 * Where it runs
 * -------------
 * In the resident executor (executor.cjs), not the main process. It needs
 * child_process and nothing from Electron, and the executor is already the
 * long-lived process that owns the shell pool and the kill-tree logic.
 *
 * Jobs tee to a log file on disk
 * ------------------------------
 * The registry lives in the executor's memory, and executor-host.cjs gives
 * up on the executor after five transport failures and falls back to running
 * tools in the main process. A registry that only lived in memory would lose
 * every running job at that moment. Teing to a file means a restart costs a
 * re-read, not the output — and it leaves a log the user can open.
 * ------------------------------------------------------------------ */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG_DIR = path.join(os.tmpdir(), 'bare-proc');
const MAX_READ = 20000;      // chars per read; the rest stays in the file
const MAX_JOBS = 32;         // oldest finished job is evicted past this
const POLL_MS = 250;
// Hard ceiling on any blocking wait. Nothing in Bare blocks a turn for longer
// than this. `start` honours it too: it waits inline up to 10s and only falls
// back to background when the job is still going, so a fast command costs no
// extra turn and a slow one costs at most 10s before the wake takes over —
// see the proc:finished event emitted from `start`.
const MAX_WAIT_S = 10;
// How much of the log rides along with a finished job. The event otherwise
// says only that it exited, so the agent still has to spend a `read` to see
// what it printed — this tail is what saves that turn. Bounded because it
// lands in context: a build's last 4 KB is the useful part (the error and
// what preceded it), not its whole output.
const TAIL_CHARS = 4000;

/** Last TAIL_CHARS of a job's log, or '' if it is gone. */
function tailOf(log) {
	try {
		const s = fs.readFileSync(log, 'utf8');
		return s.length > TAIL_CHARS ? s.slice(-TAIL_CHARS) : s;
	} catch { return ''; }
}

/** Kill a child and everything it spawned — same pattern as plugins/bash.js.
 *  proc.kill() only signals the shell, so on Windows a `cmd /c npm install`
 *  survives with its node.exe children still writing into the pipes. */
function killTree(proc) {
	if (!proc || proc.pid == null || (proc.exitCode !== null || proc.signalCode !== null)) return;
	try {
		if (process.platform === 'win32') {
			cp.spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'],
				{ windowsHide: true, stdio: 'ignore' });
		} else {
			try { process.kill(-proc.pid, 'SIGKILL'); }
			catch { proc.kill('SIGKILL'); }
		}
	} catch { /* already gone */ }
}

function ensureDir() {
	try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* read will report it */ }
}

const jobs = new Map();   // id -> { proc, log, cmd, cursor, started, done }
// Seeded, not zero. `seq` lives in this module, and both hosts drop it from
// require.cache whenever the Plugins dir changes (plugin-loader.js and
// executor.cjs both clear the cache and re-require), so a reload used to
// restart the counter at p1 while the previous p1 was still running. Two
// live jobs then shared an id and the same log path, and the UI showed two
// blocks labelled with the same job. A random base keeps ids unique across
// reloads and hosts while staying in the p<N> shape the agent echoes back.
let seq = Math.floor(Math.random() * 1e6);

/** Drop the oldest FINISHED job when the registry grows past MAX_JOBS.
 *  Running jobs are never evicted — losing one silently is worse than a
 *  slightly oversized map. */
function evict() {
	if (jobs.size <= MAX_JOBS) return;
	for (const [id, j] of jobs) {
		if (jobs.size <= MAX_JOBS) break;
		if (j.done) jobs.delete(id);
	}
}

/** Read from the job's log file past its cursor. Returns the new tail. */
function drain(job) {
	let text;
	try { text = fs.readFileSync(job.log, 'utf8'); }
	catch { return ''; }
	if (job.cursor >= text.length) return '';
	const tail = text.slice(job.cursor);
	job.cursor = text.length;
	return tail.length > MAX_READ
		? tail.slice(0, MAX_READ) + `\n... [${tail.length - MAX_READ} more char(s) in ${job.log}]`
		: tail;
}

module.exports = {
	name: 'proc',
	schema: {
		type: 'function',
		function: {
			name: 'proc',
			description:
				'Run a command and get its output. start waits up to 10s and returns the result inline, ' +
				'so use it for anything bash would cut short (3s cap). ' +
				'For a job you expect to outlast 10s — builds, installs, dev servers, test suites — pass ' +
				'background:true: start returns at once and you are woken with its output when it exits, ' +
				'even if you end your turn. Start it and do other work in the same turn, or end the turn ' +
				'with finish_task — the wake restarts you. Never poll it. ' +
				'wait blocks until pattern appears rather than polling. ' +
				'read returns only output produced since the last read.',
			parameters: {
				type: 'object',
				properties: {
					action: {
						type: 'string',
						enum: ['start', 'read', 'wait', 'list', 'kill'],
						description: 'start | read | wait | list | kill',
					},
					id: { type: 'string', description: 'Job id from start (required for read/wait/kill)' },
					command: { type: 'string', description: 'Command to run (start only)' },
					background: {
						type: 'boolean',
						description: 'start only: true when the job will outlast 10s — returns at once and wakes you on exit. Default false: waits up to 10s and returns the output inline.',
					},
					pattern: {
						type: 'string',
						description: 'wait only: return as soon as this text appears in the output',
					},
					timeout: { type: 'number', description: 'wait only: seconds to wait (default 10, capped at 10)' },
				},
				required: ['action'],
			},
		},
	},

	execute: async (args, ctx) => {
		const action = args.action;

		/* --- start -------------------------------------------------- */
		if (action === 'start') {
			if (!args.command) return '[proc] start needs a command';
			ensureDir();
			const id = 'p' + (++seq);
			const log = path.join(LOG_DIR, id + '.log');
			try { fs.writeFileSync(log, ''); } catch (e) { return `[proc] cannot create log: ${e.message}`; }

			// Who owns the result? Inline start owns it and returns the output
			// itself; background start owns nothing, so the close handler emits and
			// the host wakes the agent later. One flag, because the two owners must
			// not both deliver: a job that exits at 200ms during an inline start
			// would otherwise arrive twice — once as this call's result, once as a
			// wake. `deliver` flips to false on handback if the inline wait
			// overruns, at which point the close handler takes it back over.
			const emit = (ctx && typeof ctx.emit === 'function') ? ctx.emit : null;
			const inline = args.background !== true;
			let deliver = inline;

			const proc = cp.spawn(args.command, {
				cwd: ctx.workDir,
				shell: true,
				detached: process.platform !== 'win32',
				windowsHide: true,
			});

			const job = { proc, log, cmd: args.command, cursor: 0, started: Date.now(), done: false };
			jobs.set(id, job);
			evict();

			// Tee both streams into the log. A crash mid-write leaves whatever
			// was flushed, which is usually the clue.
			const tee = (chunk) => { try { fs.appendFileSync(log, chunk); } catch { /* gone */ } };
			proc.stdout.on('data', (d) => tee(d.toString()));
			proc.stderr.on('data', (d) => tee(d.toString()));
			proc.on('close', (code) => {
				job.done = code;
				if (!deliver && emit) { try { emit({ event: 'proc:finished', id, code, cmd: args.command, log, tail: tailOf(log) }); } catch { /* host gone */ } }
			});
			proc.on('error', (err) => {
				tee('\n[proc] ' + err.message + '\n');
				job.done = -1;
				if (!deliver && emit) { try { emit({ event: 'proc:finished', id, code: -1, cmd: args.command, log, tail: tailOf(log) }); } catch { /* host gone */ } }
			});

			/* --- inline: finish inside this call if we can -------------- */
			if (inline) {
				const t0 = Date.now();
				let seen = drain(job);
				while (job.done === false && Date.now() - t0 < MAX_WAIT_S * 1000) {
					if (ctx && ctx.signal && ctx.signal.aborted) { killTree(job.proc); return `[${id}] cancelled`; }
					await new Promise((r) => setTimeout(r, POLL_MS));
					seen += drain(job);
				}
				if (job.done !== false) {
					// We owned it, and it finished: report the exit and the output.
					return `[${id} exited ${job.done}]\n${seen || '(no output)'}`;
				}
				// Overran. Hand ownership to the close handler so the wake still
				// fires — including if it exits in the window between here and then.
				deliver = false;
				if (job.done !== false) {
					if (emit) { try { emit({ event: 'proc:finished', id, code: job.done, cmd: args.command, log, tail: tailOf(log) }); } catch { /* host gone */ } }
					return `[${id} exited ${job.done}]\n${seen || '(no output)'}`;
				}
				return `[${id} still running after ${MAX_WAIT_S}s] ${args.command}\n` +
					`${seen ? seen + '\n' : ''}log: ${log}\n` +
					`Do other work now, or end the turn with finish_task — the wake restarts you when it exits. Do not poll it.`;
			}

			return `[started ${id}] ${args.command}\nlog: ${log}\n` +
				`You will be woken with the output when it exits. Do other work now, or end the turn with ` +
				`finish_task — the wake restarts you. Do not poll it.`;
		}

		/* --- list needs no id, so it runs before the guard below ------- */
		if (action === 'list') {
			if (jobs.size === 0) return '[proc] no jobs';
			return [...jobs].map(([id, j]) => {
				const state = j.done === false ? 'running' : `exited ${j.done}`;
				const age = Math.round((Date.now() - j.started) / 1000);
				return `${id}  ${state}  ${age}s  ${j.cmd.slice(0, 70)}`;
			}).join('\n');
		}

		/* --- everything else needs an id ----------------------------- */
		const job = jobs.get(args.id);
		if (!job) return `[proc] no job '${args.id}' — use action:list to see running jobs`;

		if (action === 'read') {
			const out = drain(job);
			const state = job.done === false ? 'running' : `exited ${job.done}`;
			return out ? `[${args.id} ${state}]\n${out}` : `[${args.id} ${state}] no new output`;
		}

		if (action === 'wait') {
			const req = Number(args.timeout);
			const lim = (Number.isFinite(req) && req > 0 ? Math.min(req, MAX_WAIT_S) : MAX_WAIT_S) * 1000;
			const t0 = Date.now();
			// Drain as we go so the pattern is matched against everything the
			// job has produced, not just what arrived after we started waiting.
			let seen = drain(job);
			while (Date.now() - t0 < lim) {
				if (job.done !== false) break;
				if (args.pattern && seen.includes(args.pattern)) break;
				if (ctx && ctx.signal && ctx.signal.aborted) return `[${args.id}] cancelled`;
				await new Promise((r) => setTimeout(r, POLL_MS));
				seen += drain(job);
			}
			const out = seen;
			// A pattern that is already in the output counts as matched even if
			// the job exited first — that is the answer the caller wanted.
			const why = (args.pattern && out.includes(args.pattern)) ? `matched '${args.pattern}'`
				: job.done !== false ? `exited ${job.done}`
				: `still running after ${Math.round(lim / 1000)}s`;
			if (job.done === false && !(args.pattern && out.includes(args.pattern))) {
				return `[${args.id} ${why}] — not done yet. Do other work, or end the turn with finish_task; ` +
					`the wake restarts you when it exits. Do not wait again.`;
			}
			return out ? `[${args.id} ${why}]\n${out}` : `[${args.id} ${why}] no output`;
		}

		if (action === 'kill') {
			killTree(job.proc);
			jobs.delete(args.id);
			return `[${args.id}] killed (log kept at ${job.log})`;
		}

		return `[proc] unknown action '${action}'`;
	},
};
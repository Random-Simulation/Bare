'use strict';
/* ------------------------------------------------------------------
 * executor.cjs — the resident tool executor.
 *
 * Run: node executor.cjs <pipeName> <pluginsDir> <shellPoolSize>
 * Spawned and owned by executor-host.cjs in the main process.
 *
 * Why this process exists
 * -----------------------
 * Two costs dominated Bare's non-LLM wall clock, and both come from the
 * same root cause: every tool call was a cold, in-process, synchronous
 * event on the main thread.
 *
 *   1. Shell spawn. bash.js spawned cmd.exe per call (24ms) and, for any
 *      multi-line command, powershell.exe -File <temp.ps1> (516ms). The
 *      492ms delta was paid on every heredoc-shaped command.
 *   2. Blocking. read/grep ran readFileSync on the main thread, so a
 *      batch of N reads over Promise.all gained 1.8x instead of Nx, and a
 *      26ms repo grep stalled the event loop — including any bash call
 *      sharing its batch.
 *
 * A long-lived process fixes both: the pipe round trip is microseconds,
 * the shell pool stays warm (cwd and env persist, no re-spawn), and fs
 * work happens off the main thread entirely.
 *
 * Protocol (length-prefixed JSON, one frame per message)
 * -----------------------------------------------------
 *   renderer/main -> executor:  {id, tool, args}          run
 *                               {id, cancel:true}         abort that id
 *   executor -> renderer/main:  {id, ok:true,  value}
 *                               {id, ok:false, error}
 * Frames are 4-byte little-endian length + UTF-8 JSON. Framing, not
 * newline splitting, because tool output is arbitrary text.
 * ------------------------------------------------------------------ */

const net = require('net');
const cp = require('child_process');
const path = require('path');

const [, , PIPE, PLUGINS_DIR_RAW, POOL_ARG] = process.argv;
// require() resolves relative paths against the MODULE, not cwd, so a
// relative plugins dir would make every plugin fail to load while the
// directory listing still succeeded. Pin it to absolute.
const PLUGINS_DIR = PLUGINS_DIR_RAW ? path.resolve(PLUGINS_DIR_RAW) : null;
const POOL_SIZE = Math.max(1, Math.min(8, parseInt(POOL_ARG, 10) || 4));

/* ------------------------------------------------------------------ */
/* Warm shell pool                                                      */
/* ------------------------------------------------------------------ */
/*
 * A persistent cmd.exe reading commands from stdin. State (cwd, env)
 * survives between commands, so a call costs a pipe write plus a
 * sentinel read instead of a process creation.
 *
 * The sentinel is a per-command random token echoed on its own line, so
 * the reader knows exactly where output ends without guessing on a
 * prompt or a timeout. A command whose output happens to contain the
 * token still terminates correctly because we match the full token line.
 */
const SENTINEL_BASE = '__BARE_DONE_';

/* ------------------------------------------------------------------ */
/* Pipeline pre-flight                                                 */
/* ------------------------------------------------------------------ */
/*
 * cmd.exe wedges — silently, for the whole timeout — when a member of a
 * pipeline does not exist. It creates the anonymous pipe, the member never
 * launches, and the trailing `& echo <sentinel>` never runs, so Shell.run()
 * waits for a sentinel that cannot arrive. `echo hi | nosuchcmd123` hangs
 * for the full timeout; the same word without the pipe returns instantly.
 *
 * So check the segments before writing anything to the shell. A miss is
 * reported as a normal 127 carrying the cmd.exe translation the agent
 * actually needs. That also fixes the quieter half of the bug: a bare
 * missing command used to return exit 0 and no output, which is
 * indistinguishable from "matched nothing".
 */
const CMDS_INTERNAL = new Set([
	'echo','dir','type','find','findstr','for','if','set','cd','chcp','rem',
	'call','goto','pause','ver','vol','date','time','exit','title','prompt',
	'pushd','popd','del','erase','move','copy','xcopy','md','mkdir','rd','ren',
	'start','where','cls','more','sort','assoc','ftype','waitfor',
]);

/* ------------------------------------------------------------------ */
/* Interactive prompts                                                 */
/* ------------------------------------------------------------------ */
/*
 * The pooled shell's stdin IS the command pipe, so a command that asks a
 * question blocks forever: `copy a b` with an existing b prints
 * "Overwrite b? (Yes/No/All)" and waits, and the next command we write is
 * swallowed as the answer. The call then hangs for its whole timeout.
 *
 * Detect the prompt in the partial output and settle immediately, retiring
 * the shell — its state is unknown once a question is outstanding.
 */
const PROMPT_RE = /\(Yes\/No\/All\)|\(Yes,No,All\)|Press any key to continue|Overwrite \S+ \?|Delete \S+ \?/i;
const _tokenSeen = new Map();   // token -> bool, cached for the life of this process

function _cmdExists(token) {
	const t = token.toLowerCase();
	if (CMDS_INTERNAL.has(t)) return true;
	if (/\.(exe|cmd|bat|com)$/.test(t)) return true;
	if (_tokenSeen.has(t)) return _tokenSeen.get(t);
	let ok = true;
	try {
		ok = cp.spawnSync('where', [token], { windowsHide: true }).status === 0;
	} catch { ok = true; }        // never fail a command because the check failed
	_tokenSeen.set(t, ok);
	return ok;
}

/**
 * First word of every pipeline segment that is not a real command.
 * Splits on |, ||, && and & — the separators cmd.exe treats as command
 * boundaries. A token carrying a quote, slash, dash or equals is a path or
 * an option rather than a command, so `findstr /c:"a & b" f` does not split
 * into a bogus segment: the trailing fragment is `b"`, which the quote test
 * skips.
 */
function missingPipelineMember(command) {
	if (process.platform !== 'win32') return null;
	for (const seg of command.split(/\s*(?:\|\||&&|&|\|)\s*/)) {
		const w = seg.trim().split(/\s+/)[0];
		if (w && !/["'/=-]/.test(w) && !_cmdExists(w)) return w;
	}
	return null;
}

class Shell {
	constructor(index) {
		this.index = index;
		this.cwd = null;
		this.dead = false;
		this.spawn();
	}

	spawn() {
		// /d skips AutoRun, /q turns echo off — without it cmd echoes every
		// input line back into stdout, so the agent saw its own command text
		// instead of the result, offset by a command.
		this.proc = cp.spawn(process.platform === 'win32' ? 'cmd.exe' : 'sh',
			process.platform === 'win32' ? ['/d', '/q'] : [], {
				cwd: undefined,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
			});
		this.proc.stdout.setEncoding('utf8');
		this.proc.stderr.setEncoding('utf8');
		this.proc.on('exit', () => { this.dead = true; });
		this.proc.on('error', () => { this.dead = true; });
		this.buf = '';
		this.drain();
	}

	/**
		 * Discard the startup banner and blank the prompt.
		 *
		 * An interactive cmd writes a version banner and a prompt before every
		 * command it reads from stdin. Both would land in every tool result.
		 * The banner is drained with a throwaway sentinel; `prompt ` with an
		 * empty argument suppresses the prompt entirely.
		 */
	drain() {
		const token = SENTINEL_BASE + 'boot' + Math.random().toString(36).slice(2) + '__';
		let acc = '';
		const on = (d) => {
			acc += d;
			if (acc.includes(token)) {
				this.proc.stdout.removeListener('data', on);
				try { this.proc.stdin.write('prompt \r\n'); } catch { /* gone */ }
			}
		};
		this.proc.stdout.on('data', on);
		try { this.proc.stdin.write('echo ' + token + '\r\n'); } catch { /* gone */ }
	}

	/** Run one command; resolves { stdout, stderr, code }. */
	run(command, cwd, timeoutMs) {
		// A pipeline with a missing member wedges cmd.exe outright, so it never
		// reaches the shell. Answer here instead.
		const missing = missingPipelineMember(command);
		if (missing) {
			return Promise.resolve({
				stdout: '',
				stderr: `'${missing}' is not recognized — this shell is cmd.exe, not sh. ` +
					'grep->findstr /n  wc -l->find /c /v ""  head->use read  xargs->for  paste->n/a.',
				code: 127,
			});
		}
		return new Promise((resolve) => {
			if (this.dead) { this.spawn(); this.dead = false; }
			const token = SENTINEL_BASE + Math.random().toString(36).slice(2) + '__';
			const end = token + '\r\n';

			let out = '';
			let err = '';
			let settled = false;

			const finish = (code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ stdout: out, stderr: err, code });
			};

			const onData = (chunk, isErr) => {
				const s = isErr ? (err += chunk) : (out += chunk);
				const at = s.lastIndexOf(end);
				if (at !== -1) {
					// Strip the sentinel line and everything after it.
					const keep = s.slice(0, at);
					if (isErr) err = keep; else out = keep;
					finish(0);
					return;
				}
				// A question is outstanding: settle now rather than burn the
				// whole timeout, and retire the shell so the pending answer
				// cannot be mistaken for the next command.
				if (PROMPT_RE.test(s)) {
					err += '\n[prompt] command is waiting for confirmation — ' +
						'use /y (copy, xcopy, del) or pipe an answer in.';
					this.retire();
					finish(0);
				}
			};

			const timer = setTimeout(() => {
				// Timed out: the shell's state is unknown, so retire it and
				// let the pool hand back a fresh one. The command is lost,
				// which is the point of a timeout.
				this.retire();
				finish(-1);
			}, timeoutMs);

			this.proc.stdout.on('data', (d) => onData(d, false));
			this.proc.stderr.on('data', (d) => onData(d, true));

			// Pin cwd on every call when one is supplied. Skipping it when the
			// shell "already" remembers it is a trap: the pool round-robins, so
			// consecutive calls can land on different shells, and an agent that
			// ran `cd build` in one call would silently be somewhere else in the
			// next. The prefix costs a fraction of a millisecond next to the
			// 10ms a cold spawn used to.
			const prefix = cwd ? `cd /d "${cwd}" & ` : '';
			if (cwd) this.cwd = cwd;
			try {
				this.proc.stdin.write(prefix + command + ' & echo ' + token + '\r\n');
			} catch {
				this.retire();
				finish(-1);
			}
		});
	}

	/** Drop this shell; the pool replaces it lazily on next borrow. */
	retire() {
		this.dead = true;
		// Detach the listeners before killing. A dying cmd.exe can still flush
		// buffered output, and the pool round-robins: left attached, that late
		// output is reported as the result of whatever call borrows this shell
		// next — which is how a timed-out command's text used to surface in the
		// following, unrelated call.
		try { this.proc.removeAllListeners(); } catch { /* already gone */ }
		try { this.proc.kill(); } catch { /* already gone */ }
	}
}

const pool = [];
for (let i = 0; i < POOL_SIZE; i++) pool.push(new Shell(i));

let borrowSeq = 0;
/** Round-robin borrow. A retired shell is replaced on the next borrow. */
function borrowShell() {
	const s = pool[borrowSeq++ % pool.length];
	if (s.dead) { s.spawn(); s.dead = false; s.cwd = null; }
	return s;
}

/* ------------------------------------------------------------------ */
/* Plugins                                                              */
/* ------------------------------------------------------------------ */

const plugins = new Map();

function loadPlugins() {
	plugins.clear();
	if (!PLUGINS_DIR) return;
	let files;
	try { files = require('fs').readdirSync(PLUGINS_DIR); } catch { return; }
	const prefix = path.resolve(PLUGINS_DIR) + path.sep;
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(prefix)) delete require.cache[key];
	}
	for (const f of files) {
		if (!f.endsWith('.js')) continue;
		try {
			const p = require(path.join(PLUGINS_DIR, f));
			if (p && p.name && p.schema && typeof p.execute === 'function') {
				plugins.set(p.name, p);
			}
		} catch (e) {
			// A plugin that needs Electron (weblib) fails here by design;
			// those stay in the main process. Log once, don't abort.
			console.error('[exec] plugin', f, ':', e.message);
		}
	}
}
loadPlugins();

/* ------------------------------------------------------------------ */
/* Request handling                                                     */
/* ------------------------------------------------------------------ */

// in-flight id -> { shell } so a cancel can retire the shell it was using
const inflight = new Map();

async function handle(req) {
	const plugin = plugins.get(req.tool);
	if (!plugin) return { ok: false, error: `Unknown tool: ${req.tool}` };

	const shell = req.tool === 'bash' ? borrowShell() : null;
	inflight.set(req.id, { shell });
	try {
		const value = await plugin.execute(req.args, {
			workDir: req.workDir,
			signal: req.signal,
			// The warm pool. bash.js uses it when present and falls back to
			// a cold spawn otherwise, so the same plugin file works in both
			// hosts during the transition.
			shells: pool,
			borrowShell,
			// Lets a plugin that outlives its own call (proc) report back later.
			emit,
		});
		return { ok: true, value };
	} catch (e) {
		return { ok: false, error: (e && e.message) || String(e) };
	} finally {
		inflight.delete(req.id);
	}
}

function cancel(id) {
	const entry = inflight.get(id);
	if (!entry || !entry.shell) return false;
	// A cancelled command leaves the shell mid-line with unknown state, so
	// retire it rather than trust it. Replacement is lazy and off the hot path.
	entry.shell.retire();
	return true;
}

/* ------------------------------------------------------------------ */
/* Unsolicited events                                                   */
/* ------------------------------------------------------------------ */

/*
 * Everything on this pipe so far is request/response, keyed by msg.id. A
 * background job is the first thing that has news *after* its call returned,
 * so it needs a frame with no id to answer. The host recognises `event` and
 * routes it onward instead of looking it up in `pending`.
 *
 * One host connection exists at a time (executor-host dials once and keeps
 * it), so a single module-level socket is enough; a reconnect simply
 * replaces it.
 */
let activeSock = null;

function emit(obj) {
	if (!activeSock) return;
	try {
		const body = Buffer.from(JSON.stringify(obj), 'utf8');
		const head = Buffer.alloc(4);
		head.writeUInt32LE(body.length, 0);
		activeSock.write(Buffer.concat([head, body]));
	} catch { /* host gone — the job log on disk still has the output */ }
}

/* ------------------------------------------------------------------ */
/* Pipe server                                                          */
/* ------------------------------------------------------------------ */

const server = net.createServer((sock) => {
	activeSock = sock;
	sock.on('close', () => { if (activeSock === sock) activeSock = null; });
	let buf = Buffer.alloc(0);
	sock.on('data', (chunk) => {
		buf = Buffer.concat([buf, chunk]);
		while (buf.length >= 4) {
			const len = buf.readUInt32LE(0);
			if (len > 64 * 1024 * 1024) { sock.destroy(); return; }
			if (buf.length < 4 + len) break;
			const frame = buf.slice(4, 4 + len);
			buf = buf.slice(4 + len);
			let msg;
			try { msg = JSON.parse(frame.toString('utf8')); }
			catch { continue; }
			if (msg.cancel) { cancel(msg.id); continue; }
			handle(msg).then((res) => {
				const out = Buffer.from(JSON.stringify({ id: msg.id, ...res }), 'utf8');
				const head = Buffer.alloc(4);
				head.writeUInt32LE(out.length, 0);
				try { sock.write(Buffer.concat([head, out])); } catch { /* closed */ }
			});
		}
	});
});

server.listen(PIPE, () => {
	process.send && process.send({ ready: true, pipe: PIPE, pool: POOL_SIZE, tools: [...plugins.keys()] });
});

process.on('message', (m) => { if (m && m.reload) loadPlugins(); });
process.on('exit', () => { for (const s of pool) s.retire(); });

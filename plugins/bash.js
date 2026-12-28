const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_OUTPUT_LENGTH = 50_000;
// Deliberately short. bash is for fast inspection (ls, dir, findstr, git
// status); anything genuinely long belongs in `proc`, which exists because
// bash blocks.
//
// 3s is set by the slowest COMMON path, not by typical ones. Measured on this
// machine: warm shell round-trip 1-34ms, cold cmd.exe 12ms, the PowerShell
// detour multi-line commands take ~244ms, and a first spawn of a binary the
// AV cache hasn't seen ~708ms. 3s leaves ~4x headroom over the worst of those.
// Going lower buys nothing for fast commands (they finish in milliseconds
// regardless) and only starts killing legitimate slow ones.
const DEFAULT_BASH_TIMEOUT_MS = 3_000;
// Even an explicit timeout: cannot exceed this. bash is the fast-inspection
// tool; anything longer belongs in proc, which reports back on a later turn.
const MAX_BASH_TIMEOUT_MS = 10_000;

// Self-contained shell detection — no external dependencies
const SHELL = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'zsh' : 'bash';

/**
 * Prepare how a command should be spawned.
 *
 * On Windows, cmd.exe cannot pass a literal newline through `cmd /c "..."`:
 * the command line is truncated at the first embedded newline, so a
 * multi-line command (e.g. `python -c "..."`) runs only a no-op fragment
 * and returns exit 0 with NO output — the "no stdout from bash" bug.
 *
 * Fix: route MULTI-LINE commands to PowerShell, which natively preserves
 * multi-line quoted strings. Single-line commands keep using cmd.exe
 * (unchanged, fast, cmd semantics).
 *
 *   - A leading `cd [flags] <dir>` is pulled into the process cwd.
 *   - Top-level cmd separators (`&` / `&&`) become PowerShell `;`,
 *     skipping quoted regions and redirects (`2>&1`, `>`, `<`).
 */
function prepareSpawn(command) {
	if (process.platform !== 'win32' || !/\r\n|\n/.test(command)) {
		return { kind: 'shell', command, cwd: null };
	}

	// Pull a leading "cd [flags] <dir>" into the process cwd.
	let cwd = null;
	const m = command.match(/^\s*cd\s+(?:\/[diI]+\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s&\n]+))\s*[&]{1,2}\s*/);
	if (m) {
		cwd = (m[1] || m[2] || m[3]).trim();
		command = command.slice(m[0].length);
	}

	// The plugin merges stdout+stderr itself, so `N>&M` redirects are
	// redundant under PowerShell and only add noisy native-error formatting.
	command = command.replace(/\s*\d+>&\d+/g, '');

	// Convert top-level cmd separators to PowerShell ';'.
	let out = '';
	let inDQ = false, inSQ = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (ch === '"' && !inSQ) { inDQ = !inDQ; out += ch; continue; }
		if (ch === "'" && !inDQ) { inSQ = !inSQ; out += ch; continue; }
		if (ch === '&' && !inDQ && !inSQ) {
			const prev = out[out.length - 1] || '';
			const next = command[i + 1] || '';
			const isRedirect = prev === '>' || prev === '<' || next === '>' || next === '<';
			if (!isRedirect) {
				out += ' ; ';
				if (next === '&') i++; // collapse && into a single ;
				continue;
			}
		}
		out += ch;
	}
	return { kind: 'ps1', command: out, cwd };
}

/**
 * Kill a child and everything it spawned.
 *
 * proc.kill() only signals the shell itself, so on Windows a command like
 * `cmd /c npm install` survives with its node.exe children still writing
 * into the (now unread) pipes and holding the port. taskkill /T walks the
 * tree. On POSIX the child is spawned detached so it owns a process group
 * and the negative pid signals that whole group.
 */
function killTree(proc) {
	if (!proc || proc.pid == null || (proc.exitCode !== null || proc.signalCode !== null)) return;
	try {
		if (process.platform === 'win32') {
			childProcess.spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'],
				{ windowsHide: true, stdio: 'ignore' });
		} else {
			try { process.kill(-proc.pid, 'SIGKILL'); }
			catch { proc.kill('SIGKILL'); }
		}
	} catch { /* already gone */ }
}

/**
 * Timeout result string.
 *
 * The old `[timeout after 15s]` told the model nothing it could act on, so it
 * either retried the identical command or gave up. This says what happened,
 * keeps the partial output (usually the clue to why it hung), and names both
 * escape routes: raise the timeout, or move the work to proc.
 */
function timeoutHint(timeoutMs, stdout, stderr) {
	const secs = timeoutMs / 1000;
	const partial = (stdout + stderr).trim();
	const head = `[timeout after ${secs}s] command killed; this was longer than the ${secs}s default.`;
	if (!partial) {
		return head + ' No output yet. If it really is slow (build/install/clone/test), re-run with timeout:<seconds>, ' +
			'or start it with proc and poll it.';
	}
	return head + ' Partial output:\n' + partial +
		'\n\nIf it was still working, re-run with timeout:<seconds> or use proc for background work.';
}

module.exports = {
	name: "bash",
	schema: {
		type: "function",
		function: {
			name: "bash",
			description: "Run a shell command; blocks until it exits. 3s default timeout — for fast inspection (dir, findstr, git status), not for work. " +
				"If it may run longer, use proc instead. Pass timeout (seconds) only when you know the duration. " +
				"Windows: single-line runs cmd.exe (dir, findstr, %VAR%, 2>nul); for multi-line programs write the code to a file first. " +
				"Never write `2>&1` — the `&` splits the line and everything after it is dropped. Use `2>nul`, or no redirect. " +
				"To open a browser use `start chrome <url>` — a bare `start <url>` opens Edge, the Windows default, which pops its own " +
				"dialogs over the page. " +
				"Returns combined stdout+stderr.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "Command to run" },
					timeout: { type: "number", description: "Timeout in seconds (any value). Default 3s, capped at 10s. Only raise when you know the duration." },
				},
				required: ["command"],
			},
		},
	},
	execute: async (args, ctx) => {
		const rawTimeout = Number(args.timeout);
		const timeout = (Number.isFinite(rawTimeout) && rawTimeout > 0)
			? Math.min(rawTimeout * 1000, MAX_BASH_TIMEOUT_MS) : DEFAULT_BASH_TIMEOUT_MS;

		/* ----------------------------------------------------------------
		 * Warm path — used when hosted by executor.cjs.
		 *
		 * The pool is a persistent cmd.exe reading stdin, so a multi-line
		 * command no longer needs the PowerShell detour that cost 492ms:
		 * cmd reads stdin line by line, which is exactly the semantics a
		 * typed multi-line command has, and there is no `cmd /c "..."`
		 * newline truncation to work around because nothing is passed on a
		 * command line. cwd and env persist across calls.
		 *
		 * Falls through to the cold path below when ctx has no pool, so the
		 * same plugin file still runs in-process during the transition.
		 * ---------------------------------------------------------------- */
		if (ctx && typeof ctx.borrowShell === 'function') {
			const shell = ctx.borrowShell();
			const r = await shell.run(args.command, ctx.workDir, timeout);
			if (r.code === -1) {
				return timeoutHint(timeout, r.stdout, r.stderr);
			}
			const combined = (r.stdout + r.stderr).trim();
			const truncated = combined.length > MAX_OUTPUT_LENGTH
				? combined.slice(0, MAX_OUTPUT_LENGTH) + '\n... [truncated]'
				: combined;
			return `[exit 0]${truncated ? '\n' + truncated : ''}`;
		}

		return new Promise((resolve) => {
			const plan = prepareSpawn(args.command);

			let proc, tmpFile = null;
			if (plan.kind === 'ps1') {
				tmpFile = path.join(os.tmpdir(), `bare-bash-${crypto.randomBytes(6).toString('hex')}.ps1`);
				fs.writeFileSync(tmpFile, plan.command.replace(/\n/g, '\r\n'), { encoding: 'utf8' });
				proc = childProcess.spawn('powershell.exe',
					['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpFile],
					{ cwd: plan.cwd || ctx.workDir, detached: process.platform !== 'win32' });
			} else {
				proc = childProcess.spawn(plan.command, {
					cwd: ctx.workDir, shell: SHELL, detached: process.platform !== 'win32',
				});
			}

			const cleanup = () => { if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* ignore */ } } };

			let stdout = '';
			let stderr = '';
			let resolved = false;

			const formatResult = (prefix) => {
				const combined = (stdout + stderr).trim();
				const truncated = combined.length > MAX_OUTPUT_LENGTH
					? combined.slice(0, MAX_OUTPUT_LENGTH) + '\n... [truncated]'
					: combined;
				return `${prefix}${truncated ? '\n' + truncated : ''}`;
			};

			const finish = (value) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timer);
				if (signal) signal.removeEventListener('abort', onAbort);
				cleanup();
				resolve(value);
			};

			// Cooperative cancellation: the main process aborts ctx.signal when
			// the user presses Stop (or steers mid-turn). Partial output collected
			// so far is kept - it is often the clue to why it hung.
			const signal = ctx && ctx.signal && typeof ctx.signal.addEventListener === 'function'
				? ctx.signal : null;
			const onAbort = () => {
				killTree(proc);
				finish(formatResult('[cancelled by user]'));
			};

			const timer = setTimeout(() => {
				killTree(proc);
				finish(timeoutHint(timeout, stdout, stderr));
			}, timeout);

			if (signal) {
				if (signal.aborted) { onAbort(); return; }   // stopped before we began
				signal.addEventListener('abort', onAbort, { once: true });
			}

			proc.stdout.on('data', (data) => { stdout += data.toString().replace(/\r\n/g, '\n'); });
			proc.stderr.on('data', (data) => { stderr += data.toString().replace(/\r\n/g, '\n'); });

			proc.on('close', (code) => finish(formatResult(`[exit ${code}]`)));
			proc.on('error', (err) => finish(`[error] ${err.message}`));
		});
	},
};

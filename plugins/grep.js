/**
 * grep — regex / literal search across the working tree.
 *
 * Design goal: answer "where is X" in ONE call using as few tokens as
 * possible. Everything here serves that — plain `path:line:text` lines with
 * no decoration, long lines clipped, and three output modes so the agent can
 * ask for less when it does not need more (count < files < content).
 *
 * Deliberately dependency-free: no ripgrep binary to download, ship or
 * trust. A repo-sized tree is walked in well under a second.
 */
const fs = require('fs');
const path = require('path');

// Directories that are almost never the answer and always cost context.
const SKIP_DIRS = new Set([
	'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target',
	'coverage', '__pycache__', '.venv', 'venv', '.next', '.nuxt', '.svelte-kit',
	'.turbo', '.cache', '.terraform', 'vendor', 'bower_components', '.idea', '.vscode',
]);

// Generated / minified / map files: noise by definition.
const SKIP_EXT_RE = /\.(min\.(js|css)|map|lock|bundle\.js|snap|pbxproj)$/i;

// Never surface credential-shaped files — they would leak straight into context.
// (The first gate is that dotfiles are skipped; this catches the rest.)
const SECRET_RE = /(^|[\\/])(\.env(\.|$)|\.npmrc|\.yarnrc|\.netrc|id_rsa|id_ed25519|\.git-credentials|secrets?\.(json|ya?ml|env)$)/i;

const DEFAULT_MAX_MATCHES = 200;
const MAX_MATCHES_CAP = 2000;
const MAX_OUTPUT_CHARS = 12_000;  // hard ceiling on what can enter the context
const MAX_FILE_BYTES = 2_000_000; // bigger files are skipped, not read
const MAX_LINE_CHARS = 160;       // per emitted line
const BUDGET_MS = 5000;           // wall-clock cap for the whole walk

/** Clip an over-long line so one minified blob cannot eat the context. */
function clip(s) {
	return s.length > MAX_LINE_CHARS ? s.slice(0, MAX_LINE_CHARS) + '...' : s;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Translate a simple glob into a regex. Supports **, *, ? and {a,b}. */
function globToRe(glob) {
	let re = '';
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*') {
			if (glob[i + 1] === '*') {
				while (glob[i + 1] === '*') i++;
				if (glob[i + 1] === '/') { re += '(?:.*/)?'; i++; }  // **/ matches zero dirs
				else re += '.*';
			} else re += '[^/]*';
		} else if (c === '?') {
			re += '[^/]';
		} else if (c === '{') {
			const end = glob.indexOf('}', i);
			if (end === -1) { re += '\\{'; continue; }
			const opts = glob.slice(i + 1, end).split(/[|,]/).filter(Boolean).map(escapeRe);
			re += opts.length ? `(?:${opts.join('|')})` : '.*';
			i = end;
		} else if (/[.+^${}()|[\]\\]/.test(c)) {
			re += '\\' + c;
		} else {
			re += c;
		}
	}
	return new RegExp('(^|/)' + re + '$', 'i');
}

/** Cheap binary sniff: a NUL byte anywhere in the first 8 KB. */
function looksBinary(buf) {
	const n = Math.min(buf.length, 8192);
	for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
	return false;
}

/**
 * Walk files under root, pruning skip-dirs, dotfiles and symlinks.
 * Searching a normally-skipped dir directly (path="node_modules") still
 * works: pruning only applies to descendants, and the walk starts inside.
 */
function* walk(rootPath, fileRe) {
	const stack = [rootPath];
	while (stack.length) {
		const dir = stack.pop();
		let entries;
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
		catch { continue; }  // unreadable directory: skip silently
		for (const e of entries) {
			if (e.isSymbolicLink()) continue;  // never follow links (cycles)
			const full = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name)) stack.push(full);
				continue;
			}
			if (e.name.startsWith('.')) continue;              // hidden files
			if (SKIP_EXT_RE.test(e.name)) continue;            // min/map/lock
			if (fileRe && !fileRe.test(path.relative(rootPath, full).replace(/\\/g, '/'))) continue;
			yield full;
		}
	}
}

module.exports = {
	name: "grep",
	schema: {
		type: "function",
		function: {
			name: "grep",
			description: "Search file contents under the working dir; returns path:line:text with full JS regex (incl. ^ and $). Prefer over reading whole files to locate code. output=files lists WHICH files; output=count is totals only (no filenames). Skips hidden/.git/node_modules/dist/minified/binary/oversized files (a skip is always announced).",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "JS regex, or literal if fixed" },
					path: { type: "string", description: "file or dir, default working dir" },
					glob: { type: "string", description: "name filter, e.g. *.js" },
					output: { type: "string", enum: ["content", "files", "count"], description: "default content" },
					context: { type: "number", description: "0-3 lines around match" },
					fixed: { type: "boolean", description: "literal text, no regex" },
					ignore_case: { type: "boolean", description: "default true" },
					max_matches: { type: "number", description: "cap, default 200" },
				},
				required: ["pattern"],
			},
		},
	},

	execute: async (args, ctx) => {
		if (!args || typeof args.pattern !== 'string' || args.pattern === '') {
			throw new Error("grep: 'pattern' is required");
		}

		const root = (ctx.workDir && ctx.workDir.trim()) ? ctx.workDir : process.cwd();
		const target = path.resolve(root, args.path || '.');

		let targetStat;
		try { targetStat = fs.statSync(target); }
		catch { throw new Error(`grep: not found: ${args.path || '.'}`); }

		// Compile once. No /g flag, so test() never touches lastIndex.
		let re, reM;
		try {
			const src = args.fixed ? escapeRe(args.pattern) : args.pattern;
				const flags = String(args.ignore_case).toLowerCase() === 'false' ? '' : 'i';
							re = new RegExp(src, flags);
							// reM carries /m for the whole-file pre-test below. Without it, ^ and $
							// anchor to the ends of the FILE, so the pre-test rejects files whose
							// only match sits on line 200 (^import, foo$) and grep reports "no
							// matches" for code that is plainly there. A wrong answer is worse
							// than a slow one, so the pre-test must agree with the line loop.
							reM = new RegExp(src, flags + 'm');
		} catch (e) {
			throw new Error(`grep: invalid pattern (${e.message}) — escape regex metacharacters or pass fixed=true`);
		}

		const mode = ['content', 'files', 'count'].includes(args.output) ? args.output : 'content';
		const ctxLines = Math.max(0, Math.min(3, parseInt(args.context, 10) || 0));
		const cap = Math.max(1, Math.min(MAX_MATCHES_CAP, parseInt(args.max_matches, 10) || DEFAULT_MAX_MATCHES));
		const fileRe = args.glob
			? globToRe(String(args.glob).replace(/\\/g, '/').replace(/^\.\//, ''))
			: null;
		const deadline = Date.now() + BUDGET_MS;

		const files = targetStat.isDirectory() ? walk(target, fileRe) : [target];

		const perFile = [];           // { file, count, lines[] }
		let matches = 0, scanned = 0, skippedSecret = 0, skippedBig = 0;
				const notes = [];              // every caveat; none may clobber another

		for (const file of files) {
			if (matches >= cap) break;
			if (Date.now() > deadline) { notes.push('search timed out, results partial'); break; }
			if (SECRET_RE.test(file.replace(/\\/g, '/'))) { skippedSecret++; continue; }

			let buf;
			try {
				const st = fs.statSync(file);
				if (!st.isFile()) continue;
								// Oversized files must be REPORTED, not quietly dropped: otherwise
								// "not in the 2 MB file" comes back as "no matches" and the agent
								// goes on believing the code does not exist.
								if (st.size > MAX_FILE_BYTES) { skippedBig++; continue; }
				buf = fs.readFileSync(file);
			} catch { continue; }
			if (looksBinary(buf)) continue;
			scanned++;

			// Normalise once: line loop needs no \r stripping, and $ anchors mean
						// end-of-line rather than end-of-file on CRLF text.
			const text = buf.toString('utf8').replace(/\r\n?/g, '\n');
			if (!reM.test(text)) continue;   // fast path: /m-aware whole-file pre-test

			const rel = path.relative(root, file).replace(/\\/g, '/') || path.basename(file);
			const lines = text.split('\n');
			const matched = new Set();   // line indices that hit
			let fileCount = 0;

			for (let i = 0; i < lines.length; i++) {
				if (!re.test(lines[i].replace(/\r$/, ''))) continue;
				matched.add(i);
				fileCount++; matches++;
				if (matches >= cap) { notes.push('capped at ' + cap + ' matches'); break; }
			}

			// Emit: one line per hit (content mode), or the union of context
			// windows with the match marked by '>' (context mode). Windows are
			// merged so a line is never printed twice - context mode costs
			// roughly (2*ctx+1) lines per isolated hit and less when hits cluster.
			const fileLines = [];
			if (mode === 'content' && ctxLines === 0) {
				for (const i of matched) {
					const raw = lines[i].replace(/\r$/, '').trim();
					fileLines.push(`${rel}:${i + 1}:${clip(raw)}`);
				}
			} else {
				const show = new Set();
				for (const i of matched) {
					for (let k = Math.max(0, i - ctxLines); k <= Math.min(lines.length - 1, i + ctxLines); k++) show.add(k);
				}
				let prev = -2;
				for (const k of [...show].sort((a, b) => a - b)) {
					// Gap separator between non-adjacent windows (not before the first)
					if (k !== prev + 1 && prev !== -2) fileLines.push(`${rel}:--`);
					const sep = matched.has(k) ? '>' : '|';
					fileLines.push(`${rel}:${k + 1}${sep} ${clip(lines[k].replace(/\r$/, ''))}`);
					prev = k;
				}
			}

			if (fileCount) perFile.push({ file: rel, count: fileCount, lines: fileLines });
		}

		const summary = `${matches} match${matches === 1 ? '' : 'es'} in ${perFile.length} file${perFile.length === 1 ? '' : 's'} (scanned ${scanned})`;
		const caveat = (m) => (m ? ` [${m}]` : "");
				const suffix = notes.map(caveat).join("")
					+ caveat(skippedBig && `skipped ${skippedBig} oversized file(s) over ${Math.round(MAX_FILE_BYTES / 1000000)} MB — narrow the path`)
					+ caveat(skippedSecret && `skipped ${skippedSecret} credential-shaped file(s)`);

		if (!matches) return `No matches — ${summary}${suffix}`;
		if (mode === 'count') return `${summary}${suffix}`;
		if (mode === 'files') return `${summary}${suffix}\n` + perFile.map(f => `${f.file} (${f.count})`).join('\n');

		let truncNote = '';
				let body = perFile.map(f => f.lines.join('\n')).join('\n');
		if (body.length > MAX_OUTPUT_CHARS) {
			body = body.slice(0, body.lastIndexOf('\n'));
			truncNote = ' [output truncated (narrow the pattern or use output=files)]';
		}
		return `${summary}${suffix}${truncNote}\n${body}`;
	},
};

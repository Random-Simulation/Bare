const fs = require('fs');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isLinux = process.platform === 'linux';

/** Human-readable OS name for system prompt */
const OS_NAME = isWindows ? 'Windows' : isMac ? 'macOS' : 'Linux';

/** Shell used by the bash tool — single source of truth */
const SHELL = isWindows ? 'cmd.exe' : isMac ? 'zsh' : 'bash';

/**
 * Detect the user's default shell from environment.
 * Windows: COMSPEC (usually cmd.exe). Falls back to SHELL.
 * macOS/Linux: $SHELL (e.g., /bin/zsh, /bin/bash). Falls back to SHELL.
 */
function detectDefaultShell() {
	if (isWindows) {
		return process.env.COMSPEC?.replace(/\\/g, '/').split('/').pop() || SHELL;
	}
	// macOS / Linux
	const shellPath = process.env.SHELL || '';
	return shellPath.split('/').pop() || SHELL;
}

/** Shell name reported to the system prompt */
const DEFAULT_SHELL = detectDefaultShell();

/** Shared defaults — apply on every platform */
const sharedDefaults = {
	protectedPaths: [
		'.env',
		'.git/',
		'.gitconfig',
		'.npmrc',
		'.yarnrc',
	],
	blockedPaths: [],
};

/** Linux-only additions */
const linuxDefaults = {
	protectedPaths: [],
	blockedPaths: [
		'/etc/',
		'/dev/',
		'/var/',
		'/usr/',
	],
};

/** macOS-only additions */
const macDefaults = {
	protectedPaths: [],
	blockedPaths: [
		'/System/',
		'/usr/',
		'/var/',
	],
};

/** Windows-only additions */
const windowsDefaults = {
	protectedPaths: [],
	blockedPaths: [
		'\\windows\\',
		'\\program files\\',
		'\\programdata\\',
	],
};

/** Merge two config objects into a single DEFAULTS shape */
function mergeDefaults(base, overlay) {
	return {
		protectedPaths: [...base.protectedPaths, ...(overlay.protectedPaths || [])],
		blockedPaths: [...base.blockedPaths, ...(overlay.blockedPaths || [])],
	};
}

const DEFAULTS = isWindows
	? mergeDefaults(sharedDefaults, windowsDefaults)
	: isMac
		? mergeDefaults(sharedDefaults, macDefaults)
		: mergeDefaults(sharedDefaults, linuxDefaults);

let rules = null;

/**
 * Load sandbox rules from bare.json.
 * Falls back to DEFAULTS if the file doesn't exist or is invalid.
 * Call once at startup with the path to bare.json.
 */
function load(settingsPath) {
	if (rules) return rules;
	try {
		if (settingsPath && fs.existsSync(settingsPath)) {
			const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
			rules = raw.sandbox || DEFAULTS;
		} else {
			rules = DEFAULTS;
		}
	} catch {
		rules = DEFAULTS;
	}
	return rules;
}

/**
 * Normalize a path for cross-platform comparison:
 *   - Convert all backslashes to forward slashes
 *   - Lowercase on Windows (case-insensitive filesystem)
 */
function normalize(str) {
	return isWindows ? str.replace(/\\/g, '/').toLowerCase() : str.replace(/\\/g, '/');
}

/**
 * Check a file path against protected + blocked paths.
 * Returns an error message string if blocked, or null if allowed.
 */
function checkPath(filePath) {
	const r = rules || load();
	const all = [...r.protectedPaths, ...r.blockedPaths];
	const normalized = normalize(filePath);
	for (const p of all) {
		if (normalized.includes(normalize(p))) {
			return `Blocked: path '${p}' is protected`;
		}
	}
	return null;
}

/** Escape a literal string so it can be compiled into a RegExp. */
// The `]` inside the class must be escaped (or placed first): written as
// `[.*+?^${}()|[]\\]` the class ends at that `]`, so `.` `*` `+` `?` `^` `$` `{` `}`
// `(` `)` `|` and `[` are NOT escaped and the trailing `\\]` is read as a separate
// alternation. The needles then compile as wildcards - `'.env'` became `.env`, which
// matches any character followed by "env" and blocked `d['env']`, `"env"`, `$env:`.
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * Does this command actually *reference* the path, or merely contain its
 * letters inside a longer word?
 *
 * A plain substring test blocked `node -e "print(process.env.HOME)"` and
 * `python -c "import os; print(os.environ)"`, because both contain the four
 * characters of '.env'. Each false hit costs a full agent turn (the tool call
 * is refused, the model reads the refusal, then re-plans), so the check must
 * look at where the path starts, not just that it appears.
 *
 * A hit counts only when the path begins at a token boundary: start of string,
 * whitespace, a quote, a path separator or '='. 'process.env' and 'os.environ'
 * fail that test ('.' preceded by a word character), while '.env', './.env',
 * 'src/.env', 'C:\\proj\\.env' and '--file=.env' all still match, so the real
 * vector is unchanged.
 *
 * The needle keeps its own trailing separator ('.git/' needs one), so only the
 * leading boundary is asserted.
 */
function referencesPath(haystack, needle) {
	return new RegExp('(?<![\\w])' + escRe(needle), 'i').test(haystack);
}
function checkCommand(command) {
	const r = rules || load();
	const normalized = normalize(command);

	// Block commands targeting filesystem root or drive roots
	// Linux: standalone "/" as a command argument (e.g., "rm -rf /")
	if (!isWindows && /(?:^|\s)\/(?:\s|$)/.test(normalized)) {
		return 'Blocked: command targets filesystem root';
	}
	// Windows: block dangerous operations on drive roots (e.g. "del c:\\*", "format c:")
	// Allow read-only commands like "dir c:\\", "tree c:\\", "cd /d c:\\"
	const dangerousDriveRoot = /(?:^|\s)(?:del|rd|rmdir|format|mklink|move|ren|xcopy|robocopy|copy|erase|fsutil|diskpart|attrib|icacls|takeown|chcp|subst)[\s]+[a-z]:[\/\\](?:[\s;]|$)/i;
	if (isWindows && dangerousDriveRoot.test(normalized)) {
		return 'Blocked: dangerous command targets drive root';
	}

	// Read-only commands may inspect protected paths (e.g. dir .env, type .git\config).
	// Only allowed when the command is a single read-only command with no
	// chaining or redirection (no & | ; < >) so it can't be combined with writes.
	const readOnlyCommands = isWindows
		? ['dir', 'type', 'findstr', 'find', 'tree', 'fc', 'where', 'more']
		: ['ls', 'cat', 'grep', 'egrep', 'head', 'tail', 'less', 'more', 'wc', 'file', 'stat'];
	const firstToken = command.trim().split(/[^a-z]+/i).find(t => t) || '';
	const isReadOnlyCommand = readOnlyCommands.includes(firstToken.toLowerCase())
		&& !/[&|<>;]/.test(command);

	// protectedPaths: block unless the command is purely read-only
	for (const p of r.protectedPaths) {
		if (!isReadOnlyCommand && referencesPath(normalized, normalize(p))) {
			return `Blocked: command targets protected path '${p}'`;
		}
	}

	// blockedPaths: always block, even for read-only commands
	for (const p of r.blockedPaths) {
		if (normalized.includes(normalize(p))) {
			return `Blocked: command targets blocked path '${p}'`;
		}
	}
	return null;
}

module.exports = { load, checkPath, checkCommand, OS_NAME, SHELL, DEFAULT_SHELL };

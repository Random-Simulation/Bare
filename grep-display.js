/**
 * grep-display.js — shared UI formatting for the grep tool.
 *
 * A grep call is rendered by TWO independent paths:
 *   1. live streaming   → ui-registry.js  (UIRegistry.set('grep'))
 *   2. history re-render → verbose-mode.js (createToolBlockFromLog)
 * Both import the helpers here so a search looks identical live, after a
 * verbose-mode toggle, and after reloading the app.
 */

import { completeGenericToolBlock } from './ui-blocks.js';
import { capitalise } from './utils.js';

/* ------------------------------------------------------------------ */
/* Parts — one shape for both streaming and parsed args                */
/* ------------------------------------------------------------------ */

/**
 * LLMs sometimes emit booleans as strings ("false"), so test truthiness
 * loosely here rather than with === true.
 */
function isTrue(v) {
	return v === true || v === 'true' || v === 1;
}

const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

/** Parsed tool-call args → normalized display parts. */
export function grepPartsFromArgs(args) {
	const a = args || {};
	return {
		pattern: str(a.pattern),
		path: str(a.path),
		glob: str(a.glob),
		output: str(a.output),
		context: parseInt(a.context, 10) || 0,
		fixed: isTrue(a.fixed),
	};
}

/**
 * Streaming args → partial display parts.
 * Only quoted strings / bare numbers / bare booleans are recoverable from
 * half-written JSON; anything not arrived yet comes back null.
 */
export function grepPartsFromPartial(entry) {
	const raw = entry?.partialArgs;
	const src = typeof raw === 'string' ? raw : '';
	const grab = (key) => {
		const m = src.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)'));
		return m ? m[1] : null;
	};
	const num = (key) => {
		const m = src.match(new RegExp('"' + key + '"\\s*:\\s*([0-9]+)'));
		return m ? parseInt(m[1], 10) : null;
	};
	const bool = (key) => {
		const m = src.match(new RegExp('"' + key + '"\\s*:\\s*(true|false)'));
		return m ? m[1] === 'true' : null;
	};

	const fixed = bool('fixed');
	return {
		pattern: grab('pattern'),
		path: grab('path'),
		glob: grab('glob'),
		output: grab('output'),
		context: num('context') || 0,
		fixed: fixed === null ? false : fixed,
	};
}

/** Overlay newly streamed values onto what we already knew. */
export function mergeGrepParts(base, patch) {
	const out = { ...(base || {}) };
	for (const k of ['pattern', 'path', 'glob', 'output']) {
		if (patch?.[k]) out[k] = patch[k];
	}
	if (patch?.context) out.context = patch.context;
	if (patch?.fixed) out.fixed = true;
	return out;
}

/* ------------------------------------------------------------------ */
/* Result parsing                                                      */
/* ------------------------------------------------------------------ */

/**
 * Parse grep's summary line — the whole output format is
 *   "<n> match(es) in <m> file(s) (scanned <k>) [note] [note]"
 *   "No matches — <same summary>"
 * Returns { noMatch, phrase, notes, scanned }.
 */
export function parseGrepResult(result) {
	const first = String(result == null ? '' : result).split('\n')[0];
	const notes = [...first.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
	const noMatch = /^No matches/.test(first);
	const m = first.match(/(\d+) match(?:es)? in (\d+) files?/);
	const scanned = first.match(/scanned (\d+)/);

	let phrase = '';
	if (m) {
		const [, n, f] = m;
		phrase = `${n} match${n === '1' ? '' : 'es'} in ${f} file${f === '1' ? '' : 's'}`;
	}
	return { noMatch, phrase: noMatch ? '' : phrase, notes, scanned: scanned ? parseInt(scanned[1], 10) : null };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

function clip(s, max) {
	return s.length > max ? s.slice(0, max) + '...' : s;
}

/**
 * Like clip(), but `total` includes the ellipsis, so the result is always
 * <= total characters. Needed where the row has a hard width: clip()'s dots
 * land on top of `max`, which silently overshoots a budget by 3 and can even
 * stack with a caller's own trailing dots.
 */
function fit(s, total) {
	return s.length > total ? s.slice(0, Math.max(0, total - 3)) + '...' : s;
}

/** Basename for display; '.'/'root' collapses to the workDir folder name. */
function displayName(p) {
	const name = String(p).split(/[\\/]/).filter(Boolean).pop();
	if (name) return name;
	const wd = window.__settings?.workDir;
	if (wd) return wd.split(/[\\/]/).filter(Boolean).pop() || 'here';
	return 'here';
}

/* Collapsed-row width, in characters. Bounded by the bash block, which shows
 * "bash: $ " + a 100-char command (+"..."), so a grep row is never wider than
 * a bash row and neither wraps onto a second line. */
const STATUS_MAX = 100;

/**
 * One-line description of a search.
 *   Grep "foo" in tests (*.js) · count ±2...      (running)
 *   Grep "foo" in tests (*.js) · count — 6 matches in 3 files   (done)
 *
 * The line is hard-capped at STATUS_MAX so it stays on one row: the counts
 * are kept (they are the point of the row) and the search description is
 * clipped to make room for them. grep's own bracketed notes — "capped at N
 * matches", "output truncated (narrow the pattern…)", the scanned-file count
 * — are not appended at all; they pushed every real search onto two lines.
 * Nothing is lost: the raw first line of grep output, notes included, is in
 * the expandable panel alongside the query.
 */
export function grepStatusLine(parts, { streaming = false, result = null, error = null } = {}) {
	if (error) return grepErrorMessage(error);

	const p = parts || {};
	// Part budgets are loose; STATUS_MAX is what actually bounds the row. They
	// only decide what survives the clip, so a long glob can't crowd out the
	// pattern (the one thing worth reading).
	let line = p.pattern ? `Grep "${clip(p.pattern, 30)}"` : `${capitalise('grep')}`;
	if (p.path && p.path !== '.') line += ` in ${clip(displayName(p.path), 20)}`;
	if (p.glob) line += ` (${clip(p.glob, 16)})`;

	const flags = [];
	if (p.output && p.output !== 'content') flags.push(p.output);
	if (p.context) flags.push(`±${p.context}`);
	if (p.fixed) flags.push('literal');
	if (flags.length) line += ` · ${flags.join(' ')}`;

	// The trailing dots double as the "still running" marker, so they come out
	// of the same budget rather than being appended on top of it.
	if (streaming || result == null) return fit(line, STATUS_MAX);

	const out = parseGrepResult(result);
	const tail = out.noMatch ? ' — no matches' : (out.phrase ? ` — ${out.phrase}` : '');
	return fit(line, STATUS_MAX - tail.length) + tail;
}

/** Pseudo-command shown in the expandable panel, e.g. grep pattern="x" glob=*.js */
export function grepQueryLine(parts) {
	const p = parts || {};
	const bits = [`pattern=${p.pattern != null ? JSON.stringify(p.pattern) : '?'}`];
	bits.push(`path=${p.path || '.'}`);
	if (p.glob) bits.push(`glob=${p.glob}`);
	bits.push(`output=${p.output || 'content'}`);
	if (p.context) bits.push(`context=${p.context}`);
	if (p.fixed) bits.push('fixed=true');
	return `grep ${bits.join(' ')}`;
}

/** Strip IPC/safeCall wrapper noise so the block shows just grep's own message. */
export function grepErrorMessage(error) {
	let msg = error;
	if (error && typeof error === 'object') msg = error.message || String(error);
	msg = String(msg ?? 'Search failed');
	return msg
		.replace(/^Error invoking remote method '[^']*':\s*/i, '')
		.replace(/^Error:\s*/i, '')
		.trim();
}

/* ------------------------------------------------------------------ */
/* Block completion (shared by both render paths)                      */
/* ------------------------------------------------------------------ */

/**
 * Finish a grep block: summary line + expandable query/output.
 * `block` comes from createGenericToolBlock('grep', ...).
 */
export function completeGrepBlock(block, parts, result, error) {
	const p = parts || {};
	const outText = typeof result === 'string' ? result : '';
	const raw = `${grepQueryLine(p)}\n\n${outText || (error ? grepErrorMessage(error) : '')}`;

	// Passing `raw` as the "command" keeps the chevron + lazy-expand behaviour.
	completeGenericToolBlock(block, !error, outText, raw);
	block.summary.textContent = grepStatusLine(p, { result, error });

	// Dim the line when nothing was found, or on failure — reads as "no result".
	const nothing = !error && result != null && parseGrepResult(result).noMatch;
	if (error || nothing) {
		block.summary.style.color = getComputedStyle(document.documentElement)
			.getPropertyValue('--text-tert').trim();
	}
}

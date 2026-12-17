/* ------------------------------------------------------------------ */
/* Pure utility functions — no DOM, no side effects                   */
/* ------------------------------------------------------------------ */

import { sanitizeHtml, sanitizeSavedChat } from './sanitizer.js';
import { maskMath, restoreMath, maskDollars, releaseDollars } from './math-guard.js';

/* ------------------------------------------------------------------ */
/* Markdown + KaTeX rendering                                         */
/* ------------------------------------------------------------------ */

/**
 * Render markdown text into a DOM element, then post-process with KaTeX
 * to render any math delimiters ($...$ display, $...$ inline, \(...\), \[...\]).
 *
 * Does NOT add copy buttons — call addCopyButtons(el) separately after
 * streaming is complete to avoid DOM thrashing / button flicker during
 * live token updates.
 */
export function renderMarkdownTo(el, src) {
	// marked has no concept of LaTeX, so math spans are lifted out before it
	// runs and put back afterwards - otherwise `_` and `*` inside a formula
	// become <em>/<strong> (which splits the text node and stops KaTeX from
	// matching its delimiters at all) and \, \; \| \% lose their backslash.
	// Audit of saved sessions: 34% of messages containing math were damaged.
	const guard = maskMath(src);
	/* A "$5" in prose is not maths: hide it behind a sentinel and release
	   it only after auto-render has run, so it cannot pair as a delimiter. */
	const masked = maskDollars(guard.masked);
	const store = guard.store;

	// marked passes raw HTML through, and `src` originates from the model
	// (which can be prompt-injected by websearch/file content). Sanitise on
	// the way into innerHTML or the markup executes with renderer privileges,
	// which expose tool:execute (file write + shell). See sanitizer.js.
	// restoreMath() re-escapes the math on the way back in, so the gate stays
	// closed for math payloads too. See math-guard.js.
	el.innerHTML = restoreMath(sanitizeHtml(marked.parse(masked)), store);

	// ── KaTeX math rendering ──
	if (typeof window.renderMathInElement === 'function') {
		try {
			window.renderMathInElement(el, {
				delimiters: [
  				{ left: "$$", right: "$$", display: true },
    				{ left: "$",  right: "$",  display: false },
    				{ left: "\\[", right: "\\]", display: true },
    				{ left: "\\(", right: "\\)", display: false },
				{ left: "\\begin{align}", right: "\\end{align}", display: true },
				{ left: "\\begin{equation}", right: "\\end{equation}", display: true },
				{ left: "\\begin{gather}", right: "\\end{gather}", display: true },
				],

				ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code"],
				ignoredClasses: ["katex", "katex-display"],
				throwOnError: false,
			});
		} catch (e) { /* KaTeX render failure — ignore */ }

	}

	/* Sentinels are revealed only after KaTeX has run, so a bare dollar in
	   prose can never be read as a maths delimiter. Deliberately outside
	   the KaTeX guard: it must run even if KaTeX is missing. */
	releaseDollars(el);
}

/**
 * Wrap all <pre> blocks inside el with a code-block-wrapper div and
 * attach copy buttons (top-right and bottom-right).
 *
 * Call this ONCE after streaming is complete — not during live updates —
 * to avoid destroying/recreating button elements every frame.
 */
export function addCopyButtons(el) {
	const copySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666"/><path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c1.1 0 2 .9 2 2v10c0 1.1-.9 2-2 2h-10c-1.1 0-2-.9-2-2v-8.667"/><path d="M12 16h.01"/></svg>`;
	const checkSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M5 12l5 5l10 -10"/></svg>`;

	el.querySelectorAll('pre').forEach(pre => {
		// Skip if already wrapped (safety guard)
		if (pre.parentElement?.classList.contains('code-block-wrapper')) return;

		// Count lines in the code block content
		const codeEl = pre.querySelector('code');
		const codeText = codeEl ? codeEl.textContent : pre.textContent;
		// Strip trailing newline (markdown code blocks often have one) to avoid inflated counts
		const lineCount = codeText.replace(/\n$/, '').split('\n').length;

		// Build the copy button click handler (shared by top/bottom)
		const makeClickHandler = (btns) => () => {
			navigator.clipboard.writeText(codeText).then(() => {
				btns.forEach(b => b.innerHTML = checkSvg);
				setTimeout(() => {
					btns.forEach(b => b.innerHTML = copySvg);
				}, 1500);
			});
		};

		// Create top-right copy button (always shown)
		const btnTop = document.createElement('button');
		btnTop.className = 'code-copy-btn';
		btnTop.title = 'Copy code';
		btnTop.innerHTML = copySvg;
		btnTop.dataset.origSvg = copySvg;

		// Create bottom-right copy button (only for ≥ 2 lines)
		let btnBottom = null;
		if (lineCount >= 2) {
			btnBottom = document.createElement('button');
			btnBottom.className = 'code-copy-btn code-copy-btn-bottom';
			btnBottom.title = 'Copy code';
			btnBottom.innerHTML = copySvg;
			btnBottom.dataset.origSvg = copySvg;
		}

		const allBtns = btnBottom ? [btnTop, btnBottom] : [btnTop];
		btnTop.addEventListener('click', makeClickHandler(allBtns));
		if (btnBottom) btnBottom.addEventListener('click', makeClickHandler(allBtns));

		// Wrapper: flex row, grey box, buttons inside on the right
		const wrapper = document.createElement('div');
		wrapper.className = 'code-block-wrapper';

		// Scrollable area for the <pre> (takes remaining width)
		const scrollArea = document.createElement('div');
		scrollArea.className = 'code-block-scroll';

		// Column for copy buttons (fixed width, inside the grey box)
		const btnColumn = document.createElement('div');
		btnColumn.className = 'code-block-btns';
		btnColumn.appendChild(btnTop);
		if (btnBottom) btnColumn.appendChild(btnBottom);

		pre.parentNode.insertBefore(wrapper, pre);
		scrollArea.appendChild(pre);
		wrapper.appendChild(scrollArea);
		wrapper.appendChild(btnColumn);
	});
}

/* ------------------------------------------------------------------ */
/* API helpers — read window.__settings, return request params        */
/* ------------------------------------------------------------------ */

export function getApiUrl() {
	const host = window.__settings.serverHost || '127.0.0.1';
	const port = window.__settings.serverPort || '8080';
	return `http://${host}:${port}`;
}

/** The API key from Settings, '' when none is set. Servers that require one
 *  (Basalt with --api-key) answer 401 without it. */
export function getApiKey() {
	return (window.__settings && window.__settings.apiKey) || '';
}

export function getApiHeaders() {
	const key = getApiKey();
	return key
		? { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }
		: { 'Content-Type': 'application/json' };
}

/** For bodyless GETs (/slots, /status, /v1/models): the auth header alone, {} when no key. */
export function getAuthHeaders() {
	const key = getApiKey();
	return key ? { Authorization: `Bearer ${key}` } : {};
}

/** A 401 from the server is always the key: say so, rather than a bare status. */
export function authHint(status) {
	return status === 401 ? ' — 401: wrong or missing API key (Settings > Connection)' : '';
}

export function getModelParam() {
	return window.__settings.model || undefined;
}

export function getBodyExtras() {
	const extras = {};
	if (window.__settings.model) {
		extras.model = window.__settings.model;
	}
	const slotId = getSlotId();
	if (slotId !== null) {
		extras.id_slot = slotId;
	}
	return extras;
}

export function getEndpoint() { return '/v1/chat/completions'; }

/* ------------------------------------------------------------------ */
/* Model list helpers                                                 */
/* ------------------------------------------------------------------ */

/**
 * Model id → dropdown label: strip a genuine file extension and any path.
 * Handles both paths (e.g. C:\\path\\to\\model.gguf → "model") and plain
 * names (e.g. llama-3.2-1b → llama-3.2-1b).
 *
 * The extension test is deliberately narrow — 2 to 8 alphanumerics, since a
 * looser one mangles real ids: "qwen3.8-flash-next-unsloth-ud-iq3_xxs" used
 * to render as "qwen3" and "llama-3.2-1b" as "llama-3", because
 * /\.[^.]+$/ treated ".8-flash-next-…" as an extension.
 */
export function modelDisplayName(id) {
	if (typeof id !== 'string') return '';
	const base = id.split(/[\\/]/).pop();            // last path segment
	const stripped = base.replace(/\.[A-Za-z0-9]{2,8}$/, '');
	return stripped || base;                          // never label with an empty string
}

/**
 * Raw /v1/models `data` array → one dropdown item per MODEL.
 *
 * Strata answers /v1/models with one entry PER ALIAS (serve/server.py), so a
 * single loaded model can arrive as several ids, the extras carrying
 * `alias_of` pointing at the canonical one. Rendering every entry put a
 * near-duplicate second row beside the real model in the model menu, so drop
 * alias entries — unless a model only ever appears as an alias, in which case
 * keep it rather than offering nothing. Every id the server will accept for a
 * model is still collected into `aliases`, so a selection saved under an
 * alias keeps working (see resolveModelId).
 *
 * Returns [{ value, label, aliases }] — the shape populateCustomSelect wants.
 */
export function canonicalModelList(models) {
	const raw = (Array.isArray(models) ? models : []).filter(m => m && typeof m.id === 'string');
	const ids = new Set(raw.map(m => m.id));
	const primary = raw.filter(m => !m.alias_of || m.alias_of === m.id || !ids.has(m.alias_of));
	// Cyclic / self-referential alias_of chains would leave nothing to show.
	const chosen = primary.length ? primary : raw;
	return chosen.map(m => {
		const key = m.alias_of || m.id;
		const aliases = new Set(Array.isArray(m.aliases) ? m.aliases : []);
		// Keep the canonical id accepted even in the case where only the alias
		// row survived above — the server always lists the model itself.
		if (m.alias_of) aliases.add(m.alias_of);
		for (const other of raw) {
			if ((other.alias_of || other.id) === key) aliases.add(other.id);
		}
		return { value: m.id, label: modelDisplayName(m.id), aliases };
	});
}

/**
 * Map a wanted model id onto one of the given items, or null if none matches.
 * Matches exactly, then case-insensitively, then through a server-side alias.
 *
 * Worth getting right rather than ignoring: since #6621 Strata's check_model()
 * rejects any id shaped like a Strata catalog id ("qwen3.8-flash-next-…",
 * "inkling-2-mini-…", "hy4-flash-…") that is not the loaded model, so
 * replaying an id saved before a rename or pack swap fails every request with
 * 404 model_not_found instead of being served by whatever is loaded.
 */
export function resolveModelId(wanted, items) {
	const want = String(wanted ?? '').trim();
	if (!want || !Array.isArray(items) || items.length === 0) return null;
	const fold = want.toLowerCase();
	const hit =
		items.find(i => i.value === want) ||
		items.find(i => i.value.toLowerCase() === fold) ||
		items.find(i => Array.from(i.aliases || []).some(a => a === want || a.toLowerCase() === fold));
	return hit ? hit.value : null;
}

/**
 * Optional llama.cpp slot pinning (advanced setting, "Slot" in Settings).
 * When set, every request carries `id_slot` and the llama.cpp server is
 * forced to serve it on that slot (useful when several apps share one
 * multi-slot server and must keep separate conversations). Returns the
 * configured slot id as a non-negative integer, or null when unset or
 * invalid — in which case the server assigns a slot automatically.
 */
export function getSlotId() {
	const raw = window.__settings ? window.__settings.slotId : null;
	if (raw === null || raw === undefined || raw === '') return null;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Capitalise the first letter of a string */
export function capitalise(s) {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

/* ------------------------------------------------------------------ */
/* Token normalization                                                */
/* ------------------------------------------------------------------ */

/**
 * Normalize Gemma 4 `<|"|>` quote tokens to regular double-quotes.
 * Gemma 4 emits tool call args like: {key:<|"|>value<|"|>}
 * instead of: {key:"value"}
 * llama.cpp passes the raw `<|"|>` tokens through, breaking JSON parsing.
 *
 * Safe to call on any model — no-op when the pattern is absent.
 */
export function normalizeGemmaTokens(str) {
	if (typeof str !== 'string') return str;
	return str.replace(/<\|"\|>/g, '"');
}

/* ------------------------------------------------------------------ */
/* Reasoning tag definitions                                          */
/* ------------------------------------------------------------------ */

/**
 * Known reasoning/thinking tag pairs used by different models.
 * Shared by sse-parser.js (stream splitting), message-builder.js (extraction),
 * and buildAssistantContent (history building).
 *
 * - DeepSeek / Qwen / standard:  ... 
 * - Gemma 4 primary:             <|channel>thought ... <channel|>
 * - Gemma 4 alternate:           <|think|> ... <|/think|>
 */
export const REASONING_TAGS = [
	{ open: '\u003c' + 'think' + '\u003e', close: '\u003c' + '/think' + '\u003e' },
	{ open: '<|channel>thought', close: '<channel|>' },
	{ open: '<|think|>', close: '<|/think|>' },
];

/**
 * Check if text already contains native reasoning tags (any known format).
 */
export function hasNativeReasoningTags(text) {
	if (!text) return false;
	for (const tag of REASONING_TAGS) {
		if (text.includes(tag.open)) return true;
	}
	return false;
}

/** Build assistant content, optionally prepending thinking tags.
 * If thinkText already contains native reasoning tags (Gemma 4, etc.),
 * preserves them as-is. Otherwise wraps in standard  tags. */
export function buildAssistantContent(text, thinkText) {
	const content = text || '';
	const reasoning = thinkText || '';

	if (reasoning && hasNativeReasoningTags(reasoning)) {
		// Tags already embedded — return as-is
		return reasoning + content;
	}

	return thinkText.trim()
		? `  <think>\n${thinkText.trim()}\n</think>\n${content}`
		: content;
}

/** Truncate tool output to fit context window, keeping start + end lines */
export function truncateToolOutput(content, isRead = false) {
	if (typeof content !== 'string') return content;
	// Never slice image markers — the payload is base64 and a mid-string cut
	// (plus a truncation footer) makes the data URL invalid on the server.
	// (Mirrors the __IMAGE__ exemption in sanitizeToolOutput.) Oversized
	// images are rejected up-front by plugins/read.js instead.
	if (content.startsWith('__IMAGE__|') || content.startsWith('__VIDEO__|')) return content;
	// Read budget ~125k tokens (≈500k chars at ~4 chars/token). Non-read tools
	// (bash/grep) get a smaller cap so a stray command can't flood context.
	const MAX_CHARS = isRead ? 500000 : 40000;
	const KEEP_START = isRead ? 1000 : 150;
	const KEEP_END = isRead ? 1000 : 150;

	if (content.length > MAX_CHARS) {
		const lines = content.split('\n');
		const skipped = lines.length - KEEP_START - KEEP_END;
		if (skipped > 0) {
			content = lines.slice(0, KEEP_START).join('\n')
				+ `\n\n... [${skipped} line(s) omitted from the middle — re-read with offset=${KEEP_START + 1} to continue] ...\n\n`
				+ lines.slice(-KEEP_END).join('\n');
		} else {
			content = content.slice(0, MAX_CHARS) + '\n... [Output truncated — re-read with offset/limit to page through]';
		}
	}
	return content;
}

/** Escape HTML special characters */
export function escHtml(s) {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/** Unescape JSON string escape sequences */
export function unescapeJsonString(s) {
	return s.replace(/\\(["\\nr\t/bf]|u[0-9a-fA-F]{4})/g, (_, c) => {
		switch (c) {
			case '"':  return '"';
			case '\\': return '\\';
			case 'n':  return '\n';
			case 'r':  return '\r';
			case 't':  return '\t';
			case '/':  return '/';
			case 'b':  return '\b';
			case 'f':  return '\f';
			default:   return String.fromCharCode(parseInt(c.slice(1), 16));
		}
	});
}

/** Extract a partial string value from an incomplete JSON object (streaming) */
export function extractPartialValue(e, key) {
	const match = e.partialArgs.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)'));
	if (!match) return null;
	return unescapeJsonString(match[1]);
}

/** Extract a partial numeric value from an incomplete JSON object (streaming) */
export function extractPartialNumber(e, key) {
	const match = e.partialArgs.match(new RegExp('"' + key + '"\\s*:\\s*([0-9]+)'));
	if (!match) return null;
	return parseInt(match[1], 10);
}

/** Extract partial string values from a JSON array field (streaming) */
export function extractPartialArray(e, key) {
	const match = e.partialArgs.match(new RegExp('"' + key + '"\\s*:\\s*\\[([^\\]]*)'));
	if (!match) return [];
	const items = [];
	for (const m of match[1].matchAll(/"((?:[^"\\\\]|\\\\.)*)/g)) {
		items.push(unescapeJsonString(m[1]));
	}
	return items;
}

/** Strip control chars and truncate excessively long lines.
 *  MAX_LINE_LEN is set so a single line is only ever clipped when it would
 *  blow past the whole read budget (~50k tokens / 200k chars) on its own —
 *  i.e. minified bundles / base64 blobs, never normal source or HTML. */
export function sanitizeToolOutput(text) {
	if (typeof text !== 'string') return text;

	const sanitized = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '');

	const MAX_LINE_LEN = 200000;
	const lines = sanitized.split('\n');
	for (let i = 0; i < lines.length; i++) {
		// Don't truncate __IMAGE__/__VIDEO__ marker lines — they contain base64 data
		if (lines[i].startsWith('__IMAGE__|') || lines[i].startsWith('__VIDEO__|')) continue;
		if (lines[i].length > MAX_LINE_LEN) {
			lines[i] = lines[i].substring(0, MAX_LINE_LEN) + '... [line truncated — single line exceeds the read budget; use grep to inspect it]';
		}
	}
	return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Scrolling & batching helpers                                       */
/* ------------------------------------------------------------------ */

let autoScroll = true;
let scrollPending = false;

export function setAutoScroll(val) { autoScroll = val; }

export function getScrollToBottom(chat) {
	return () => {
		if (!scrollPending) {
			scrollPending = true;
			requestAnimationFrame(() => {
				try {
					if (autoScroll) chat.scrollTop = chat.scrollHeight;
				} finally {
					scrollPending = false;
				}
			});
		}
	};
}

let updatePending = false;
export function scheduleUpdate(fn) {
	if (!updatePending) {
		updatePending = true;
		requestAnimationFrame(() => {
			try {
				fn();
			} catch (err) {
				console.error("Render error during update:", err);
			} finally {
				updatePending = false;
			}
		});
	}
}

/* ------------------------------------------------------------------ */
/* Session persistence                                                */
/* ------------------------------------------------------------------ */

export async function saveSession(history, chatHtml) {
	const workDir = await window.electron.invoke('fs:workdir');
	_cachedWorkDir = workDir;
	const eventLog = window.__eventLog || [];
	await window.electron.invoke('session:save', { history, chatHtml, workDir, eventLog });

	// Persist a saved conversation history file too (skipped for temp sessions)
	if (window.__session?.isTemporarySession) return;
	if (history.length === 0) return;
	const { saveHistoryFile } = await import('./history-store.js');
	await saveHistoryFile({ history, chatHtml, eventLog }).catch(err => {
		console.error('Failed to save history file:', err);
	});
}

export async function restoreSession(history, chat) {
	const data = await window.electron.invoke('session:load');
	if (!data || !data.history || data.history.length === 0) return false;

	history.length = 0;
	for (const msg of data.history) history.push(msg);

	// Second, independent sanitisation gate: this HTML came off disk, so a
	// stored payload may already be in the file (written by an older build,
	// or a hand-edited / imported session). Restoring it raw made the XSS
	// persistent across restarts.
	if (data.chatHtml) chat.innerHTML = sanitizeSavedChat(data.chatHtml);

	// Restore event log
	if (data.eventLog && data.eventLog.length > 0) {
		window.__eventLog = data.eventLog;
	}

	return true;
}

export async function clearSession() {
	await window.electron.invoke('session:clear');
}

// Cached workDir — async saves refresh it; the synchronous unload flush can't
// await an IPC round-trip, so it falls back to this (or the startup snapshot).
let _cachedWorkDir = null;

export async function saveFullSession(history, eventLog) {
	// Temporary sessions must never leave a checkpoint behind — an old build
	// leaked them into full_session.json, where a later restart could restore
	// "deleted" temp content into whatever session happened to be open.
	if (window.__session?.isTemporarySession) return;
	const workDir = await window.electron.invoke('fs:workdir');
	_cachedWorkDir = workDir;
	await window.electron.invoke('session:save-full', {
		history,
		eventLog: eventLog || [],
		workDir,
		sessionId: window.__session?.currentHistoryId || null,
		savedAt: Date.now(),
	});
}

/**
 * Synchronous session flush for beforeunload. Guarantees the current state is
 * on disk even if the window closes the instant a task finishes (the normal
 * loop-end save is an async IPC that can lose that race).
 */
export function flushSessionSync(history, chatHtml) {
	const s = window.__session;
	if (s?.isTemporarySession) return;
	if (!history || history.length === 0) return;
	try {
		window.electron.sendSync('session:flush-sync', {
			id: s?.currentHistoryId || null,
			title: s?.currentHistoryTitle || null,
			history,
			chatHtml,
			eventLog: window.__eventLog || [],
			workDir: _cachedWorkDir ?? window.__initDir ?? null,
		});
	} catch (e) {
		console.warn('Synchronous session flush failed:', e);
	}
}

/* ------------------------------------------------------------------ */
/* Error formatting                                                   */
/* ------------------------------------------------------------------ */

export function friendlyError(err) {
	if (!err) return 'Something went wrong.';
	if (err.name === 'AbortError') return 'Connection timed out. Check your local AI server is running.';
	const msg = err.message.toLowerCase();
	if (msg.includes('failed to fetch') || msg.includes('networkerror')) {
		return 'Failed to fetch — please check your local AI server is running properly.';
	}
	if (msg.includes('connection refused') || msg.includes('econnrefused')) {
		return 'Connection refused — your local AI server may not be running, or the port is wrong.';
	}
	return err.message;
}




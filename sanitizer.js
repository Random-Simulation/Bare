/* ------------------------------------------------------------------ */
/* HTML sanitisation for untrusted markup                             */
/* ------------------------------------------------------------------ */
/*
 * WHY THIS FILE EXISTS
 *
 * Chat content is rendered with marked, which passes raw HTML straight
 * through, and the result was assigned to innerHTML unfiltered. Model
 * output is NOT trusted input:
 *
 *   - the model repeats whatever it likes, and
 *   - websearch pulls text from attacker-controlled pages into the
 *     conversation, so a prompt-injection payload can steer the model
 *     into emitting markup such as  <img src=x onerror="...">
 *
 * Executing that in the renderer is not a cosmetic bug. The preload
 * exposes window.electron.invoke() on the renderer's most powerful
 * channel, 'tool:execute', which runs arbitrary file writes and shell
 * commands in the main process. So unfiltered markup == remote code
 * execution, and because chat.innerHTML was persisted and restored with
 * chat.innerHTML = data.chatHtml it survived restarts.
 *
 * DOMPurify is used rather than a hand-rolled allowlist: it is actively
 * hardened against mutation-XSS (re-parsing quirks in the HTML parser),
 * which is exactly what naive allowlists get wrong.
 *
 * FAILS CLOSED: if the DOMPurify script has not loaded, markup is
 * returned escaped (shown as inert text) rather than raw, so a packaging
 * or offline-build mistake degrades appearance instead of reopening the
 * hole.
 */

/** True once we have warned about a missing DOMPurify, to log it once. */
let _warnedMissing = false;

/** Attributes the app itself relies on that must survive sanitisation. */
const EXTRA_ATTRS = ['target', 'rel', 'open', 'class', 'style', 'id', 'align',
	'colspan', 'rowspan', 'start', 'language', 'dir', 'width', 'height', 'loading'];

/**
 * Tags with no legitimate reason to appear in chat content. They are all
 * script- or navigation-capable containers, and DOMPurify's defaults allow
 * several of them. <button> is forbidden because the app re-creates its own
 * copy buttons after restore via addCopyButtons(), so dropping serialised
 * ones loses nothing.
 */
const FORBIDDEN_TAGS = ['style', 'script', 'noscript', 'template', 'iframe', 'frame',
	'frameset', 'object', 'embed', 'portal', 'link', 'meta', 'base', 'form',
	'input', 'textarea', 'select', 'button', 'option', 'optgroup', 'fieldset',
	'audio', 'video', 'source', 'track', 'canvas', 'map', 'area'];

/** Configure the once-only anchor hook so links cannot hijack the app window. */
function ensureHooks(P) {
	if (P.__bareHooks) return;
	P.__bareHooks = true;

	// A link that navigates this window replaces the whole app document and
	// the navigated page would inherit this webContents' preload — i.e. it
	// would gain access to tool:execute too. Send such links to a separate
	// context (Electron denies window.open by default) and always rel
	// noreferrer so the target cannot reach back via window.opener.
	P.addHook('afterSanitizeAttributes', (node) => {
		if (node.tagName === 'A' && node.hasAttribute('href')) {
			node.setAttribute('target', '_blank');
			node.setAttribute('rel', 'noopener noreferrer nofollow');
		}
		// Defence in depth: DOMPurify already drops javascript:/data: URIs on
		// known attributes, but SVG/XLink hrefs have slipped past historically.
		const href = node.getAttribute('href') || node.getAttribute('xlink:href') || '';
		if (/^\s*(javascript|data|vbscript|file):/i.test(href)) {
			node.removeAttribute('href');
			node.removeAttribute('xlink:href');
		}
	});
}

/** Shared DOMPurify configuration. */
function config() {
	return {
		// html + svg + mathMl: markdown may legitimately contain inline SVG
		// (badges, diagrams) and MathML from converted documents.
		USE_PROFILES: { html: true, svg: true, mathMl: true },
		ADD_ATTR: EXTRA_ATTRS,
		FORBID_TAGS: FORBIDDEN_TAGS,
		// Never let a stylesheet smuggle in a url() request or exfiltrate.
		// (style *attributes* stay allowed via ADD_ATTR; <style> is forbidden.)
		SAFE_FOR_TEMPLATES: false,
		ALLOW_DATA_ATTR: true,   // data-order / data-seq drive message ordering
		ALLOW_ARIA_ATTR: true,
		RETURN_DOM: false,
	};
}

/**
 * Sanitise an HTML string so it is safe for innerHTML.
 * @param {string} html
 * @returns {string} sanitised HTML, or HTML-escaped text if DOMPurify is absent
 */
export function sanitizeHtml(html) {
	if (typeof html !== 'string' || html === '') return '';

	const P = window.DOMPurify;
	if (!P || typeof P.sanitize !== 'function' || typeof P.addHook !== 'function') {
		if (!_warnedMissing) {
			_warnedMissing = true;
			console.error('[sanitize] DOMPurify is not loaded — rendering markup as inert text. '
				+ 'Check that index.html loads node_modules/dompurify/dist/purify.min.js');
		}
		// Fail closed: no sanitiser, no raw HTML.
		return html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
	}

	ensureHooks(P);
	return P.sanitize(html, config());
}

/**
 * Sanitise a previously-saved chat.innerHTML blob before restoring it.
 *
 * This is the second, independent gate: the payload does not have to come
 * from the model now, it can already be sitting in a session file on disk
 * (written by an older build, or by a hand-edited/imported session).
 *
 * @param {string} html
 * @returns {string}
 */
export function sanitizeSavedChat(html) {
	return sanitizeHtml(html);
}

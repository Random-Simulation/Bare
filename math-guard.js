/* Math-span guard: lift KaTeX delimiters out from under marked, put them
   back afterwards. See the WHY block at the bottom of this file. */

const OPEN = '\uE000';
const CLOSE = '\uE001';
export const DOLLAR_SENTINEL = '\uE002';

const B = '\\';   /* one backslash */

/* Delimiters, most specific first.
   DISPLAY  $$...$$  may span lines
   BRACKET  \[ ... \]
   PAREN    \( ... \)
   TEXENV   \begin{env} ... \end{env}
   INLINE   single-dollar, two tiers (see DOLLAR TIERS at the bottom):
            STRICT - may not open with whitespace or a digit, may not close
                     after whitespace or a period, and may not close in front
                     of a digit. That is the currency guard.
            DIGIT  - may open on a digit. Spaces are allowed but are only
                     accepted by digitSpanOk() when every one of them sits
                     inside braces, so "$2^{O(\sqrt k)}$" is maths while
                     "$5 or $6" is not. A span that opens on a digit and
                     fails digitSpanOk() has both its dollars sentinelled,
                     never just one.
            Inside a span a backslash escape is consumed first, so an escaped
            delimiter can never close the span early. */
const RE_DISPLAY = /\$\$[\s\S]*?\$\$/;   /* one atom on purpose: see REDOS note */
const RE_BRACKET = /\\\[(?:\\.|[^\\\]])*?\\\]/;
const RE_PAREN = /\\\((?:\\.|[^\\\)])*?\\\)/;
const RE_TEXENV = /\\begin\{(?:align|alignat|equation|gather|eqnarray|CD)\}[\s\S]*?\\end\{(?:align|alignat|equation|gather|eqnarray|CD)\}/;
const RE_INLINE_STRICT = /\$(?![\s\d])(?:\\.|[^\\$\n])*?(?<![\s.])\$(?!\d)/;
const RE_INLINE_DIGIT = /\$(?=\d)(?:\\.|[^\\$\n])*?\$(?!\d)/;
const MATH_RE = new RegExp(
	[RE_DISPLAY.source, RE_BRACKET.source, RE_PAREN.source, RE_TEXENV.source,
		RE_INLINE_DIGIT.source, RE_INLINE_STRICT.source].join('|'),
	'g'
);

/* "$0.94996$", "$1,000$": a bare number wrapped in dollars. KaTeX renders
   the digits the same way plain text does, so drop the delimiters and skip
   the store - it costs nothing and it can never eat a price list. */
const NUMBER_SPAN = /^\$\d+(?:[.,]\d+)*\$$/;
const DIGIT_TIER = /^\$\d/;
const MAX_INLINE = 200;      /* a span this long is prose, not maths */

/* Whitespace inside a digit-opened span is only legitimate when it is nested
   inside braces - "$2^{O(\sqrt k)}$", "$3^{n} \cdot 2$" - and never at the
   top level, which is where currency and sentence runs live ("$5 or $6").
   Escaped braces \{ \} are literal text and do not change depth. */
function digitSpanOk(body) {
	if (!body || body.length > MAX_INLINE) return false;
	if (/^\s|\s$/.test(body)) return false;
	if (!/\s/.test(body)) return true;
	let depth = 0;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === '\\') { i++; continue; }
		if (ch === '{') depth++;
		else if (ch === '}') depth = Math.max(0, depth - 1);
		else if (/\s/.test(ch) && depth === 0) return false;
	}
	return true;
}

/* Code is already verbatim and is not scanned for math. split() with a
   capture group puts the code segments on odd indexes. */
const CODE_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g;

export function maskMath(src) {
	if (typeof src !== 'string') return { masked: src, store: [] };
	const store = [];
	const keep = [];
	const parts = src.split(CODE_RE);
	for (let i = 0; i < parts.length; i++) {
		if (i % 2 === 1) { keep.push(parts[i]); continue; }
		keep.push(parts[i].replace(MATH_RE, function (m) {
			if (DIGIT_TIER.test(m)) {
				const body = m.slice(1, -1);
				if (NUMBER_SPAN.test(m)) return body;
				if (!digitSpanOk(body)) {
					/* prose after all - hide BOTH dollars, never one */
					return DOLLAR_SENTINEL + body + DOLLAR_SENTINEL;
				}
			}
			store.push(m);
			return OPEN + (store.length - 1) + CLOSE;
		}));
	}
	return { masked: keep.join(''), store: store };
}

function escapeForText(s) {
	return s.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
}

/* A replacer function is deliberate: its return value is inserted literally,
   so the dollar signs inside restored LaTeX are never reinterpreted. */
export function restoreMath(html, store) {
	if (typeof html !== 'string' || !store || !store.length) return html;
	return html.replace(new RegExp(OPEN + '(\\d+)' + CLOSE, 'g'), function (_a, i) {
		return escapeForText(store[Number(i)] ?? '');
	});
}

/* INVARIANT: after maskMath, KaTeX must never see a dollar that is not part
   of a recognised span. Any surviving dollar is therefore hidden behind a
   sentinel and released only after auto-render has run.
   Before this, only "$" in front of a digit was hidden, which produced the
   worst class of damage: a "$" refused by the STRICT tier kept its opener
   sentinelled but left its CLOSING dollar live, and a live dollar pairs with
   the next live dollar - swallowing every sentence between them into one red
   maths span. One orphan dollar corrupts the rest of a message, so nothing
   may be left live. Escaped \$ is left alone: it is already a literal dollar
   as far as KaTeX is concerned. */
const LIVE_DOLLAR_RE = new RegExp('(?<!' + B + B + ')' + B + '$', 'g');

export function maskDollars(masked) {
	if (typeof masked !== 'string' || masked.indexOf('$') < 0) return masked;
	return masked.replace(LIVE_DOLLAR_RE, DOLLAR_SENTINEL);
}

export function releaseDollars(el) {
	if (!el || typeof document === 'undefined') return;
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	const hits = [];
	let node;
	while ((node = walker.nextNode())) {
		if (node.nodeValue.indexOf(DOLLAR_SENTINEL) !== -1) hits.push(node);
	}
	for (const t of hits) t.nodeValue = t.nodeValue.split(DOLLAR_SENTINEL).join('$');
}

/* --------------------------------------------------------------------
 * WHY. The render order is marked.parse -> sanitise -> KaTeX auto-render,
 * and marked knows nothing about LaTeX, so the math is rewritten before
 * KaTeX ever sees it:
 *
 *   \big]}_{\text{fold gain}}    ->  \big]}<em>{\text{fold gain}} ... </em>{..}
 *   $X^*=\min(V_{\max}, f^* M)$ ->  $X^<em>=\min(V_{\max}, f^</em> M)$
 *   \lambda\,eq_{h,j}             ->  \lambda,eq_{h,j}
 *   \approx30\%                  ->  \approx30%
 *
 * Underscores and asterisks inside a formula become <em>/<strong>: the
 * character is deleted and the text node is split by an element. KaTeX's
 * auto-render only merges adjacent text nodes, so a mid-span <em> stops
 * delimiter matching entirely and the formula renders as nothing. Backslash
 * escapes are consumed too; for \% that is doubly bad, because KaTeX then
 * reads a comment token and silently drops the rest of the line.
 *
 * Over the saved sessions: 46 spans destroyed by emphasis, 356 stripped of
 * escapes, 34% of math-bearing messages damaged. Every one of those spans
 * was valid LaTeX - KaTeX parsed all of them when fed the raw model text.
 *
 * DOLLAR TIERS, and the digit bug. The STRICT tier refuses "$" followed by a
 * digit, which is right for prose ("costs $5 and $10"). But maths that opens
 * on a digit is extremely common from a model:
 *
 *   $2^{40}\approx10^{12}$    $3$-adic ... $2$-adic      $0.94996$
 *   $2^{59}-3^{37}\approx10^{17}$          $111\ldots\mapsto-1$
 *
 * Each was refused, its opener sentinelled by the old currency rule and its
 * CLOSING dollar left live for auto-render, which paired that orphan with the
 * next live dollar in the message: the prose in between rendered as one
 * italic maths span, red wherever it failed to parse (a swallowed "**bold**"
 * shows up as the varstar glyphs of KaTeX's operator spacing). Measured on one
 * saved session: 4 of 52 model messages leaked live dollars, 23 in total.
 * Two changes close it: the DIGIT tier recognises the maths above, and
 * maskDollars leaves nothing live, so an unrecognised span degrades to
 * visible "$...$" text instead of eating the paragraph.
 *
 * Residual gap (deliberate): a digit-opened span with a top-level space
 * ("$2 = 1+1$") is refused by both tiers and renders literally. Visible miss,
 * not corrupted prose - widen digitSpanOk() if it ever matters.
 *
 * SECURITY: restoreMath() escapes rather than inserts raw. Sanitising
 * happens before the restore step, so an unsanitized insertion would reopen
 * the XSS-to-RCE hole sanitizer.js closes: the renderer owns tool:execute.
 *
 * REDOS - why the display atom is a single character class (found while
 * auditing saved sessions). Any alternation for the body is dangerous when
 * two atoms can cover the same substring, because a body with no closing
 * delimiter then has one path per partition of those choices. The shipped
 * atom was \\.|[^\\]|\n and [^\\] also matches a newline, so every newline
 * had two parses: 16 newlines 2.4 ms, 20 -> 40 ms, 24 -> 631 ms, doubling
 * per pair. My first repair attempt, \\[\s\S]|\n|[^$\n], is still exponential,
 * because \\+newline can also be read as [^$\n] followed by \n - the fault is
 * overlap between atoms, not overlap between single characters. A real saved
 * message (5113 chars, an unclosed $$ and 36 backslashes) took 267 SECONDS
 * in the guard, which is the renderer hanging on every keystroke, since a
 * model emits an unclosed $$ constantly while streaming a display block.
 * A single atom has exactly one way to match each position, so the lazy scan
 * is one pass per start: same message, 0.02 ms. Identical output on the
 * battery in tests/math-guard-dollars.test.js, and it matches how KaTeX's own
 * auto-render scans for $$ - neither is escape-aware inside the body.
 *
 * * DOLLAR SIGNS. Never patch this text with a find/replace whose replacement
 * goes through String.replace(): $&, $', $1, $$ are interpreted there and
 * dollars silently vanish. Use a replacer function or split/join - the same
 * hazard tests/edit-dollar-literal.test.js guards in the edit tool.
 * ------------------------------------------------------------------ */

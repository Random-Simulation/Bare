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
   INLINE   single-dollar: may not open with whitespace or a digit, and may
            not close after whitespace. That guard is what stops ordinary
            currency prose from being read as an equation.
   Inside a span a backslash escape is consumed first, so an escaped
   delimiter can never close the span early. */
const RE_DISPLAY = /\$\$(?:\\.|[^\\]|\n)*?\$\$/;
const RE_BRACKET = /\\\[(?:\\.|[^\\\]])*?\\\]/;
const RE_PAREN = /\\\((?:\\.|[^\\\)])*?\\\)/;
const RE_TEXENV = /\\begin\{(?:align|alignat|equation|gather|eqnarray|CD)\}[\s\S]*?\\end\{(?:align|alignat|equation|gather|eqnarray|CD)\}/;
const RE_INLINE = /\$(?![\s\d])(?:\\.|[^\\$\n])*?(?<![\s.])\$(?!\d)/;
const MATH_RE = new RegExp(
	[RE_DISPLAY.source, RE_BRACKET.source, RE_PAREN.source, RE_TEXENV.source, RE_INLINE.source].join('|'),
	'g'
);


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

/* A dollar that opens a digit is prose, not math: hide it from KaTeX behind
   a sentinel and release it only after auto-render has run. */
const CURRENCY_RE = new RegExp('(?<![A-Za-z0-9' + B + B + '])' + B + '$(?=\\d)', 'g');

export function maskDollars(masked) {
	if (typeof masked !== 'string' || masked.indexOf('$') < 0) return masked;
	return masked.replace(CURRENCY_RE, DOLLAR_SENTINEL);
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
 * SECURITY: restoreMath() escapes rather than inserts raw. Sanitising
 * happens before the restore step, so an unsanitized insertion would reopen
 * the XSS-to-RCE hole sanitizer.js closes: the renderer owns tool:execute.
 *
 * DOLLAR SIGNS. Never patch this text with a find/replace whose replacement
 * goes through String.replace(): $&, $', $1, $$ are interpreted there and
 * dollars silently vanish. Use a replacer function or split/join - the same
 * hazard tests/edit-dollar-literal.test.js guards in the edit tool.
 * ------------------------------------------------------------------ */


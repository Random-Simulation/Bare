// webscan — "grep on the web". Search a page's full (cached) text and return
// only matching lines with context. The efficient way to extract facts
// without dumping whole pages into context.
const weblib = require("./weblib");

const DEFAULT_CONTEXT = 2;   // lines of context each side
const DEFAULT_MAX     = 8;   // max distinct matched anchor lines
const LONG_LINE       = 240; // lines longer than this get a char-window instead
const WINDOW          = 130; // chars each side of the match on a long line

function compile(pattern, useRegex) {
	if (useRegex) {
		try { const re = new RegExp(pattern, "i"); return { test: (s) => re.test(s), find: (s) => s.search(re) }; }
		catch (e) { return { error: `bad regex: ${e.message}` }; }
	}
	const lower = String(pattern).toLowerCase();
	return { test: (s) => s.toLowerCase().includes(lower), find: (s) => s.toLowerCase().indexOf(lower) };
}

// Trim a long line to a char window centred on the first match.
function windowed(line, matcher) {
	if (line.length <= LONG_LINE) return line;
	const idx = Math.max(0, matcher.find(line));
	const start = Math.max(0, idx - WINDOW);
	const end = Math.min(line.length, idx + WINDOW + 40);
	return `${start > 0 ? "…" : ""}${line.slice(start, end).trim()}${end < line.length ? "…" : ""}`;
}

module.exports = {
	name: "webscan",
	schema: {
		type: "function",
		function: {
			name: "webscan",
			description:
				"Search a page's full text for a substring (or regex) and return only the matching lines with context — grep on the web. " +
				"Fetches + caches the page if not already opened. The efficient way to pull specific facts without loading whole pages.",
			parameters: {
				type: "object",
				properties: {
					url:     { type: "string",  description: "URL to search (cached or fetched on demand)" },
					pattern: { type: "string",  description: "Substring to find, or regex when regex=true" },
					regex:   { type: "boolean", description: "Treat pattern as a JS regex (default false = substring)" },
					context: { type: "number",  description: "Lines of context around each match (default 2)" },
					max:     { type: "number",  description: "Max matches to return (default 8)" },
				},
				required: ["url", "pattern"],
			},
		},
	},
	execute: async (args, ctx) => {
		if (ctx.signal && ctx.signal.aborted) return "cancelled";
		const url = (args.url || "").trim();
		const pattern = args.pattern;
		if (!url) return "Error: url is required";
		if (pattern == null || pattern === "") return "Error: pattern is required";

		const useRegex = !!args.regex;
		const context = Number.isFinite(args.context) ? Math.max(0, Math.min(15, args.context)) : DEFAULT_CONTEXT;
		const max = Number.isFinite(args.max) ? Math.max(1, Math.min(30, args.max)) : DEFAULT_MAX;

		const matcher = compile(pattern, useRegex);
		if (matcher.error) return `Error: ${matcher.error}`;

		let doc;
		try {
			doc = await weblib.getDocument(url, ctx);
		} catch (e) {
			if (/abort/.test(e.message)) return "cancelled";
			if (e.message.startsWith("BOT_BLOCKED")) return `[BOT_BLOCKED] ${url}\n${e.message.replace(/^BOT_BLOCKED: /, "")} — no page text to scan. Try websearch for another source, or retry later.`;
			return `[FETCH_FAILED] ${url}\n${e.message}`;
		}

		const lines = (doc.bodyText || "").split(/\r?\n/);
		const anchors = [];
		for (let i = 0; i < lines.length && anchors.length < max; i++) {
			if (matcher.test(lines[i])) anchors.push(i);
		}

		const header =
			`webscan "${pattern}"${useRegex ? " (regex)" : ""} in: ${doc.title || doc.finalUrl || url}\n` +
			`(${doc.wordCount} words, ${lines.length} lines) — ${anchors.length} match(es)\n`;

		if (anchors.length === 0) {
			return `${header}\nNo match. Try a broader term, regex=true, or webfetch "${doc.url}" for its preview/links.`;
		}

		// Merge overlapping context windows into contiguous runs.
		const include = new Set();
		for (const a of anchors) {
			for (let j = Math.max(0, a - context); j <= Math.min(lines.length - 1, a + context); j++) include.add(j);
		}
		const sorted = [...include].sort((x, y) => x - y);

		const blocks = [];
		let prev = -2;
		for (const li of sorted) {
			if (li !== prev + 1) blocks.push("---");
			const isAnchor = anchors.includes(li);
			blocks.push(`${isAnchor ? ">" : " "} ${li}: ${windowed(lines[li], matcher)}`);
			prev = li;
		}

		return header + blocks.join("\n");
	},
};

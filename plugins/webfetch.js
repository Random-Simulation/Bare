// webfetch — "open a file": shows header + outline, not the whole body.
// Caches the full text; read it with webscan, follow links by webfetch again.
const weblib = require("./weblib");

const PREVIEW_CHARS = 1200;
const MAX_LINKS_SHOWN = 20;

function preview(text, n) {
	const t = (text || "").replace(/\s+/g, " ").trim();
	return t.length <= n ? t : t.slice(0, n) + " …";
}

module.exports = {
	name: "webfetch",
	schema: {
		type: "function",
		function: {
			name: "webfetch",
			description:
				"Open a URL and return its title, description, a short preview, and the links on it — like opening a file to see its header + outline, not the whole body. " +
				"The full text is cached, not returned. Get specific passages with webscan(url, pattern); go deeper by webfetching a link listed here.",
			parameters: {
				type: "object",
				properties: {
					url: { type: "string", description: "Absolute http(s) URL to open" },
				},
				required: ["url"],
			},
		},
	},
	execute: async (args, ctx) => {
		if (ctx.signal && ctx.signal.aborted) return "cancelled";
		const url = (args.url || "").trim();
		if (!url) return "Error: url is required";
		if (!weblib.isSafeUrl(url)) return `Error: refused — must be a public http/https URL: ${url}`;

		let doc;
		try {
			doc = await weblib.getDocument(url, ctx);
		} catch (e) {
			if (/abort/.test(e.message)) return "cancelled";
			if (e.message.startsWith("BOT_BLOCKED")) return `[BOT_BLOCKED] ${url}\n${e.message.replace(/^BOT_BLOCKED: /, "")}. The URL may be a real page, but an anti-bot wall stood in — this tool got no content. Try websearch for another source, retry later, or webfetch a cached/mirror copy.`;
			return `[FETCH_FAILED] ${url}\n${e.message}\nPage may be blocked/JS-heavy; use websearch to find another source.`;
		}

		const links = doc.links || [];
		const linkLines = links.slice(0, MAX_LINKS_SHOWN).map(
			(l, i) => `  ${i + 1}. ${l.text || "(link)"}\n     ${l.href}`
		);

		const parts = [];
		parts.push(`# ${doc.title || "(no title)"}`);
		parts.push(`URL: ${doc.finalUrl || doc.url}${doc.fromCache ? "  (cached)" : ""}`);
		if (doc.description) parts.push(`Description: ${doc.description}`);
		parts.push(`Words: ${doc.wordCount} | Links: ${links.length}${links.length > MAX_LINKS_SHOWN ? ` (showing ${MAX_LINKS_SHOWN})` : ""}`);
		parts.push(`\nPREVIEW:\n${preview(doc.bodyText, PREVIEW_CHARS)}`);

		if (linkLines.length) {
			parts.push(`\nLINKS:\n${linkLines.join("\n")}`);
		}

		parts.push(`\n-> Full text cached. webscan(url="${doc.url}", pattern="…") to find passages; webfetch a LINK above to go deeper.`);
		return parts.join("\n");
	},
};

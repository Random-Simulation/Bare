// websearch — the "find/ls" of the web. Locate candidate pages, then
// webfetch the best few. Keep it to one topic per call; batch several calls
// for different angles.
const weblib = require("./weblib");

const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });

module.exports = {
	name: "websearch",
	schema: {
		type: "function",
		function: {
			name: "websearch",
			description:
				`Find candidate web pages for a query. Returns a ranked list of {title, url, snippet} — the web equivalent of searching filenames. ` +
				`Pick the best 1-3 and webfetch them. One topic per call; batch several websearch calls for different angles. Today: ${today}.`,
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query" },
				},
				required: ["query"],
			},
		},
	},
	execute: async (args, ctx) => {
		if (ctx.signal && ctx.signal.aborted) return "cancelled";
		const query = (args.query || "").trim();
		if (!query) return "Error: query is required";

		let results;
		try {
			results = await weblib.search(query, ctx);
		} catch (e) {
			if (/abort/.test(e.message)) return "cancelled";
			return `[SEARCH_FAILED] query="${query}"\n${e.message}\nTry rephrasing, or webfetch a known URL directly.`;
		}

		if (!results || results.length === 0) {
			return `[NO_RESULTS] query="${query}"\nTry a different query, or webfetch a known URL.`;
		}

		const lines = results.map((r, i) =>
			`[${i + 1}] ${r.title || "(untitled)"}\n    ${r.url}\n    ${r.snippet || ""}`
		);
		return `Results for "${query}":\n\n${lines.join("\n\n")}`;
	},
};

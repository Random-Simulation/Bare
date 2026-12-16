const fs = require('fs');
const path = require('path');

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif"]);
const IMAGE_MIME_MAP = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".tiff": "image/tiff",
	".tif": "image/tiff",
};
// Read the whole file by default: most real source/HTML files (up to the
// ~125k-token / ~500k-char budget enforced downstream) fit in one call. The
// char cap in truncateToolOutput + this line cap are the only guardrails, and
// both emit an honest footer telling the agent how to page with offset/limit.
const DEFAULT_READ_LIMIT = 20_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format bytes to a human-readable string (e.g. "1.2 KB") */
function fmtSize(bytes) {
	if (bytes < 1024) return bytes + ' B';
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
	return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** List directory contents and return a compact text summary */
function listDirectory(dirPath, originalPath) {
	const entries = fs.readdirSync(dirPath, { withFileTypes: true });

	// Sort: directories first, then files, both alphabetically (case-insensitive)
	entries.sort((a, b) => {
		if (a.isDirectory() !== b.isDirectory()) {
			return a.isDirectory() ? -1 : 1;
		}
		return a.name.localeCompare(b.name, undefined, { sensitivity: 'accent' });
	});

	const lines = [`Directory: ${originalPath}`];
	lines.push('─'.repeat(Math.max(originalPath.length + 12, 24)));

	for (const entry of entries) {
		const name = entry.name;
		if (entry.isDirectory()) {
			lines.push(`  ${name}/`);
		} else {
			try {
				const stat = fs.statSync(path.join(dirPath, name));
				lines.push(`  ${name}  ${fmtSize(stat.size)}`);
			} catch {
				lines.push(`  ${name}  (unreadable)`);
			}
		}
	}

	lines.push(`(${entries.length} item${entries.length !== 1 ? 's' : ''})`);
	return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

module.exports = {
	name: "read",
	schema: {
		type: "function",
		function: {
			name: "read",
			description: "Read a file, image or list directory contents. Paths are relative to the working directory. Use '.' to list the current directory. Optional offset/limit for text files.",
			parameters: {
				type: "object",
				properties: {
					path:   { type: "string", description: "File or dir path (relative). '.' = current dir." },
					offset: { type: "number", description: "Start line (1-indexed, text files only)" },
					limit:  { type: "number", description: "Max lines to read (text files only)" },
				},
				required: ["path"],
			},
		},
	},
	execute: async (args, ctx) => {
		const fullPath = path.resolve(ctx.workDir, args.path);
		const ext = path.extname(fullPath).toLowerCase();

		// Path restriction handled by safety.js based on restrictToWorkDir setting.
		// Reads are unrestricted by default.

		// Stat once up front — determines if file, directory, or missing
		let stat;
		try {
			stat = fs.statSync(fullPath);
		} catch (err) {
			if (err.code === 'ENOENT') {
				throw new Error(`not found: '${args.path}'`);
			}
			throw err;
		}

		// --- Directory: list contents ---
		if (stat.isDirectory()) {
			return listDirectory(fullPath, args.path);
		}

		// --- Image file: return base64 reference ---
		if (IMAGE_EXTENSIONS.has(ext)) {
			const mimeType = IMAGE_MIME_MAP[ext];
			if (!mimeType) throw new Error(`unsupported image format: '${args.path}'`);

			const binary = fs.readFileSync(fullPath);
			const base64 = binary.toString('base64');
			const fname = path.basename(args.path);
			// Sanity cap only: image markers are exempt from truncateToolOutput's
			// char budget (a mid-base64 cut produces an invalid data URL), so
			// refuse pathological files here instead — an honest error the agent
			// can act on, rather than a payload the server may reject.
			// 8M base64 chars ≈ 6 MB raw file.
			const MAX_IMAGE_B64 = 8_000_000;
			if (base64.length > MAX_IMAGE_B64) {
				throw new Error(
					`image too large (${fmtSize(stat.size)}) — downscale it first (e.g. with pngquant or sharp) or read a resized copy.`
				);
			}
			return `__IMAGE__|${fname}|${mimeType}|${base64}`;
		}

		// --- Text file: return content (with optional offset/limit) ---
		let content;
		try {
			content = fs.readFileSync(fullPath, 'utf-8');
		} catch (err) {
			throw new Error(`cannot read file '${args.path}': ${err.message}`);
		}

		content = content.replace(/\r\n/g, '\n');
		const lines = content.split('\n');
		const offset = args.offset ? parseInt(args.offset) - 1 : 0;
		const limit = args.limit ? parseInt(args.limit) : DEFAULT_READ_LIMIT;

		if (offset >= lines.length) {
			return `... [offset ${offset + 1} is past end of file. File has ${lines.length} lines.]`;
		}

		const end = Math.min(offset + limit, lines.length);
		let out = lines.slice(offset, end).join('\n');

		if (end < lines.length) {
			out += `\n\n... [${lines.length - end} more line(s) not shown — ${lines.length} total, showing ${offset + 1}-${end}. Continue with offset=${end + 1} or raise limit.]`;
		}
		return out;
	},
};

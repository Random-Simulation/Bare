/* ------------------------------------------------------------------
 * screen — look at the screen: a window, the whole desktop, a region,
 * or a short clip.
 *
 * Runs in the MAIN process, not the executor: it needs Electron's
 * desktopCapturer, and a plugin that requires electron fails to load in
 * the executor by design (same as weblib) and falls through to the
 * in-process path in main.js.
 *
 * Window targeting is the default for a reason. The model's image budget
 * is 16,384 merged tokens / 16.7 megapixels, so a 4K desktop never blows
 * context — it just spends the whole budget on empty wallpaper. Cropping
 * to a quarter-screen window buys roughly 4x the legible detail for the
 * same tokens. Target the window, not the screen.
 *
 * Retention
 * ---------
 * The bytes travel inline as a data: URL, so the conversation is
 * self-contained and reloading a session never depends on these files.
 * They are side-copies for the user and for other tools, so they are
 * swept after RETENTION_DAYS.
 * ------------------------------------------------------------------ */

const { desktopCapturer, nativeImage, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CAP_DIR = path.join(os.tmpdir(), 'bare-captures');
const RETENTION_DAYS = 30;
const MAX_W = 1920;
const MAX_B64 = 6_000_000;      // stills
const MAX_CLIP_B64 = 24_000_000;
const SWEEP_MARK = path.join(CAP_DIR, '.last-sweep');

/* ------------------------------------------------------------------ */
/* Retention sweep — at most once a day, never outside CAP_DIR         */
/* ------------------------------------------------------------------ */

function sweep() {
	try { fs.mkdirSync(CAP_DIR, { recursive: true }); } catch { return; }
	try {
		const last = fs.existsSync(SWEEP_MARK) ? fs.statSync(SWEEP_MARK).mtimeMs : 0;
		if (Date.now() - last < 24 * 3600 * 1000) return;
		fs.writeFileSync(SWEEP_MARK, String(Date.now()));
	} catch { /* marker is best-effort */ }

	const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600 * 1000;
	let removed = 0;
	try {
		for (const f of fs.readdirSync(CAP_DIR)) {
			if (f === '.last-sweep') continue;
			const p = path.join(CAP_DIR, f);
			try {
				if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed++; }
			} catch { /* raced away */ }
		}
	} catch { /* dir gone */ }
	if (removed) console.log(`[screen] swept ${removed} capture(s) older than ${RETENTION_DAYS} days`);
}
sweep();

function saveToDisk(buf, name) {
	try {
		fs.mkdirSync(CAP_DIR, { recursive: true });
		const p = path.join(CAP_DIR, name);
		fs.writeFileSync(p, buf);
		return p;
	} catch { return null; }
}

/* ------------------------------------------------------------------ */
/* Recording                                                           */
/* ------------------------------------------------------------------ */

/**
 * Record the desktop source for `seconds` and return base64 webm.
 *
 * A hidden window on a file:// URL: Chromium treats file:// as a secure
 * context, which getUserMedia requires. about:blank and data: are not.
 */
async function record(sourceId, seconds) {
	const html = path.join(os.tmpdir(), `bare-rec-${Date.now()}.html`);
	fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><title>bare</title><body>');

	const win = new BrowserWindow({
		show: false,
		webPreferences: { contextIsolation: true, sandbox: false, nodeIntegration: false },
	});

	try {
		await win.loadFile(html);
		const b64 = await win.webContents.executeJavaScript(`(async () => {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: ${JSON.stringify(sourceId)} } },
			});
			const rec = new MediaRecorder(stream, { mimeType: 'video/webm' });
			const chunks = [];
			rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
			const stopped = new Promise((r) => { rec.onstop = r; });
			rec.start();
			setTimeout(() => { stream.getTracks().forEach((t) => t.stop()); rec.stop(); }, ${Math.round(seconds * 1000)});
			await stopped;
			const buf = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
			let s = '';
			for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
			return btoa(s);
		})()`, true);
		return b64;
	} finally {
		try { win.destroy(); } catch { /* already gone */ }
		try { fs.unlinkSync(html); } catch { /* ignore */ }
	}
}

/* ------------------------------------------------------------------ */

module.exports = {
	name: 'screen',
	schema: {
		type: 'function',
		function: {
			name: 'screen',
			description:
				'Look at the screen. target: "window" (default — give a title substring), "screen" (whole desktop), ' +
				'"region" (x,y,w,h) or "list" (enumerate windows). Set clip:true to record instead: duration in seconds, ' +
				'and fps to choose frame rate — higher fps costs resolution because the whole clip shares one token budget, ' +
				'so use 4 for clips under ~10s and 2 for longer. Capture only when you need to see something.',
			parameters: {
				type: 'object',
				properties: {
					target: { type: 'string', enum: ['window', 'screen', 'region', 'list'] },
					window: { type: 'string', description: 'Substring of the window title' },
					region: { type: 'string', description: 'x,y,w,h in full-desktop pixels (target:region). Easy to misjudge on multi-monitor/DPI setups — prefer target:window when you just want to see a control.' },
					maxWidth: { type: 'number', description: 'Downscale to this width (default 1280)' },
					clip: { type: 'boolean', description: 'Record a clip instead of a still' },
					duration: { type: 'number', description: 'Clip length in seconds (default 4)' },
					fps: { type: 'number', description: 'Frames per second the model should sample (default 2, max 8)' },
					save: { type: 'string', description: 'Also write the file to this path' },
				},
				required: [],
			},
		},
	},

	execute: async (args, ctx) => {
		const sources = await desktopCapturer.getSources({
			types: ['screen', 'window'],
			thumbnailSize: { width: 3840, height: 2160 },
		});

		if (args.target === 'list') {
			const rows = sources.map((s) =>
				`${s.display_id ? 'display' : 'window '} | ${s.name || '(untitled)'}`);
			return rows.length ? rows.join('\n') : '[screen] no sources';
		}

		/* --- pick the source ---------------------------------------- */
		let src = null;
		if (args.target === 'window' || (!args.target && args.window)) {
			// Browsers put zero-width spaces in their window titles — Edge's is
			// "Microsoft\u200BEdge" — so a plain substring match on "Microsoft Edge"
			// silently misses. Strip the invisible range from both sides.
			const strip = (s) => String(s).replace(/[\u200b-\u200f\ufeff]/g, '').toLowerCase();
			const q = strip(args.window || '');
			src = sources.find((s) => !s.display_id && strip(s.name).includes(q));
			// No fallback to the first window: a near-miss query used to capture an
			// unrelated window and label it as the one you asked for, so the error
			// below never fired and the wrong screenshot looked like the right one.
			if (!src) return `[screen] no window matching '${args.window}' — use target:'list'`;
		} else {
			src = sources.find((s) => s.display_id) || sources[0];
		}
		if (!src) return '[screen] no capture sources available';

		/* --- clip ---------------------------------------------------- */
		if (args.clip) {
			// Capped at 10s like every other tool — a longer clip is a different
			// request, not a longer one.
			const seconds = Math.min(Math.max(Number(args.duration) || 4, 1), 10);
			// Short clips are nearly free: fewer frames means the fixed token
			// budget spreads over more pixels each, so raise the rate there.
			const fps = Math.min(Math.max(Number(args.fps) || (seconds <= 10 ? 4 : 2), 1), 8);
			const maxFrames = Math.min(Math.max(Math.round(seconds * fps), 4), 768);

			const b64 = await record(src.id, seconds);
			if (!b64) return '[screen] recorder returned nothing';
			if (b64.length > MAX_CLIP_B64) {
				return `[screen] clip too large (${Math.round(b64.length / 1024)} KB) — shorten duration`;
			}

			const name = `clip-${Date.now()}.webm`;
			const saved = args.save ? saveToDisk(Buffer.from(b64, 'base64'), path.basename(args.save))
				: saveToDisk(Buffer.from(b64, 'base64'), name);

			return `__VIDEO__|${saved ? path.basename(saved) : name}|video/webm|${b64}` +
				`\nsampled at ${fps} fps, max_frames ${maxFrames}${saved ? '\nfile: ' + saved : ''}`;
		}

		/* --- still --------------------------------------------------- */
		let img = src.thumbnail;
		if (args.target === 'region' && args.region) {
			const [x, y, w, h] = String(args.region).split(',').map(Number);
			if ([x, y, w, h].some((n) => !Number.isFinite(n))) return '[screen] region wants x,y,w,h';
			img = img.crop({ x, y, width: w, height: h });
		}

		const maxW = Math.min(Number(args.maxWidth) || 1280, MAX_W);
		if (img.getSize().width > maxW) img = img.resize({ width: maxW, quality: 'good' });

		const jpeg = img.toJPEG(72);
		const b64 = jpeg.toString('base64');
		if (b64.length > MAX_B64) return '[screen] capture too large — lower maxWidth';

		const label = args.target === 'window' ? (src.name || 'window') : 'screen';
		const saved = args.save ? saveToDisk(jpeg, path.basename(args.save)) : null;

		return `__IMAGE__|${label}.jpg|image/jpeg|${b64}` + (saved ? `\nfile: ${saved}` : '');
	},
};
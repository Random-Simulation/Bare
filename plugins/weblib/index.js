// ============================================================================
// weblib — shared engine for the web search/fetch/scan tools.
// Not a tool itself (no name/schema/execute): the plugin loader ignores this
// subfolder (readdirSync is non-recursive and filters *.js at the top level).
//
// Responsibilities:
//   * a small POOL of reused, hidden (offscreen) BrowserWindows, kept warm
//     across calls and torn down on idle or app quit (self-registered),
//   * render + text extraction (title, meta, body innerText, links),
//   * DuckDuckGo HTML search,
//   * on-disk page cache under userDataDir/webcache.
//
// Windows-only assumption (no Xvfb guard needed). Windows here mean OS.
// ============================================================================

const { BrowserWindow, app } = require("electron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ----------------------------------------------------------------------------
// Tuning
// ----------------------------------------------------------------------------
const MAX_WINDOWS    = 2;       // concurrent reused renderers
const IDLE_MS        = 60_000;  // destroy the pool after this long idle
// Every web call is capped at 10s: no tool in Bare blocks a turn for longer.
const PAGE_TIMEOUT   = 10_000;  // hard cap per navigation
const SEARCH_TIMEOUT = 10_000;
const SETTLE_MS      = 900;     // post-load wait for JS-rendered content
const SEARCH_SETTLE  = 400;
const ACQUIRE_TIMEOUT= 10_000;  // how long to wait for a free window
const CACHE_TTL_MS   = 30 * 60_000; // reuse cached page text this long
const MAX_BODY_CHARS = 300_000; // cap extracted text per page (memory bound)

const UA = (() => {
	const base = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
	return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${base}`;
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------------------
// Window pool
// ----------------------------------------------------------------------------
// The pool lives on a globalThis anchor, NOT in module scope. The plugin
// loader clears the require cache for everything under the plugins dir on
// every reload (and re-reloads on each file change), so this file re-executes
// repeatedly. Module-scope state would give each reload its own pool —
// orphaning the previous reload's hidden windows — and would stack another
// will-quit listener each time until Node's MaxListeners warning fired.
const S = globalThis.__bareWeblib || (globalThis.__bareWeblib = {
	pool: [],             // [{ win, busy }]
	idleTimer: null,
	quit: null,           // the will-quit handler we registered
});

function makeWindow() {
	return new BrowserWindow({
		show: false,
		width: 1280,
		height: 900,
		webPreferences: { offscreen: true, contextIsolation: true, sandbox: true },
	});
}

function touchIdle() {
	if (S.idleTimer) clearTimeout(S.idleTimer);
	S.idleTimer = setTimeout(destroyAll, IDLE_MS);
	if (S.idleTimer.unref) S.idleTimer.unref();
}

function destroyAll() {
	if (S.idleTimer) { clearTimeout(S.idleTimer); S.idleTimer = null; }
	for (const slot of S.pool) {
		try { if (!slot.win.isDestroyed()) slot.win.destroy(); } catch { /* gone */ }
	}
	S.pool = [];
}

// Acquire a non-busy window, growing the pool up to MAX_WINDOWS. Waits for a
// free slot if the pool is saturated. Honours abort signals while waiting.
async function acquire(signal) {
	const deadline = Date.now() + ACQUIRE_TIMEOUT;
	while (true) {
		for (const slot of S.pool) {
			if (!slot.win.isDestroyed() && !slot.busy) { slot.busy = true; touchIdle(); return slot.win; }
		}
		if (S.pool.length < MAX_WINDOWS) {
			const slot = { win: makeWindow(), busy: true };
			S.pool.push(slot);
			touchIdle();
			return slot.win;
		}
		if (signal && signal.aborted) throw new Error("aborted");
		if (Date.now() > deadline) throw new Error("timed out waiting for a browser window");
		await sleep(200);
	}
}

function release(win) {
	for (const slot of S.pool) if (slot.win === win) slot.busy = false;
	touchIdle();
}

// Tear the pool down when the app quits so no zombie Chromium lingers.
// Idempotent across reloads: drop the handler a previous copy of this module
// registered before adding the current one, so repeated reloads neither stack
// listeners nor leak the EventEmitter.
if (S.quit) app.removeListener("will-quit", S.quit);
S.quit = destroyAll;
app.on("will-quit", destroyAll);

// ----------------------------------------------------------------------------
// URL safety — public http(s) only
// ----------------------------------------------------------------------------
function isSafeUrl(url) {
	try {
		const u = new URL(url);
		if (u.protocol !== "http:" && u.protocol !== "https:") return false;
		const h = u.hostname.toLowerCase();
		if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
		if (h.startsWith("127.") || h === "0.0.0.0" || h === "::1") return false;
		// block obvious private ranges
		if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
		return true;
	} catch { return false; }
}

// ----------------------------------------------------------------------------
// Navigation with hard timeout
// ----------------------------------------------------------------------------
function loadPage(win, url, timeoutMs) {
	return new Promise((resolve, reject) => {
		const wc = win.webContents;
		let done = false;
		const cleanup = () => {
			clearTimeout(to);
			wc.removeListener("did-finish-load", onOk);
			wc.removeListener("did-fail-load", onFail);
			wc.removeListener("render-process-gone", onGone);
		};
		const onOk   = () => { if (done) return; done = true; cleanup(); resolve(); };
		const onFail = (_e, code, desc) => {
			if (done) return; done = true; cleanup();
			// errorCode -3 (ABORTED) from redirects is normal if we still finish; treat others as fail
			reject(new Error(`load failed (${code}: ${desc})`));
		};
		const onGone = () => { if (done) return; done = true; cleanup(); reject(new Error("renderer crashed")); };
		const to = setTimeout(() => {
			if (done) return; done = true; cleanup();
			try { wc.stop(); } catch { /* ignore */ }
			reject(new Error("navigation timed out"));
		}, timeoutMs);
		wc.once && 0; // (noop to keep shape)
		wc.on("did-finish-load", onOk);
		wc.on("did-fail-load", onFail);
		wc.on("render-process-gone", onGone);
		wc.loadURL(url, { userAgent: UA }).catch((e) => { if (!done) { done = true; cleanup(); reject(e); } });
	});
}

// ----------------------------------------------------------------------------
// Text extraction (runs in the page's main world)
// ----------------------------------------------------------------------------
const EXTRACT_JS = `(() => {
	try {
		for (const sel of ['script','style','noscript','svg','iframe','canvas','template','form','nav','header','footer','aside'])
			document.querySelectorAll(sel).forEach(n => { try { if (n.isConnected) n.remove(); } catch { /* already detached */ } });

		const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();

		const title = clean(
			document.querySelector('meta[property="og:title"]')?.content
			|| document.querySelector('title')?.innerText
			|| document.title || '');
		const description = clean(
			document.querySelector('meta[name="description"]')?.content
			|| document.querySelector('meta[property="og:description"]')?.content
			|| '');

		let bodyText = (document.body?.innerText || '');
		if (bodyText.length > ${MAX_BODY_CHARS}) bodyText = bodyText.slice(0, ${MAX_BODY_CHARS});

		const seen = new Set();
		const links = [];
		for (const a of document.querySelectorAll('a[href]')) {
			const href = a.href;
			if (!href || !/^https?:/i.test(href)) continue;
			const text = clean(a.innerText).slice(0, 80);
			const key = href.split('#')[0];
			if (seen.has(key)) continue;
			seen.add(key);
			if (links.length < 150) links.push({ text, href: key });
		}

		return { ok: true, url: location.href, title, description, bodyText, links };
	} catch (e) {
		return { ok: false, error: String(e) };
	}
})()`;

// ----------------------------------------------------------------------------
// Bot-challenge detection — Cloudflare-style interstitials masquerade as
// code; returning their text wastes the whole tool call.
// ----------------------------------------------------------------------------
function detectChallenge(r) {
	const title = (r.title || "").trim();
	if (/^just a moment[.…]*$|^attention required\b/i.test(title)) return "Cloudflare";
	if (/^checking (your )?browser\b/i.test(title)) return "Cloudflare";
	// interstitial copy — only on short pages (real pages that merely mention
	// Cloudflare are longer than this)
	const words = ((r.bodyText || "").match(/\S+/g) || []).length;
	if (words <= 120 &&
		/verify you are human|performing security verification|checking your browser before|this website uses a security service|verifying that you are not a robot/i.test(r.bodyText || ""))
		return "Cloudflare";
	return null;
}

// ----------------------------------------------------------------------------
// On-disk cache  (userDataDir/webcache)
// ----------------------------------------------------------------------------
function cacheDir(userDataDir) {
	const d = path.join(userDataDir, "webcache");
	try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
	return d;
}
function cacheFile(userDataDir, url) {
	const key = crypto.createHash("sha256").update(url).digest("hex").slice(0, 32);
	return path.join(cacheDir(userDataDir), key + ".json");
}
function cacheRead(userDataDir, url) {
	try {
		const f = cacheFile(userDataDir, url);
		if (!fs.existsSync(f)) return null;
		const doc = JSON.parse(fs.readFileSync(f, "utf8"));
		if (Date.now() - (doc.fetchedAt || 0) > CACHE_TTL_MS) return null; // stale
		return doc;
	} catch { return null; }
}
function cacheWrite(userDataDir, doc) {
	try { fs.writeFileSync(cacheFile(userDataDir, doc.url), JSON.stringify(doc)); } catch { /* ignore */ }
}

// ----------------------------------------------------------------------------
// Fetch + extract a document (cache-aware). Returns a doc object.
// ----------------------------------------------------------------------------
async function getDocument(url, ctx, opts = {}) {
	if (!isSafeUrl(url)) throw new Error(`unsafe or disallowed url: ${url}`);
	const signal = ctx && ctx.signal;

	if (!opts.force) {
		const hit = cacheRead(ctx.userDataDir, url);
		if (hit) { hit.fromCache = true; return hit; }
	}

	const win = await acquire(signal);
	try {
		if (signal && signal.aborted) throw new Error("aborted before load");
		await loadPage(win, url, PAGE_TIMEOUT);
		await sleep(SETTLE_MS);
		if (signal && signal.aborted) { try { win.webContents.stop(); } catch {} throw new Error("aborted"); }
		let r = await win.webContents.executeJavaScript(EXTRACT_JS, true);
		if (!r || !r.ok) throw new Error((r && r.error) || "extraction failed");
		// Cloudflare "checking your browser" interstitials often auto-resolve
		// once their JS check completes — wait once, then re-extract.
		if (detectChallenge(r)) {
			await sleep(5000);
			const again = await win.webContents.executeJavaScript(EXTRACT_JS, true);
			if (again && again.ok) r = again;
		}
		if (detectChallenge(r)) {
			throw new Error(`BOT_BLOCKED: ${detectChallenge(r)} served a challenge page instead of content`);
		}
		const doc = {
			url,
			finalUrl: r.url,
			title: r.title,
			description: r.description,
			bodyText: r.bodyText,
			links: r.links,
			wordCount: (r.bodyText || "").split(/\s+/).filter(Boolean).length,
			fetchedAt: Date.now(),
		};
		cacheWrite(ctx.userDataDir, doc);
		doc.fromCache = false;
		return doc;
	} finally {
		release(win);
	}
}

// ----------------------------------------------------------------------------
// DuckDuckGo HTML search
// ----------------------------------------------------------------------------
function ddgSafe(u) {
	// html.duckduckgo.com sometimes returns redirect-wrapped links: //y.js?uddg=<enc>
	try {
		const x = new URL(u, "https://duckduckgo.com");
		if (x.hostname.endsWith("duckduckgo.com") && x.searchParams.get("uddg")) {
			const real = x.searchParams.get("uddg");
			if (isSafeUrl(real)) return real;
		}
	} catch { /* fall through */ }
	return u;
}

const SEARCH_JS = `(() => {
	const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
	const out = [];
	for (const node of document.querySelectorAll('.result')) {
		const cls = node.className || '';
		if (/result--ad|(^|\\s)ad(\\s|$)/.test(cls)) continue;
		const a = node.querySelector('.result__a');
		const s = node.querySelector('.result__snippet');
		if (a && a.href) out.push({ title: clean(a.innerText), url: a.href, snippet: clean(s ? s.innerText : '') });
	}
	return out;
})()`;

async function search(query, ctx) {
	const win = await acquire(ctx && ctx.signal);
	try {
		const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
		await loadPage(win, url, SEARCH_TIMEOUT);
		await sleep(SEARCH_SETTLE);
		const raw = await win.webContents.executeJavaScript(SEARCH_JS, true);
		const seen = new Set();
		const results = [];
		for (const r of (raw || [])) {
			const real = ddgSafe(r.url);
			if (!isSafeUrl(real)) continue;
			if (/duckduckgo\.com\/y\.js\?/.test(real)) continue; // sponsored link
			if (new URL(real).hostname.endsWith('duckduckgo.com')) continue; // leftover wrapper
			const key = real.split("#")[0];
			if (seen.has(key)) continue;
			seen.add(key);
			results.push({ ...r, url: key });
			if (results.length >= 10) break;
		}
		return results;
	} finally {
		release(win);
	}
}

module.exports = { getDocument, search, isSafeUrl, destroyAll };

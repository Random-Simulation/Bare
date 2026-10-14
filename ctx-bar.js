/* ------------------------------------------------------------------ */
/* Context bar — tracks KV cache usage via /slots polling             */
/* ------------------------------------------------------------------ */

const promptWrapper = document.getElementById("prompt-wrapper");
let _ctxToast = null;

// Flag to force 0% display after new session until first prompt is sent.
// llamacpp doesn't clear its context until new tokens are processed,
// so we override the poll data during this gap.
window.__ctxSessionReset = false;

/** Force the context bar to show 0% until resumed. */
window.resetContextBar = () => {
	window.__ctxSessionReset = true;
	window.__ctxLastUsed = 0;
	clearWarning();
};
/** Resume normal polling display. */
window.resumeContextBar = () => { window.__ctxSessionReset = false; };

/** Check whether context tracking is available (not supported by Ollama). */
function isCtxAvailable() {
	return !['ollama', 'vllm'].includes(window.__settings?.serverType);
}

function clearWarning() {
	if (_ctxToast) { _ctxToast.remove(); _ctxToast = null; }
}

// Cached token usage for Strata's idle state (KV persists between requests).
window.__ctxLastUsed = 0;

// Set the flag immediately so the first poll shows 0%.
window.resetContextBar();

// Optional slot pinning: when the user set a slot id (Settings → Slot),
// track only that slot's usage so another app's slot never triggers our
// bar or auto-truncation. Keep in sync with getSlotId() in utils.js.
function getPinnedSlotId() {
	const raw = window.__settings ? window.__settings.slotId : null;
	if (raw === null || raw === undefined || raw === '') return null;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

// Build the server URL from window.__settings, mirroring getApiUrl() in
// utils.js. The context bar previously used electron.getApiUrl() (from
// preload.cjs), which is hardcoded to http://127.0.0.1:8080 and never
// reflects the user's Settings host/port — so a custom port (e.g. 8090)
// silently broke polling. Reading settings per-poll keeps the bar in sync
// with chat requests and live setting changes.
function ctxApiUrl() {
	const host = (window.__settings && window.__settings.serverHost) || '127.0.0.1';
	const port = (window.__settings && window.__settings.serverPort) || '8080';
	return `http://${host}:${port}`;
}

async function pollContext() {
	if (!isCtxAvailable()) return;
	try {
		const res = await fetch(ctxApiUrl() + "/slots", { cache: "no-store" });
		if (!res.ok) return;
		const allSlots = await res.json();

		const pinned = getPinnedSlotId();
		let slots = pinned !== null
			? allSlots.filter((s) => s.id === pinned)
			: allSlots;
		// If a pinned slot is set but not present on this server (stale
		// slotId in the config, or the server was reconfigured to fewer
		// slots), fall back to aggregating all slots instead of silently
		// dropping the update — otherwise the bar would never shade.
		if (slots.length === 0) slots = allSlots;
		if (slots.length === 0) return;

		// Detect Strata-style /slots: has n_ctx but no per-slot token fields.
		// llamacpp always includes n_prompt_tokens/n_predicted (even at 0);
		// Strata omits these fields entirely.
		const hasTokenData = allSlots.some(s =>
			'n_prompt_tokens' in s || 'n_predicted' in s ||
			'n_decoded' in s || 'next_token' in s);

		let used = 0;
		let max = 0;

		if (hasTokenData) {
			// Standard llamacpp path: token counts are in the slot objects.
			for (const slot of slots) {
				const decodedTokens = slot.next_token?.[0]?.n_decoded ?? slot.n_decoded ?? slot.n_predicted ?? 0;
				used += (slot.n_prompt_tokens || 0) + decodedTokens;
				max = Math.max(max, slot.n_ctx || 0);
			}
		} else {
			// Strata path: max context from /slots, token usage from /status.
			for (const slot of slots) {
				max = Math.max(max, slot.n_ctx || 0);
			}
			if (max === 0) return;
			const statusRes = await fetch(ctxApiUrl() + "/status", { cache: "no-store" });
			if (statusRes.ok) {
				const st = await statusRes.json();
				if (st.busy) {
					used = (st.prompt_tokens || 0) + (st.generated || 0);
					window.__ctxLastUsed = used;
				} else {
					// Idle: Strata's KV cache persists between requests for
					// conversation reuse — use the last known value.
					used = window.__ctxLastUsed || 0;
				}
			}
		}
		if (max === 0) return;

		// Per-instance token cap: when bare.json sets contextTokenLimit, remap
		// usage so the bar — and the 85% warning + 85% auto-truncation that
		// key off __currentCtxPct — operate relative to the cap instead of the
		// server's full n_ctx. Absent → default behavior unchanged.
		const rawPct = (used / max) * 100;
		const cap = Number(window.__settings?.contextTokenLimit);
		const pct = (Number.isFinite(cap) && cap > 0)
			? Math.min((used / cap) * 100, 100)
			: Math.min(rawPct, 100);

		const displayPct = window.__ctxSessionReset ? 0 : pct;
		window.__currentCtxPct = displayPct;

		const fill = getComputedStyle(document.documentElement).getPropertyValue('--ctx-fill').trim();
		const empty = getComputedStyle(document.documentElement).getPropertyValue('--ctx-empty').trim();
		promptWrapper.style.background = `linear-gradient(to right, ${fill} ${displayPct}%, ${empty} ${displayPct}%)`;

		// Show auto-truncation notice when context is getting full
		if (displayPct > window.BARE.AUTO_TRUNCATE_THRESHOLD) {
			clearWarning();
			_ctxToast = addToast('Context will be auto-truncated after this message...', 'shimmer', 10000);
		} else {
			clearWarning();
		}

	} catch (err) {
		// Silently ignore server disconnects
	}
}

pollContext();
const ctxPollInterval = setInterval(pollContext, 1000);
window.clearCtxPoll = () => clearInterval(ctxPollInterval);

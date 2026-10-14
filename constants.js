/* ------------------------------------------------------------------ */
/* App-wide constants — single source of truth                        */
/* Loaded as a classic script first in index.html so it is available  */
/* to both classic scripts and ES modules.                            */
/* ------------------------------------------------------------------ */
window.BARE = {
	// % context usage at which the warning toast shows and history is
	// auto-truncated (llama.cpp only). Read by ctx-bar.js,
	// agentic-loop.js, and context-truncation.js.
	AUTO_TRUNCATE_THRESHOLD: 90.0,

	// Zone sizes (fraction of total messages at the initial split).
	// Head is fixed forever once set; the tail re-anchors on every
	// subsequent pass (see context-truncation.js).
	TRUNC_HEAD_PCT: 0.1,  // head = first 10% (~8.5% of context)
	TRUNC_TAIL_PCT: 0.2,   // tail = last 20% (~17% of context)

	// Truncation pass at which a handoff is triggered instead of another
	// stub/wipe cycle. Passes 1..N-1 are normal stubs; pass N triggers
	// the agent to write a handoff message and restart with a fresh
	// context (the handoff message becomes the new first user message).
	// Set to 0 to disable handoff (falls back to the old stub/wipe cycle).
	HANDOFF_AT_PASS: 3,
};

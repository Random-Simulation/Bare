/* ------------------------------------------------------------------ */
/* App-wide constants — single source of truth                        */
/* Loaded as a classic script first in index.html so it is available  */
/* to both classic scripts and ES modules.                            */
/* ------------------------------------------------------------------ */
window.BARE = {
	// % context usage at which the warning toast shows and a context
	// handoff fires (llama.cpp only). Read by ctx-bar.js and
	// context-truncation.js. A handoff asks the agent for a
	// self-contained fresh-start message and restarts the conversation
	// from it — the only compression mechanism Bare has.
	AUTO_TRUNCATE_THRESHOLD: 90.0,
};

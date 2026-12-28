/**
 * Context handoff trigger.
 *
 * Bare has exactly one compression mechanism: when context usage crosses
 * AUTO_TRUNCATE_THRESHOLD, the agent is asked to write a self-contained
 * handoff message and the conversation restarts from it (see runHandoff in
 * agentic-loop.js). There are no zones, no skeleton, no elision and no
 * progressive passes — the history is never mutated here. This module only
 * answers the question "is it time to hand off?".
 *
 * The trigger is evaluated at the top of every agentic-loop iteration, so a
 * handoff costs one extra request against the warm KV prefix and nothing else.
 */

/**
 * @param {number} ctxPct - current context usage percentage
 * @returns {boolean} true if a handoff should run before the next request
 */
export function needsHandoff(ctxPct) {
	return ctxPct > window.BARE.AUTO_TRUNCATE_THRESHOLD;
}
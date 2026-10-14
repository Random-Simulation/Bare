/* ------------------------------------------------------------------ */
/* Tool invocation with user cancellation                             */
/* ------------------------------------------------------------------ */
/*
 * Stop and steering-interrupt both work by aborting window.__currentAbort,
 * which previously only cancelled the HTTP stream. A tool that had already
 * been dispatched kept running: a dev server, `npm install`, or a long grep
 * held the loop (and therefore the UI) until it finished by itself.
 *
 * Every call here gets a unique callId, passed through to the main process
 * and registered there. Aborting the caller's signal tells main to tear that
 * specific execution down (bash kills its whole process tree) and lets the
 * awaiting loop settle immediately, so Stop is responsive even for tools that
 * cannot interrupt themselves.
 *
 * The result is discarded once cancelled, so the abandoned IPC promise is
 * swallowed to keep the console clean.
 */

let _seq = 0;

/** Error thrown when the user stops/steers while a tool is running. */
export class ToolCancelledError extends Error {
	constructor(toolName) {
		super(`Tool '${toolName}' was cancelled by the user`);
		this.name = 'ToolCancelledError';
	}
}

/**
 * Run a tool through the main process.
 *
 * @param {string} toolName
 * @param {object} args
 * @param {AbortSignal} [signal] - abort to cancel this call (Stop / interrupt)
 * @returns {Promise<any>} tool result
 * @throws {ToolCancelledError} if cancelled before the tool finished
 */
export async function execTool(toolName, args, signal) {
	// Never start work that has already been cancelled: checking after the
	// invoke would let a Stop race let the tool run (and write) anyway.
	if (signal && signal.aborted) throw new ToolCancelledError(toolName);

	const callId = `t${++_seq}-${Date.now().toString(36)}`;
	const ipc = window.electron.invoke('tool:execute', toolName, args, callId);

	// No signal: nothing to cancel, behave exactly like a plain invoke.
	if (!signal) return await ipc;

	const tell = () => window.electron.invoke('tool:cancel', callId).catch(() => {});

	// Synchronous from here to the listener registration below, so no abort
	// can slip in between dispatching and being able to cancel it.
	return await new Promise((resolve, reject) => {
		const onAbort = () => { tell(); reject(new ToolCancelledError(toolName)); };
		signal.addEventListener('abort', onAbort, { once: true });
		ipc.then(resolve, reject)
			.finally(() => signal.removeEventListener('abort', onAbort));
	});
}

/**
 * Cancel everything still running. Used as a belt-and-braces sweep by the
 * stop path; per-call signals normally handle it.
 */
export function cancelAllTools() {
	return window.electron.invoke('tool:cancel', undefined).catch(() => 0);
}

import { escHtml, setAutoScroll, getScrollToBottom, saveSession, restoreSession, clearSession, flushSessionSync } from './utils.js';
import { loadTools, send } from './agentic-loop.js';
import { createGenericToolBlock } from './ui-blocks.js';
import { initSettings } from './settings.js';
import { initToolLog, applyVerboseMode, applyPendingVerboseMode, renderChatFromLog } from './verbose-mode.js';
import { pendingAttachments, collectAttachments, clearAttachmentToasts, initAttachments } from './attachments.js';
import { initShortcuts, showFolderPromptOrWorkDir, resetFolderPrompt, clearTypeMessageToast } from './shortcuts.js';
import { clearPermissionToasts } from './permission-toast.js';
import { initHistoryModal } from './history-modal.js';
import { handleNewSession, handleTempSession, loadHistoryIntoState } from './session-manager.js';
import { addCopyButtons } from './utils.js';
import { cancelAllTools } from './tool-invoke.js';

marked.setOptions({ gfm: true, breaks: false });

/* ------------------------------------------------------------------ */
/* DOM refs                                                            */
/* ------------------------------------------------------------------ */
const chat = document.getElementById('chat');
window.chat = chat;
const prompt = document.getElementById('prompt');

const stopBtn = document.createElement('button');
stopBtn.id = 'stop-btn';
stopBtn.title = 'Stop agent';
stopBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="23" height="23" viewBox="0 0 24 24" fill="currentColor"><path d="M17 4h-10a3 3 0 0 0 -3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3 -3v-10a3 3 0 0 0 -3 -3z"/></svg>`;
document.getElementById('prompt-wrapper').appendChild(stopBtn);

const submitBtn = document.createElement('button');
submitBtn.id = 'submit-btn';
submitBtn.title = 'Send prompt';
submitBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M12 5l0 14"/><path d="M16 9l-4 -4"/><path d="M8 9l4 -4"/></svg>`;
document.getElementById('prompt-wrapper').appendChild(submitBtn);

const interruptBtn = document.createElement('button');
interruptBtn.id = 'interrupt-btn';
interruptBtn.title = 'Interrupt agent';
interruptBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="23" height="23" viewBox="0 0 24 24" fill="currentColor"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M14.897 1a4 4 0 0 1 2.664 1.016l.165 .156l4.1 4.1a4 4 0 0 1 1.168 2.605l.006 .227v5.794a4 4 0 0 1 -1.016 2.664l-.156 .165l-4.1 4.1a4 4 0 0 1 -2.603 1.168l-.227 .006h-5.795a3.999 3.999 0 0 1 -2.664 -1.017l-.165 -.156l-4.1 -4.1a4 4 0 0 1 -1.168 -2.604l-.006 -.227v-5.794a4 4 0 0 1 1.016 -2.664l.156 -.165l4.1 -4.1a4 4 0 0 1 2.605 -1.168l.227 -.006h5.793zm-2.887 14l-.127 .007a1 1 0 0 0 0 1.986l.117 .007l.127 -.007a1 1 0 0 0 0 -1.986l-.117 -.007zm-.01 -8a1 1 0 0 0 -.993 .883l-.007 .117v4l.007 .117a1 1 0 0 0 1.986 0l.007 -.117v-4l-.007 -.117a1 1 0 0 0 -.993 -.883z" /></svg>`;
document.getElementById('prompt-wrapper').appendChild(interruptBtn);

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
let isStreaming = false;
const history = [];
const queuedMessages = [];

// Saved conversation history state (window refs so history-store can read)
window.__history = history;
window.__session = {
  isTemporarySession: false,
  currentHistoryId: null,
  currentHistoryTitle: null,
  awaitingTitle: false,
};
// Stubs used by session-manager.js (filled in after imports)
window.__renderFromLog = (verbose) => renderChatFromLog(verbose);
window.__addCopyButtons = addCopyButtons;

// Mirror isStreaming on window so verbose-mode.js can check it
Object.defineProperty(window, '__isStreaming', {
  get() { return isStreaming; },
  configurable: true,
});

/* ------------------------------------------------------------------ */
/* Button visibility                                                   */
/* ------------------------------------------------------------------ */
function updateButtonVisibility() {
  const hasInput = prompt.value.trim().length > 0 || pendingAttachments.length > 0;
  if (isStreaming) {
    // While a message is queued during generation, show the interrupt button
    // in place of the stop button so the queued message can be sent now.
    // (Escape still stops generation at any time.)
    if (queuedMessages.length > 0) {
      interruptBtn.classList.add('visible');
      stopBtn.classList.remove('visible');
      submitBtn.classList.remove('visible');
    } else {
      stopBtn.classList.add('visible');
      interruptBtn.classList.remove('visible');
      submitBtn.classList.remove('visible');
    }
  } else if (hasInput) {
    submitBtn.classList.add('visible');
    stopBtn.classList.remove('visible');
    interruptBtn.classList.remove('visible');
  } else {
    submitBtn.classList.remove('visible');
    stopBtn.classList.remove('visible');
    interruptBtn.classList.remove('visible');
  }
}

submitBtn.addEventListener('click', () => {
  if (prompt.value.trim().length > 0) {
    submitPrompt();
    updateButtonVisibility();
  }
});

/* ------------------------------------------------------------------ */
/* Stop / abort                                                        */
/* ------------------------------------------------------------------ */
stopBtn.addEventListener('click', () => { if (isStreaming) doRequestStop(); });

interruptBtn.addEventListener('click', () => {
  if (isStreaming && queuedMessages.length > 0) {
    // Swap the buttons immediately for feedback; the agentic loop keeps
    // running and injects the queued message at the top of the next turn.
    interruptBtn.classList.remove('visible');
    stopBtn.classList.add('visible');
    interruptForInjection();
  }
});

function requestStop() {
  isStreaming = false;
  applyPendingVerboseMode();
  stopBtn.classList.remove('visible');
  interruptBtn.classList.remove('visible');
  clearPermissionToasts(); // dismiss any pending permission toasts
  // Stop means "stop everything", not just "stop the stream": aborting below
  // cancels the tool launched with this same signal, and this sweep catches
  // any call still in flight from an abandoned turn (bash kills its children).
  cancelAllTools();
  if (window.__currentAbort) {
    window.__currentAbort.abort();
    window.__currentAbort = null;
  }
}

// Steering interrupt: abort the in-flight stream WITHOUT stopping the loop.
// isStreaming stays true, so agentic-loop detects __abortReason==='interrupt'
// and salvages the partial turn (text + reasoning) then continues, letting the
// queued message be injected at the top of the next iteration. Triggered by
// the interrupt button (which replaces the stop button while a message is
// queued); otherwise queued messages simply wait for the turn to end.
function interruptForInjection() {
  if (window.__currentAbort) {
    window.__abortReason = 'interrupt';
    window.__currentAbort.abort();
  }
}

function doRequestStop() {
  requestStop();
  updateButtonVisibility();
}

/* ------------------------------------------------------------------ */
/* Scrolling                                                           */
/* ------------------------------------------------------------------ */
const scrollToBottom = getScrollToBottom(chat);

chat.addEventListener('scroll', () => {
  setAutoScroll(chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40);
});

chat.addEventListener('toggle', (e) => {
  if (e.target.matches('details[open]')) {
    requestAnimationFrame(() => {
      const distFromBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
      setAutoScroll(distFromBottom < 40);
    });
  }
}, true);

/* ------------------------------------------------------------------ */
/* Session                                                             */
/* ------------------------------------------------------------------ */
window.saveSession = async () => {
	// Temporary sessions are never persisted
	if (window.__session?.isTemporarySession) return;
	if (history.length === 0) return;
	await saveSession(history, chat.innerHTML);
};

// Flush session state synchronously when the window closes/unloads. The
// loop-end save is an async fire-and-forget IPC that can lose the final
// turns if the app is closed the moment a task finishes. Both events are
// handled (idempotent) because Chromium fires whichever fits the teardown.
window.addEventListener('beforeunload', () => { flushSessionSync(history, chat.innerHTML); });
window.addEventListener('pagehide', () => { flushSessionSync(history, chat.innerHTML); });

/* ------------------------------------------------------------------ */
/* Input handling                                                      */
/* ------------------------------------------------------------------ */
function addMsg(role, text) {
  const div = document.createElement('div');
  div.className = `chat-item msg ${role}`;
  div.dataset.seq = ++window.__seq;
  div.dataset.order = ++window.__order;
  div.textContent = text;
  chat.appendChild(div);
  scrollToBottom();
  return div;
}

/* ------------------------------------------------------------------ */
/* Queued prompts — hover-delete                                       */
/* ------------------------------------------------------------------ */
/* A message submitted while the agent is generating waits in           */
/* queuedMessages until the next turn injects it (see agentic-loop.js).  */
/* Its bubble looks like a sent message, so it carries a `.queued` class */
/* plus a hover-revealed ✕ that drops it from the queue entirely.       */

const QUEUE_X_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M12 21a9 9 0 0 0 9 -9a9 9 0 0 0 -9 -9a9 9 0 0 0 -9 9a9 9 0 0 0 9 9" /><path d="M8.5 8.5l7 7" /><path d="M8.5 15.5l7 -7" /></svg>`;

/** Remove a queued message: out of the queue AND off the screen. */
function deleteQueuedMessage(entry) {
  // Look the index up on click — earlier deletions shift every later index.
  const i = queuedMessages.indexOf(entry);
  if (i === -1) {
    // Already injected into history this turn: it is a sent message now, so
    // there is nothing in the queue to remove. Just drop the stale controls.
    entry.el?.remove();
    return;
  }
  queuedMessages.splice(i, 1);
  entry.el?.remove();
  // If that was the last queued message the interrupt button must fall back
  // to the stop button (it only shows while the queue is non-empty).
  updateButtonVisibility();
}

/**
 * Build the bubble for a queued (not yet injected) message.
 * Unlike addMsg() the text lives in a <span> so the delete button can sit
 * inline beside it inside the message's own max-width — the 100px side
 * margins stay empty.
 */
function addQueuedMsg(entry) {
  const div = document.createElement('div');
  div.className = 'chat-item msg user queued';
  div.dataset.seq = ++window.__seq;
  div.dataset.order = ++window.__order;

  const body = document.createElement('span');
  body.className = 'queued-text';
  body.textContent = entry.displayText;

  const btn = document.createElement('button');
  btn.className = 'queued-delete';
  btn.type = 'button';
  btn.title = 'Remove from queue';
  btn.innerHTML = QUEUE_X_SVG;
  btn.addEventListener('click', () => deleteQueuedMessage(entry));

  div.append(body, btn);
  chat.appendChild(div);
  scrollToBottom();
  entry.el = div;
  return div;
}

/**
 * Called once the loop has drained the queue: every pending bubble has just
 * become a real message, so its queued styling and ✕ must go with it.
 */
function onQueueDrained() {
  for (const el of chat.querySelectorAll('.msg.user.queued')) {
    el.classList.remove('queued');
    el.querySelector('.queued-delete')?.remove();
  }
  updateButtonVisibility();
}

/**
 * Start one agentic turn. Shared by submitPrompt and the background-job wake
 * below — both are "here is a user message, run the loop".
 */
function launchTurn(text, displayText, images, opts = {}) {
  window.__streamStartVerbose = !!window.__settings?.verbose;
  return send({
    history, queuedMessages,
    chat, prompt, stopBtn,
    text,
    displayText,
    images,
    noUserBubble: !!opts.noUserBubble,
    isStreaming: () => isStreaming,
    setIsStreaming: (v) => {
      isStreaming = v;
      updateButtonVisibility();
      if (!v) applyPendingVerboseMode();
    },
    requestStop,
    scrollToBottom,
    addMsg,
    onQueueDrained,
  }).catch(err => {
    console.error('Uncaught error in agentic loop:', err);
    isStreaming = false;
    applyPendingVerboseMode();
    updateButtonVisibility();
    const div = document.createElement('div');
    div.className = 'chat-item msg ai markdown-content';
    div.style.color = getComputedStyle(document.documentElement).getPropertyValue('--text-tert').trim();
    div.textContent = `Agent loop crashed unexpectedly: ${err.message}`;
    chat.appendChild(div);
    scrollToBottom();
  });
}

function submitPrompt() {
  // Block sending if no workDir has been chosen
  if (!isStreaming && !window.__settings?.workDir) {
    showFolderPromptOrWorkDir();
    return;
  }
  const text = prompt.value.trim();
  if (!text && pendingAttachments.length === 0) return;

  // Collect attachments before clearing
  const { images, textForAgent, textForDisplay } = collectAttachments();
  const fullText = textForAgent + text;
  const displayText = textForDisplay + text;

  // Dismiss toasts on prompt submission
  clearAttachmentToasts();
  clearTypeMessageToast();
  pendingAttachments.length = 0;

  if (isStreaming) {
    // Queue the message: it is injected at the start of the next LLM turn.
    // The interrupt button (shown in place of the stop button) lets the user
    // send it immediately if they don't want to wait.
    const entry = { text: fullText, displayText, images };
    queuedMessages.push(entry);
    addQueuedMsg(entry);
    prompt.value = '';
    prompt.style.height = 'auto';
    updateButtonVisibility();
  } else {
    prompt.value = '';
    prompt.style.height = 'auto';
    updateButtonVisibility();
    launchTurn(fullText, displayText, images);
  }
}

/* ------------------------------------------------------------------ */
/* Background job results — auto-wake                                   */
/* ------------------------------------------------------------------ */
/* A proc job outlives the call that started it, so its exit arrives as a
 * proc:finished event long after the tool returned. Two cases:
 *
 *   - the loop is still running: push to queuedMessages and the injection at
 *     the top of the next iteration delivers it. agentic-loop.js even
 *     continues instead of breaking while the queue is non-empty, so it is
 *     never dropped.
 *   - the turn has already ended: nothing will drain the queue, so start a
 *     turn here. Without this the result waits for the user to type.
 *
 * Events are batched over a short window: three jobs finishing together
 * should cost one model turn, not three. */

const JOB_WAKE_MS = 500;
const _jobWake = { timer: null, items: [] };

/**
 * Show a finished job. A background job outlives the call that started it,
 * and that call already made its own block, so reuse it: one job, one card.
 * Appending unconditionally is what put two "Proc" elements in the chat for a
 * single proc. Only when there is no block to reuse — quiet mode stores none
 * — does this fall back to making one.
 */
function renderJobBlock(item) {
  const existing = item.id ? chat.querySelector(`[data-proc-job="${item.id}"]`) : null;
  if (existing) {
    existing.classList.remove('pulsing');
    const blk = existing.__block;
    const summary = blk?.summary || existing.querySelector('summary');
    const code = blk?.code || existing.querySelector('code');
    if (summary) summary.textContent = item.label;
    if (code) code.textContent = item.tail || '(no output)';
    // Keep the lazy-toggle closure's copy in step, or expanding reverts it.
    if (blk) blk._rawContent = item.tail || '';
    scrollToBottom();
    return;
  }

  const block = createGenericToolBlock('proc', item.label);
  block.code.textContent = item.tail || '(no output)';
  block._rawContent = item.tail || '';
  block.details.classList.remove('pulsing');
  chat.appendChild(block.details);
  scrollToBottom();
}

function flushJobWake() {
  _jobWake.timer = null;
  const items = _jobWake.items.splice(0);
  if (items.length === 0) return;

  if (isStreaming) {
    // The loop will inject these at the top of its next iteration. No bubble:
    // this is not something the user said, and addQueuedMsg would leave a
    // second user message on top of the one the injection logs.
    for (const it of items) queuedMessages.push({ text: it.text, silent: true });
    return;
  }

  // Idle: render each job as a tool result and start a turn that carries them
  // without adding a user bubble of its own.
  for (const it of items) renderJobBlock(it);
  launchTurn(items.map(i => i.text).join('\n\n'), items.map(i => i.text).join('\n\n'), [],
    { noUserBubble: true });
}

if (window.electron && window.electron.on) {
  window.electron.on('proc:finished', (msg) => {
    if (!msg || !msg.id) return;
    const state = msg.code === 0 ? 'exited 0' : `exited ${msg.code}`;
    // The tail rides along so the agent does not have to spend a `read` to
    // see what the job printed. Truncated by proc.js to TAIL_CHARS.
    const body = msg.tail
      ? `\n--- output (last ${msg.tail.length} chars) ---\n${msg.tail}`
      : '';
    _jobWake.items.push({
      id: msg.id,
      text: `[background job ${msg.id} ${state}] ${msg.cmd || ''}\nlog: ${msg.log || ''}${body}`,
      label: `proc · background job ${msg.id} · ${state}`,
      tail: msg.tail || '',
    });
    if (_jobWake.timer) return;
    _jobWake.timer = setTimeout(flushJobWake, JOB_WAKE_MS);
  });
}

prompt.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitPrompt();
  }
});

prompt.addEventListener('input', () => {
  prompt.style.height = 'auto';
  prompt.style.height = Math.min(prompt.scrollHeight, 240) + 'px';
  updateButtonVisibility();
  // Dismiss the "type a message" toast as soon as user starts typing
  clearTypeMessageToast();
});

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

// Wire attachments (drag-and-drop)
initAttachments(updateButtonVisibility);

// Wire shortcuts + toolbar buttons
initShortcuts({
  chat, history, queuedMessages, prompt,
  requestStop, clearSession, scrollToBottom, clearAttachmentToasts,
});

(async () => {
  await loadTools().catch(err => console.error('Failed to load tools:', err));
  await initSettings();

  // Set folder button tooltip to current workdir
  const folderBtn = document.getElementById('folder-btn');
  const initDir = await window.electron.invoke('fs:workdir');
  window.__initDir = initDir;
  folderBtn.title = window.__settings?.workDir
    ? 'Working in "' + initDir.split(/[\\/]/).pop() + '"'
    : 'Choose a Folder to Work in';

  // Show folder prompt / workdir toast after settings are loaded
  setTimeout(() => showFolderPromptOrWorkDir(), 500);

  // Restore the last active saved conversation history on startup.
  // Choose between the last completed session save and the mid-loop
  // checkpoint (full_session.json) using these rules:
  //  - A checkpoint only counts if it belongs to the same session as the
  //    saved file — a stale checkpoint from another session must never
  //    hijack or overwrite what the user was actually last working on.
  //  - Freshness is decided by timestamps (savedAt vs updatedAt), NOT by
  //    message count: context truncation shrinks history arrays mid-loop,
  //    so the old length rule silently discarded the newer-but-shorter
  //    checkpoint — usually the last 5-20 turns of a long tool-heavy run.
  //  - Legacy checkpoints (written without savedAt/sessionId) fall back to
  //    the old length rule as best effort.
  const last = await window.electron.invoke('sessions:last');
  const checkpoint = await window.electron.invoke('session:load-full');

  const cpOwnId = checkpoint?.sessionId || null;
  const cpSameSession = !cpOwnId || !last?.id || cpOwnId === last.id;
  const cpFresher = checkpoint?.savedAt
    ? Number(checkpoint.savedAt) > (Date.parse(last?.updatedAt || last?.createdAt || '') || 0)
    : (checkpoint?.history?.length || 0) > (last?.history?.length || 0);
  const useCheckpoint = !!checkpoint?.history?.length && cpSameSession && cpFresher;

  if (useCheckpoint) {
    // Work out which saved session this checkpoint continues so the restored
    // conversation keeps its id instead of silently forking to a new one
    // (a fork orphans the old entry mid-conversation in the history modal).
    let id = cpOwnId || last?.id || null;
    if (!cpOwnId && last?.id) {
      // Legacy checkpoint with no id: adopt the last id only if the first
      // user message matches, otherwise this is a different conversation
      // and must not overwrite the last session.
      const cpFirst = checkpoint.history.find(m => m.role === 'user')?.content || '';
      const lastFirst = (last.history || []).find(m => m.role === 'user')?.content || '';
      id = (cpFirst && cpFirst === lastFirst) ? last.id : null;
    }
    if (id) window.electron.invoke('sessions:set-last', id).catch(() => {});
    loadHistoryIntoState({
      id,
      // Only reuse the saved title when we actually adopted that session; a
      // null id means a different conversation, so let title generation run.
      title: id ? (last?.title || 'Untitled Chat') : null,
      history: checkpoint.history,
      eventLog: checkpoint.eventLog || [],
    });
  } else if (last?.history?.length > 0) {
    loadHistoryIntoState(last);
  } else {
    // No saved history — keep existing (legacy session.json) restore behaviour
    const restored = await restoreSession(history, chat);
    // If we have an event log, re-render from it (source of truth)
    if (window.__eventLog?.length > 0) {
      renderChatFromLog(!!window.__settings?.verbose);
    }
  }

  scrollToBottom();
  prompt.focus();
})();

/* ------------------------------------------------------------------ */
/* Session buttons                                                     */
/* ------------------------------------------------------------------ */
const sessionDeps = {
  chat, prompt, history, queuedMessages,
  requestStop: doRequestStop,
  resetFolderPrompt,
};

document.getElementById('new-session-btn').addEventListener('click', async () => {
  if (isStreaming) doRequestStop();
  await handleNewSession(sessionDeps);
  updateButtonVisibility();
});

document.getElementById('temp-session-btn').addEventListener('click', () => {
  if (isStreaming) doRequestStop();
  handleTempSession(sessionDeps);
  updateButtonVisibility();
});

// Wire history modal
initHistoryModal(sessionDeps);

window.electron.on('tools:changed', loadTools);

// Sync workDir changes from main process
window.electron.on('settings:workdir-changed', (dir) => {
  window.__settings.workDir = dir;
  const folderBtn = document.getElementById('folder-btn');
  folderBtn.title = 'Working in "' + dir.split(/[\\/]/).pop() + '"';
});

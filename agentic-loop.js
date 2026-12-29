import { parseSSE } from './sse-parser.js';
import {
  escHtml,
  sanitizeToolOutput,
  setAutoScroll,
  scheduleUpdate,
  renderMarkdownTo,
  addCopyButtons,
  buildAssistantContent,
  truncateToolOutput,
  friendlyError,
  saveFullSession,
  extractPartialValue,
  getApiUrl,
  getApiHeaders,
  authHint,
  getModelParam,
  getBodyExtras,
  getEndpoint
} from './utils.js';
import { createThinkBlock, collapseThinkBlock, scheduleLazyRender, completeWriteBlock } from './ui-blocks.js';
import { hideQuietStatus, showQuietStatus, logThink, logUserMessage, logAssistantText, logToolCall, logSystemMessage, logErrorMessage } from './verbose-mode.js';
import { saveHistoryFile, newHistoryId } from './history-store.js';

/* ------------------------------------------------------------------ */
/* logUserMessage now takes (displayText, fullText?) — displayText is
   what gets stored in the event log for re-rendering. fullText (if
   provided) is the agent-facing text containing attachment content.
/* ------------------------------------------------------------------ */
import { buildMessages, detectParserBug, finalizeToolCalls } from './message-builder.js';
import { needsHandoff } from './context-truncation.js';
import { handleCrashRecovery, salvagePartialAssistant } from './crash-recovery.js';
import UIRegistry, { GENERIC_HANDLER } from './ui-registry.js';
import { requestPermission, needsPermission } from './permission-toast.js';
import { execTool } from './tool-invoke.js';

/* ------------------------------------------------------------------ */
/* Dynamic tools (fetched from main process via IPC)                  */
/* ------------------------------------------------------------------ */
let tools = [];

export async function loadTools() {
  tools = await window.electron.invoke('tools:get-schemas');
}

/* ------------------------------------------------------------------ */
/* Context handoff — tools-free request for a fresh-start message     */
/* ------------------------------------------------------------------ */

/**
 * Perform a context handoff: inject a handoff prompt, make a LLM request,
 * and stream the response into the UI as a normal agent message. The
 * history is NOT mutated by this function (the prompt is pushed and
 * popped). Tools are intentionally kept in the request to preserve the
 * KV cache — the model is instructed via the prompt not to use them, and
 * a short-response guard catches tool-call preambles.
 *
 * The handoff fetch uses a dedicated AbortController stored on
 * window.__currentAbort so the Stop button can cancel it. A 120-second
 * timeout prevents a hung server from blocking the loop indefinitely.
 *
 * @param {Array} history - The message history array (prompt pushed/popped)
 * @param {HTMLElement} chat - The chat container element
 * @param {Function} scrollToBottom - Scroll-to-bottom helper
 * @returns {Promise<string>} The handoff message text
 * @throws {Error} if the request fails or is aborted
 */
async function performHandoff(history, chat, scrollToBottom) {
  const handoffPrompt = [
    'Your context is being compacted. You are being handed off to a fresh',
    'agent instance with NO memory of this conversation. Your response will',
    'be the new agent\'s ONLY task description — it cannot see this conversation.',
    '',
    'Write a comprehensive, self-contained handoff message. Structure it as:',
    '',
    '## Task',
    '<what the user originally asked for>',
    '',
    '## Completed',
    '<specific things done: files created or modified, decisions made, results achieved>',
    '',
    '## Remaining',
    '<what still needs to be done>',
    '',
    '## Key Context',
    '<state, constraints, patterns, file paths, function names the next agent needs>',
    '',
    'Be concrete. Include file paths, function names, and specific details.',
    'Do NOT write "as discussed above" or reference this conversation —',
    'the next agent has no access to it.',
    '',
    'IMPORTANT: Do NOT make any tool calls. Whatever your next output is will be sent to the agent. Do NOT say "let me check" or',
    '"let me verify". Write the handoff message directly as your response immediately as your next message.',
  ].join('\n');

  // Push the handoff prompt so it is included in the request.
  // System prompt and tools are unchanged — this keeps the KV cache warm
  // so only the new user message tokens are processed (fast path).
  history.push({ role: 'user', content: handoffPrompt, _handoffRequest: true, _synthetic: true });

  try {
    const messages = await buildMessages(history);
    const model = getModelParam();

    // Use a dedicated controller so the Stop button can cancel the
    // handoff. A 120s timeout prevents a hung server from blocking.
    const handoffAbort = new AbortController();
    window.__currentAbort = handoffAbort;
    const HANDOFF_TIMEOUT_MS = 120000;
    const timeoutId = setTimeout(() => handoffAbort.abort(), HANDOFF_TIMEOUT_MS);

    const res = await fetch(getApiUrl() + getEndpoint(), {
      method: 'POST',
      headers: getApiHeaders(),
      body: JSON.stringify({ messages, stream: true, tools, model, ...getBodyExtras() }),
      signal: handoffAbort.signal,
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Handoff request failed: ${res.status}${authHint(res.status)} ${errBody}`);
    }

    // Stream the handoff message into the UI as a visible agent message
    let text = '';
    let finishReason = null;
    let assistantDiv = null;

    for await (const event of parseSSE(res.body)) {
      if (event.type === 'content') {
        text += event.text;
        if (!assistantDiv) {
          assistantDiv = document.createElement('div');
          assistantDiv.className = 'chat-item msg ai markdown-content';
          assistantDiv.dataset.seq = ++window.__seq;
          assistantDiv.dataset.order = ++window.__order;
          chat.appendChild(assistantDiv);
        }
        scheduleUpdate(() => {
          try {
            renderMarkdownTo(assistantDiv, text);
          } catch (e) {
            assistantDiv.innerHTML = `<pre style="white-space: pre-wrap;">${escHtml(text)}</pre>`;
          }
          scrollToBottom();
        });
      }
      if (event.type === 'done') {
        finishReason = event.finishReason;
        break;
      }
    }

    const result = text.trim();
    // Safety net: if the text is too short, the model likely made a tool
    // call instead of writing the handoff (e.g. "let me verify this first").
    // A real handoff message is substantial; a tool-call preamble is not.
    // Note: finish_reason may be 'tool_calls' if the model calls
    // finish_task after writing the message — that's fine, the text is
    // already captured. The caller's catch block falls back to a stub pass.
    if (result.length < 150) {
      throw new Error(`Handoff failed: response too short to be a handoff message (${result.length} chars, finish_reason: ${finishReason})`);
    }

    // Finalize: add copy buttons to the completed message
    if (assistantDiv) addCopyButtons(assistantDiv);

    return result;
  } finally {
    // Clean up: remove the handoff prompt from history
    history.pop();
  }
}

/**
 * Run the full handoff sequence: ask the agent for a fresh-start message,
 * persist the old session, wipe the UI and history, and seed a new session
 * with the handoff text as its only message.
 *
 * Throws on failure — callers decide whether to fall back, retry or stop.
 * The post-handoff request is a cold KV prefix by definition (the history is
 * gone), which is the point of a handoff; the handoff request itself still
 * reuses the warm prefix, since performHandoff only appends one message.
 */
async function runHandoff(history, chat, scrollToBottom) {
  saveFullSession(history, window.__eventLog || []).catch(() => {});
  addToast('Context full, handover being prepared', 'info', 5000);

  const handoffText = await performHandoff(history, chat, scrollToBottom);

  // ── Persist the old session before wiping ──────────────────────
  // Isolated in its own try/catch so a save failure (disk full,
  // IPC error) doesn't prevent the handoff from proceeding.
  const s = window.__session;
  if (!s.isTemporarySession && s.currentHistoryId) {
    try {
      await saveHistoryFile({
        history,
        chatHtml: chat.innerHTML,
        eventLog: window.__eventLog || [],
      });
    } catch (saveErr) {
      console.warn('[HANDOFF] Failed to save old session (handoff continues):', saveErr.message);
    }
  }

  // Clear all UI messages and start fresh
  chat.innerHTML = '';
  window.__eventLog = [];
  window.__seq = 0;
  window.__order = 0;

  // ── Start a NEW session for the post-handoff conversation ──────
  // The old session was just saved under its existing ID; the new
  // one gets a fresh ID so both appear in the history modal.
  // Title is auto-generated from the handoff text on first save
  // (uses the local Supra-50M model, falls back to HTTP).
  s.currentHistoryId = await newHistoryId();
  s.currentHistoryTitle = null;
  s.awaitingTitle = false;

  // Render the handoff message as the first user message
  const handoffDiv = document.createElement('div');
  handoffDiv.className = 'chat-item msg user markdown-content';
  handoffDiv.dataset.seq = ++window.__seq;
  handoffDiv.dataset.order = ++window.__order;
  try {
    renderMarkdownTo(handoffDiv, handoffText);
  } catch {
    handoffDiv.textContent = handoffText;
  }
  addCopyButtons(handoffDiv);
  chat.appendChild(handoffDiv);

  // Log to the event log for persistence / re-render
  logUserMessage(handoffText);

  // Restart with fresh context: the handoff message is the new
  // first user message. All prior history is discarded.
  history.length = 0;
  history.push({ role: 'user', content: handoffText, _handoff: true });

  // Force the context bar to show 0% until the next poll confirms
  // the new (small) context — prevents a stale high % from the
  // pre-handoff poll from re-triggering the handoff immediately.
  if (window.resetContextBar) window.resetContextBar();

  // ── Persist the new session (creates sessions/<newId>.json) ────
  // saveHistoryFile auto-generates the title from the handoff text
  // via the local titler model when currentHistoryTitle is null.
  if (!s.isTemporarySession) {
    await saveHistoryFile({
      history,
      chatHtml: chat.innerHTML,
      eventLog: window.__eventLog || [],
    });
  }

  scrollToBottom();

  // Reset the context bar estimate — fresh context is small
  window.__currentCtxPct = 10;
}

/* ------------------------------------------------------------------ */
/* Agentic Loop — the main send() function                            */
/* ------------------------------------------------------------------ */
export async function send({ history, queuedMessages, chat, prompt, stopBtn, text, displayText, images, noUserBubble, isStreaming, setIsStreaming, requestStop, scrollToBottom, addMsg, onQueueDrained }) {
  const promptText = text ?? prompt.value.trim();
  if (!promptText && queuedMessages.length === 0) return;

  if (promptText) {
    const userMsg = { role: 'user', content: promptText };
    if (images && images.length > 0) userMsg.images = images;
    history.push(userMsg);
    const display = displayText || promptText;
    // noUserBubble: the turn was started by something other than the user (a
    // background job finishing). The model still needs the message in history,
    // but the caller has already rendered it — as a tool result — so it must
    // not also appear as a user bubble.
    if (!noUserBubble) {
      addMsg('user', display);
      logUserMessage(display, promptText);
    }
  }

  prompt.value = '';
  prompt.style.height = 'auto';
  setAutoScroll(true);
  setIsStreaming(true);
  stopBtn.classList.add('visible');

  // Save the history file to disk immediately so it appears in the history
  // modal while the agentic loop is still running. Only runs for genuinely
  // new conversations (first save) and not for temporary sessions.
  if (!window.__session?.isTemporarySession && !window.__session?.currentHistoryId) {
    try {
      await saveHistoryFile({
        history,
        chatHtml: chat.innerHTML,
        eventLog: window.__eventLog || [],
      });
    } catch (err) {
      console.error('Early history save failed:', err);
    }
  }

  let crashRetries = 0;
  const MAX_CRASH_RETRIES = 5;

  // A handoff is the only way to free context, so a failing one has
  // nowhere to degrade to. Bound the retries rather than spinning at 90%.
  let handoffFails = 0;
  const MAX_HANDOFF_FAILS = 3;

  // Salvage a partial stream (text + reasoning) into history, finalize the
  // in-flight DOM nodes, and log the partial turn. Shared by the stop path
  // (which then breaks) and the steering-interrupt path (which continues so a
  // just-queued message is injected at the top of the next iteration). Tool
  // calls are deliberately NOT attached: the tools never ran, and dangling
  // tool_calls would break the request protocol.
  function salvagePartialStream({ activeToolCalls, assistantText, thinkText, history, think, assistantMessageDiv }) {
    salvagePartialAssistant({ activeToolCalls, assistantText, thinkText, history, includeToolCalls: false });
    // Tell the model this turn was cut off, not finished. A partial visible
    // reply with no annotation reads as a complete utterance, and the model
    // then often wraps the conversation up early instead of continuing.
    // History only — the UI bubble and event log keep the raw partial text,
    // and the annotation persists with the saved history automatically.
    if (assistantText.trim() && history[history.length - 1]?.role === 'assistant') {
      const last = history[history.length - 1];
      last.content = (last.content || '') +
        ' [— output interrupted by user. Your previous reply was cut off; address their message and continue the task.]';
    }
    hideQuietStatus();
    // Keep the thinking block if any thought text arrived (verbose mode)
    if (think?.details) {
      if (thinkText.trim()) {
        think._rawContent = thinkText.trim();
        think.summary.textContent = 'Thought Process';
        think.summary.classList.remove('pulsing');
        think.summary.classList.remove('processing');
        collapseThinkBlock(think);
      } else {
        think.details.remove();
        think.details = null;
      }
    }
    // Finalize (or drop) the partial assistant output div
    if (assistantMessageDiv) {
      if (assistantText.trim()) {
        try {
          renderMarkdownTo(assistantMessageDiv, assistantText.trim());
        } catch {
          assistantMessageDiv.innerHTML = `<pre style="white-space: pre-wrap;">${escHtml(assistantText)}</pre>`;
        }
        addCopyButtons(assistantMessageDiv);
      } else {
        assistantMessageDiv.remove();
      }
    }
    // Log the partial turn so it survives re-render and app restart
    if (thinkText.trim()) logThink(thinkText.trim(), !!think?._isOpen);
    if (assistantText.trim()) logAssistantText(assistantText.trim());
    scrollToBottom();
  }

  /* Drop the live tool blocks whose call never finished.
   *
   * A block is appended to the chat the moment its args start streaming, but
   * the tool only runs after the stream ends. Every exit path in the catch
   * below therefore leaves the block behind: the steering interrupt and the
   * crash retry both re-issue the call on the next iteration, so the same
   * tool rendered twice — two "Proc" cards for one call. Stop left one
   * pulsing forever, since nothing would ever complete it.
   *
   * Safe to call unconditionally from `finally`: the success path empties
   * this map at the end of the execute block, so completed blocks are never
   * touched, and a turn with no tool calls has an empty map anyway. Quiet
   * mode stores no block, which the optional chain skips. */
  function removeIncompleteToolBlocks(toolUIBlocks) {
    for (const ui of toolUIBlocks.values()) {
      const el = ui?.block?.details || ui?.block?.el;
      try { el?.remove(); } catch { /* already detached */ }
    }
    toolUIBlocks.clear();
  }

  // Stop ends the turn, full stop. A cancel that lands mid-tool-phase clears
  // isStreaming and this condition ends the loop on the next check — the tool
  // result has already been pushed to history above, so nothing is lost and
  // the agent sees the cancellation on the next turn. Do NOT re-enter the
  // loop here to "let the agent react": that buys a whole extra model turn,
  // and the user asked for stop, not for a reply.
  while (isStreaming()) {

    /* --- inject queued user messages --- */
    if (queuedMessages.length > 0) {
      for (const msg of queuedMessages) {
        // msg can be a string or { text, images } from drag-drop
        if (typeof msg === 'string') {
          history.push({ role: 'user', content: msg });
          logUserMessage(msg);
        } else {
          const userMsg = { role: 'user', content: msg.text };
          if (msg.images && msg.images.length > 0) userMsg.images = msg.images;
          history.push(userMsg);
          // silent: a background job's result. The model needs it in history,
          // but it is not something the user typed, so it gets no bubble —
          // logging it here would also duplicate the queued one.
          if (!msg.silent) logUserMessage(msg.displayText || msg.text, msg.text);
        }
      }
      queuedMessages.length = 0;
      // Let the renderer refresh the prompt buttons (the interrupt button
      // shows while a message is queued; once it's injected, the stop
      // button should be back).
      onQueueDrained?.();
    }

    /* --- track insertion order for DOM placement --- */
    let lastOrder = (() => {
      let max = 0;
      for (const el of chat.querySelectorAll('[data-order]')) {
        const o = parseInt(el.dataset.order, 10);
        if (o > max) max = o;
      }
      return max;
    })();

    /* --- create thinking placeholder --- */
    let think = null;
    if (window.__settings?.verbose) {
      // live: true — expand while thinking streams, collapse when it stops
      think = createThinkBlock({ live: true });
      think.details.dataset.order = ++lastOrder;
      chat.appendChild(think.details);
    } else {
      showQuietStatus('Processing...');
    }
    scrollToBottom();

    let assistantText = '';
    let assistantMessageDiv = null;
    let isServerThinking = false;
    let hasThinking = false;
    let thinkText = '';

    const activeToolCalls = new Map();
    const completedToolCalls = [];
    let finishReason = null;

    const toolUIBlocks = new Map();
    const toolExecutions = [];
    const toolExecIds = [];
    const executedToolIds = new Set();
    const permissionCheckedToolIds = new Set();
    // Tools waiting for permission — keep collecting args for a brief delay before showing the toast
    const permissionPending = new Map(); // toolId -> { toolName, entry, seenAt }
    const PERMISSION_DELAY = 750; // ms to collect partial args before showing the toast

    /* Custom error to signal user-blocked tool — not a crash, don't retry */
    class PermissionDeniedError extends Error {
      constructor(toolName) {
        super(`Tool '${toolName}' was denied by the user`);
        this.name = 'PermissionDeniedError';
      }
    }

    /* --- shared: resolve one pending permission entry --- */
    async function resolvePendingPermission(pid, pending) {
      permissionPending.delete(pid);
      const perm = await requestPermission(pending.toolName, pending.entry);
      if (perm === 'block') {
        window.__currentAbort.abort();
        throw new PermissionDeniedError(pending.toolName);
      }
      if (perm === 'allow-all') {
        window.__settings.requireToolPermission = false;
        window.electron.invoke('settings:save', window.__settings).catch(() => {});
        addToast('⚠ Tool permissions disabled — Bare will no longer ask', 'error', 4000);
      }
      permissionCheckedToolIds.add(pid);
    }

    /* --- Context handoff (preemptive, llama.cpp only) --- */
    if (!['ollama', 'vllm'].includes(window.__settings?.serverType) && needsHandoff(window.__currentCtxPct)) {
      try {
        await runHandoff(history, chat, scrollToBottom);
        handoffFails = 0;
      } catch (handoffErr) {
        // No stub pass to fall back to any more: fall through to the normal
        // request (the server may still accept it), and stop after a few
        // failures rather than re-attempting every iteration forever.
        console.warn('[HANDOFF] Failed:', handoffErr.message);
        handoffFails++;
        if (handoffFails >= MAX_HANDOFF_FAILS) {
          const errorMsg = friendlyError(handoffErr);
          logErrorMessage(errorMsg);
          const div = document.createElement('div');
          div.className = 'chat-item msg ai markdown-content';
          div.textContent = `Context handoff failed ${handoffFails} times — ${errorMsg}`;
          chat.appendChild(div);
          break;
        }
      }
    }

    const messages = await buildMessages(history);
    const currentAbort = new AbortController();
    window.__currentAbort = currentAbort;
    window.__abortReason = null; // clear any stale interrupt flag from a prior iteration

    try {

      /* --- fetch with timeout --- */
      // Capture THIS iteration's controller: if the fetch is aborted before
      // headers arrive (e.g. a steering interrupt), this timer is never
      // cleared and must not be able to abort a later iteration's stream.
      const FETCH_TIMEOUT_MS = 120000;
      const timeoutId = setTimeout(() => { currentAbort.abort(); }, FETCH_TIMEOUT_MS);

      const body = { messages, stream: true, tools, ...getBodyExtras() };
      const model = getModelParam();
      if (model) body.model = model;

      const res = await fetch(getApiUrl() + getEndpoint(), {
        method: 'POST',
        headers: getApiHeaders(),
        body: JSON.stringify(body),
        signal: window.__currentAbort.signal,
      });

      if (!res.ok) {
        const errorBody = await res.text().catch(() => '');
        throw new Error(
          `Server error ${res.status} (${res.statusText})${authHint(res.status)}${errorBody ? ' — ' + errorBody.trim() : ''}`
        );
      }

      clearTimeout(timeoutId);

      /* --- consume SSE events --- */
      for await (const event of parseSSE(res.body)) {
        if (event.type === 'done') {
          finishReason = event.finishReason;

          // Stream ended — resolve any pending permissions now
          for (const [pid, pending] of permissionPending) {
            await resolvePendingPermission(pid, pending);
          }

          break;
        }

        /* --- reasoning --- */
        if (event.type === 'reasoning') {
          hasThinking = true;
          if (!isServerThinking) {
            isServerThinking = true;
            // Switch quiet status from "Processing..." to "Thinking..." in non-verbose mode
            if (!window.__settings?.verbose) {
              showQuietStatus('Thinking...');
            }
          }
          thinkText += event.text;
        }

        /* --- assistant text --- */
        if (event.type === 'content') {
          if (isServerThinking) isServerThinking = false;

          // Hide quiet status when LLM text starts streaming
          hideQuietStatus();

          if (!hasThinking && think?.details) {
            think.details.remove();
            think.details = null;
          }

          assistantText += event.text;

          if (!assistantMessageDiv) {
            assistantMessageDiv = document.createElement('div');
            assistantMessageDiv.className = 'chat-item msg ai markdown-content';
            assistantMessageDiv.dataset.seq = ++window.__seq;
            assistantMessageDiv.dataset.order = ++lastOrder;
            chat.insertBefore(assistantMessageDiv, think?.details?.nextSibling || null);
          }

          scheduleUpdate(() => {
            if (assistantMessageDiv) {
              try {
                renderMarkdownTo(assistantMessageDiv, assistantText);
              } catch (e) {
                assistantMessageDiv.innerHTML = `<pre style="white-space: pre-wrap;">${escHtml(assistantText)}</pre>`;
              }
              scrollToBottom();
            }
          });
        }

        /* --- tool calls --- */
        if (event.type === 'tool_call') {
          if (isServerThinking) isServerThinking = false;

          if (!hasThinking && think?.details) {
            think.details.remove();
            think.details = null;
          }

          let entry = activeToolCalls.get(event.index);
          if (!entry) {
            entry = { id: '', name: '', partialArgs: '' };
            activeToolCalls.set(event.index, entry);
          }
          if (event.id) entry.id = event.id;
          if (event.name) entry.name = event.name;
          if (event.arguments) entry.partialArgs += event.arguments;

          /* --- early permission gate (delayed toast so args can arrive) --- */
          if (entry.id && entry.name && !permissionCheckedToolIds.has(entry.id)) {
            if (window.__settings?.requireToolPermission !== false && needsPermission(entry.name)) {
              // First time seeing this tool — record it and keep collecting args
              if (!permissionPending.has(entry.id)) {
                permissionPending.set(entry.id, { toolName: entry.name, entry, seenAt: Date.now() });
              }
            }
          }

          // Check if any pending permission has waited long enough — show toast
          for (const [pid, pending] of permissionPending) {
            if (Date.now() - pending.seenAt >= PERMISSION_DELAY || finishReason) {
              await resolvePendingPermission(pid, pending);
              break; // one at a time
            }
          }

          /* --- create live UI block (registry-driven) --- */
          if (entry.id && entry.name && !toolUIBlocks.has(entry.id)) {
            const handler = UIRegistry.get(entry.name) || GENERIC_HANDLER;
            const uiBlock = handler.create(entry, ++lastOrder);
            toolUIBlocks.set(entry.id, uiBlock);
            scrollToBottom();
          }

          /* --- update live UI as args stream (registry-driven) --- */
          if (toolUIBlocks.has(entry.id)) {
            const uiBlock = toolUIBlocks.get(entry.id);
            const handler = UIRegistry.get(entry.name) || GENERIC_HANDLER;
            if (handler.update) handler.update(uiBlock, entry);
          }
        }

        /* --- update thinking block --- */
        if (isServerThinking || thinkText) {
          hasThinking = true;
          if (think) {
            think._rawContent = thinkText;
            // Throttled to one frame: with the block open by default a write
            // per reasoning chunk would re-render the entire trace each time.
            scheduleLazyRender(think, think.content);
          }
          scrollToBottom();

          if (think) {
            if (isServerThinking) {
              if (think.summary.textContent !== 'Thinking...') {
                think.summary.textContent = 'Thinking...';
                think.summary.classList.add('pulsing');
                think.summary.classList.remove('processing');
              }
            } else {
              if (think.summary.textContent !== 'Thought Process') {
                think.summary.textContent = 'Thought Process';
                think.summary.classList.remove('pulsing');
                think.summary.classList.remove('processing');
              }
            }
          }
        }

        if (event.type === 'tool_call') scrollToBottom();
      }

      crashRetries = 0;

      const hasParserBug = detectParserBug(thinkText, assistantText);

      if (!finishReason) {
        throw new Error('Stream terminated prematurely without a finish_reason.');
      }

      if (finishReason === 'length') {
        throw new Error('Response truncated (hit max token limit). Retrying...');
      }

      if (finishReason === 'content_filter') {
        throw new Error('Response was content-filtered. Retrying...');
      }

      /* --- Parse tool args, salvage leaked reasoning, sweep content leaks --- */
      const { completedToolCalls: finalized, assistantText: _at, leakedThinking } = finalizeToolCalls(
        activeToolCalls, assistantText,
      );
      assistantText = _at;
      if (leakedThinking) {
        thinkText += (thinkText ? '\n\n' : '') + leakedThinking;
        hasThinking = true;
      }
      for (const tc of finalized) completedToolCalls.push(tc);

      /* --- 3. Finalize thinking block --- */
      // This now safely captures ALL swept-up thinkText from steps 1 and 2!
      if (think?.details) {
        think.summary.classList.remove('pulsing');
        if (hasThinking || thinkText.trim()) {
          think._rawContent = thinkText.trim();
          think.summary.textContent = 'Thought Process';
          think.summary.classList.remove('processing');
          // Reasoning is finished — fold the block back up. Must run before
          // logThink below: that records _isOpen so history replays collapsed.
          collapseThinkBlock(think);
        } else {
          think.details.remove();
          think.details = null;
        }
      }

      // Final cleanup check for empty thought blocks
      if (!hasThinking && think?.details) think.details.remove();

      /* --- finalize assistant text --- */
      let displayText = assistantText.trim();
      if (displayText) {
        if (!assistantMessageDiv) {
          assistantMessageDiv = document.createElement('div');
          assistantMessageDiv.className = 'chat-item msg ai markdown-content';
          assistantMessageDiv.dataset.seq = ++window.__seq;
          assistantMessageDiv.dataset.order = ++lastOrder;
          chat.insertBefore(assistantMessageDiv, think?.details?.nextSibling || null);
        }
        try {
          renderMarkdownTo(assistantMessageDiv, displayText);
        } catch (e) {
          assistantMessageDiv.innerHTML = `<pre style="white-space: pre-wrap;">${escHtml(displayText)}</pre>`;
        }
        addCopyButtons(assistantMessageDiv);
        scrollToBottom();
      } else if (assistantMessageDiv) {
        assistantMessageDiv.remove();
      }

      /* --- finish_task: detect it, but do NOT stop the loop here ---
         A model may batch finish_task together with real work (the system
         prompt explicitly encourages batching independent tool calls). The
         early return that used to live here broke that batch twice over:
           1. sibling calls (write/edit/bash) were never executed, so the
              work the agent believed it had done silently never happened;
           2. the assistant message was still pushed with a tool_calls entry
              for every call in the batch, but no role:"tool" result was ever
              appended for any of them - leaving history in a state that
              violates the tool-calling protocol. That state was then saved
              to disk and replayed on resume, and hit immediately whenever a
              steering message made the loop continue.
         The loop now terminates only after every call in the batch has run
         and every tool_call has a matching result - see the end of the
         execute block below. */
      const finishTool = completedToolCalls.find(tc => tc.name === 'finish_task');

      /* --- execute tool calls --- */
      if (completedToolCalls.length > 0) {
        // Log thinking BEFORE tool execution
        if (hasThinking || thinkText.trim()) {
          logThink(thinkText.trim(), !!think?._isOpen);
        }

        // Pre-update UI blocks with resolved args (verbose mode only)
        for (const tc of completedToolCalls) {
          const uiBlock = toolUIBlocks.get(tc.id);
          if (!uiBlock?.block) continue;

          const filePath = tc.args.path || 'unknown';
          const fn = filePath.split(/[/\\]/).pop();
          uiBlock.block.filePath = filePath;

          if (uiBlock.type === 'read') {
            uiBlock.block.offset = tc.args.offset ?? null;
            uiBlock.block.limit = tc.args.limit ?? null;
          }

          if (uiBlock.type === 'write') {
            if (!uiBlock.block.resolvedFilename) uiBlock.block.resolvedFilename = fn;
            if (tc.args.content) completeWriteBlock(uiBlock.block, tc.args.content);
          }
        }

        // Execute each tool call (generic + registry hooks)
        for (const tc of completedToolCalls) {
          if (executedToolIds.has(tc.id)) continue;
          executedToolIds.add(tc.id);

          const uiBlock = toolUIBlocks.get(tc.id);
          const handler = UIRegistry.get(tc.name) || GENERIC_HANDLER;

          const p = (async () => {
            try {
              // Pre-execution hooks (e.g., edit reads full file for diff)
              let execContext = {};
              if (handler.preExecute) {
                execContext = await handler.preExecute(tc);
              }

              // Execute the tool. currentAbort.signal makes the call
              // cancellable: Stop or a steering interrupt now tears it down in
              // the main process instead of leaving the loop blocked until the
              // tool happened to finish (a dev server, npm install, big grep).
              const result = await execTool(tc.name, tc.args, currentAbort.signal);

              // Post-execution UI update
              if (handler.complete) {
                handler.complete(uiBlock, result, tc, execContext);
              }

              return { toolCallId: tc.id, success: true, result };
            } catch (err) {
              // completeError runs inside the catch, so a throw in there would
              // reject this promise and take the whole batch with it. A UI
              // hook must never be able to kill the loop.
              try { handler.completeError?.(uiBlock, err, tc); } catch (e) {
                console.warn('[tool] completeError threw:', e);
              }
              // A cancel is not a failure of the loop. Report it as a tool
              // result so the agent is told and can retry, instead of letting
              // the abort escape and end the turn.
              return { toolCallId: tc.id, success: false,
                error: err && err.name === 'ToolCancelledError'
                  ? `${tc.name} was cancelled mid-call; nothing was lost, retry or move on.`
                  : err.message };
            }
          })();
          toolExecutions.push(p);
          toolExecIds.push(tc.id);
        }

        // allSettled, not all: one rejected call must not discard the results
        // of its siblings, and must not reject out to the loop's catch where
        // it would be counted as a crash.
        const settled = await Promise.allSettled(toolExecutions);
        const results = settled.map((s, i) => s.status === 'fulfilled'
          ? s.value
          : { toolCallId: toolExecIds[i], success: false, error: String(s.reason) });

        // Log assistant text BEFORE history push (matches DOM order: think → assistant → tools)
        if (assistantText.trim()) logAssistantText(assistantText.trim());
        history.push({
          role: 'assistant',
          content: buildAssistantContent(assistantText, thinkText),
          reasoning: thinkText.trim() || undefined,
          tool_calls: completedToolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          })),
        });

        for (let i = 0; i < completedToolCalls.length; i++) {
          const tc = completedToolCalls[i];
          const result = results.find(r => r.toolCallId === tc.id);
          let content = result?.success
            ? (result?.result || '')
            : (result?.error || 'Error: unknown');

          // Handle object results (e.g. { result: string, ui: string })
          if (typeof content === 'object' && content !== null && 'result' in content) {
            content = content.result;
          }

          content = sanitizeToolOutput(content);
          content = truncateToolOutput(content, tc.name === 'read');

          history.push({ role: 'tool', tool_call_id: tc.id, content });
        }

        toolUIBlocks.clear();
        toolExecutions.length = 0;
        executedToolIds.clear();
        completedToolCalls.length = 0;

        /* --- finish_task ends the loop, but only now: every sibling call
           above has really executed, and every tool_call in the assistant
           message now has a matching role:"tool" result. UI completion for
           the finish_task block itself was handled by its registry handler
           in the execution pass, same as any other tool. --- */
        if (finishTool) {
          // If the user typed a steering message during this turn, continue
          // so it gets injected at the top rather than being silently dropped.
          if (queuedMessages.length > 0) {
            continue;
          }
          break;
        }
      } else {
        if (!assistantText.trim() && !hasThinking && completedToolCalls.length === 0) {
          throw new Error('Empty response');
        }

        // Log in DOM order: think → assistant (not assistant → think)
        // This ensures renderChatFromLog re-renders in the correct visual order
        if (hasThinking || thinkText.trim()) {
          logThink(thinkText.trim(), !!think?._isOpen);
        }
        if (assistantText.trim()) logAssistantText(assistantText.trim());
        history.push({ 
          role: 'assistant', 
          content: buildAssistantContent(assistantText, thinkText),
          reasoning: thinkText.trim() || undefined,
        });

        /* --- safeguard: only thinking, no real content — reprompt to continue --- */
        if (!assistantText.trim()) {
          history.push({ role: 'user', content: 'An unexpected error occurred which stopped your output. Please continue.', _synthetic: true });
          continue;
        }

        // If the user typed a steering message during this turn, continue the loop
        // so it gets injected at the top rather than being silently dropped.
        if (queuedMessages.length > 0) {
          continue;
        }
        break;
      }

      /* --- checkpoint: save progress mid-loop so a crash/close doesn't lose it --- */
      if (!window.__session?.isTemporarySession) {
        saveFullSession(history, window.__eventLog || []).catch(() => {});
      }

    } catch (err) {

      if (err.name === 'PermissionDeniedError') {
        // User blocked a tool via permission toast — don't retry, just tell Bare and continue the loop
        if (think?.details) {
          try { think.details.remove(); } catch {}
        }
        // Push a user message informing Bare the tool was denied by the user
        const sysMsg = `Denied: ${err.message} (user declined permission)`;
        history.push({ role: 'user', content: `Tool call denied by the user: ${err.message}. Please mention this to the user and ask how they want to proceed.`, _synthetic: true });
        logSystemMessage(sysMsg);
        addMsg('system', sysMsg);
        continue;
      }

      if (err.name === 'AbortError') {
        // Read then clear the interrupt flag. A stop (isStreaming false)
        // always wins over an interrupt; a plain timeout sets no flag.
        const wasInterrupt = (window.__abortReason === 'interrupt');
        window.__abortReason = null;

        if (!isStreaming()) {
          /* --- user pressed stop: preserve what was streamed so far --- */
          salvagePartialStream({ activeToolCalls, assistantText, thinkText, history, think, assistantMessageDiv });
          const sysMsg = 'Generation stopped by user';
          logSystemMessage(sysMsg);
          addMsg('system', sysMsg);
          break;
        } else if (wasInterrupt) {
          /* --- steering interrupt: salvage the partial turn, then continue
               so the just-queued message is injected at the top of the next
               iteration (stop-then-submit in one action) --- */
          salvagePartialStream({ activeToolCalls, assistantText, thinkText, history, think, assistantMessageDiv });
          continue;
        } else {
          err = new Error('Connection timed out after 120 seconds.');
        }
      }

      /* --- Context overflow: truncate and retry (not a crash) --- */
      const isContextOverflow = err.message.toLowerCase().includes('exceeds') &&
        (err.message.toLowerCase().includes('context') || err.message.toLowerCase().includes('token'));
      if (isContextOverflow) {
        // The 90% estimate is a 1s poll, so it can lag. A handoff is the
        // only mechanism left that frees context, so use it here too;
        // if it fails, fall through to the crash-retry path below.
        console.log('[CTX OVERFLOW] Server rejected request — handing off and retrying...');
        saveFullSession(history, window.__eventLog || []).catch(() => {});
        try {
          await runHandoff(history, chat, scrollToBottom);
          handoffFails = 0;
          if (think?.details) {
            try { think.details.remove(); } catch {}
          }
          continue; // Retry with the fresh post-handoff history
        } catch (handoffErr) {
          console.warn('[CTX OVERFLOW] Handoff failed, falling back to crash retry:', handoffErr.message);
        }
      }

      crashRetries++;

      // For connection errors, don't retry — just show the message
      const isConnectionError = err.message.toLowerCase().includes('failed to fetch')
        || err.message.toLowerCase().includes('networkerror')
        || err.message.toLowerCase().includes('connection refused');

      // Never retry permission-denied errors
      const isPermissionDenied = err.message.toLowerCase().includes('permission denied') || err.message.toLowerCase().includes('denied by the user');
      const shouldRetry = isConnectionError || isPermissionDenied ? false : crashRetries < MAX_CRASH_RETRIES;

      if (shouldRetry) {
        try {
          await handleCrashRecovery(err, MAX_CRASH_RETRIES, activeToolCalls, assistantText, thinkText, think, crashRetries, history, chat, scrollToBottom);
        } catch (recoveryErr) {
          console.error('[RECOVERY FAILED] handleCrashRecovery threw:', recoveryErr);
        }
        if (think?.details) {
          try { think.details.remove(); } catch {}
        }
        continue;
      }

      const errorMsg = friendlyError(err);
      logErrorMessage(errorMsg);
      const div = document.createElement('div');
      div.className = 'chat-item msg ai markdown-content';
      div.textContent = errorMsg;
      div.style.color = getComputedStyle(document.documentElement).getPropertyValue('--text-tert').trim();
      chat.appendChild(div);

      if (think?.details) think.details.remove();
      break;

    } finally {
      // No-op on the success path — the execute block already cleared this.
      removeIncompleteToolBlocks(toolUIBlocks);
      try { window.resumeContextBar(); } catch (e) { console.warn('resumeContextBar error:', e); }
    }
  }

  window.__currentAbort = null;
  setIsStreaming(false);
  stopBtn.classList.remove('visible');
  scrollToBottom();

  // Persist session after each completed turn. Awaited so the final state is
  // durable before we declare the turn done — previously a fire-and-forget
  // save raced app teardown when the window was closed right after a task
  // finished, silently losing the last turns.
  try {
    if (window.saveSession) await window.saveSession();
    // The completed turn is fully on disk now — drop the mid-loop checkpoint
    // so a stale copy can never resurface and hijack a later restart.
    await window.electron.invoke('session:clear-full').catch(() => {});
  } catch (e) {
    // Save failed — keep the checkpoint as the safety net for the restart.
    console.error('Final session save failed (checkpoint kept):', e);
  }
}
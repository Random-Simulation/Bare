'use strict';
/* ------------------------------------------------------------------
 * executor-host.cjs — owns the resident executor from the main process.
 *
 * Responsibilities: spawn it, keep it connected, route tool calls over
 * the pipe, and — critically — degrade to the old in-process path if the
 * executor is missing or dies. A harness whose tool layer can hard-fail
 * is worse than one that is merely slow, so every failure mode here
 * falls back rather than throwing.
 * ------------------------------------------------------------------ */

const net = require('net');
const cp = require('child_process');
const path = require('path');
const crypto = require('crypto');

const EXECUTOR = path.join(__dirname, 'executor.cjs');

// Generated at module load, NOT inside connect(): start() spawns the
// executor before connect() ever runs, so a pipeName assigned in connect()
// left the child listening on the literal string "null" while the client
// dialled a random name that nothing was bound to. Every call then fell
// back to the in-process path and the executor looked installed but did
// nothing.
let pipeName = '\\\\.\\pipe\\bare-exec-' + crypto.randomBytes(6).toString('hex');
let sock = null;
let ready = false;
let seq = 0;
let disabled = false;          // set after repeated failures; back to in-process
let failures = 0;

const pending = new Map();     // id -> { resolve, reject }
// Set by main.js. Frames with an `event` field carry news about work that
// outlived its call (a proc job exiting) and have no id to answer.
let eventHandler = null;

/* ------------------------------------------------------------------ */
/* Connection                                                           */
/* ------------------------------------------------------------------ */

function connect() {
	return new Promise((resolve, reject) => {
		const s = net.connect(pipeName);
		s.on('connect', () => { sock = s; ready = true; failures = 0; resolve(true); });
		s.on('error', () => { s.destroy(); reject(new Error('pipe connect failed')); });

		let buf = Buffer.alloc(0);
		s.on('data', (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 4) {
				const len = buf.readUInt32LE(0);
				if (buf.length < 4 + len) break;
				const frame = buf.slice(4, 4 + len);
				buf = buf.slice(4 + len);
				let msg;
				try { msg = JSON.parse(frame.toString('utf8')); } catch { continue; }
				// Unsolicited: no pending entry to resolve, so it must be routed
				// before the lookup below would silently drop it.
				if (msg.event) {
					if (eventHandler) { try { eventHandler(msg); } catch (e) { console.warn('[executor] event handler threw:', e.message); } }
					continue;
				}
				const entry = pending.get(msg.id);
				if (!entry) continue;
				pending.delete(msg.id);
				if (msg.ok) entry.resolve(msg.value);
				else entry.reject(new Error(msg.error));
			}
		});
		s.on('close', () => {
			ready = false;
			sock = null;
			// Fail everything in flight rather than let the loop hang.
			for (const [, e] of pending) e.reject(new Error('executor closed'));
			pending.clear();
		});
	});
}

/** Spawn the executor. Fire-and-forget; calls become in-process until ready. */
function start(pluginsDir) {
	if (disabled) return;
	try {
		const child = cp.spawn(process.execPath, [EXECUTOR, pipeName, pluginsDir || '', '4'], {
			stdio: 'ignore',
			windowsHide: true,
			detached: process.platform !== 'win32',
		});
		child.unref();
		// Give it a moment to create the pipe, then connect.
		setTimeout(() => { connect().catch(() => {}); }, 150);
	} catch (e) {
		disabled = true;
	}
}

/* ------------------------------------------------------------------ */
/* Public API                                                           */
/* ------------------------------------------------------------------ */

/** True when a tool call can go over the pipe. */
function available() { return ready && !disabled; }

/**
 * Run a tool in the executor. Returns null when the executor is not
 * available, so the caller can fall back to in-process execution.
 */
function run(tool, args, workDir) {
	if (!available()) return null;
	const id = 'e' + (++seq);
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject });
		const body = Buffer.from(JSON.stringify({ id, tool, args, workDir }), 'utf8');
		const head = Buffer.alloc(4);
		head.writeUInt32LE(body.length, 0);
		try { sock.write(Buffer.concat([head, body])); }
		catch (e) {
			pending.delete(id);
			failures++;
			if (failures > 5) disabled = true;
			reject(e);
		}
	});
}

/** Ask the executor to abandon one in-flight call. */
function cancel(id) {
	if (!available() || !sock) return;
	try {
		const body = Buffer.from(JSON.stringify({ id, cancel: true }), 'utf8');
		const head = Buffer.alloc(4);
		head.writeUInt32LE(body.length, 0);
		sock.write(Buffer.concat([head, body]));
	} catch { /* gone */ }
}

/** Tell the executor to re-read the plugins dir (plugin watcher hook). */
function reload() {
	if (!available()) return;
	try { sock.write(Buffer.alloc(4)); } catch { /* gone */ }
}

/** Register the handler for unsolicited executor events. */
function setEventHandler(fn) { eventHandler = fn; }

module.exports = { start, run, cancel, reload, available, setEventHandler };

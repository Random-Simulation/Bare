/* ------------------------------------------------------------------ */
/* Saved session file management — all chats persisted as JSON files  */
/* ------------------------------------------------------------------ */

const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const sessionsDir = path.join(app.getPath("userData"), "sessions");
const lastSessionFile = path.join(app.getPath("userData"), "lastSessionId.json");
const INDEX_FILE = "index.json"; // lightweight id -> { title, createdAt } map

// In-memory copy of the index; keeps listSessions() at one small file read
// instead of parsing every session's full history/chatHtml/eventLog.
let _indexCache = null;

function _ensureDirs() {
  fs.mkdirSync(sessionsDir, { recursive: true });
}

function _sessionPath(id) {
  return path.join(sessionsDir, `${id}.json`);
}

function _indexPath() {
  return path.join(sessionsDir, INDEX_FILE);
}

// Atomic write: land bytes in a sibling .tmp file, then rename over the
// target. rename is atomic on NTFS/POSIX, so a kill/power-loss mid-write can
// never leave a truncated (unparseable) session/checkpoint file behind — a
// corrupt file used to silently fail loadSession() and fork the conversation
// onto a new session id, orphaning the old entry in the history modal.
function atomicWrite(fp, data) {
  const tmp = fp + ".tmp";
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, fp);
}

function _loadIndex() {
  if (_indexCache) return _indexCache;
  _indexCache = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(_indexPath(), "utf8"));
    for (const [id, meta] of Object.entries(data)) {
      if (meta && typeof meta === "object") _indexCache.set(id, meta);
    }
  } catch { /* no index yet — built lazily by listSessions() */ }
  return _indexCache;
}

function _saveIndex() {
  try {
    atomicWrite(_indexPath(), JSON.stringify(Object.fromEntries(_indexCache)));
  } catch (e) { console.error("Failed to save session index:", e); }
}

// ── Last-session tracking ──

function _saveLastSessionId(id) {
  try { atomicWrite(lastSessionFile, JSON.stringify({ id })); }
  catch (e) { console.error("Failed to save last session ID:", e); }
}

/** Point the restart pointer at a specific session (e.g. when the user opens
 *  an older chat from the history modal, the restarted app should come back
 *  to that same chat, not whatever was last auto-saved). */
function setLastSessionId(id) {
  if (!id) return;
  _saveLastSessionId(id);
}

/** Title of a saved session from the index (null if unknown). */
function getSessionTitle(id) {
  return _loadIndex().get(id)?.title || null;
}

function _loadLastSessionId() {
  try {
    if (fs.existsSync(lastSessionFile)) {
      return JSON.parse(fs.readFileSync(lastSessionFile, "utf8")).id || null;
    }
  } catch (e) { console.error("Failed to load last session ID:", e); }
  return null;
}

function clearLastSession() {
  try {
    if (fs.existsSync(lastSessionFile)) fs.unlinkSync(lastSessionFile);
  } catch (e) { console.error("Failed to clear last session:", e); }
}

// ── Session CRUD ──

function listSessions() {
  _ensureDirs();
  try {
    const index = _loadIndex();
    let dirty = false;

    const files = fs.readdirSync(sessionsDir).filter(f => f.endsWith(".json") && f !== INDEX_FILE);
    const onDisk = new Set(files.map(f => f.replace(".json", "")));

    // Drop index entries whose file no longer exists.
    for (const id of [...index.keys()]) {
      if (!onDisk.has(id)) { index.delete(id); dirty = true; }
    }

    const sessions = [];
    for (const file of files) {
      const id = file.replace(".json", "");
      let meta = index.get(id);
      if (!meta) {
        // Unknown file (legacy or added manually) — parse once, then index it.
        try {
          const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), "utf8"));
          meta = { title: data.title || "Untitled", createdAt: data.createdAt, updatedAt: data.updatedAt };
          index.set(id, meta);
          dirty = true;
        } catch { /* skip corrupt files */ }
      }
      if (meta) {
        // Sessions saved before updatedAt existed fall back to file mtime —
        // cheap, and keeps the modal's ordering truthful for old files.
        let updatedAt = meta.updatedAt;
        if (!updatedAt) {
          try { updatedAt = fs.statSync(path.join(sessionsDir, file)).mtime.toISOString(); }
          catch { updatedAt = meta.createdAt; }
        }
        sessions.push({ id, title: meta.title, createdAt: meta.createdAt, updatedAt });
      }
    }

    if (dirty) _saveIndex();
    // Sort by most recently *updated*, not created — a session resumed weeks
    // later should surface at the top of the modal.
    sessions.sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt));
    return sessions;
  } catch (e) {
    console.error("Failed to list sessions:", e);
    return [];
  }
}

function loadSession(id) {
  try {
    const fp = _sessionPath(id);
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch (e) { console.error("Failed to load session:", e); }
  return null;
}

function saveSession({ id, title, history, chatHtml, eventLog }) {
  _ensureDirs();
  try {
    const fp = _sessionPath(id);
    const index = _loadIndex();
    // createdAt normally comes from the index — no need to re-read/parse the
    // full (potentially large) session file.
    let createdAt = index.get(id)?.createdAt;
    if (!createdAt && fs.existsSync(fp)) {
      try {
        const existing = JSON.parse(fs.readFileSync(fp, "utf8"));
        createdAt = existing.createdAt; // legacy file not in index yet
      } catch { /* use new timestamp */ }
    }
    createdAt = createdAt || new Date().toISOString();
    const updatedAt = new Date().toISOString();
    // Never let a titleless save wipe an established title.
    const finalTitle = title || index.get(id)?.title || "Untitled";
    atomicWrite(fp, JSON.stringify({
      id, title: finalTitle, createdAt, updatedAt, history, chatHtml, eventLog,
    }));
    index.set(id, { title: finalTitle, createdAt, updatedAt });
    _saveIndex();
    _saveLastSessionId(id);
  } catch (e) { console.error("Failed to save session:", e); }
}

function deleteSession(id) {
  try {
    const fp = _sessionPath(id);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    const index = _loadIndex();
    if (index.delete(id)) _saveIndex();
  } catch (e) { console.error("Failed to delete session:", e); }
}

function newSessionId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function loadLastSession() {
  const lastId = _loadLastSessionId();
  if (!lastId) return null;
  return loadSession(lastId);
}

module.exports = { listSessions, loadSession, saveSession, deleteSession, newSessionId, loadLastSession, clearLastSession, setLastSessionId, getSessionTitle, atomicWrite };

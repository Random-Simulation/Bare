const { app, BrowserWindow, ipcMain, dialog, nativeTheme, session, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const pluginLoader = require("./plugin-loader");
const sandbox = require("./sandbox");
const { validateToolExecution } = require("./safety");
const sessions = require("./sessions.cjs");
const titleGen = require("./title-gen.cjs");
const executor = require("./executor-host.cjs");

// ============================================================================
// Constants
// ============================================================================

const RESOURCES = __dirname;
const isWin = process.platform === "win32"; // custom titleBar only on Windows

// User data directory: app.getPath('userData') already includes the app name.
// Windows: %APPDATA%/bare  |  macOS: ~/Library/Application Support/bare  |  Linux: ~/.config/bare
// Stores: bare.json, tool-plugin-template.js, Plugins/
const userDataDir = app.getPath('userData');

// User plugins directory — this is where all tools live (core + custom).
// On first launch, bundled core plugins are copied here from the project's plugins/ folder.
const userPluginsDir = path.join(userDataDir, 'Plugins');

// ============================================================================
// State
// ============================================================================

let win = null;
// All persistent data lives in userDataDir (%APPDATA%/bare on Windows).
const sessionFile = path.join(userDataDir, "session.json");
const settingsFile = path.join(userDataDir, "bare.json");

/** Default settings — written to settingsFile on first launch or if deleted */
const DEFAULT_SETTINGS = {
	serverType: 'llamacpp',
	serverHost: '127.0.0.1',
	serverPort: '8080',
	apiKey: '',
	model: '',
	theme: 'light',
	restrictToWorkDir: false,
	readOnly: false,
	requireToolPermission: true,
	verbose: true,
	workdirWarningDismissed: false,
	permWarningDismissed: false,
	restrictPromptDismissed: false,
	workDir: '',
};

/** Ensure settings file exists with defaults if missing */
function ensureSettingsFile() {
	if (!fs.existsSync(settingsFile)) {
		try {
			fs.writeFileSync(settingsFile, JSON.stringify({ settings: DEFAULT_SETTINGS }, null, 2), 'utf8');
			console.log('[init] created', settingsFile, 'with defaults');
		} catch (e) {
			console.warn('[init] failed to create settings file:', e.message);
		}
	}
}

/** Copy a bundled file to userDataDir. If force is true, always overwrite (reference files). */
function copyBundledFile(basename, force) {
	const src = path.join(RESOURCES, basename);
	const dst = path.join(userDataDir, basename);
	if (fs.existsSync(src) && (!fs.existsSync(dst) || force)) {
		try {
			fs.copyFileSync(src, dst);
			console.log('[init] copied', basename, 'to', userDataDir);
		} catch (e) {
			console.warn('[init] failed to copy', basename, ':', e.message);
		}
	}
}

/**
 * Copy bundled core plugins from the project's plugins/ folder to the user data Plugins/ dir.
 * Runs on every launch (not just first) so plugin updates propagate to existing profiles.
 *
 * Recursive walk so plugins that live in subfolders — e.g. webfetch.js / webscan.js /
 * websearch.js which do `require("./weblib")` against the plugins/weblib/ subfolder —
 * land intact in the user profile. A flat .js-only copy silently dropped those
 * subfolders and every dependent plugin then failed at require() time.
 *
 * Deliberate semantics:
 *   - Bundled files always overwrite their counterparts (updates win).
 *   - Files that exist only in the user's Plugins dir (custom plugins) are NEVER
 *     touched, because the walk only enumerates what's in the bundled source tree.
 *   - Uses readdirSync / statSync / copyFileSync / mkdirSync (not fs.cpSync) so it
 *     behaves identically whether bundledDir is a plain folder in dev or an
 *     asar-mounted path inside a packaged electron-builder build.
 */
function copyBundledPlugins() {
	const bundledDir = path.join(RESOURCES, 'plugins');
	if (!fs.existsSync(bundledDir)) {
		console.warn('[init] no bundled plugins directory at', bundledDir);
		return;
	}

	// Ensure user plugins directory exists
	fs.mkdirSync(userPluginsDir, { recursive: true });

	let copied = 0;
	const walk = (srcDir, dstDir) => {
		let entries;
		try { entries = fs.readdirSync(srcDir); } catch (e) {
			console.warn('[init] failed to read', srcDir, ':', e.message);
			return;
		}
		for (const entry of entries) {
			const src = path.join(srcDir, entry);
			const dst = path.join(dstDir, entry);
			let st;
			try { st = fs.statSync(src); } catch { continue; }

			if (st.isDirectory()) {
				try {
					fs.mkdirSync(dst, { recursive: true });
					walk(src, dst);
				} catch (e) {
					console.warn('[init] failed to copy dir', entry, ':', e.message);
				}
			} else if (st.isFile()) {
				try {
					fs.copyFileSync(src, dst);   // bundled always wins on collision
					copied++;
				} catch (e) {
					console.warn('[init] failed to copy plugin', entry, ':', e.message);
				}
			}
			// symlinks / special files: intentionally skipped
		}
	};
	walk(bundledDir, userPluginsDir);
	console.log(`[init] synced ${copied} bundled plugin file(s) to`, userPluginsDir);
}

/** Ensure user data dir exists and re-sync bundled files/plugins on every launch */
function ensureUserData() {
	fs.mkdirSync(userDataDir, { recursive: true });

	ensureSettingsFile();
	copyBundledFile("tool-plugin-template.js", true);  // always overwrite (reference spec)
	writeDefaultFile("system-prompt-addition.md", "You are Bare, an autonomous system agent.");

	// Copy bundled core plugins to user data (always overwrite so updates propagate)
	copyBundledPlugins();
}

/** Write a default file to userDataDir if it doesn't exist yet */
function writeDefaultFile(basename, content) {
	const dst = path.join(userDataDir, basename);
	if (!fs.existsSync(dst)) {
		try {
			fs.writeFileSync(dst, content, 'utf8');
			console.log('[init] created', basename, 'in', userDataDir);
		} catch (e) {
			console.warn('[init] failed to create', basename, ':', e.message);
		}
	}
}

/** Path to the tool plugin template in userDataDir */
function getTemplatePath() {
	return path.join(userDataDir, "tool-plugin-template.js");
}

// Load workDir from settings. Falls back to empty string (renderer will prompt user).
function loadWorkDir() {
	const settings = loadSettings();
	return settings?.workDir || '';
}

let workDir = loadWorkDir();

/** Save workDir to bare.json and sync to renderer */
function saveWorkDir(dir) {
	try {
		const current = loadSettings() || { ...DEFAULT_SETTINGS };
		current.workDir = dir;
		fs.writeFileSync(settingsFile, JSON.stringify({ settings: current }, null, 2), "utf8");
		console.log('[main] saveWorkDir wrote', dir, 'to', settingsFile);
		// Notify renderer of the change so window.__settings stays in sync
		if (win && !win.isDestroyed()) {
			win.webContents.send('settings:workdir-changed', dir);
		}
	} catch (e) { console.error('[main] saveWorkDir failed:', e); }
}

/** Load current settings from bare.json (auto-creates with defaults if missing) */
let _settingsParseErrorLogged = false;
function loadSettings() {
	try {
		if (fs.existsSync(settingsFile)) {
			const raw = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
			// Normal structure: { settings: { ... } }
			if (raw.settings && typeof raw.settings === 'object') {
				return raw.settings;
			}
			// Corrupted: user may have deleted the "settings" wrapper.
			// If the top-level looks like a settings object (has known keys), recover it.
			if (raw.serverType !== undefined || raw.workDir !== undefined || raw.theme !== undefined) {
				if (!_settingsParseErrorLogged) {
					console.log('[settings] recovered bare.json (missing settings wrapper) — values preserved');
					_settingsParseErrorLogged = true;
				}
				return { ...DEFAULT_SETTINGS, ...raw };
			}
		}
	} catch (e) {
		// Invalid JSON — back up corrupt file and recreate
		if (fs.existsSync(settingsFile) && !_settingsParseErrorLogged) {
			try {
				const backupPath = settingsFile + '.backup';
				fs.copyFileSync(settingsFile, backupPath);
				console.log('[settings] invalid bare.json — backed up to', backupPath);
			} catch {} // ignore backup failures
			ensureSettingsFile();
			_settingsParseErrorLogged = true;
		}
		return { ...DEFAULT_SETTINGS };
	}
	// File missing — create with defaults
	ensureSettingsFile();
	return { ...DEFAULT_SETTINGS };
}

// ============================================================================
// Plugin lifecycle
// ============================================================================

ensureUserData();

// Point the plugin loader at the user data Plugins/ directory
pluginLoader.setPluginsDir(userPluginsDir);
console.log('[init] plugins directory:', userPluginsDir);

pluginLoader.loadPlugins();

// Resident executor: tool calls run in a long-lived process instead of on
// the main thread. Started after plugins are synced so it reads the final
// Plugins/ dir. Until its pipe is up, tool:execute falls back to the
// in-process path below, so startup is never blocked on it.
executor.start(userPluginsDir);

// A background job outlives the proc call that started it, so its exit is the
// first unsolicited news on the pipe. Forward it: the renderer queues the
// result as a message and wakes the loop if the turn has already ended.
executor.setEventHandler((msg) => {
	if (win && !win.isDestroyed()) win.webContents.send('proc:finished', msg);
});

pluginLoader.watchPlugins(() => {
	executor.reload();
	if (win && !win.isDestroyed()) {
		win.webContents.send("tools:changed");
	}
}); // async, fire-and-forget

// ============================================================================
// Cancellable tool execution
// ============================================================================

/**
 * In-flight tool calls: callId -> { ctrl: AbortController, toolName }.
 *
 * Before this, pressing Stop only aborted the HTTP stream - a tool that was
 * already running (npm install, a dev server, a huge grep) kept the loop
 * waiting and could not be interrupted at all.
 *
 * The renderer passes a callId with every execution and calls tool:cancel
 * with it, which aborts this controller. Plugins receive it as ctx.signal and
 * are free to ignore it (all existing ones did until bash opted in), so this
 * stays backwards compatible with third-party tools. Tools that never opt in
 * are at least abandoned by the renderer, so Stop still returns control.
 */
const runningTools = new Map();

/** Abort one call (callId), or every call when callId is omitted. */
function cancelRunningTools(callId) {
	const ids = callId === undefined ? [...runningTools.keys()] : [callId];
	let cancelled = 0;
	for (const id of ids) {
		const entry = runningTools.get(id);
		if (!entry) continue;
		try { entry.ctrl.abort(new Error('Cancelled by user')); } catch { /* already aborted */ }
		cancelled++;
	}
	return cancelled;
}

// ============================================================================
// IPC handlers
// ============================================================================

ipcMain.handle("tool:execute", async (_event, toolName, args, callId) => {
	const plugins = pluginLoader.getPlugins();
	const plugin = plugins.get(toolName);
	if (!plugin) throw new Error(`Unknown tool: ${toolName}`);

	// All safety checks are in safety.js
	const settings = loadSettings();
	const blocked = validateToolExecution(toolName, args, settings, workDir);
	if (blocked) throw new Error(blocked);

	const ctrl = new AbortController();
	if (callId) runningTools.set(callId, { ctrl, toolName });

	// Fast path: run in the resident executor. Returns null when the pipe is
	// not up yet or has been disabled after repeated failures, in which case
	// we fall through to the original in-process execution untouched.
	const remote = executor.run(toolName, args, workDir);
	if (remote) {
		try {
			return await remote;
		} catch (e) {
			// A transport failure is not a tool failure — retry locally once so
			// a dropped pipe costs latency, not a lost turn.
			if (String(e.message).includes('executor')) {
				// fall through
			} else {
				throw e;
			}
		}
	}

	try {
		return await plugin.execute(args, {
			workDir,
			settingsFile,
			templatePath: getTemplatePath(),
			userDataDir,
			signal: ctrl.signal,   // long-running tools may observe this and stop
			// Parity with the executor path: a background job started here can
			// still report its exit back to the renderer.
			emit: (obj) => {
				if (win && !win.isDestroyed()) win.webContents.send('proc:finished', obj);
			},
		});
	} finally {
		if (callId) runningTools.delete(callId);
	}
});

// Cancel a running tool call. Safe to call for a call that already finished
// (returns 0). Pass no callId to cancel everything that is running.
ipcMain.handle("tool:cancel", async (_event, callId) => {
	return cancelRunningTools(callId);
});

ipcMain.handle("tools:get-schemas", async () => {
	return pluginLoader.getSchemas();
});

ipcMain.handle("app:template-path", async () => {
	return getTemplatePath();
});

// Return the user data directory path (used by read.js for whitelist)
ipcMain.handle("app:user-data-dir", async () => {
	return userDataDir;
});

// System prompt addition: read from user data file, fallback to inline default
ipcMain.handle("app:system-prompt-addition", async () => {
	const filePath = path.join(userDataDir, "system-prompt-addition.md");
	try {
		if (fs.existsSync(filePath)) {
			return fs.readFileSync(filePath, 'utf-8').trim();
		}
	} catch { /* ignore */ }
	return 'You are Bare, an autonomous system agent.';
});

ipcMain.handle("app:platform", async () => {
	return `${sandbox.OS_NAME} (${sandbox.DEFAULT_SHELL})`;
});

ipcMain.handle("fs:workdir", async (_event, newDir) => {
	if (newDir) {
		workDir = newDir;
		saveWorkDir(newDir);
	}
	return workDir;
});

ipcMain.handle("fs:pick-folder", async () => {
	if (!win) return workDir;
	const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"], defaultPath: workDir });
	console.log('[main] fs:pick-folder result:', result.canceled ? 'canceled' : result.filePaths[0]);
	if (!result.canceled && result.filePaths.length > 0) {
		workDir = result.filePaths[0];
		saveWorkDir(workDir);
		return workDir;
	}
	// Return null when canceled so renderer knows to stay on the prompt
	return null;
});

// -- Session persistence --

function _save(data) {
	try {
		sessions.atomicWrite(sessionFile, JSON.stringify(data));
	} catch (e) {
		console.error("Failed to save session:", e);
	}
}

ipcMain.handle("session:save", async (_event, data) => { _save(data); });

ipcMain.handle("session:load", async () => {
	try {
		if (fs.existsSync(sessionFile)) {
			return JSON.parse(fs.readFileSync(sessionFile, "utf8"));
		}
	} catch (e) { console.error("Failed to load session:", e); }
	return null;
});

ipcMain.handle("session:clear", async () => {
	try {
		if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);
		// Also clear the full session dump if it exists
		const fullSessionFile = path.join(userDataDir, 'full_session.json');
		if (fs.existsSync(fullSessionFile)) fs.unlinkSync(fullSessionFile);
	} catch (e) { console.error("Failed to clear session:", e); }
});

ipcMain.handle("session:save-full", async (_event, data) => {
	try {
		const fullPath = path.join(userDataDir, 'full_session.json');
		// sessionId + savedAt let the startup restore decide whether this
		// checkpoint belongs to (and is fresher than) the last saved session —
		// instead of the old history.length rule, which truncation breaks.
		sessions.atomicWrite(fullPath, JSON.stringify({
			history: data.history,
			eventLog: data.eventLog || [],
			sessionId: data.sessionId || null,
			savedAt: data.savedAt || Date.now(),
		}));
	} catch (e) {
		console.error("Failed to save full session:", e);
	}
});

ipcMain.handle("session:load-full", () => {
	try {
		const fullPath = path.join(userDataDir, 'full_session.json');
		if (fs.existsSync(fullPath)) {
			return JSON.parse(fs.readFileSync(fullPath, "utf8"));
		}
	} catch (e) { console.error("Failed to load full session:", e); }
	return null;
});

ipcMain.handle("session:clear-full", () => {
	try {
		const fullPath = path.join(userDataDir, 'full_session.json');
		if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
	} catch (e) { console.error("Failed to clear full session:", e); }
});

// -- Saved conversation histories --

ipcMain.handle("sessions:list",       () => sessions.listSessions());
ipcMain.handle("sessions:load",       (_e, id) => sessions.loadSession(id));
ipcMain.handle("sessions:save",       (_e, d)  => sessions.saveSession(d));
ipcMain.handle("sessions:delete",     (_e, id) => sessions.deleteSession(id));
ipcMain.handle("sessions:new",        ()       => sessions.newSessionId());
ipcMain.handle("sessions:last",       ()       => sessions.loadLastSession());
ipcMain.handle("sessions:set-last",   (_e, id) => sessions.setLastSessionId(id));
ipcMain.handle("sessions:clear-last", ()       => sessions.clearLastSession());

// Synchronous flush on window unload. The loop-end saveSession() is an async
// fire-and-forget IPC; if the window closed right after a task finished, that
// final save could race app teardown and never reach disk. beforeunload in the
// renderer calls this sendSync handler, which blocks the renderer until every
// byte is on disk (sessions file + mid-loop checkpoint).
ipcMain.on("session:flush-sync", (event, data) => {
	try {
		const fullPath = path.join(userDataDir, 'full_session.json');
		sessions.atomicWrite(fullPath, JSON.stringify({
			history: data.history,
			eventLog: data.eventLog || [],
			sessionId: data.id || null,
			savedAt: Date.now(),
		}));
		if (data.id) {
			sessions.saveSession({
				id: data.id,
				title: data.title || sessions.getSessionTitle(data.id) || "Untitled",
				history: data.history,
				chatHtml: data.chatHtml,
				eventLog: data.eventLog || [],
			});
		}
		event.returnValue = true;
	} catch (e) {
		console.error("Failed to flush session synchronously:", e);
		event.returnValue = false;
	}
});

ipcMain.handle("title:generate", async (_e, msg) => {
  try { return await titleGen.generateTitle(msg); }
  catch { return "Untitled Chat"; }
});

// -- Settings persistence --

ipcMain.handle("settings:save", async (_event, settings) => {
	try {
		// Always write { settings: ... } to prevent corruption from manual edits
		fs.writeFileSync(settingsFile, JSON.stringify({ settings }, null, 2), "utf8");
		console.log('[settings] saved to', settingsFile, 'workDir=', settings?.workDir);
	} catch (e) {
		console.error('[settings] save failed:', e);
		throw e;
	}
});

ipcMain.handle("settings:load", async () => { return loadSettings(); });

// -- Title bar overlay helpers — Windows only --

let _settingsOpen = false;  // tracks whether settings overlay is visible
let _tempMode = false;      // tracks whether temporary session mode is active

/** Compute overlay colours for a given theme and state */
function _overlayFor(theme, dim) {
	// Temporary session mode uses the pink background regardless of theme
	if (_tempMode) {
		if (dim) {
			return { color: "#ede6f5", symbolColor: "#7a6099" };
		}
		return { color: "#fff5f7", symbolColor: "#111111" };
	}
	const bg = theme === "dark" ? "#0d0d0d" : "#ffffff";
	const dimmedBg = theme === "dark" ? "#090909" : "#b3b3b3";
	if (dim) {
		return {
			color: dimmedBg,
			symbolColor: theme === "dark" ? "#555555" : "#777777",
		};
	}
	return {
		color: bg,
		symbolColor: theme === "dark" ? "#f5f5f5" : "#111111",
	};
}

/** Apply overlay using live state from renderer */
function _applyOverlay(theme) {
	if (!isWin || !win || win.isDestroyed()) return;
	const settings = loadSettings();
	const th = theme || settings?.theme || 'light';
	win.setTitleBarOverlay(_overlayFor(th, _settingsOpen));
}

ipcMain.handle("theme:apply", async (_event, { color, symbolColor, theme }) => {
	if (!isWin || !win || win.isDestroyed()) return;
	// If settings panel is open, re-dim instead of using normal colours
	if (_settingsOpen) {
		_applyOverlay(theme);
		return;
	}
	win.setTitleBarOverlay({ color, symbolColor });
});

ipcMain.handle("theme:dim", async (_event, { dim, theme }) => {
	if (!isWin || !win || win.isDestroyed()) return;
	_settingsOpen = !!dim;
	_applyOverlay(theme);
});

ipcMain.handle("titlebar:temp-mode", async (_event, { active }) => {
	if (!isWin || !win || win.isDestroyed()) return;
	_tempMode = !!active;
	_applyOverlay(null);
});

// ============================================================================
// App lifecycle
// ============================================================================

app.whenReady().then(() => {
	sandbox.load(settingsFile);

	const settings = loadSettings();
	const savedTheme = settings?.theme || (nativeTheme.shouldUseDarkColors ? "dark" : "light");

	const windowOpts = {
		width: 1200,
		height: 900,
		autoHideMenuBar: true,
		backgroundColor: savedTheme === "dark" ? "#0d0d0d" : "#ffffff",
		title: "bare",
		webPreferences: {
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: false,
			preload: path.join(RESOURCES, "preload.cjs"),
			session: session.fromPartition('bare-inmemory'),
		},
	};

	// Custom title bar (hidden + overlay) is Windows-only.
	// macOS/Linux get the native frame with autoHideMenuBar.
	if (isWin) {
		windowOpts.titleBarStyle = "hidden";
		const bg = savedTheme === "dark" ? "#0d0d0d" : "#ffffff";
		const sym = savedTheme === "dark" ? "#f5f5f5" : "#111111";
		windowOpts.titleBarOverlay = { color: bg, symbolColor: sym };
	}

	win = new BrowserWindow(windowOpts);

	// Pass saved theme as a query param so an inline script in <head>
	// can set data-theme synchronously before the first paint.
	const indexPath = path.join(RESOURCES, "index.html");
	const themedUrl = `file://${indexPath}?theme=${savedTheme}`;

	// ── Navigation hardening (defence in depth) ─────────────────────────────
	// This window's preload exposes tool:execute, which writes files and runs
	// shell commands. Whoever owns this window's document therefore owns that
	// bridge - and a top-level navigation keeps the same webContents (and so
	// the same preload). Before this, a link in model output was one click
	// away from handing a remote page that bridge.
	//
	// Only our own document may load here. Everything else is cancelled;
	// http(s) is handed to the real browser, which has no bridge and no file
	// system access. window.open is denied outright for the same reason
	// (Electron would otherwise create a new window carrying the preload).
	const normPath = (s) => path.normalize(String(s).replace(/\//g, '\\')).toLowerCase();
	const localPathOf = (url) => {
		const raw = String(url).replace(/^file:\/\/(localhost)?/i, '').split(/[?#]/)[0];
		try { return decodeURIComponent(raw); } catch { return raw; }
	};
	const isOwnDocument = (url) =>
		typeof url === 'string'
		&& /^file:/i.test(url)
		&& normPath(localPathOf(url)) === normPath(indexPath);

	win.webContents.on("will-navigate", (event, url) => {
		if (isOwnDocument(url)) return; // app load, reload, theme re-load
		event.preventDefault();
		if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
		console.warn('[security] blocked navigation to', String(url).slice(0, 300));
	});

	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
		else console.warn('[security] blocked window.open to', String(url).slice(0, 300));
		return { action: "deny" };
	});

	win.loadURL(themedUrl);

	win.webContents.on("before-input-event", (_event, { key }) => {
		if (key === "F10" || key === "F12") {
			win.webContents.toggleDevTools();
		}
	});

	// The renderer's in-memory state (temp mode, settings panel) is wiped on
	// any reload/navigation, so the main-process mirror of that state must be
	// reset too — otherwise the title bar overlay gets stuck on stale colours
	// (e.g. the temporary-session pink) after Ctrl+R.
	win.webContents.on("did-start-loading", () => {
		_settingsOpen = false;
		_tempMode = false;
		_applyOverlay(null);
	});

	// Warm up the Supra title model in a background worker thread (see
	// title-gen.cjs). Wait until the window has finished loading, then add
	// a delay, so the native binary load never contends with startup / first
	// paint. All heavy work happens off the main thread, so a slow load can
	// no longer freeze the UI.
	win.webContents.once("did-stop-loading", () => {
		setTimeout(() => { titleGen.ensureLoaded().catch(() => {}); }, 3000);
	});
});

app.on("will-quit", () => {
	// bash spawns detached on POSIX so it can kill the whole process group;
	// that also means children outlive us unless we stop them here.
	cancelRunningTools();
	titleGen.shutdown();
});
app.on("window-all-closed", () => app.quit());

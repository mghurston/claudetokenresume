// Claude Workbench desktop shell.
//
// Owns the window, the tray icon, the terminals, and the lifetime of the local
// server (server.mjs), which it runs as a child process under Electron's own
// Node. The UI is the server's page, loaded over loopback with tokens this
// process minted, so the shell can also call the server's API itself (the
// tray status and the "quit while work is running?" check both do).

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  shell,
  utilityProcess,
} = require("electron");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const APP_NAME = "Claude Workbench";
const APP_DIRECTORY = path.join(__dirname, "..");
const DATA_DIRECTORY =
  process.env.CLAUDE_STUDIO_DATA_DIR || path.join(os.homedir(), ".claude-workbench");
const LOG_FILE = path.join(DATA_DIRECTORY, "workbench.log");
const WINDOW_STATE_FILE = path.join(DATA_DIRECTORY, "window.json");
const LAUNCH_TOKEN = crypto.randomBytes(32).toString("base64url");
const SESSION_TOKEN = crypto.randomBytes(32).toString("base64url");
const RESTART_EXIT_CODE = 75;
const PORT_TAKEN_EXIT_CODE = 3;
const FIRST_PORT = Number(process.env.CLAUDE_WORKBENCH_PORT || 4180);

app.setName(APP_NAME);
// Chromium's profile lives with the rest of the app's data, so a second data
// folder (the end-to-end tests use one) is a fully separate instance.
app.setPath("userData", path.join(DATA_DIRECTORY, "electron"));
// For automated tests: run without putting a window on screen.
const HEADLESS = process.env.CLAUDE_WORKBENCH_HIDDEN === "1";
if (process.platform === "win32") {
  // Without this, Windows attributes notifications to "Electron".
  app.setAppUserModelId("com.mghurston.claude-workbench");
}

let serverProcess = null;
let serverPort = null;
let mainWindow = null;
let tray = null;
let quitting = false;
let trayHintShown = false;
let statusTimer = null;
let lastStatus = { running: 0, queued: 0, permissions: 0 };
const terminals = new Map();
// Which page (webContents id) opened each terminal, so a reload or a crash
// can close that page's shells instead of leaving them running unseen.
const terminalOwners = new Map();
const recentCrashes = [];

if (!app.requestSingleInstanceLock()) {
  // A second launch just brings the first one forward. Two shells would mean
  // two servers fighting over the same data folder.
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
}

function log(line) {
  try {
    fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[shell ${new Date().toISOString()}] ${line}\n`);
  } catch {
    // Logging must never take the app down.
  }
}

/**
 * Apps started from Finder get launchd's bare PATH, which does not include
 * wherever `claude`, `git` or Homebrew live. Ask the login shell once.
 */
function resolvedPath() {
  if (process.platform !== "darwin") {
    return process.env.PATH;
  }
  try {
    const loginShell = process.env.SHELL || "/bin/zsh";
    const output = execFileSync(loginShell, ["-ilc", 'printf "__PATH__%s" "$PATH"'], {
      encoding: "utf8",
      timeout: 5000,
    });
    const value = output.split("__PATH__").pop().trim();
    return value || process.env.PATH;
  } catch {
    return `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin:${os.homedir()}/.local/bin`;
  }
}
const PATH_VALUE = resolvedPath();

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port, "127.0.0.1");
  });
}

async function findFreePort(start) {
  for (let port = start; port < start + 50; port += 1) {
    if (await portIsFree(port)) return port;
  }
  throw new Error(`No free port between ${start} and ${start + 49}.`);
}

function origin() {
  return `http://127.0.0.1:${serverPort}`;
}

async function api(pathname, { method = "GET", body = null, timeoutMs = 4000 } = {}) {
  const response = await fetch(`${origin()}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${SESSION_TOKEN}`,
      Origin: origin(),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${pathname} answered ${response.status}`);
  return response.json();
}

async function waitForServer(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!serverProcess) return false;
    try {
      const response = await fetch(`${origin()}/api/ping`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return true;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function startServer({ keepPort = false } = {}) {
  if (!keepPort || !serverPort) {
    serverPort = await findFreePort(FIRST_PORT);
  }
  fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
  // A utility process, not `electron.exe` re-run as plain Node: that needs
  // the RunAsNode switch, which Electron's security guide says to turn off in
  // a shipped app because it lets anyone reuse the binary to run any script.
  const child = utilityProcess.fork(path.join(APP_DIRECTORY, "server.mjs"), [], {
    cwd: APP_DIRECTORY,
    serviceName: "Claude Workbench server",
    stdio: "pipe",
    env: {
      ...process.env,
      PATH: PATH_VALUE,
      NODE_NO_WARNINGS: "1",
      CLAUDE_WORKBENCH_DESKTOP: "1",
      CLAUDE_STUDIO_PORT: String(serverPort),
      CLAUDE_STUDIO_TOKEN: LAUNCH_TOKEN,
      CLAUDE_STUDIO_SESSION_TOKEN: SESSION_TOKEN,
      CLAUDE_STUDIO_DATA_DIR: DATA_DIRECTORY,
      CLAUDE_STUDIO_OPEN: "0",
      // The window's lifetime is the shell's business now, not the server's.
      CLAUDE_STUDIO_KEEP_ALIVE: "1",
    },
  });
  const logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  child.stdout?.pipe(logStream, { end: false });
  child.stderr?.pipe(logStream, { end: false });
  child.once("exit", () => setTimeout(() => logStream.end(), 200));
  serverProcess = child;
  log(`server started (pid ${child.pid}, port ${serverPort})`);

  child.on("exit", (code) => {
    if (serverProcess !== child) return;
    serverProcess = null;
    log(`server exited (code ${code})`);
    if (quitting) return;
    if (code === RESTART_EXIT_CODE) {
      // The Restart button. Same port and tokens, so the page reconnects itself.
      startServer({ keepPort: true }).catch((error) => serverFailed(error.message));
      return;
    }
    if (code === PORT_TAKEN_EXIT_CODE) {
      startServer().then(loadApp).catch((error) => serverFailed(error.message));
      return;
    }
    serverFailed(`It exited with code ${code}.`);
  });

  if (!(await waitForServer())) {
    if (serverProcess === child) {
      throw new Error("The server did not answer within 45 seconds.");
    }
  }
}

async function serverFailed(reason) {
  log(`server failure: ${reason}`);
  const { response } = await dialog.showMessageBox(mainWindow ?? undefined, {
    type: "error",
    title: APP_NAME,
    message: "Claude Workbench's server stopped unexpectedly.",
    detail: `${reason}\n\nDetails are in ${LOG_FILE}`,
    buttons: ["Start it again", "Open the log", "Quit"],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 0) {
    try {
      await startServer();
      loadApp();
    } catch (error) {
      serverFailed(error.message);
    }
  } else if (response === 1) {
    shell.openPath(LOG_FILE);
    serverFailed(reason);
  } else {
    quitting = true;
    app.quit();
  }
}

// Text size. The app owns it rather than Chromium, because Chromium keys zoom
// to the origin and the port can change between launches, which would quietly
// forget the setting. Steps match the browser's own.
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
let zoomFactor = 1;

function clampZoom(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(ZOOM_STEPS.at(-1), Math.max(ZOOM_STEPS[0], number));
}

function setZoom(value) {
  zoomFactor = clampZoom(value);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(zoomFactor);
    mainWindow.webContents.send("app:zoom", zoomFactor);
  }
  saveWindowState();
  return zoomFactor;
}

function stepZoom(direction) {
  if (direction === 0) return setZoom(1);
  const steps = direction > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  const next = steps.find((step) => (direction > 0 ? step > zoomFactor + 0.001 : step < zoomFactor - 0.001));
  return setZoom(next ?? zoomFactor);
}

/**
 * Ctrl (Cmd on a Mac) with + / = / - / 0, on either the main keys or the
 * numpad. The menu's built-in zoom roles only answer Ctrl+Shift+= for zoom
 * in, so the key everyone actually presses did nothing.
 */
function zoomDirectionForInput(input) {
  if (input.type !== "keyDown" || input.alt) return null;
  if (!(process.platform === "darwin" ? input.meta : input.control)) return null;
  if (input.key === "=" || input.key === "+" || input.code === "NumpadAdd") return 1;
  if (input.key === "-" || input.key === "_" || input.code === "NumpadSubtract") return -1;
  if (input.key === "0" || input.code === "Numpad0") return 0;
  return null;
}

function readWindowState() {
  try {
    return JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, "utf8"));
  } catch {
    return { width: 1440, height: 900 };
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getNormalBounds();
  try {
    fs.writeFileSync(
      WINDOW_STATE_FILE,
      JSON.stringify({ ...bounds, maximized: mainWindow.isMaximized(), zoom: zoomFactor }),
    );
  } catch {
    // Not worth failing over.
  }
}

/**
 * The app icon, drawn in code so there is no binary asset to keep in sync:
 * a rounded tile in Claude's clay color with a white spark.
 */
function drawIcon(size) {
  const buffer = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size * 0.22;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = Math.max(Math.abs(x - center) - (center - radius), 0);
      const dy = Math.max(Math.abs(y - center) - (center - radius), 0);
      const inTile = Math.hypot(dx, dy) <= radius;
      const px = (x - center) / size;
      const py = (y - center) / size;
      const distance = Math.hypot(px, py);
      const angle = Math.atan2(py, px);
      const ray = Math.abs(Math.cos(angle * 4));
      const inSpark = distance < 0.06 + 0.28 * Math.pow(ray, 6);
      const offset = (y * size + x) * 4;
      if (!inTile) continue;
      // BGRA
      if (inSpark) {
        buffer[offset] = 255;
        buffer[offset + 1] = 255;
        buffer[offset + 2] = 255;
      } else {
        buffer[offset] = 0x57;
        buffer[offset + 1] = 0x77;
        buffer[offset + 2] = 0xd9;
      }
      buffer[offset + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function loadApp() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(`${origin()}/?launch=${encodeURIComponent(LAUNCH_TOKEN)}`);
}

function isOwnOrigin(url) {
  try {
    return new URL(url).origin === origin();
  } catch {
    return false;
  }
}

function createWindow() {
  const saved = readWindowState();
  mainWindow = new BrowserWindow({
    width: saved.width || 1440,
    height: saved.height || 900,
    x: saved.x,
    y: saved.y,
    minWidth: 860,
    minHeight: 560,
    title: APP_NAME,
    icon: drawIcon(256),
    backgroundColor: "#1f1e1d",
    autoHideMenuBar: true,
    show: !HEADLESS,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (saved.maximized) mainWindow.maximize();
  zoomFactor = clampZoom(saved.zoom ?? 1);
  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow?.webContents.setZoomFactor(zoomFactor);
    mainWindow?.webContents.send("app:zoom", zoomFactor);
  });
  mainWindow.webContents.on("before-input-event", (event, input) => {
    const direction = zoomDirectionForInput(input);
    if (direction === null) return;
    event.preventDefault();
    stepZoom(direction);
  });
  // Ctrl + mouse wheel.
  mainWindow.webContents.on("zoom-changed", (_event, direction) => {
    stepZoom(direction === "in" ? 1 : -1);
  });

  // Links leave the app for the real browser; the app itself never navigates
  // away from its own page.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !isOwnOrigin(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isOwnOrigin(url)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  // The page asks before unloading while Claude is working, which is right in
  // a browser tab. Here closing hides to the tray and nothing is lost, so a
  // reload must not be silently blocked.
  mainWindow.webContents.on("will-prevent-unload", (event) => event.preventDefault());

  // A reload gives the page a fresh start with no terminals on screen, so the
  // shells the old page opened are closed rather than left running hidden.
  const contentsId = mainWindow.webContents.id;
  mainWindow.webContents.on("did-navigate", () => killTerminals(contentsId));
  mainWindow.webContents.on("destroyed", () => killTerminals(contentsId));
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    killTerminals(contentsId);
    if (details.reason === "clean-exit" || quitting) return;
    log(`page process gone (${details.reason}, exit ${details.exitCode})`);
    recoverFromCrash();
  });

  mainWindow.on("close", (event) => {
    saveWindowState();
    if (quitting) return;
    // Closing hides. Tasks, parked messages and the usage watch keep running;
    // Quit (tray, menu, or the button in the app) is what stops them.
    event.preventDefault();
    mainWindow.hide();
    if (process.platform !== "darwin" && !trayHintShown) {
      trayHintShown = true;
      tray?.displayBalloon?.({
        title: APP_NAME,
        content: "Still running in the tray. Right-click the icon to quit.",
        iconType: "info",
      });
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  loadApp();
}

function describeStatus(status) {
  const parts = [];
  if (status.running) parts.push(`${status.running} working`);
  if (status.permissions) parts.push(`${status.permissions} waiting for you`);
  if (status.queued) parts.push(`${status.queued} parked until reset`);
  return parts.length ? parts.join(", ") : "Idle";
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: `Show ${APP_NAME}`, click: showWindow },
    { label: describeStatus(lastStatus), enabled: false },
    { type: "separator" },
    { label: "Open log", click: () => shell.openPath(LOG_FILE) },
    { label: "Quit", click: () => requestQuit() },
  ]);
}

function refreshTray() {
  if (!tray) return;
  tray.setToolTip(`${APP_NAME}: ${describeStatus(lastStatus)}`);
  tray.setContextMenu(trayMenu());
}

async function pollStatus() {
  if (!serverProcess) return;
  try {
    lastStatus = await api("/api/status");
  } catch {
    // Server restarting; keep the last answer.
  }
  refreshTray();
}

function createTray() {
  if (HEADLESS) return;
  const image =
    process.platform === "darwin" ? drawIcon(18) : drawIcon(32).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.on("click", showWindow);
  refreshTray();
  statusTimer = setInterval(pollStatus, 5000);
  statusTimer.unref?.();
}

/** Stops the server politely so it can end its `claude` processes itself. */
async function stopServer() {
  const child = serverProcess;
  if (!child) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await api("/api/shutdown", { method: "POST" });
  } catch {
    child.kill();
  }
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), 8000)),
  ]);
  if (timedOut) child.kill();
}

/** Closes every terminal, or only those opened by one page. */
function killTerminals(ownerId) {
  for (const [id, terminal] of terminals) {
    if (ownerId !== undefined && terminalOwners.get(id) !== ownerId) continue;
    try {
      terminal.kill();
    } catch {
      // Already gone.
    }
    terminals.delete(id);
    terminalOwners.delete(id);
  }
}

/**
 * The page crashed. Reload it, since the server and the tasks are untouched
 * and the page reconnects to them. Three crashes in a minute means reloading
 * is not helping, so ask instead of looping.
 */
async function recoverFromCrash() {
  const now = Date.now();
  recentCrashes.push(now);
  while (recentCrashes.length && now - recentCrashes[0] > 60_000) recentCrashes.shift();
  if (recentCrashes.length < 3) {
    setTimeout(loadApp, 500);
    return;
  }
  recentCrashes.length = 0;
  const { response } = await dialog.showMessageBox(mainWindow ?? undefined, {
    type: "error",
    title: APP_NAME,
    message: "The Claude Workbench window keeps crashing.",
    detail: `Your tasks are still running. Details are in ${LOG_FILE}`,
    buttons: ["Reload", "Open the log", "Quit"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) shell.openPath(LOG_FILE);
  if (response === 2) requestQuit();
  else loadApp();
}

/**
 * Quits for real. Asks first when something would be lost, unless the page
 * already asked (its own Quit button has a confirmation dialog).
 */
async function requestQuit({ confirmed = false } = {}) {
  if (quitting) return;
  if (!confirmed) {
    await pollStatus();
    if (lastStatus.running || lastStatus.queued || lastStatus.permissions) {
      const { response } = await dialog.showMessageBox(mainWindow ?? undefined, {
        type: "question",
        title: APP_NAME,
        message: `Quit ${APP_NAME}?`,
        detail:
          `Right now: ${describeStatus(lastStatus)}.\n\n` +
          "Running tasks stop. Parked messages are saved and wait again the next time you open the app.",
        buttons: ["Quit", "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      if (response !== 0) return;
    }
  }
  quitting = true;
  clearInterval(statusTimer);
  saveWindowState();
  killTerminals();
  await stopServer();
  app.quit();
}

// ---------------------------------------------------------------------------
// IPC: only ever answered for our own page.

function fromApp(event) {
  return isOwnOrigin(event.senderFrame?.url || "");
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromApp(event)) throw new Error("Refused: not the Workbench page.");
    return listener(event, ...args);
  });
}

function on(channel, listener) {
  ipcMain.on(channel, (event, ...args) => {
    if (fromApp(event)) listener(event, ...args);
  });
}

function existingPath(candidate) {
  const value = String(candidate || "");
  return path.isAbsolute(value) && fs.existsSync(value) ? value : null;
}

function defaultShell() {
  if (process.platform === "win32") {
    for (const candidate of ["pwsh.exe", "powershell.exe"]) {
      try {
        execFileSync("where", [candidate], { stdio: "ignore", windowsHide: true });
        return { file: candidate, args: ["-NoLogo"] };
      } catch {
        // Try the next one.
      }
    }
    return { file: "cmd.exe", args: [] };
  }
  return { file: process.env.SHELL || "/bin/zsh", args: ["-l"] };
}

function registerIpc() {
  handle("app:quit", () => requestQuit({ confirmed: true }));
  handle("app:info", () => ({
    platform: process.platform,
    version: app.getVersion(),
    logFile: LOG_FILE,
  }));
  handle("zoom:get", () => zoomFactor);
  handle("zoom:set", (_event, value) => setZoom(value));
  handle("zoom:step", (_event, direction) => stepZoom(Math.sign(Number(direction) || 0)));
  handle("shell:open-path", async (_event, target) => {
    const valid = existingPath(target);
    if (!valid) throw new Error("That file or folder does not exist.");
    const error = await shell.openPath(valid);
    if (error) throw new Error(error);
    return true;
  });
  handle("shell:show-item", (_event, target) => {
    const valid = existingPath(target);
    if (!valid) throw new Error("That file or folder does not exist.");
    shell.showItemInFolder(valid);
    return true;
  });
  on("app:attention", (_event, count) => {
    const value = Math.max(0, Number(count) || 0);
    if (process.platform === "darwin") {
      app.dock?.setBadge(value ? String(value) : "");
    } else if (mainWindow && value && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true);
    }
    if (mainWindow && !value) mainWindow.flashFrame(false);
  });

  let pty = null;
  handle("term:create", (event, options = {}) => {
    pty ||= require("node-pty");
    const cwd = existingPath(options.cwd) || os.homedir();
    const { file, args } = defaultShell();
    const terminal = pty.spawn(file, args, {
      name: "xterm-256color",
      cols: Math.max(20, Number(options.cols) || 80),
      rows: Math.max(5, Number(options.rows) || 24),
      cwd,
      env: { ...process.env, PATH: PATH_VALUE },
    });
    const id = crypto.randomUUID();
    terminals.set(id, terminal);
    terminalOwners.set(id, event.sender.id);
    const sender = event.sender;
    terminal.onData((data) => {
      if (!sender.isDestroyed()) sender.send("term:data", id, data);
    });
    terminal.onExit(({ exitCode }) => {
      terminals.delete(id);
      terminalOwners.delete(id);
      if (!sender.isDestroyed()) sender.send("term:exit", id, exitCode);
    });
    return { id, shell: file, cwd };
  });
  on("term:write", (_event, id, data) => terminals.get(id)?.write(String(data)));
  on("term:resize", (_event, id, cols, rows) => {
    try {
      terminals.get(id)?.resize(Math.max(20, cols | 0), Math.max(5, rows | 0));
    } catch {
      // Resizing a terminal that just exited.
    }
  });
  on("term:kill", (_event, id) => {
    const terminal = terminals.get(id);
    terminals.delete(id);
    terminalOwners.delete(id);
    try {
      terminal?.kill();
    } catch {
      // Already gone.
    }
  });
}

/**
 * For scripts/e2e-desktop.mjs only, and only in the hidden test mode. The
 * tray and native dialogs are drawn by the OS, where the test's browser
 * automation cannot click, so the test reaches the same menu items and the
 * same window through these instead. Nothing here exists in normal use.
 */
function exposeTestHooks() {
  if (!HEADLESS) return;
  global.workbenchTestHooks = {
    trayItems: () => trayMenu().items.map((item) => ({ label: item.label, enabled: item.enabled })),
    clickTrayItem: (label) => {
      const item = trayMenu().items.find((candidate) => candidate.label === label);
      if (!item) throw new Error(`No tray item "${label}"`);
      item.click();
    },
    pollStatus: () => pollStatus().then(() => lastStatus),
    serverPid: () => serverProcess?.pid ?? null,
    windowState: () => ({
      exists: Boolean(mainWindow && !mainWindow.isDestroyed()),
      visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    }),
  };
}

// ---------------------------------------------------------------------------

app.on("before-quit", (event) => {
  // Cmd+Q, the app menu, or Windows logging off. Route it through the same
  // check as every other way of quitting.
  if (!quitting) {
    event.preventDefault();
    requestQuit();
  }
});

app.on("activate", showWindow);
app.on("window-all-closed", () => {
  // Never quit just because no window is open: the tray keeps the work alive.
});

app.whenReady().then(async () => {
  if (quitting) return;
  if (process.platform === "darwin") app.dock?.setIcon(drawIcon(512));
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => stepZoom(0) },
          { label: "Zoom In", accelerator: "CommandOrControl+=", click: () => stepZoom(1) },
          { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => stepZoom(-1) },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
  registerIpc();
  exposeTestHooks();
  createTray();
  try {
    await startServer();
  } catch (error) {
    serverFailed(error.message);
    return;
  }
  createWindow();
  pollStatus();
});

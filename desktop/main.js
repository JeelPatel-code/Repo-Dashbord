// Repo Dashboard — Windows desktop app: a window and a tray icon around the dashboard server.
'use strict';

const { app, BrowserWindow, Menu, Tray, dialog, shell, ipcMain, utilityProcess, nativeTheme, session, clipboard, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');

const NAME = 'Repo Dashboard';
const APP_ID = 'com.repodashboard.desktop';
const ICON = path.join(__dirname, '..', 'build', 'icon.ico');
const SETTINGS_FILES = ['config.json', 'secrets.json', 'automation-state.json'];
const OLD_FOLDER = 'D:\\My dashbord'; // where the browser version kept its settings on this computer

if (process.env.RD_USERDATA) app.setPath('userData', path.resolve(process.env.RD_USERDATA)); // for testing
const USER_DIR = app.getPath('userData');
const DATA_DIR = path.join(USER_DIR, 'data');
const PREFS_FILE = path.join(USER_DIR, 'desktop.json');
const LOG_FILE = path.join(USER_DIR, 'server.log');

let win = null;
let tray = null;
let server = null;
let appUrl = '';
let quitting = false;
let askingToQuit = false;

// ---------------------------------------------------------------- preferences of the app itself
const prefs = { closeToTray: true, trayHintShown: false, bounds: null, maximized: true };
try { Object.assign(prefs, JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'))); } catch {}
function savePrefs() {
  try { fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2)); } catch (e) { log(`could not save preferences: ${e.message}`); }
}
function log(text) {
  try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${String(text).trimEnd()}\n`); } catch {}
}

// ---------------------------------------------------------------- settings from the browser version
// Copies the files; the originals stay where they are. Files already here are kept unless replace is set.
function importSettingsFrom(dir, { replace = false } = {}) {
  const copied = [];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const name of SETTINGS_FILES) {
    const from = path.join(dir, name);
    const to = path.join(DATA_DIR, name);
    if (!fs.existsSync(from) || (fs.existsSync(to) && !replace)) continue;
    if (fs.existsSync(to)) fs.copyFileSync(to, `${to}.before-import`);
    fs.copyFileSync(from, to);
    copied.push(name);
  }
  return copied;
}
function firstRunImport() {
  if (fs.existsSync(path.join(DATA_DIR, 'config.json'))) return null;
  const from = [process.env.RD_LEGACY_DIR, OLD_FOLDER].find((d) => d && fs.existsSync(path.join(d, 'config.json')));
  if (!from) return null;
  try { return { from, files: importSettingsFrom(from) }; }
  catch (e) { log(`import from ${from} failed: ${e.message}`); return null; }
}

// ---------------------------------------------------------------- server process
function startServer() {
  return new Promise((resolve, reject) => {
    try { if (fs.statSync(LOG_FILE).size > 2e6) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`); } catch {}
    const proc = utilityProcess.fork(path.join(__dirname, 'server-process.js'), [], {
      env: { ...process.env, RD_DESKTOP: '1', RD_DATA_DIR: DATA_DIR },
      stdio: 'pipe',
      serviceName: `${NAME} server`,
    });
    let ready = false;
    proc.stdout.on('data', log);
    proc.stderr.on('data', log);
    proc.on('message', (m) => {
      if (m.type === 'ready') { ready = true; server = proc; appUrl = `http://127.0.0.1:${m.port}`; resolve(); }
      if (m.type === 'failed') reject(new Error(m.error));
    });
    proc.on('exit', (code) => {
      log(`server process ended (code ${code})`);
      if (!ready) return reject(new Error(`The background service ended while starting (code ${code}).`));
      if (server !== proc) return; // stopped on purpose
      server = null;
      if (!quitting) serverCrashed(code);
    });
  });
}
// Asks the server to stop the projects and agents it started, then waits for it to end.
function stopServer() {
  const proc = server;
  server = null;
  if (!proc) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { proc.kill(); resolve(); }, 15000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    proc.postMessage({ type: 'shutdown' });
  });
}
function serverActivity() {
  const proc = server;
  const none = { projects: 0, agents: 0, automations: 0 };
  if (!proc) return Promise.resolve(none);
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    const done = (v) => { clearTimeout(timer); proc.removeListener('message', onMessage); resolve(v); };
    const onMessage = (m) => { if (m.type === 'activity' && m.id === id) done(m.activity); };
    const timer = setTimeout(() => done(none), 3000);
    proc.on('message', onMessage);
    proc.postMessage({ type: 'activity', id });
  });
}
async function serverCrashed(code) {
  showWindow();
  const { response } = await dialog.showMessageBox(win, {
    type: 'error', title: NAME, message: 'The background service of the dashboard stopped.',
    detail: `Code ${code}. Details are in:\n${LOG_FILE}`, buttons: ['Restart it', 'Quit'], defaultId: 0, cancelId: 1,
  });
  if (response !== 0) { quitting = true; return app.quit(); }
  await restartServer();
}
async function restartServer() {
  try { await startServer(); await win?.loadURL(appUrl); }
  catch (e) { dialog.showErrorBox(NAME, `Could not start the dashboard:\n${e.message}`); quitting = true; app.quit(); }
}

// ---------------------------------------------------------------- window
const isAppUrl = (url) => { try { return new URL(url).origin === new URL(appUrl).origin; } catch { return false; } };
function openExternal(url) {
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url).catch((e) => log(`could not open a link: ${e.message}`));
}
// The saved place is only used while it is still on a connected screen.
function savedBounds() {
  const b = prefs.bounds;
  if (!b) return { width: 1400, height: 880 };
  const visible = screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y >= a.y - 10 && b.y < a.y + a.height - 60);
  return visible ? b : { width: b.width, height: b.height };
}
function createWindow(show) {
  win = new BrowserWindow({
    ...savedBounds(), minWidth: 900, minHeight: 560, show: false, title: NAME, icon: ICON, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101318' : '#f3f4f7',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  let maximizeOnShow = prefs.maximized;
  win.on('show', () => { if (maximizeOnShow) { maximizeOnShow = false; win.maximize(); } });
  if (show) win.once('ready-to-show', () => win.show());

  const wc = win.webContents;
  // Links to Jira, GitLab, running projects… open in the normal browser, where you are already signed in.
  wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); openExternal(url); } });
  wc.on('context-menu', (_e, p) => showContextMenu(p));

  win.on('close', (e) => {
    prefs.maximized = maximizeOnShow ? prefs.maximized : win.isMaximized();
    prefs.bounds = win.getNormalBounds();
    savePrefs();
    if (quitting) return;
    e.preventDefault();
    if (!prefs.closeToTray) return quitApp();
    win.hide();
    if (!prefs.trayHintShown) {
      prefs.trayHintShown = true;
      savePrefs();
      tray?.displayBalloon({ title: `${NAME} is still running`, content: 'Click the tray icon to open it. Right-click → Quit to close it completely.', iconType: 'info' });
    }
  });
  // Windows is shutting down or signing out.
  win.on('session-end', () => { quitting = true; server?.postMessage({ type: 'shutdown' }); });
  win.loadURL(appUrl);
}
function showWindow() {
  if (!win || win.isDestroyed()) { if (appUrl) createWindow(true); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function showContextMenu(p) {
  const items = [];
  const wc = win.webContents;
  if (p.misspelledWord) {
    for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (items.length) items.push({ type: 'separator' });
  }
  if (/^https?:/i.test(p.linkURL)) {
    items.push({ label: 'Open link in browser', click: () => openExternal(p.linkURL) }, { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
  }
  if (p.isEditable) items.push({ role: 'cut', enabled: p.editFlags.canCut }, { role: 'copy', enabled: p.editFlags.canCopy }, { role: 'paste', enabled: p.editFlags.canPaste }, { type: 'separator' }, { role: 'selectAll' });
  else if (p.selectionText) items.push({ role: 'copy' });
  if (items.length && items[items.length - 1].type === 'separator') items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

// ---------------------------------------------------------------- menus and tray
function appMenu() {
  // Hidden until Alt is pressed; it provides the usual keys (reload, zoom, copy / paste, full screen).
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [{ role: 'close', label: 'Close window' }, { label: 'Quit', accelerator: 'Ctrl+Q', click: () => quitApp() }] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn', accelerator: 'Ctrl+=' }, { role: 'zoomOut' }, { type: 'separator' },
      { role: 'togglefullscreen' }, { role: 'toggleDevTools' },
    ] },
  ]));
}
function createTray() {
  tray = new Tray(ICON);
  tray.setToolTip(NAME);
  tray.on('click', showWindow);
  tray.on('balloon-click', showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${NAME}`, click: showWindow },
    { label: 'Open in web browser', click: () => openExternal(appUrl) },
    { label: 'Open data folder', click: () => shell.openPath(DATA_DIR) },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

// ---------------------------------------------------------------- quit
async function quitApp() {
  if (quitting || askingToQuit) return;
  askingToQuit = true;
  const a = await serverActivity();
  const busy = [
    a.projects && `${a.projects} running project${a.projects > 1 ? 's' : ''}`,
    a.agents && `${a.agents} running AI agent${a.agents > 1 ? 's' : ''}`,
    a.automations && `${a.automations} automation${a.automations > 1 ? 's' : ''} in progress`,
  ].filter(Boolean);
  if (busy.length) {
    showWindow();
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', title: NAME, message: `Quit ${NAME}?`, detail: `This will stop: ${busy.join(', ')}.`,
      buttons: ['Quit and stop them', 'Keep running in the tray', 'Cancel'], defaultId: 1, cancelId: 2,
    });
    if (response !== 0) {
      askingToQuit = false;
      if (response === 1) win.hide();
      return;
    }
  }
  quitting = true;
  await stopServer();
  app.quit();
}

// ---------------------------------------------------------------- requests from the page
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAppUrl(event.senderFrame?.url)) throw new Error('Not allowed');
    return fn(...args);
  });
}
const LOGIN_ARGS = ['--hidden'];
handle('rd:pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Select a project folder', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('rd:getSettings', () => ({
  closeToTray: prefs.closeToTray,
  autoStart: app.isPackaged && app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin,
  installed: app.isPackaged,
  version: app.getVersion(),
  dataDir: DATA_DIR,
}));
handle('rd:setSetting', (key, value) => {
  if (key === 'closeToTray') { prefs.closeToTray = !!value; savePrefs(); }
  if (key === 'autoStart' && app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!value, args: LOGIN_ARGS });
});
handle('rd:openDataFolder', () => shell.openPath(DATA_DIR));
handle('rd:importSettings', async () => {
  const pick = await dialog.showOpenDialog(win, { title: 'Choose the old dashboard folder (the one with config.json)', properties: ['openDirectory'] });
  if (pick.canceled) return;
  const dir = pick.filePaths[0];
  const found = SETTINGS_FILES.filter((f) => fs.existsSync(path.join(dir, f)));
  if (!found.length) return void dialog.showMessageBox(win, { type: 'info', title: NAME, message: 'No settings files were found in that folder.' });
  const a = await serverActivity();
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', title: NAME, message: 'Replace the current settings?',
    detail: `${found.join(', ')} will be copied from:\n${dir}\n\nThe current files are saved with the ending ".before-import". The dashboard restarts${a.projects || a.agents ? ', which stops the running projects and agents' : ''}.`,
    buttons: ['Import', 'Cancel'], defaultId: 0, cancelId: 1,
  });
  if (response !== 0) return;
  await stopServer();
  try { importSettingsFrom(dir, { replace: true }); }
  catch (e) { dialog.showErrorBox(NAME, `Import failed: ${e.message}`); }
  await restartServer();
});

// ---------------------------------------------------------------- start
// Warn when the browser version is running too and both would run the same live automations.
function warnIfOldServerRuns() {
  let live = false;
  try { live = (JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).automations || []).some((r) => r.enabled && !r.options?.dryRun); } catch {}
  if (!live) return;
  http.get('http://127.0.0.1:4545/api/version', { timeout: 1500 }, (res) => {
    res.resume();
    if (res.statusCode === 200) tray?.displayBalloon({ title: 'The browser version is also running', content: 'Close the start-dashboard.bat window, otherwise your automations run twice.', iconType: 'warning' });
  }).on('error', () => {}).on('timeout', function () { this.destroy(); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.setAppUserModelId(APP_ID); // needed for Windows notifications
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => {}); // the tray keeps the app alive; quitting goes through quitApp()
  app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

  app.whenReady().then(async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const imported = firstRunImport();
    // The page may show notifications and copy text; nothing else is allowed.
    const allowed = ['notifications', 'clipboard-sanitized-write'];
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(isAppUrl(wc.getURL()) && allowed.includes(permission)));
    appMenu();
    try { await startServer(); }
    catch (e) {
      dialog.showErrorBox(NAME, `Could not start the dashboard:\n${e.message}\n\nDetails: ${LOG_FILE}`);
      quitting = true;
      return app.quit();
    }
    createTray();
    createWindow(!process.argv.includes('--hidden'));
    if (imported) {
      log(`imported ${imported.files.join(', ')} from ${imported.from}`);
      tray.displayBalloon({ title: 'Your settings were imported', content: `Folders and accounts were copied from ${imported.from}`, iconType: 'info' });
    }
    warnIfOldServerRuns();
  });
}

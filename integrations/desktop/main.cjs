'use strict';
const { app, BrowserWindow, Menu, dialog, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { serverOrigin, belongsToServer } = require('./origin.cjs');

const setup = pathToFileURL(path.join(__dirname, 'connect.html')).href;
const config = path.join(app.getPath('userData'), 'server.txt');
let server;
let win;
let navigation = 0;

function showSetup(state) {
  navigation++;
  const page = new URL(setup);
  if (server) page.searchParams.set('origin', server);
  if (state) page.searchParams.set(state, '1');
  // Rejects when the user stays on a page with unsaved changes.
  win.loadURL(page.href).catch(() => {});
}

function reconnect() {
  if (!server) return showSetup();
  const current = ++navigation;
  win.loadURL(server).catch(() => {
    if (current === navigation && win) showSetup('offline');
  });
}

function chooseServer(value) {
  const origin = serverOrigin(value);
  if (!origin) return showSetup('invalid');
  if (origin !== server) {
    try {
      fs.writeFileSync(config, origin, { mode: 0o600 });
    } catch (error) {
      dialog.showErrorBox('Could not save the server address', error.message);
      return;
    }
    server = origin;
  }
  reconnect();
}

function openExternal(value) {
  const url = URL.parse(value);
  if (url && !url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) {
    shell.openExternal(url.href).catch(console.error);
  }
}

// Main frame only. `embeddingOrigin` cannot tell frames apart: Electron sets it for main frames too.
function fromNerve(contents, url, details) {
  return Boolean(win && contents === win.webContents && details.isMainFrame && belongsToServer(url, server));
}

function openWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    return;
  }
  win = new BrowserWindow({
    title: 'Nerve', width: 1280, height: 900, minWidth: 700, minHeight: 500,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (belongsToServer(contents.getURL(), server)) openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    const fromSetup = contents.getURL().split('?')[0] === setup;
    if (!fromSetup && belongsToServer(event.url, server)) return;
    event.preventDefault();
    if (fromSetup && event.url.startsWith(setup + '?')) {
      const address = new URL(event.url).searchParams.get('server');
      setImmediate(() => {
        if (!contents.isDestroyed()) chooseServer(address);
      });
    } else if (!fromSetup) {
      openExternal(event.url);
    }
  });
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame && !belongsToServer(event.url, server)) event.preventDefault();
  });
  contents.on('will-prevent-unload', (event) => {
    if (!win || contents.isDestroyed()) return;
    const leave = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Leave Page', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      title: 'Unsaved Changes',
      message: 'This page has unsaved changes.',
      detail: 'Leaving now will discard them.',
    });
    if (leave === 0) event.preventDefault();
    // Staying aborts the pending load. That is not an unreachable server.
    else navigation++;
  });
  win.on('closed', () => {
    navigation++;
    win = null;
  });
  reconnect();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // The web app looks for this marker and leaves offline handling to this app (src/pwa/nerveDesktop.ts).
  app.userAgentFallback += ` NerveDesktop/${app.getVersion()}`;
  app.whenReady().then(() => {
    if (fs.existsSync(config)) server = serverOrigin(fs.readFileSync(config, 'utf8'));
    // Copy buttons need `clipboard-sanitized-write`. Reading the clipboard stays refused.
    session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
      fromNerve(contents, origin, details) && (permission === 'clipboard-sanitized-write' ||
        (permission === 'media' && details.mediaType === 'audio')));
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(fromNerve(contents, details.requestingUrl, details) && (permission === 'clipboard-sanitized-write' ||
        (permission === 'media' && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio')));
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' },
      { label: 'View', submenu: [
        { label: 'Reconnect', accelerator: 'Cmd+R', click: () => win ? reconnect() : openWindow() },
        { label: 'Change Server…', click: () => { if (!win) openWindow(); showSetup(); } },
        { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { role: 'togglefullscreen' },
      ] },
      { role: 'windowMenu' },
    ]));
    app.on('second-instance', openWindow);
    app.on('activate', openWindow);
    openWindow();
  }).catch((error) => {
    dialog.showErrorBox('Nerve could not start', error.message);
    app.quit();
  });
}

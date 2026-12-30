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
  void win.loadURL(page.href);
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
  app.whenReady().then(() => {
    if (fs.existsSync(config)) server = serverOrigin(fs.readFileSync(config, 'utf8'));
    session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
      permission === 'media' && contents === win?.webContents && details.mediaType === 'audio' &&
      belongsToServer(origin, server) && !details.embeddingOrigin);
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(permission === 'media' && contents === win?.webContents && details.isMainFrame &&
        belongsToServer(details.requestingUrl, server) && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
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

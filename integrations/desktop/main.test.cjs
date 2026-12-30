// Runs main.cjs against a stand-in for Electron, so these rules are checked without a Mac or an install.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const SERVER = 'https://nerve.example';
const STAY = 1;
const LEAVE = 0;
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function start(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-desktop-test-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  fs.writeFileSync(path.join(userData, 'server.txt'), SERVER);

  const nerve = { loads: [], prompts: 0, answer: STAY };
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      nerve.userAgent = app.userAgentFallback;
      nerve.contents = this.webContents = Object.assign(new EventEmitter(), {
        getURL: () => `${SERVER}/`, isDestroyed: () => false, setWindowOpenHandler() {},
      });
    }
    loadURL(url) {
      return new Promise((resolve, reject) => nerve.loads.push({ url, resolve, reject }));
    }
  }
  const app = Object.assign(new EventEmitter(), {
    userAgentFallback: 'Mozilla/5.0 Nerve/1.0.1 Electron/45.8.2',
    getPath: () => userData, getVersion: () => '1.0.1', requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), quit() {},
  });
  const electron = {
    app, BrowserWindow, shell: {},
    dialog: {
      showMessageBoxSync: () => { nerve.prompts++; return nerve.answer; },
      showErrorBox: (title, message) => { throw new Error(`${title}: ${message}`); },
    },
    Menu: { buildFromTemplate: (template) => template, setApplicationMenu: (menu) => { nerve.menu = menu; } },
    session: { defaultSession: {
      setPermissionCheckHandler: (handler) => { nerve.check = handler; },
      setPermissionRequestHandler: (handler) => {
        nerve.request = (contents, permission, details) => {
          let answer;
          handler(contents, permission, (granted) => { answer = granted; }, details);
          return answer;
        };
      },
    } },
  };

  const load = Module._load;
  Module._load = (request, ...rest) => request === 'electron' ? electron : load(request, ...rest);
  try {
    delete require.cache[require.resolve('./main.cjs')];
    require('./main.cjs');
  } finally {
    Module._load = load;
  }
  await settle();

  nerve.choose = (label) => nerve.menu.flatMap((item) => item.submenu ?? []).find((item) => item.label === label).click();
  // What Electron does when the page blocks the unload: ask, then abort the load unless told to go on.
  nerve.blockUnload = async () => {
    let leaving = false;
    nerve.contents.emit('will-prevent-unload', { preventDefault: () => { leaving = true; } });
    if (!leaving) nerve.loads.at(-1).reject(Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' }));
    await settle();
    return leaving;
  };
  nerve.unreachable = async () => {
    nerve.loads.at(-1).reject(new Error('ERR_CONNECTION_REFUSED (-102)'));
    await settle();
  };
  return nerve;
}

const offline = (url) => url.startsWith('file:') && new URL(url).searchParams.has('offline');

test('marks the user agent before the first window opens', async (t) => {
  const nerve = await start(t);
  assert.equal(nerve.userAgent, 'Mozilla/5.0 Nerve/1.0.1 Electron/45.8.2 NerveDesktop/1.0.1');
});

test('lets the Nerve page copy text and use the microphone', async (t) => {
  const { contents, check, request } = await start(t);
  // Electron names the page itself as the embedder when the main frame asks.
  const main = { isMainFrame: true, requestingUrl: `${SERVER}/chat`, embeddingOrigin: `${SERVER}/` };
  assert.equal(check(contents, 'clipboard-sanitized-write', `${SERVER}/`, main), true);
  assert.equal(request(contents, 'clipboard-sanitized-write', main), true);
  assert.equal(check(contents, 'media', `${SERVER}/`, { ...main, mediaType: 'audio' }), true);
  assert.equal(request(contents, 'media', { ...main, mediaTypes: ['audio'] }), true);
});

test('refuses frames, other origins and other web contents', async (t) => {
  const { contents, check, request } = await start(t);
  const main = { isMainFrame: true, requestingUrl: `${SERVER}/` };
  const refused = [
    ['a frame', contents, SERVER, { ...main, isMainFrame: false }],
    ['another site', contents, 'https://other.example', { ...main, requestingUrl: 'https://other.example/' }],
    ['another port', contents, `${SERVER}:8443`, { ...main, requestingUrl: `${SERVER}:8443/` }],
    ['the setup page', contents, 'file:///', { ...main, requestingUrl: 'file:///connect.html' }],
    ['other contents', new EventEmitter(), SERVER, main],
    ['no contents', null, SERVER, main],
  ];
  for (const [name, from, origin, details] of refused) {
    for (const permission of ['clipboard-sanitized-write', 'media']) {
      assert.equal(check(from, permission, origin, { ...details, mediaType: 'audio' }), false, `check ${permission}: ${name}`);
      assert.equal(request(from, permission, { ...details, mediaTypes: ['audio'] }), false, `request ${permission}: ${name}`);
    }
  }
});

test('refuses clipboard reads, the camera and everything else', async (t) => {
  const { contents, check, request } = await start(t);
  const main = { isMainFrame: true, requestingUrl: `${SERVER}/` };
  for (const permission of ['clipboard-read', 'deprecated-sync-clipboard-read', 'notifications', 'geolocation', 'display-capture']) {
    assert.equal(check(contents, permission, SERVER, main), false, permission);
    assert.equal(request(contents, permission, main), false, permission);
  }
  assert.equal(check(contents, 'media', SERVER, { ...main, mediaType: 'video' }), false);
  for (const mediaTypes of [['video'], ['audio', 'video'], [], undefined]) {
    assert.equal(request(contents, 'media', { ...main, mediaTypes }), false, String(mediaTypes));
  }
});

test('shows the offline screen when the server cannot be reached', async (t) => {
  const nerve = await start(t);
  assert.deepEqual(nerve.loads.map((load) => load.url), [SERVER]);
  await nerve.unreachable();
  assert.equal(nerve.loads.length, 2);
  assert.ok(offline(nerve.loads[1].url));
  assert.equal(new URL(nerve.loads[1].url).searchParams.get('origin'), SERVER);
});

test('staying on unsaved changes keeps the page and asks once', async (t) => {
  const nerve = await start(t);
  nerve.loads[0].resolve();
  for (const label of ['Reconnect', 'Change Server…']) {
    const before = nerve.loads.length;
    nerve.prompts = 0;
    nerve.choose(label);
    assert.equal(await nerve.blockUnload(), false, label);
    assert.equal(nerve.loads.length, before + 1, `${label} must not load another page`);
    assert.equal(nerve.prompts, 1, label);
  }
});

test('leaving unsaved changes still reports an unreachable server, also after staying before', async (t) => {
  const nerve = await start(t);
  nerve.loads[0].resolve();
  nerve.choose('Reconnect');
  await nerve.blockUnload();
  nerve.answer = LEAVE;
  nerve.choose('Reconnect');
  assert.equal(await nerve.blockUnload(), true);
  await nerve.unreachable();
  assert.ok(offline(nerve.loads.at(-1).url));
});

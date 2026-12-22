const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { tmpDir } = require('./tmp-dir');
const { readWindowState, watchWindowState } = require('../../src/electron/window-state');

test('窗口配置缺失或损坏时使用默认布局，屏幕变小时限制窗口尺寸和位置', () => {
  const file = path.join(tmpDir('player-window-'), 'window-state.json');
  const primary = { id: 1, workArea: { x: 0, y: 30, width: 1920, height: 1080 } };
  const screen = { getPrimaryDisplay: () => primary, getAllDisplays: () => [primary] };
  const defaults = readWindowState(file, screen);
  assert.deepEqual(defaults.bounds, { x: 320, y: 150, width: 1280, height: 840, minWidth: 960, minHeight: 640 });
  for (const invalid of ['{', 'null', '{"displayId":1,"x":0,"y":0,"width":-1,"height":720,"maximized":true}']) {
    fs.writeFileSync(file, invalid);
    assert.deepEqual(readWindowState(file, screen), defaults);
  }
  fs.writeFileSync(file, JSON.stringify({ displayId: 1, x: 5000, y: -50, width: 1000, height: 400 }));
  assert.deepEqual(readWindowState(file, screen).bounds,
    { x: 920, y: 30, width: 1000, height: 640, minWidth: 960, minHeight: 640 });
  primary.workArea = { x: 0, y: 20, width: 800, height: 580 };
  assert.deepEqual(readWindowState(file, screen).bounds, { ...primary.workArea, minWidth: 800, minHeight: 580 });
});

test('从最大化进入全屏后保留普通窗口位置，副屏移动或断开时仍能恢复', () => {
  const file = path.join(tmpDir('player-window-'), 'window-state.json');
  const left = { id: 2, workArea: { x: -1600, y: 0, width: 1600, height: 1000 } };
  const primary = { id: 1, workArea: { x: 0, y: 32, width: 1200, height: 800 } };
  const screen = { getDisplayMatching: () => left, getAllDisplays: () => [primary, left], getPrimaryDisplay: () => primary };
  const normal = { x: -1520, y: 50, width: 1000, height: 680 };
  const win = Object.assign(new EventEmitter(), {
    getNormalBounds: () => normal, isNormal: () => true,
  });
  watchWindowState(win, file, screen, false);
  win.emit('maximize');
  win.isNormal = () => false;
  win.getNormalBounds = () => left.workArea;
  win.emit('unmaximize');
  win.emit('resize');
  win.emit('close');
  const saved = readWindowState(file, screen);
  assert.equal(saved.maximized, true);
  assert.deepEqual(saved.bounds, { ...normal, minWidth: 960, minHeight: 640 });
  left.workArea.x = 1200;
  assert.equal(readWindowState(file, screen).bounds.x, 1280);
  screen.getAllDisplays = () => [primary];
  assert.deepEqual(readWindowState(file, screen).bounds, { ...saved.bounds, x: 100, y: 92 });
});

for (const platform of ['darwin', 'win32', 'linux']) test(`desktop lifecycle and packaged window options on ${platform}`, async () => {
  const userData = tmpDir('player-desktop-');
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const screen = { getPrimaryDisplay: () => display, getAllDisplays: () => [display], getDisplayMatching: () => display };
  const app = new EventEmitter();
  Object.assign(app, { commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), isPackaged: true, getPath: () => userData, setAboutPanelOptions() {}, quit() {} });
  const windows = [];
  class Window extends EventEmitter {
    static getAllWindows() { return windows.filter(w => !w.closed); }
    constructor(options) { super(); this.options = options; this.webContents = new EventEmitter(); this.webContents.reload = () => { this.reloads = (this.reloads || 0) + 1; }; this.webContents.setWindowOpenHandler = handler => { this.open = handler; }; windows.push(this); }
    async loadURL() { this.emit('ready-to-show'); }
    show() { this.shown = true; }
    getNormalBounds() { return this.bounds || this.options; }
    isNormal() { return !this.maximized; }
    maximize() { this.maximized = true; this.emit('maximize'); }
    isDestroyed() { return this.closed; }
    destroy() { this.closed = true; this.emit('closed'); }
    focus() {}
  }
  let starts = 0;
  let lastMenuTemplate = [];
  let openedUrl = null;
  // 老板键相关 IPC 与全局快捷键 mock：setupDesktopSettingsIpc 在启动时注册 handler
  const ipcHandlers = new Map();
  const context = { console, process: { platform, env: {} }, __dirname: '/repo/src/electron',
    require(name) {
      if (name === 'electron') return { app, BrowserWindow: Window, screen,
        Menu: { buildFromTemplate(tmpl) { lastMenuTemplate = tmpl; return tmpl; }, setApplicationMenu() {} },
        shell: { openExternal: async (url) => { openedUrl = url; }, openPath: async () => {} },
        dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 0 }) },
        ipcMain: { handle: (channel, fn) => { ipcHandlers.set(channel, fn); } },
        globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} } };
      if (name === '../server/index.js') return { startServer: async () => { starts++; return { server: { close() {} }, port: 8899 }; } };
      if (name === './window-state') return require('../../src/electron/window-state');
      if (name === '../server/services/streamService') return { shutdown() {} };
      if (name === '../server/native/sdk-playback') return { shutdownSdkPlayback() {} };
      if (name === '../server/services/storeService') return { pending: Promise.resolve() };
      if (name === '../server/services/logger') return require('../../src/server/services/logger');
      return require(name);
    } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/electron/main.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows[0].shown, true);
  windows[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows[0].reloads, 1);
  assert.ok(require('../../package.json').build.files.includes('build/icon.png'));
  if (platform === 'win32') {
    assert.equal(windows[0].options.titleBarStyle, 'hidden');
    assert.equal(windows[0].options.titleBarOverlay.height, 40);
    assert.ok(require('../../package.json').build.files.includes('build/icon.ico'));
  }
  windows[0].bounds = { x: 55, y: 70, width: 1024, height: 720 };
  windows[0].emit('resize');
  windows[0].maximize();
  windows[0].emit('close');
  windows[0].destroy();
  app.emit('activate');
  app.emit('activate');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  for (const name of ['will-navigate', 'will-redirect']) {
    let blocked = 0;
    for (const url of ['bad url', 'file:///etc/passwd', 'https://elsewhere.example']) windows[1].webContents.emit(name, { preventDefault() { blocked++; } }, url);
    assert.equal(blocked, 3);
  }
  assert.equal(windows[1].shown, true);
  assert.equal(windows[1].maximized, true);
  for (const [key, value] of Object.entries(windows[0].bounds)) assert.equal(windows[1].options[key], value);
  assert.equal(windows.length, 2);
  assert.equal(windows[1].open({ url: 'file:///etc/passwd' }).action, 'deny');
  const helpMenu = lastMenuTemplate.find(m => m.label === '帮助');
  assert.ok(helpMenu);
  const aboutHelp = helpMenu.submenu.find(i => i.label === '关于 红果播放器 Plus');
  assert.ok(aboutHelp);
  aboutHelp.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedUrl, 'https://github.com/guoguo996/hongguo-open-player');
  windows[1].maximized = false;
  windows[1].emit('unmaximize');
  windows[1].bounds = { ...windows[0].bounds, x: 120 };
  app.emit('before-quit', { preventDefault() {} });
  const saved = readWindowState(path.join(userData, 'data', 'window-state.json'), screen);
  assert.equal(saved.maximized, false);
  assert.equal(saved.bounds.x, 120);
});

test('packaging artifact names use english hongguo-player-plus without breaking chinese productName', () => {
  const pkg = require('../../package.json');
  assert.equal(pkg.build.productName, '红果播放器 Plus');
  assert.ok(pkg.build.artifactName.startsWith('${name}-'));
  assert.equal(pkg.build.mac.artifactName, '${name}-${version}-mac-${arch}.${ext}');
  assert.equal(pkg.build.win.artifactName, '${name}-${version}-win-${arch}.${ext}');
  assert.equal(pkg.build.nsis.artifactName, '${name}-${version}-win-${arch}-setup.${ext}');
  assert.equal(pkg.build.portable.artifactName, '${name}-${version}-win-${arch}-portable.${ext}');
  for (const pattern of [
    pkg.build.artifactName,
    pkg.build.mac.artifactName,
    pkg.build.win.artifactName,
    pkg.build.nsis.artifactName,
    pkg.build.portable.artifactName,
  ]) {
    assert.ok(/^[\w-${}.]+$/.test(pattern), `Pattern ${pattern} contains disallowed characters`);
  }
});

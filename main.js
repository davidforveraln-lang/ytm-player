const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, Notification, Tray,
  globalShortcut, nativeImage, nativeTheme, net, screen, session, shell,
  dialog, clipboard, powerMonitor,
} = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const RPC = require('discord-rpc');

app.setPath('userData', path.join(app.getPath('appData'), 'ytm-player'));
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');
app.setAppUserModelId(app.isPackaged ? 'com.ymp.player' : 'ytm-player');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.log('YMP is already running, showing the existing window. Quit it from the tray to load new code.');
  app.quit();
}

const APP_NAME = 'YMP';
const CLIENT_ID = '1577411214642905200';
const HOME_URL = 'https://music.youtube.com';
const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=youtube&continue=' +
  encodeURIComponent(HOME_URL);

const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';

const BAR_HEIGHT = 36;
const IMAGE_HOSTS = /(^|\.)(ytimg\.com|ggpht\.com|googleusercontent\.com)$/;

const stateFile = path.join(app.getPath('userData'), 'state.json');
const lyricsCacheFile = path.join(app.getPath('userData'), 'lyrics-cache.json');
let stateCache = null;
let win;
let view;
let loginWin = null;
let eqWin = null;
let settingsWin = null;
let lyricsWin = null;
let miniWin = null;
let tray = null;
let rpc = null;
let rpcReady = false;
let rpcRetry = null;
let rpcWarned = false;
let quitting = false;
let boundsTimer = null;
let sleepTimer = null;
let sleepEnd = 0;
let sleepMode = 'off';
let lastNotifyKey = null;
let lastSong = null;
let uiTimer = null;
let stateTimer = null;
let presenceSig = '';
let presenceStart = 0;

function loadState() {
  if (!stateCache) {
    try {
      stateCache = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
    } catch {
      stateCache = {};
    }
  }
  return { ...stateCache };
}

function writeFileSafe(file, text) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text);
  }
}

function writeState() {
  clearTimeout(stateTimer);
  stateTimer = null;
  if (!stateCache) return;
  try {
    writeFileSafe(stateFile, JSON.stringify(stateCache));
  } catch (e) {
    console.error('Could not save state:', e.message);
  }
}

function saveState(partial) {
  stateCache = { ...loadState(), ...partial };
  if (!stateTimer) stateTimer = setTimeout(writeState, 300);
}

function removeStateKeys(keys) {
  const s = loadState();
  if (!keys.some((k) => k in s)) return;
  for (const k of keys) delete s[k];
  stateCache = s;
  writeState();
}

app.userAgentFallback = FIREFOX_UA;
nativeTheme.themeSource = 'dark';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, pixel) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = y * stride + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeIconPng(size) {
  const s = size / 32;
  return encodePng(size, (x, y) => {
    const dx = (x + 0.5) / s - 16;
    const dy = (y + 0.5) / s - 16;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const alpha = Math.max(0, Math.min(1, (15.5 - dist) * s));
    const ux = x / s;
    const inTriangle = ux >= 12 && ux <= 24 && Math.abs((y + 0.5) / s - 16) <= (24 - ux) * (7 / 12);
    return [255, inTriangle ? 255 : 0, inTriangle ? 255 : 51, Math.round(alpha * 255)];
  });
}

function makeIcon(size = 32) {
  return nativeImage.createFromBuffer(makeIconPng(size));
}

function glyphIcon(inside) {
  const size = 32;
  const ss = 4;
  const png = encodePng(size, (x, y) => {
    let hit = 0;
    for (let i = 0; i < ss; i++) {
      for (let j = 0; j < ss; j++) {
        if (inside((x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size)) hit++;
      }
    }
    return [255, 255, 255, Math.round((hit / (ss * ss)) * 255)];
  });
  return nativeImage.createFromBuffer(png, { scaleFactor: 2 });
}

function triangle(u, v, x0, x1) {
  return u >= x0 && u <= x1 && Math.abs(v - 0.5) <= ((x1 - u) / (x1 - x0)) * 0.32;
}

const GLYPH_SHAPES = {
  play: (u, v) => triangle(u, v, 0.3, 0.78),
  pause: (u, v) => v >= 0.2 && v <= 0.8 && ((u >= 0.28 && u <= 0.42) || (u >= 0.58 && u <= 0.72)),
  next: (u, v) => triangle(u, v, 0.22, 0.62) || (u >= 0.66 && u <= 0.77 && v >= 0.2 && v <= 0.8),
  prev: (u, v) => GLYPH_SHAPES.next(1 - u, v),
};

let glyphs = null;

function getGlyphs() {
  if (!glyphs) {
    glyphs = {};
    for (const [name, shape] of Object.entries(GLYPH_SHAPES)) glyphs[name] = glyphIcon(shape);
  }
  return glyphs;
}

async function fetchImageBuffer(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !IMAGE_HOSTS.test(u.hostname)) return null;
    const res = await net.fetch(url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

function alive(w) {
  return w && !w.isDestroyed();
}

function sendToView(channel, data) {
  if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, data);
}

function sendCommand(cmd) {
  sendToView('command', cmd);
}

function pushSettings() {
  sendToView('settings', loadState());
}

function setting(partial) {
  saveState(partial);
  pushSettings();
  refreshUi();
}

function songKey(song) {
  return song ? `${song.title}|${song.artist}` : '';
}

function refreshUi() {
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    updateTray();
    updateThumbar();
    updateTaskbar();
    if (alive(settingsWin)) settingsWin.webContents.send('settings-model', settingsModel());
  }, 60);
}

function showWindow() {
  if (!alive(win)) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function layout() {
  if (!win || !view) return;
  const [w, h] = win.getContentSize();
  view.setBounds({ x: 0, y: BAR_HEIGHT, width: w, height: Math.max(0, h - BAR_HEIGHT) });
}

function onScreen(b, margin) {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return (
      b.x < a.x + a.width - margin &&
      b.x + b.width > a.x + margin &&
      b.y < a.y + a.height - margin &&
      b.y + b.height > a.y + margin
    );
  });
}

function startBounds(state) {
  const b = state.bounds;
  if (!b || !b.width || !b.height) return { width: 1200, height: 800 };
  return onScreen(b, 80)
    ? { x: b.x, y: b.y, width: b.width, height: b.height }
    : { width: b.width, height: b.height };
}

function saveBounds() {
  if (!alive(win)) return;
  saveState({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
}

function saveBoundsSoon() {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(saveBounds, 500);
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible() && !win.isMinimized()) {
    win.hide();
  } else {
    showWindow();
  }
}

function menuText(text) {
  return String(text).replace(/&/g, '&&');
}

function trayTitle() {
  if (!lastSong || !lastSong.title) return APP_NAME;
  return `${lastSong.paused ? '⏸' : '▶'} ${lastSong.title} – ${lastSong.artist || ''}`;
}

function updateTray() {
  if (!tray) return;
  const song = lastSong && lastSong.title ? trayTitle() : 'Nothing playing';
  tray.setToolTip(lastSong && lastSong.title ? `${APP_NAME}\n${trayTitle()}`.slice(0, 127) : APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: menuText(song.length > 60 ? song.slice(0, 59) + '…' : song), enabled: false },
      { type: 'separator' },
      { label: 'Show / Hide', click: toggleWindow },
      { label: 'Play / Pause', click: () => sendCommand('playpause') },
      { label: 'Next', click: () => sendCommand('next') },
      { label: 'Previous', click: () => sendCommand('prev') },
      { type: 'separator' },
      { label: 'Mini player', type: 'checkbox', checked: alive(miniWin), click: (item) => setMini(item.checked) },
      { label: 'Wrapped…', click: openWrapped },
      { label: 'Settings…', click: openSettings },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ])
  );
}

function createTray() {
  tray = new Tray(makeIcon());
  tray.on('click', toggleWindow);
  updateTray();
}

function updateThumbar() {
  if (!alive(win) || process.platform !== 'win32') return;
  try {
    if (loadState().thumbButtons === false) {
      win.setThumbarButtons([]);
      return;
    }
    const icons = getGlyphs();
    const paused = !lastSong || lastSong.paused;
    win.setThumbarButtons([
      { tooltip: 'Previous', icon: icons.prev, click: () => sendCommand('prev') },
      { tooltip: paused ? 'Play' : 'Pause', icon: paused ? icons.play : icons.pause, click: () => sendCommand('playpause') },
      { tooltip: 'Next', icon: icons.next, click: () => sendCommand('next') },
    ]);
  } catch (e) {
    console.error('Taskbar buttons failed:', e.message);
  }
}

function songElapsedNow() {
  if (!lastSong) return 0;
  const extra = lastSong.paused ? 0 : (Date.now() - lastSong.at) / 1000;
  return lastSong.elapsed + extra;
}

function updateTaskbar() {
  if (!alive(win)) return;
  const dur = lastSong && lastSong.duration;
  if (loadState().taskbarProgress === false || !dur) {
    win.setProgressBar(-1);
    return;
  }
  const frac = Math.max(0, Math.min(1, songElapsedNow() / dur));
  win.setProgressBar(frac, { mode: lastSong.paused ? 'paused' : 'normal' });
}

function registerMediaKeys() {
  const map = {
    MediaPlayPause: 'playpause',
    MediaNextTrack: 'next',
    MediaPreviousTrack: 'prev',
    MediaStop: 'pause',
  };
  for (const [key, cmd] of Object.entries(map)) {
    try {
      globalShortcut.register(key, () => sendCommand(cmd));
    } catch (e) {
      console.error('Media key failed:', key, e.message);
    }
  }
}

function eqDefaults() {
  return {
    on: true,
    preamp: 0,
    bass: 0,
    bassFreq: 90,
    mid: 0,
    treble: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    comp: 0,
    reverb: 0,
    room: 2,
    echo: 0,
    echoTime: 300,
    echoFeedback: 35,
  };
}

function normalizeEq(p) {
  const base = eqDefaults();
  const out = { ...base, ...(p || {}) };
  out.bands = base.bands.map((_, i) => Number(p && p.bands && p.bands[i]) || 0);
  return out;
}

const EQ_PRESETS = [
  ['flat', 'Flat (off)', {}],
  ['bass', 'Bass boost', { bass: 10, bands: [3, 2, 1, 0, 0, 0, 0, 0, 0, 0] }],
  ['bassmax', 'Bass boost (extra strong)', { bass: 16, bassFreq: 80, bands: [5, 4, 2, 1, 0, 0, 0, 0, 0, 0] }],
  ['treble', 'Treble boost', { treble: 12, bands: [0, 0, 0, 0, 0, 1, 2, 4, 5, 5] }],
  ['vocal', 'Vocal', { mid: 7, bands: [-3, -2, -1, 0, 1, 3, 3, 1, 0, 0] }],
  ['rock', 'Rock', { bass: 4, treble: 4, bands: [5, 4, 2, -1, -2, -1, 2, 4, 5, 5] }],
  ['electronic', 'Electronic', { bass: 7, treble: 5, bands: [6, 5, 2, 0, -2, 1, 1, 3, 5, 6] }],
  ['acoustic', 'Acoustic', { bass: 2, bands: [3, 3, 2, 1, 1, 1, 2, 3, 3, 2] }],
  ['loudness', 'Loudness', { bass: 8, treble: 6, comp: 35, bands: [4, 3, 1, 0, -1, 0, 1, 2, 4, 5] }],
  ['night', 'Night (even volume)', { comp: 85, preamp: 3, bass: 2 }],
  ['hall', 'Concert hall', { reverb: 35, room: 3, bass: 3 }],
  ['echo', 'Echo', { echo: 40, echoTime: 350, echoFeedback: 45 }],
];

const MAX_CUSTOM_PRESETS = 40;

function customPresets() {
  const list = loadState().eqCustom;
  return Array.isArray(list) ? list.filter((p) => p && p.id && p.label) : [];
}

function allPresets() {
  return [
    ...EQ_PRESETS.map(([id, label]) => [id, label]),
    ...customPresets().map((p) => [p.id, p.label]),
  ];
}

function eqFromPreset(id) {
  const entry = EQ_PRESETS.find(([pid]) => pid === id);
  const base = eqDefaults();
  if (!entry) {
    const custom = customPresets().find((p) => p.id === id);
    if (custom) return normalizeEq({ ...custom.params, on: true });
  }
  const p = entry ? entry[2] : {};
  return { ...base, ...p, bands: [...(p.bands || base.bands)] };
}

function presetPayload() {
  const presetData = {};
  for (const [id] of allPresets()) presetData[id] = eqFromPreset(id);
  return {
    presets: allPresets(),
    presetData,
    custom: customPresets().map((p) => p.id),
  };
}

function pushEqToWindow(params, ui) {
  if (alive(eqWin)) eqWin.webContents.send('eq-set', { params, ui });
}

function applyEqPreset(id) {
  const state = loadState();
  const params = { ...eqFromPreset(id), on: normalizeEq(state.eqParams).on };
  const ui = { ...(state.eqUi || { mode: 'easy' }), preset: id };
  saveState({ eqParams: params, eqUi: ui });
  sendToView('eq', params);
  pushEqToWindow(params, ui);
  refreshUi();
}

function setEqOn(on) {
  const state = loadState();
  const params = { ...normalizeEq(state.eqParams), on };
  const ui = state.eqUi || { mode: 'easy', preset: 'flat' };
  saveState({ eqParams: params });
  sendToView('eq', params);
  pushEqToWindow(params, ui);
  refreshUi();
}

function openEqualizer() {
  if (alive(eqWin)) {
    eqWin.show();
    eqWin.focus();
    return;
  }
  eqWin = new BrowserWindow({
    width: 860,
    height: 800,
    minWidth: 680,
    minHeight: 560,
    backgroundColor: '#0f0f0f',
    title: 'Equalizer',
    icon: makeIcon(64),
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  eqWin.removeMenu();
  eqWin.loadFile(path.join(__dirname, 'equalizer.html'));
  eqWin.on('closed', () => { eqWin = null; });
}

ipcMain.handle('eq-init', () => {
  const state = loadState();
  return {
    params: normalizeEq(state.eqParams),
    ui: state.eqUi || { mode: 'easy', preset: 'flat' },
    ...presetPayload(),
  };
});

ipcMain.on('eq-change', (_e, data) => {
  const params = normalizeEq(data.params);
  const prev = (loadState().eqUi || {}).preset;
  saveState({ eqParams: params, eqUi: data.ui });
  sendToView('eq', params);
  if (!data.ui || data.ui.preset !== prev) refreshUi();
});

ipcMain.handle('eq-save-preset', (_e, { label, params }) => {
  const name = String(label || '').trim().slice(0, 40);
  if (!name) return { error: 'Please type a name.' };
  const list = customPresets();
  if (list.length >= MAX_CUSTOM_PRESETS) return { error: `You can save up to ${MAX_CUSTOM_PRESETS} presets.` };
  const clean = normalizeEq(params);
  delete clean.on;
  const existing = list.find((p) => p.label.toLowerCase() === name.toLowerCase());
  let id;
  if (existing) {
    id = existing.id;
    existing.params = clean;
  } else {
    id = 'my-' + Date.now().toString(36);
    list.push({ id, label: name, params: clean });
  }
  const ui = { ...(loadState().eqUi || { mode: 'easy' }), preset: id };
  saveState({ eqCustom: list, eqUi: ui });
  refreshUi();
  return { id, ui, ...presetPayload() };
});

ipcMain.handle('eq-delete-preset', (_e, id) => {
  const list = customPresets().filter((p) => p.id !== id);
  const state = loadState();
  const ui = { ...(state.eqUi || { mode: 'easy' }) };
  if (ui.preset === id) ui.preset = 'custom';
  saveState({ eqCustom: list, eqUi: ui });
  refreshUi();
  return { ui, ...presetPayload() };
});

const VIZ_MODES = [
  ['off', 'Off'],
  ['cover', 'Behind album art'],
  ['circle', 'Circle around cover'],
  ['wave', 'Waveform line'],
  ['bottom', 'Above player bar'],
  ['glow', 'Glow line'],
  ['topbar', 'Top bar'],
];

const VIZ_COLORS = [
  ['cover', 'Cover colors'],
  ['rainbow', 'Rainbow'],
  ['white', 'White'],
  ['red', 'Red'],
  ['orange', 'Orange'],
  ['yellow', 'Yellow'],
  ['green', 'Green'],
  ['cyan', 'Cyan'],
  ['blue', 'Blue'],
  ['purple', 'Purple'],
  ['pink', 'Pink'],
];

const VIZ_SENS = [[0.7, 'Low'], [1, 'Normal'], [1.4, 'High'], [1.9, 'Max']];
const VIZ_BARS = [[32, '32 (chunky)'], [64, '64 (normal)'], [96, '96'], [128, '128 (dense)']];
const VIZ_FPS = [[60, 'Smooth (60 fps)'], [30, 'Power saver (30 fps)']];

const LRC_OFFSETS = [
  [2, 'Earlier by 2s'],
  [1, 'Earlier by 1s'],
  [0.5, 'Earlier by 0.5s'],
  [0, 'Normal'],
  [-0.5, 'Later by 0.5s'],
  [-1, 'Later by 1s'],
  [-2, 'Later by 2s'],
];

const SONG_OFFSETS = [[null, 'Use general sync'], ...LRC_OFFSETS];

const LRC_SIZES = [[0.85, 'Small'], [1, 'Normal'], [1.25, 'Large'], [1.5, 'Extra large']];

const SLEEP_OPTIONS = [
  ['off', 'Off'],
  ['15', '15 minutes'],
  ['30', '30 minutes'],
  ['45', '45 minutes'],
  ['60', '1 hour'],
  ['90', '1.5 hours'],
  ['song', 'After this song'],
];

function setSleep(mode) {
  clearTimeout(sleepTimer);
  sleepTimer = null;
  sleepEnd = 0;
  sleepMode = mode;
  if (mode === 'song') {
    sendCommand('sleep-song');
  } else if (mode === 'off') {
    sendCommand('sleep-cancel');
  } else {
    sendCommand('sleep-cancel');
    const ms = Number(mode) * 60000;
    sleepEnd = Date.now() + ms;
    sleepTimer = setTimeout(() => {
      sendCommand('sleep-fade');
      sleepMode = 'off';
      sleepEnd = 0;
      sleepTimer = null;
      refreshUi();
    }, ms);
  }
  refreshUi();
}

function sleepLeft() {
  return sleepEnd ? Math.max(1, Math.ceil((sleepEnd - Date.now()) / 60000)) : 0;
}

function currentVizMode(s) {
  const mode = s.vizMode || (s.visualizer === false ? 'off' : 'cover');
  return VIZ_MODES.some(([id]) => id === mode) ? mode : 'cover';
}

function songOffsetFor(s, key) {
  const map = s.lrcSongOffsets || {};
  return key && typeof map[key] === 'number' ? map[key] : null;
}

function setSongOffset(value) {
  const key = songKey(lastSong);
  if (!key) return;
  const map = { ...(loadState().lrcSongOffsets || {}) };
  delete map[key];
  if (typeof value === 'number') map[key] = value;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length - 500; i++) delete map[keys[i]];
  setting({ lrcSongOffsets: map });
}

function reloadLyrics() {
  sendCommand('reload-lyrics');
}

function settingsModel() {
  const s = loadState();
  const key = songKey(lastSong);
  return {
    state: loadState(),
    vizMode: currentVizMode(s),
    eqOn: normalizeEq(s.eqParams).on,
    eqPreset: (s.eqUi && s.eqUi.preset) || 'flat',
    presets: allPresets(),
    options: {
      vizMode: VIZ_MODES,
      vizColor: VIZ_COLORS,
      vizSens: VIZ_SENS,
      vizBars: VIZ_BARS,
      vizFps: VIZ_FPS,
      lrcOffset: LRC_OFFSETS,
      songOffset: SONG_OFFSETS,
      lrcSize: LRC_SIZES,
      sleep: SLEEP_OPTIONS,
    },
    sleepMode,
    sleepLeft: sleepLeft(),
    song: key ? { title: lastSong.title, artist: lastSong.artist } : null,
    songOffset: songOffsetFor(s, key),
    mini: alive(miniWin),
  };
}

function openSettings() {
  if (alive(settingsWin)) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 620,
    height: 780,
    minWidth: 480,
    minHeight: 420,
    backgroundColor: '#0f0f0f',
    title: 'YMP Settings',
    icon: makeIcon(64),
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  settingsWin.removeMenu();
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}

ipcMain.handle('settings-init', () => settingsModel());

ipcMain.on('settings-set', (_e, partial) => {
  if (partial && typeof partial === 'object') setting(partial);
});

ipcMain.on('settings-action', (_e, { action, value }) => {
  if (action === 'eq-on') setEqOn(!!value);
  else if (action === 'eq-preset') applyEqPreset(value);
  else if (action === 'open-eq') openEqualizer();
  else if (action === 'sleep') setSleep(value);
  else if (action === 'song-offset') setSongOffset(value);
  else if (action === 'reload-lyrics') reloadLyrics();
  else if (action === 'search-lyrics') openLyricsSearch();
  else if (action === 'diagnose') sendCommand('diagnose');
  else if (action === 'mini') setMini(!!value);
  else if (action === 'wrapped') openWrapped();
});

function miniPosition() {
  const b = loadState().miniBounds;
  const size = { width: 380, height: 116 };
  if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && onScreen({ ...b, ...size }, 40)) {
    return { x: b.x, y: b.y, ...size };
  }
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - size.width - 24, y: a.y + a.height - size.height - 24, ...size };
}

function sendMiniSong() {
  if (alive(miniWin) && lastSong) miniWin.webContents.send('mini-song', lastSong);
}

function setMini(on) {
  if (on) {
    if (alive(miniWin)) {
      miniWin.show();
      miniWin.focus();
      return;
    }
    miniWin = new BrowserWindow({
      ...miniPosition(),
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      title: 'YMP Mini player',
      webPreferences: { nodeIntegration: true, contextIsolation: false },
    });
    miniWin.loadFile(path.join(__dirname, 'mini.html'));
    miniWin.webContents.on('did-finish-load', sendMiniSong);
    miniWin.on('moved', () => {
      if (!alive(miniWin)) return;
      const [x, y] = miniWin.getPosition();
      saveState({ miniBounds: { x, y } });
    });
    miniWin.on('closed', () => {
      miniWin = null;
      if (!quitting) setting({ miniOpen: false });
    });
    setting({ miniOpen: true });
  } else if (alive(miniWin)) {
    miniWin.close();
  } else {
    setting({ miniOpen: false });
  }
}

ipcMain.on('mini-cmd', (_e, cmd) => {
  if (cmd === 'show') showWindow();
  else if (cmd === 'close') setMini(false);
  else if (['playpause', 'next', 'prev'].includes(cmd)) sendCommand(cmd);
});

ipcMain.on('mini-seek', (_e, frac) => {
  if (Number.isFinite(frac)) sendToView('seek', Math.max(0, Math.min(1, frac)));
});

ipcMain.on('mini-tick', (_e, data) => {
  if (alive(miniWin)) miniWin.webContents.send('mini-tick', data);
});

function openLoginWindow() {
  if (alive(loginWin)) {
    loginWin.focus();
    return;
  }
  loginWin = new BrowserWindow({
    width: 520,
    height: 720,
    parent: win,
    autoHideMenuBar: true,
  });

  const wc = loginWin.webContents;
  wc.on('did-fail-load', (_e, code, desc, url) =>
    console.error('[login] Load failed:', code, desc, url));
  wc.on('did-navigate', (_e, url) => {
    console.log('[login] Navigated to:', url);
    if (url.startsWith(HOME_URL)) {
      loginWin.close();
      view.webContents.reload();
    }
  });
  wc.on('did-redirect-navigation', (d) => console.log('[login] Redirect to:', d.url));

  loginWin.on('closed', () => { loginWin = null; });
  loginWin.loadURL(LOGIN_URL);
}

function createWindow() {
  Menu.setApplicationMenu(null);

  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://accounts.google.com/*'] },
    (details, callback) => {
      const headers = details.requestHeaders;
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase().startsWith('sec-ch-ua')) delete headers[key];
      }
      callback({ requestHeaders: headers });
    }
  );

  const state = loadState();

  win = new BrowserWindow({
    ...startBounds(state),
    title: APP_NAME,
    icon: makeIcon(64),
    backgroundColor: '#000000',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#000000', symbolColor: '#ffffff', height: BAR_HEIGHT },
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  if (state.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'titlebar.html'));

  view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  view.setBackgroundColor('#030303');
  win.contentView.addChildView(view);
  layout();

  ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']
    .forEach((ev) => win.on(ev, layout));
  ['resize', 'move', 'maximize', 'unmaximize'].forEach((ev) => win.on(ev, saveBoundsSoon));
  win.on('focus', () => view.webContents.focus());
  win.on('closed', () => {
    quitting = true;
    app.quit();
  });
  win.on('show', () => setTimeout(updateThumbar, 300));
  win.on('session-end', () => {
    finishPlay();
    writeState();
  });
  win.webContents.on('did-finish-load', () => setTimeout(updateThumbar, 300));

  win.on('close', (event) => {
    saveBounds();
    if (!quitting && loadState().closeToTray !== false) {
      event.preventDefault();
      win.hide();
      if (!loadState().trayHintShown && tray && typeof tray.displayBalloon === 'function') {
        tray.displayBalloon({
          title: APP_NAME,
          content: 'Still playing in the tray. Right-click the tray icon to quit.',
        });
        saveState({ trayHintShown: true });
      }
    }
  });

  const wc = view.webContents;

  wc.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  wc.on('will-navigate', (event) => {
    if (event.url.startsWith('https://accounts.google.com')) {
      event.preventDefault();
      openLoginWindow();
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return { action: 'deny' };
    }
    const host = u.hostname;
    const inDomain = (d) => host === d || host.endsWith('.' + d);
    if (host === 'accounts.google.com') {
      openLoginWindow();
    } else if (u.protocol === 'https:' && (inDomain('google.com') || inDomain('youtube.com'))) {
      wc.loadURL(url);
    } else if (u.protocol === 'https:' || u.protocol === 'http:') {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  wc.on('did-fail-load', (_e, code, desc, url) => {
    console.error('Load failed:', code, desc, url);
  });

  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F2') openLoginWindow();
    if (input.key === 'F12') wc.toggleDevTools();
  });

  const startUrl =
    state.url && state.url.startsWith(HOME_URL + '/watch') ? state.url : HOME_URL;
  wc.loadURL(startUrl);
}

function scheduleRPC() {
  if (rpcRetry || quitting) return;
  rpcRetry = setTimeout(() => {
    rpcRetry = null;
    startRPC();
  }, 30000);
}

async function startRPC() {
  if (rpc) {
    const old = rpc;
    rpc = null;
    old.destroy().catch(() => {});
  }
  rpcReady = false;
  const client = new RPC.Client({ transport: 'ipc' });
  rpc = client;
  client.on('error', (e) => console.error('[discord] error:', e && e.message ? e.message : e));
  client.on('ready', () => {
    if (rpc !== client) return;
    rpcReady = true;
    rpcWarned = false;
    presenceSig = '';
    console.log('Discord RPC ready');
    if (lastSong) updatePresence(lastSong);
  });
  client.on('disconnected', () => {
    if (rpc !== client) return;
    rpcReady = false;
    console.log('[discord] disconnected, will retry every 30 s');
    scheduleRPC();
  });
  try {
    await client.login({ clientId: CLIENT_ID });
  } catch (e) {
    if (rpc !== client) return;
    rpcReady = false;
    if (!rpcWarned) {
      console.error('[discord] not connected (' + e.message + '), will retry every 30 s');
      rpcWarned = true;
    }
    scheduleRPC();
  }
}

function setPresence(activity) {
  if (!rpc || !rpcReady) return;
  rpc
    .request('SET_ACTIVITY', { pid: process.pid, activity })
    .then(() => {
      console.log('[discord] updated:', activity.details, '|', activity.state, activity.buttons ? '(with button)' : '');
    })
    .catch((e) => {
      presenceSig = '';
      console.error('[discord] failed:', e && e.message ? e.message : e);
    });
}

function textOr(value, fallback) {
  if (!value) return fallback;
  return (value.length < 2 ? value + '\u2800' : value).slice(0, 128);
}

function sendPresence(activity) {
  const start = activity && activity.timestamps ? activity.timestamps.start : 0;
  const sig = JSON.stringify({ ...activity, timestamps: undefined });
  if (sig === presenceSig && Math.abs(start - presenceStart) < 3000) return;
  presenceSig = sig;
  presenceStart = start;
  if (activity) {
    setPresence(activity);
  } else {
    rpc.clearActivity()
      .then(() => console.log('[discord] cleared (paused)'))
      .catch((e) => {
        presenceSig = '';
        console.error('[discord] failed:', e.message);
      });
  }
}

function updatePresence(song) {
  if (!rpc || !rpcReady) return;
  const s = loadState();
  const title = textOr(song.title, 'Unknown title');
  const artist = textOr(song.artist, 'Unknown artist');

  if (song.paused) {
    if (s.discordPaused === false) {
      sendPresence(null);
      return;
    }
    const paused = {
      details: title,
      state: `Paused · ${artist}`.slice(0, 128),
      instance: false,
    };
    if (song.image) paused.assets = { large_image: song.image, large_text: title };
    sendPresence(paused);
    return;
  }

  const activity = {
    details: title,
    state: artist,
    timestamps: { start: Math.round(Date.now() - songElapsedNow() * 1000) },
    instance: false,
  };
  if (song.image) activity.assets = { large_image: song.image, large_text: title };
  if (s.discordButton !== false && song.url) {
    activity.buttons = [{ label: 'Listen on YouTube Music', url: song.url }];
  }
  sendPresence(activity);
}

async function notifySong(song) {
  if (!Notification.isSupported()) return;
  const buf = song.image ? await fetchImageBuffer(song.image) : null;
  const icon = buf ? nativeImage.createFromBuffer(buf) : makeIcon();
  const n = new Notification({ title: song.title, body: song.artist, icon, silent: true });
  n.on('click', showWindow);
  n.show();
}

async function lrclibGet(url, ctx) {
  try {
    const res = await net.fetch(url, { headers: { 'User-Agent': `YMP/${app.getVersion()}` } });
    if (res.status === 429 || res.status >= 500) {
      if (ctx) ctx.failed = true;
      return null;
    }
    if (!res.ok) return null;
    return await res.json();
  } catch {
    if (ctx) ctx.failed = true;
    return null;
  }
}

function cleanTitle(title) {
  return title
    .replace(/\s*[\(\[][^\)\]]*(official|video|audio|lyric|visuali[sz]er|remaster|hd|4k)[^\)\]]*[\)\]]/gi, '')
    .trim();
}

function parseLrc(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const line = raw.replace(/\[[^\]]*\]/g, '').replace(/<[^>]*>/g, '').trim();
    for (const m of stamps) {
      out.push({ t: parseInt(m[1], 10) * 60 + parseFloat(m[2]), text: line });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function toLyricsData(hit) {
  if (!hit) return null;
  if (hit.instrumental) return { instrumental: true };
  if (hit.syncedLyrics) {
    const synced = parseLrc(hit.syncedLyrics);
    if (synced.length) return { synced };
  }
  if (hit.plainLyrics) return { plain: hit.plainLyrics.split('\n') };
  return null;
}

async function findLyrics({ title, artist, album, duration }, ctx) {
  const q = encodeURIComponent;
  const clean = cleanTitle(title);
  const dur = duration || 0;

  const params =
    `track_name=${q(clean)}&artist_name=${q(artist)}` +
    (album ? `&album_name=${q(album)}` : '') +
    (dur ? `&duration=${dur}` : '');
  let hit = await lrclibGet(`https://lrclib.net/api/get?${params}`, ctx);

  if (!hit) {
    let list = await lrclibGet(
      `https://lrclib.net/api/search?track_name=${q(clean)}&artist_name=${q(artist)}`,
      ctx
    );
    if (!Array.isArray(list) || !list.length) {
      list = await lrclibGet(`https://lrclib.net/api/search?q=${q(clean + ' ' + artist)}`, ctx);
    }
    if (Array.isArray(list) && list.length) {
      const ok = list.filter(
        (x) => (x.syncedLyrics || x.plainLyrics) && (!dur || Math.abs((x.duration || 0) - dur) <= 8)
      );
      ok.sort(
        (a, b) =>
          (!!b.syncedLyrics - !!a.syncedLyrics) ||
          (Math.abs((a.duration || 0) - dur) - Math.abs((b.duration || 0) - dur))
      );
      hit = ok[0] || null;
    }
  }
  return toLyricsData(hit);
}

const LYRICS_CACHE_MAX = 400;
const NEGATIVE_TTL = 30 * 60 * 1000;
let lyricsCache = null;
let lyricsCacheTimer = null;
const lyricsInflight = new Map();

function lyricsKeyOf(title, artist) {
  return `${title}|${artist}`.toLowerCase();
}

function getLyricsCache() {
  if (!lyricsCache) {
    lyricsCache = new Map();
    try {
      const list = JSON.parse(fs.readFileSync(lyricsCacheFile, 'utf8'));
      if (Array.isArray(list)) for (const [k, v] of list) lyricsCache.set(k, v);
    } catch {}
  }
  return lyricsCache;
}

function saveLyricsCacheSoon() {
  clearTimeout(lyricsCacheTimer);
  lyricsCacheTimer = setTimeout(() => {
    const list = [...getLyricsCache().entries()].filter(([, v]) => v.data);
    const tmp = lyricsCacheFile + '.tmp';
    fs.writeFile(tmp, JSON.stringify(list), (e) => {
      if (e) return console.error('Could not save lyrics cache:', e.message);
      fs.rename(tmp, lyricsCacheFile, (e2) => {
        if (e2) console.error('Could not save lyrics cache:', e2.message);
      });
    });
  }, 2000);
}

function cacheGet(key, dur) {
  const cache = getLyricsCache();
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (!entry.data && Date.now() - entry.at > NEGATIVE_TTL) {
    cache.delete(key);
    return undefined;
  }
  if (dur && entry.dur && Math.abs(entry.dur - dur) > 3) return undefined;
  return entry.data;
}

function cacheSet(key, dur, data) {
  const cache = getLyricsCache();
  cache.delete(key);
  cache.set(key, { dur: dur || 0, data, at: Date.now() });
  while (cache.size > LYRICS_CACHE_MAX) cache.delete(cache.keys().next().value);
  if (data) saveLyricsCacheSoon();
}

function cacheDelete(key) {
  if (getLyricsCache().delete(key)) saveLyricsCacheSoon();
}

async function lyricsById(id, ctx) {
  const hit = await lrclibGet(`https://lrclib.net/api/get/${encodeURIComponent(id)}`, ctx);
  return toLyricsData(hit);
}

function getLyrics(args, fresh) {
  const key = lyricsKeyOf(args.title, args.artist);
  if (!fresh) {
    const cached = cacheGet(key, args.duration);
    if (cached !== undefined) return Promise.resolve(cached);
    if (lyricsInflight.has(key)) return lyricsInflight.get(key);
  }
  const job = (async () => {
    const ctx = { failed: false };
    const pick = (loadState().lrcPicks || {})[key];
    let data = pick ? await lyricsById(pick, ctx) : null;
    if (!data) data = await findLyrics(args, ctx);
    if (data || !ctx.failed) cacheSet(key, args.duration, data);
    else {
      console.error('[lyrics] LRCLIB could not be reached, retrying soon');
      return { offline: true };
    }
    return data;
  })();
  lyricsInflight.set(key, job);
  job.finally(() => {
    if (lyricsInflight.get(key) === job) lyricsInflight.delete(key);
  });
  return job;
}

ipcMain.handle('fetch-lyrics', async (_e, args) => {
  if (args.cacheOnly) {
    const cached = cacheGet(lyricsKeyOf(args.title, args.artist), 0);
    return cached === undefined ? { miss: true } : cached;
  }
  return getLyrics(args, !!args.fresh);
});

ipcMain.on('prefetch-lyrics', (_e, args) => {
  if (!args || !args.title || !args.artist) return;
  getLyrics(args, false).catch(() => {});
});

function lyricsSearchModel() {
  if (!lastSong) return null;
  const key = lyricsKeyOf(lastSong.title, lastSong.artist);
  return {
    key,
    songKey: songKey(lastSong),
    title: lastSong.title,
    artist: lastSong.artist,
    duration: lastSong.duration || 0,
    picked: (loadState().lrcPicks || {})[key] || null,
  };
}

function openLyricsSearch() {
  if (alive(lyricsWin)) {
    lyricsWin.webContents.send('lrc-song', lyricsSearchModel());
    lyricsWin.show();
    lyricsWin.focus();
    return;
  }
  lyricsWin = new BrowserWindow({
    width: 720,
    height: 760,
    minWidth: 520,
    minHeight: 480,
    backgroundColor: '#0f0f0f',
    title: 'Search lyrics',
    icon: makeIcon(64),
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  lyricsWin.removeMenu();
  lyricsWin.loadFile(path.join(__dirname, 'lyrics.html'));
  lyricsWin.on('closed', () => { lyricsWin = null; });
}

function previewOf(hit) {
  const text = hit.plainLyrics || (hit.syncedLyrics || '').replace(/\[[^\]]*\]/g, '');
  return text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' / ');
}

ipcMain.handle('lrc-search-init', () => lyricsSearchModel());

ipcMain.handle('lrc-search', async (_e, query) => {
  const q = String(query || '').trim();
  if (!q) return [];
  const list = await lrclibGet(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`);
  if (!Array.isArray(list)) return null;
  return list.slice(0, 40).map((x) => ({
    id: x.id,
    track: x.trackName || x.name || '',
    artist: x.artistName || '',
    album: x.albumName || '',
    duration: Math.round(x.duration || 0),
    synced: !!x.syncedLyrics,
    plain: !!x.plainLyrics,
    instrumental: !!x.instrumental,
    preview: previewOf(x),
  }));
});

ipcMain.handle('lrc-pick', async (_e, { key, songKey: sk, id }) => {
  const data = await lyricsById(id);
  if (!data) return { error: 'Could not load these lyrics. Try another result.' };
  const picks = { ...(loadState().lrcPicks || {}) };
  delete picks[key];
  picks[key] = id;
  const keys = Object.keys(picks);
  for (let i = 0; i < keys.length - 300; i++) delete picks[keys[i]];
  saveState({ lrcPicks: picks });
  cacheSet(key, lastSong && lyricsKeyOf(lastSong.title, lastSong.artist) === key ? lastSong.duration : 0, data);
  sendToView('lyrics-set', { key: sk, data });
  return { ok: true };
});

ipcMain.handle('lrc-auto', (_e, { key }) => {
  const picks = { ...(loadState().lrcPicks || {}) };
  delete picks[key];
  saveState({ lrcPicks: picks });
  cacheDelete(key);
  reloadLyrics();
  return { ok: true };
});

ipcMain.handle('get-resume', () => loadState());
ipcMain.handle('fetch-image', (_e, url) => fetchImageBuffer(url));
ipcMain.on('save-state', (_e, state) => saveState(state));

ipcMain.on('open-settings', openSettings);
ipcMain.on('open-wrapped', openWrapped);

ipcMain.on('viz-data', (_e, data) => {
  if (alive(win)) win.webContents.send('viz-data', data);
});

ipcMain.on('sleep-done', () => {
  sleepMode = 'off';
  refreshUi();
});

ipcMain.on('diagnose-result', async (_e, report) => {
  if (!report || !Array.isArray(report.items)) return;
  const failed = report.items.filter((i) => !i.ok);
  const lines = report.items.map((i) => `${i.ok ? '✓' : '✗'} ${i.label}${i.detail ? ' (' + i.detail + ')' : ''}`);
  const text = [...lines, '', ...(report.notes || [])].join('\n');
  showWindow();
  const { response } = await dialog.showMessageBox(win, {
    type: failed.length ? 'warning' : 'info',
    title: 'YouTube layout check',
    message: failed.length
      ? `${failed.length} of ${report.items.length} items were not found`
      : `All ${report.items.length} items were found`,
    detail: text,
    buttons: ['Copy report', 'Close'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response === 0) clipboard.writeText(`YMP layout check\n${text}`);
});

const historyFile = path.join(app.getPath('userData'), 'history.jsonl');
const DAY = 86400;
let history = null;
let historyFirst = Infinity;
let playNow = null;
let wrappedWin = null;

function loadHistory() {
  if (!history) {
    history = [];
    try {
      for (const line of fs.readFileSync(historyFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e && e.t && e.s && e.ti && e.ar) {
            history.push(e);
            historyFirst = Math.min(historyFirst, e.t);
          }
        } catch {}
      }
    } catch {}
  }
  return history;
}

function smallCover(url) {
  return url ? url.replace(/=w\d+-h\d+.*$/, '=w120-h120') : '';
}

function recordPlay(p) {
  if (!p || p.off || loadState().statsOn === false) return;
  let secs = p.played + (p.playingSince ? (Date.now() - p.playingSince) / 1000 : 0);
  if (p.duration) secs = Math.min(secs, p.duration + 5);
  secs = Math.round(secs);
  if (secs < 10 || !p.title || !p.artist) return;
  const e = { t: p.startedAt, s: secs, d: Math.round(p.duration || 0), ti: p.title, ar: p.artist };
  if (p.album) e.al = p.album;
  if (p.image) e.img = p.image;
  loadHistory().push(e);
  historyFirst = Math.min(historyFirst, e.t);
  try {
    fs.appendFileSync(historyFile, JSON.stringify(e) + '\n');
  } catch (err) {
    console.error('Could not save listening history:', err.message);
  }
  if (alive(wrappedWin)) wrappedWin.webContents.send('wrapped-changed');
}

function trackPlay(song) {
  const now = Date.now();
  const key = songKey(song);
  const p = playNow;
  const prevPos = p ? p.pos + (p.paused ? 0 : (now - p.posAt) / 1000) : 0;
  const restarted = p && p.key === key && song.elapsed < 5 && prevPos - song.elapsed > 20;

  if (!p || p.key !== key || restarted) {
    recordPlay(p);
    playNow = {
      key,
      off: loadState().statsOn === false,
      title: song.title,
      artist: song.artist,
      album: song.album || '',
      image: smallCover(song.image),
      duration: song.duration || 0,
      startedAt: Math.floor(now / 1000 - (song.elapsed || 0)),
      played: 0,
      playingSince: song.paused ? null : now,
      pos: song.elapsed || 0,
      posAt: now,
      paused: song.paused,
    };
    return;
  }

  if (song.paused && p.playingSince) {
    p.played += (now - p.playingSince) / 1000;
    p.playingSince = null;
  } else if (!song.paused && !p.playingSince) {
    p.playingSince = now;
  }
  if (song.duration) p.duration = song.duration;
  if (song.album) p.album = song.album;
  if (song.image) p.image = smallCover(song.image);
  p.pos = song.elapsed || 0;
  p.posAt = now;
  p.paused = song.paused;
}

function finishPlay() {
  recordPlay(playNow);
  playNow = null;
}

function pausePlayClock() {
  if (playNow && playNow.playingSince) {
    playNow.played += (Date.now() - playNow.playingSince) / 1000;
    playNow.playingSince = null;
  }
}

function resumePlayClock() {
  if (playNow && !playNow.playingSince && lastSong && !lastSong.paused) playNow.playingSince = Date.now();
}

const fmtDay = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function periodRange(period, offset) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  let start;
  let end;
  let label;
  if (period === 'week') {
    const dow = (now.getDay() + 6) % 7;
    start = new Date(y, m, now.getDate() - dow + offset * 7);
    end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
    const last = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1);
    label = `${fmtDay(start)} – ${fmtDay(last)}, ${last.getFullYear()}`;
  } else if (period === 'month') {
    start = new Date(y, m + offset, 1);
    end = new Date(y, m + offset + 1, 1);
    label = start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  } else if (period === 'year') {
    start = new Date(y + offset, 0, 1);
    end = new Date(y + offset + 1, 0, 1);
    label = String(y + offset);
  } else {
    const first = Number.isFinite(historyFirst) ? new Date(historyFirst * 1000) : now;
    start = new Date(first.getFullYear(), first.getMonth(), first.getDate());
    end = new Date(y, m, now.getDate() + 1);
    label = 'All time';
  }
  return { start: start.getTime() / 1000, end: end.getTime() / 1000, startDate: start, endDate: end, label };
}

function dayKey(t) {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayIndex(t, startDate) {
  const d = new Date(t * 1000);
  const mid = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((mid - startDate) / 86400000);
}

function timeline(period, items, r) {
  let labels;
  let index;
  if (period === 'week') {
    labels = WEEKDAYS.slice();
    index = (e) => dayIndex(e.t, r.startDate);
  } else if (period === 'month') {
    const days = new Date(r.startDate.getFullYear(), r.startDate.getMonth() + 1, 0).getDate();
    labels = Array.from({ length: days }, (_, i) => String(i + 1));
    index = (e) => new Date(e.t * 1000).getDate() - 1;
  } else if (period === 'year') {
    labels = MONTHS.slice();
    index = (e) => new Date(e.t * 1000).getMonth();
  } else {
    const a = r.startDate;
    const b = new Date(r.end * 1000 - 1000);
    const months = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() + 1;
    if (months <= 24) {
      labels = Array.from({ length: months }, (_, i) => {
        const d = new Date(a.getFullYear(), a.getMonth() + i, 1);
        return `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`;
      });
      index = (e) => {
        const d = new Date(e.t * 1000);
        return (d.getFullYear() - a.getFullYear()) * 12 + d.getMonth() - a.getMonth();
      };
    } else {
      const years = b.getFullYear() - a.getFullYear() + 1;
      labels = Array.from({ length: years }, (_, i) => String(a.getFullYear() + i));
      index = (e) => new Date(e.t * 1000).getFullYear() - a.getFullYear();
    }
  }
  const values = new Array(labels.length).fill(0);
  for (const e of items) {
    const i = index(e);
    if (i >= 0 && i < values.length) values[i] += e.s;
  }
  return { labels, values };
}

function trackKeyOf(e) {
  return `${cleanTitle(e.ti).toLowerCase()}|${e.ar.toLowerCase()}`;
}

function sumUp(items) {
  let secs = 0;
  let plays = 0;
  const tracks = new Set();
  const artists = new Set();
  for (const e of items) {
    secs += e.s;
    if (e.s >= 30) plays++;
    tracks.add(trackKeyOf(e));
    artists.add(e.ar.toLowerCase());
  }
  return { secs, plays, tracks: tracks.size, artists: artists.size };
}

function buildWrapped(period, offset) {
  const all = loadHistory();
  const p = ['week', 'month', 'year', 'all'].includes(period) ? period : 'week';
  const off = p === 'all' ? 0 : Math.min(0, Math.round(Number(offset) || 0));
  const r = periodRange(p, off);
  const items = all.filter((e) => e.t >= r.start && e.t < r.end);
  const totals = sumUp(items);

  let previous = null;
  if (p !== 'all') {
    const pr = periodRange(p, off - 1);
    previous = sumUp(all.filter((e) => e.t >= pr.start && e.t < pr.end));
  }

  const artists = new Map();
  const tracks = new Map();
  const albums = new Map();
  const hours = new Array(24).fill(0);
  const days = new Map();
  const dayTrack = new Map();
  for (const e of items) {
    const ak = e.ar.toLowerCase();
    const a = artists.get(ak) || { name: e.ar, secs: 0, plays: 0, img: '', top: 0, trackSecs: new Map() };
    a.secs += e.s;
    if (e.s >= 30) a.plays++;
    const tk = trackKeyOf(e);
    const ts = (a.trackSecs.get(tk) || 0) + e.s;
    a.trackSecs.set(tk, ts);
    if (e.img && ts >= a.top) {
      a.top = ts;
      a.img = e.img;
    }
    artists.set(ak, a);

    const t = tracks.get(tk) || { title: cleanTitle(e.ti) || e.ti, artist: e.ar, secs: 0, plays: 0, img: '' };
    t.secs += e.s;
    if (e.s >= 30) t.plays++;
    if (e.img) t.img = e.img;
    tracks.set(tk, t);

    if (e.al) {
      const lk = `${e.al.toLowerCase()}|${ak}`;
      const l = albums.get(lk) || { title: e.al, artist: e.ar, secs: 0, img: '' };
      l.secs += e.s;
      if (e.img) l.img = e.img;
      albums.set(lk, l);
    }

    hours[new Date(e.t * 1000).getHours()] += e.s;
    const dk = dayKey(e.t);
    days.set(dk, (days.get(dk) || 0) + e.s);
    if (e.s >= 30) {
      const dtk = `${dk}|${tk}`;
      dayTrack.set(dtk, (dayTrack.get(dtk) || 0) + 1);
    }
  }

  let topDay = null;
  for (const [k, secs] of days) {
    if (!topDay || secs > topDay.secs) topDay = { k, secs };
  }
  if (topDay) {
    const [yy, mm, dd] = topDay.k.split('-').map(Number);
    topDay.label = new Date(yy, mm, dd).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  }

  let streak = 0;
  let run = 0;
  const nowSec = Date.now() / 1000;
  const lastDay = Math.min(r.end, nowSec + DAY);
  for (let d = new Date(r.startDate); d.getTime() / 1000 < lastDay; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    if (days.has(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`)) {
      run++;
      streak = Math.max(streak, run);
    } else {
      run = 0;
    }
  }

  let replay = null;
  for (const [k, count] of dayTrack) {
    if (count >= 2 && (!replay || count > replay.count)) {
      const tk = k.slice(k.indexOf('|') + 1);
      const t = tracks.get(tk);
      if (t) replay = { count, title: t.title, artist: t.artist };
    }
  }

  const firstSeen = new Map();
  for (const e of all) {
    const ak = e.ar.toLowerCase();
    if (!firstSeen.has(ak) || e.t < firstSeen.get(ak)) firstSeen.set(ak, e.t);
  }
  const discoveries = [...artists.entries()]
    .filter(([ak]) => firstSeen.get(ak) >= r.start)
    .sort((x, y) => y[1].secs - x[1].secs)
    .map(([, a]) => a.name);

  const spanDays = Math.max(1, Math.ceil((Math.min(r.end, nowSec) - r.start) / DAY));
  const byPlays = (x, y) => y.plays - x.plays || y.secs - x.secs;

  return {
    period: p,
    offset: off,
    label: r.label,
    canPrev: p !== 'all' && historyFirst < r.start,
    canNext: off < 0,
    empty: items.length === 0,
    hasHistory: all.length > 0,
    totals,
    previous,
    avgPerDay: totals.secs / spanDays,
    topArtists: [...artists.values()].sort((x, y) => y.secs - x.secs).slice(0, 10)
      .map(({ name, secs, plays, img }) => ({ name, secs, plays, img })),
    topTracks: [...tracks.values()].sort(byPlays).slice(0, 10),
    topAlbums: [...albums.values()].sort((x, y) => y.secs - x.secs).slice(0, 5),
    timeline: timeline(p, items, r),
    hours,
    topDay: topDay ? { label: topDay.label, secs: topDay.secs } : null,
    streak,
    replay,
    discoveries: { count: discoveries.length, names: discoveries.slice(0, 5) },
    file: historyFile,
  };
}

function openWrapped() {
  if (alive(wrappedWin)) {
    wrappedWin.show();
    wrappedWin.focus();
    return;
  }
  wrappedWin = new BrowserWindow({
    width: 1000,
    height: 860,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: '#0f0f0f',
    title: 'YMP Wrapped',
    icon: makeIcon(64),
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  wrappedWin.removeMenu();
  wrappedWin.loadFile(path.join(__dirname, 'wrapped.html'));
  wrappedWin.on('closed', () => { wrappedWin = null; });
}

function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

ipcMain.handle('wrapped-get', (_e, { period, offset }) => buildWrapped(period, offset));

ipcMain.handle('wrapped-export', async () => {
  const rows = loadHistory().slice().sort((a, b) => a.t - b.t);
  if (!rows.length) return { error: 'Nothing to export yet.' };
  const { canceled, filePath } = await dialog.showSaveDialog(wrappedWin || win, {
    title: 'Export listening history',
    defaultPath: path.join(app.getPath('documents'), 'YMP listening history.csv'),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  const lines = ['started,seconds_listened,song_length,title,artist,album'];
  for (const e of rows) {
    lines.push([new Date(e.t * 1000).toISOString(), e.s, e.d || '', e.ti, e.ar, e.al || ''].map(csvCell).join(','));
  }
  fs.writeFileSync(filePath, '﻿' + lines.join('\r\n'));
  return { ok: true, count: rows.length };
});

ipcMain.on('wrapped-folder', () => {
  if (fs.existsSync(historyFile)) shell.showItemInFolder(historyFile);
  else shell.openPath(app.getPath('userData'));
});

ipcMain.handle('wrapped-clear', async () => {
  const count = loadHistory().length;
  if (!count) return { ok: true };
  const { response } = await dialog.showMessageBox(wrappedWin || win, {
    type: 'warning',
    title: 'Clear listening history',
    message: `Delete all ${count} saved plays?`,
    detail: 'This removes your whole listening history from this PC and cannot be undone. Export it first if you want a copy.',
    buttons: ['Delete everything', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return { canceled: true };
  history = [];
  historyFirst = Infinity;
  if (playNow) playNow.off = true;
  try {
    fs.writeFileSync(historyFile, '');
  } catch (err) {
    return { error: err.message };
  }
  return { ok: true };
});

ipcMain.on('song-update', (_e, song) => {
  const s = loadState();
  const prevKey = songKey(lastSong);
  const prevPaused = lastSong ? lastSong.paused : null;
  lastSong = { ...song, at: Date.now() };

  if (!song.paused) {
    const key = `${song.title}|${song.artist}`;
    if (lastNotifyKey === null) {
      lastNotifyKey = key;
    } else if (key !== lastNotifyKey) {
      lastNotifyKey = key;
      if (s.notify !== false && win && !(win.isVisible() && win.isFocused())) notifySong(song);
    }
  }

  sendMiniSong();
  if (prevKey !== songKey(lastSong) || prevPaused !== song.paused) refreshUi();
  else updateTaskbar();

  updatePresence(lastSong);
  trackPlay(lastSong);
});

app.on('second-instance', showWindow);

app.on('before-quit', () => {
  quitting = true;
  finishPlay();
  writeState();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  writeState();
});

app.whenReady().then(() => {
  if (!gotLock) return;
  createWindow();
  createTray();
  registerMediaKeys();
  startRPC();
  setInterval(updateTaskbar, 1000);
  if (loadState().miniOpen === true) setMini(true);
  removeStateKeys(['lbToken', 'lbTokenEnc', 'lbQueue', 'lbOn']);
  powerMonitor.on('suspend', pausePlayClock);
  powerMonitor.on('resume', resumePlayClock);
});

app.on('window-all-closed', () => app.quit());

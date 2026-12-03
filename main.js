const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, Notification, Tray,
  globalShortcut, nativeImage, nativeTheme, net, screen, session, shell,
  dialog, clipboard, safeStorage,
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

function saveState(partial) {
  stateCache = { ...loadState(), ...partial };
  try {
    fs.writeFileSync(stateFile, JSON.stringify(stateCache));
  } catch (e) {
    console.error('Could not save state:', e.message);
  }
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

function publicState() {
  const s = loadState();
  delete s.lbToken;
  delete s.lbTokenEnc;
  delete s.lbQueue;
  return s;
}

function pushSettings() {
  sendToView('settings', publicState());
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
    state: publicState(),
    vizMode: currentVizMode(s),
    eqOn: normalizeEq(s.eqParams).on,
    eqPreset: (s.eqUi && s.eqUi.preset) || 'flat',
    presets: allPresets(),
    options: {
      vizMode: VIZ_MODES,
      vizColor: VIZ_COLORS,
      vizSens: VIZ_SENS,
      vizBars: VIZ_BARS,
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
    lb: lbModel(),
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
  else if (action === 'lb-token') lbSetToken(value);
  else if (action === 'lb-clear') lbClear();
  else if (action === 'lb-site') shell.openExternal(LB_TOKEN_SITE);
  else if (action === 'lb-profile' && lbUser) shell.openExternal(`https://listenbrainz.org/user/${encodeURIComponent(lbUser)}/`);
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
    console.log('Popup requested:', url);
    const host = new URL(url).hostname;
    if (host === 'accounts.google.com') {
      openLoginWindow();
    } else if (host.endsWith('google.com') || host.endsWith('youtube.com')) {
      wc.loadURL(url);
    } else {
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
      console.error('[discord] failed:', e && e.message ? e.message : e);
    });
}

function textOr(value, fallback) {
  return value && value.length >= 2 ? value.slice(0, 128) : fallback;
}

function updatePresence(song) {
  if (!rpc || !rpcReady) return;
  const s = loadState();
  const title = textOr(song.title, 'Unknown title');
  const artist = textOr(song.artist, 'Unknown artist');

  if (song.paused) {
    if (s.discordPaused === false) {
      rpc.clearActivity().catch((e) => console.error('[discord] failed:', e.message));
      return;
    }
    const paused = {
      details: title,
      state: `Paused · ${artist}`.slice(0, 128),
      instance: false,
    };
    if (song.image) paused.assets = { large_image: song.image, large_text: title };
    setPresence(paused);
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
  setPresence(activity);
}

async function notifySong(song) {
  if (!Notification.isSupported()) return;
  const buf = song.image ? await fetchImageBuffer(song.image) : null;
  const icon = buf ? nativeImage.createFromBuffer(buf) : makeIcon();
  const n = new Notification({ title: song.title, body: song.artist, icon, silent: true });
  n.on('click', showWindow);
  n.show();
}

async function lrclibGet(url) {
  try {
    const res = await net.fetch(url, { headers: { 'User-Agent': 'ytm-player/1.0' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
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

async function findLyrics({ title, artist, album, duration }) {
  const q = encodeURIComponent;
  const clean = cleanTitle(title);
  const dur = duration || 0;

  const params =
    `track_name=${q(clean)}&artist_name=${q(artist)}` +
    (album ? `&album_name=${q(album)}` : '') +
    (dur ? `&duration=${dur}` : '');
  let hit = await lrclibGet(`https://lrclib.net/api/get?${params}`);

  if (!hit) {
    let list = await lrclibGet(
      `https://lrclib.net/api/search?track_name=${q(clean)}&artist_name=${q(artist)}`
    );
    if (!Array.isArray(list) || !list.length) {
      list = await lrclibGet(`https://lrclib.net/api/search?q=${q(clean + ' ' + artist)}`);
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
    fs.writeFile(lyricsCacheFile, JSON.stringify(list), (e) => {
      if (e) console.error('Could not save lyrics cache:', e.message);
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

async function lyricsById(id) {
  const hit = await lrclibGet(`https://lrclib.net/api/get/${encodeURIComponent(id)}`);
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
    const pick = (loadState().lrcPicks || {})[key];
    let data = pick ? await lyricsById(pick) : null;
    if (!data) data = await findLyrics(args);
    cacheSet(key, args.duration, data);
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

ipcMain.handle('get-resume', () => publicState());
ipcMain.handle('fetch-image', (_e, url) => fetchImageBuffer(url));
ipcMain.on('save-state', (_e, state) => saveState(state));

ipcMain.on('open-settings', openSettings);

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

const LB_API = 'https://api.listenbrainz.org/1';
const LB_QUEUE_MAX = 500;
const LB_TOKEN_SITE = 'https://listenbrainz.org/settings/';
let lbUser = null;
let lbStatus = 'none';
let lbLast = '';
let lbPlay = null;
let lbFlushing = false;

function lbToken() {
  const s = loadState();
  if (s.lbTokenEnc && safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(s.lbTokenEnc, 'base64'));
    } catch {
      return '';
    }
  }
  return s.lbToken || '';
}

function lbStoreToken(token) {
  if (!token) {
    saveState({ lbToken: null, lbTokenEnc: null });
  } else if (safeStorage.isEncryptionAvailable()) {
    saveState({ lbTokenEnc: safeStorage.encryptString(token).toString('base64'), lbToken: null });
  } else {
    saveState({ lbToken: token, lbTokenEnc: null });
  }
}

async function lbRequest(pathname, body) {
  const token = lbToken();
  if (!token) return { status: 0 };
  try {
    const res = await net.fetch(LB_API + pathname, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Token ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': `YMP/${app.getVersion()}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json };
  } catch (e) {
    return { status: -1, error: e.message };
  }
}

async function lbCheck() {
  if (!lbToken()) {
    lbStatus = 'none';
    lbUser = null;
    refreshUi();
    return;
  }
  lbStatus = 'checking';
  refreshUi();
  const r = await lbRequest('/validate-token');
  if (r.status === 200 && r.json && r.json.valid) {
    lbStatus = 'ok';
    lbUser = r.json.user_name || null;
    console.log('[listenbrainz] connected as', lbUser);
    lbFlush();
  } else if (r.status === 200 || r.status === 400 || r.status === 401) {
    lbStatus = 'invalid';
    lbUser = null;
    console.error('[listenbrainz] token rejected');
  } else {
    lbStatus = 'offline';
    console.error('[listenbrainz] could not reach ListenBrainz (' + (r.error || r.status) + '), will retry');
  }
  refreshUi();
}

function lbEnabled() {
  return loadState().lbOn !== false && lbStatus !== 'invalid' && !!lbToken();
}

function lbMeta(p) {
  const info = {
    media_player: 'YMP',
    submission_client: 'YMP',
    submission_client_version: app.getVersion(),
    music_service: 'music.youtube.com',
    music_service_name: 'YouTube Music',
  };
  if (p.url) info.origin_url = p.url;
  if (p.duration) info.duration_ms = Math.round(p.duration * 1000);
  const meta = { artist_name: p.artist, track_name: cleanTitle(p.title) || p.title, additional_info: info };
  if (p.album) meta.release_name = p.album;
  return meta;
}

async function lbFlush() {
  if (lbFlushing || !lbToken() || lbStatus === 'invalid') return;
  const queue = loadState().lbQueue || [];
  if (!queue.length) return;
  lbFlushing = true;
  const batch = queue.slice(0, 100);
  const r = await lbRequest('/submit-listens', {
    listen_type: batch.length === 1 ? 'single' : 'import',
    payload: batch,
  });
  lbFlushing = false;
  if (r.status === 200 || r.status === 400) {
    saveState({ lbQueue: (loadState().lbQueue || []).slice(batch.length) });
    if (r.status === 200) {
      if (lbStatus === 'offline') lbStatus = 'ok';
      console.log(`[listenbrainz] sent ${batch.length} listen${batch.length === 1 ? '' : 's'}`);
    } else {
      console.error('[listenbrainz] listen rejected and dropped:', r.json && r.json.error);
    }
    refreshUi();
    if ((loadState().lbQueue || []).length) lbFlush();
    return;
  }
  if (r.status === 401) {
    lbStatus = 'invalid';
    console.error('[listenbrainz] token rejected');
  } else {
    lbStatus = 'offline';
    console.error('[listenbrainz] send failed (' + (r.error || r.status) + '), will retry');
  }
  refreshUi();
}

function lbNowPlaying(p) {
  if (!lbEnabled() || lbStatus !== 'ok' || !p.title || !p.artist) return;
  lbRequest('/submit-listens', {
    listen_type: 'playing_now',
    payload: [{ track_metadata: lbMeta(p) }],
  }).then((r) => {
    if (r.status !== 200) console.error('[listenbrainz] now playing failed:', r.error || r.status);
  });
}

function lbCheckThreshold() {
  const p = lbPlay;
  if (!p || p.submitted || !lbEnabled() || !p.title || !p.artist) return;
  if (!p.duration || p.duration < 30) return;
  const played = p.played + (p.playingSince ? (Date.now() - p.playingSince) / 1000 : 0);
  if (played < Math.min(240, p.duration / 2)) return;
  p.submitted = true;
  const listen = { listened_at: p.startedAt, track_metadata: lbMeta(p) };
  saveState({ lbQueue: [...(loadState().lbQueue || []), listen].slice(-LB_QUEUE_MAX) });
  lbLast = `${listen.track_metadata.track_name} – ${p.artist}`;
  refreshUi();
  lbFlush();
}

function lbTrack(song) {
  const now = Date.now();
  const key = songKey(song);
  const p = lbPlay;
  const prevPos = p ? p.pos + (p.paused ? 0 : (now - p.posAt) / 1000) : 0;
  const restarted = p && p.key === key && song.elapsed < 5 && prevPos - song.elapsed > 20;

  if (!p || p.key !== key || restarted) {
    lbPlay = {
      key,
      title: song.title,
      artist: song.artist,
      album: song.album || '',
      duration: song.duration || 0,
      url: song.url,
      startedAt: Math.floor(now / 1000 - (song.elapsed || 0)),
      played: 0,
      playingSince: song.paused ? null : now,
      submitted: false,
      pos: song.elapsed || 0,
      posAt: now,
      paused: song.paused,
    };
    if (!song.paused) lbNowPlaying(lbPlay);
    return;
  }

  if (song.paused && p.playingSince) {
    p.played += (now - p.playingSince) / 1000;
    p.playingSince = null;
  } else if (!song.paused && !p.playingSince) {
    p.playingSince = now;
    lbNowPlaying(p);
  }
  if (song.duration) p.duration = song.duration;
  if (song.album) p.album = song.album;
  if (song.url) p.url = song.url;
  p.pos = song.elapsed || 0;
  p.posAt = now;
  p.paused = song.paused;
  lbCheckThreshold();
}

function lbModel() {
  const s = loadState();
  return {
    on: s.lbOn !== false,
    hasToken: !!lbToken(),
    status: lbStatus,
    user: lbUser,
    last: lbLast,
    queued: (s.lbQueue || []).length,
  };
}

function lbSetToken(value) {
  const token = String(value || '').trim();
  if (!token) return;
  lbStoreToken(token);
  lbCheck();
}

function lbClear() {
  lbStoreToken(null);
  lbStatus = 'none';
  lbUser = null;
  refreshUi();
}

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
  lbTrack(lastSong);
});

app.on('second-instance', showWindow);

app.on('before-quit', () => {
  quitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.whenReady().then(() => {
  if (!gotLock) return;
  createWindow();
  createTray();
  registerMediaKeys();
  startRPC();
  setInterval(updateTaskbar, 1000);
  if (loadState().miniOpen === true) setMini(true);
  lbCheck();
  setInterval(lbCheckThreshold, 5000);
  setInterval(() => {
    if (!lbToken() || lbStatus === 'invalid') return;
    if (lbStatus === 'offline') lbCheck();
    else lbFlush();
  }, 60000);
});

app.on('window-all-closed', () => app.quit());

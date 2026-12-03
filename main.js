const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, Notification, Tray,
  globalShortcut, nativeImage, nativeTheme, net, screen, session, shell,
} = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const RPC = require('discord-rpc');

app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');
app.setAppUserModelId('ytm-player');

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
let win;
let view;
let loginWin = null;
let eqWin = null;
let tray = null;
let rpc;
let rpcReady = false;
let quitting = false;
let boundsTimer = null;
let sleepTimer = null;
let sleepEnd = 0;
let sleepMode = 'off';
let lastNotifyKey = null;

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(partial) {
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ ...loadState(), ...partial }));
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

function makeIcon() {
  const size = 32;
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - size / 2;
      const dy = y + 0.5 - size / 2;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const alpha = Math.max(0, Math.min(1, 15.5 - dist));
      const inTriangle = x >= 12 && x <= 24 && Math.abs(y + 0.5 - 16) <= (24 - x) * (7 / 12);
      const i = y * stride + 1 + x * 4;
      raw[i] = 255;
      raw[i + 1] = inTriangle ? 255 : 0;
      raw[i + 2] = inTriangle ? 255 : 51;
      raw[i + 3] = Math.round(alpha * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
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
}

function layout() {
  if (!win || !view) return;
  const [w, h] = win.getContentSize();
  view.setBounds({ x: 0, y: BAR_HEIGHT, width: w, height: Math.max(0, h - BAR_HEIGHT) });
}

function startBounds(state) {
  const b = state.bounds;
  if (!b || !b.width || !b.height) return { width: 1200, height: 800 };
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return (
      b.x < a.x + a.width - 80 &&
      b.x + b.width > a.x + 80 &&
      b.y < a.y + a.height - 80 &&
      b.y + b.height > a.y + 80
    );
  });
  return visible
    ? { x: b.x, y: b.y, width: b.width, height: b.height }
    : { width: b.width, height: b.height };
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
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
    win.show();
    win.focus();
  }
}

function createTray() {
  tray = new Tray(makeIcon());
  tray.setToolTip('YouTube Music');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show / Hide', click: toggleWindow },
      { label: 'Play / Pause', click: () => sendCommand('playpause') },
      { label: 'Next', click: () => sendCommand('next') },
      { label: 'Previous', click: () => sendCommand('prev') },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ])
  );
  tray.on('click', toggleWindow);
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

function eqFromPreset(id) {
  const entry = EQ_PRESETS.find(([pid]) => pid === id);
  const base = eqDefaults();
  const p = entry ? entry[2] : {};
  return { ...base, ...p, bands: [...(p.bands || base.bands)] };
}

function pushEqToWindow(params, ui) {
  if (eqWin && !eqWin.isDestroyed()) eqWin.webContents.send('eq-set', { params, ui });
}

function applyEqPreset(id) {
  const state = loadState();
  const params = { ...eqFromPreset(id), on: normalizeEq(state.eqParams).on };
  const ui = { ...(state.eqUi || { mode: 'easy' }), preset: id };
  saveState({ eqParams: params, eqUi: ui });
  sendToView('eq', params);
  pushEqToWindow(params, ui);
}

function setEqOn(on) {
  const state = loadState();
  const params = { ...normalizeEq(state.eqParams), on };
  const ui = state.eqUi || { mode: 'easy', preset: 'flat' };
  saveState({ eqParams: params });
  sendToView('eq', params);
  pushEqToWindow(params, ui);
}

function openEqualizer() {
  if (eqWin && !eqWin.isDestroyed()) {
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
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  eqWin.removeMenu();
  eqWin.loadFile(path.join(__dirname, 'equalizer.html'));
  eqWin.on('closed', () => { eqWin = null; });
}

ipcMain.handle('eq-init', () => {
  const state = loadState();
  const presetData = {};
  for (const [id] of EQ_PRESETS) presetData[id] = eqFromPreset(id);
  return {
    params: normalizeEq(state.eqParams),
    ui: state.eqUi || { mode: 'easy', preset: 'flat' },
    presets: EQ_PRESETS.map(([id, label]) => [id, label]),
    presetData,
  };
});

ipcMain.on('eq-change', (_e, data) => {
  const params = normalizeEq(data.params);
  saveState({ eqParams: params, eqUi: data.ui });
  sendToView('eq', params);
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

function radios(items, current, onPick) {
  return items.map(([value, label]) => ({
    label,
    type: 'radio',
    checked: current === value,
    click: () => onPick(value),
  }));
}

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
    }, ms);
  }
}

function sleepLabel() {
  if (sleepMode === 'song') return 'Sleep timer (after this song)';
  if (sleepEnd) {
    return `Sleep timer (${Math.max(1, Math.ceil((sleepEnd - Date.now()) / 60000))} min left)`;
  }
  return 'Sleep timer';
}

function pluginsMenu() {
  const s = loadState();
  let mode = s.vizMode || (s.visualizer === false ? 'off' : 'cover');
  if (!VIZ_MODES.some(([id]) => id === mode)) mode = 'cover';
  const eq = normalizeEq(s.eqParams);

  return Menu.buildFromTemplate([
    {
      label: 'Visualizer',
      submenu: [
        { label: 'Style', submenu: radios(VIZ_MODES, mode, (v) => setting({ vizMode: v })) },
        { label: 'Colors', submenu: radios(VIZ_COLORS, s.vizColor || 'cover', (v) => setting({ vizColor: v })) },
        { label: 'Sensitivity', submenu: radios(VIZ_SENS, s.vizSens || 1, (v) => setting({ vizSens: v })) },
        { label: 'Bar count', submenu: radios(VIZ_BARS, s.vizBars || 64, (v) => setting({ vizBars: v })) },
      ],
    },
    {
      label: 'Background glow',
      type: 'checkbox',
      checked: s.glow === true,
      click: (item) => setting({ glow: item.checked }),
    },
    {
      label: 'Equalizer',
      submenu: [
        { label: 'Open equalizer…', click: openEqualizer },
        { label: 'Equalizer on', type: 'checkbox', checked: eq.on, click: (item) => setEqOn(item.checked) },
        { type: 'separator' },
        ...radios(EQ_PRESETS, (s.eqUi && s.eqUi.preset) || 'flat', applyEqPreset),
      ],
    },
    {
      label: 'Lyrics',
      submenu: [
        {
          label: 'LRCLIB lyrics',
          type: 'checkbox',
          checked: s.lrclib !== false,
          click: (item) => setting({ lrclib: item.checked }),
        },
        { label: 'Sync', submenu: radios(LRC_OFFSETS, s.lrcOffset || 0, (v) => setting({ lrcOffset: v })) },
        { label: 'Font size', submenu: radios(LRC_SIZES, s.lrcSize || 1, (v) => setting({ lrcSize: v })) },
      ],
    },
    { label: sleepLabel(), submenu: radios(SLEEP_OPTIONS, sleepMode, (v) => setSleep(v)) },
    { type: 'separator' },
    {
      label: 'Song notifications',
      type: 'checkbox',
      checked: s.notify !== false,
      click: (item) => setting({ notify: item.checked }),
    },
    {
      label: 'Discord',
      submenu: [
        {
          label: 'Listen button',
          type: 'checkbox',
          checked: s.discordButton !== false,
          click: (item) => setting({ discordButton: item.checked }),
        },
        {
          label: 'Paused status',
          type: 'checkbox',
          checked: s.discordPaused !== false,
          click: (item) => setting({ discordPaused: item.checked }),
        },
      ],
    },
    {
      label: 'Close to tray',
      type: 'checkbox',
      checked: s.closeToTray !== false,
      click: (item) => setting({ closeToTray: item.checked }),
    },
  ]);
}

function openLoginWindow() {
  if (loginWin && !loginWin.isDestroyed()) {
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

  win.on('close', (event) => {
    saveBounds();
    if (!quitting && loadState().closeToTray !== false) {
      event.preventDefault();
      win.hide();
      if (!loadState().trayHintShown && tray && typeof tray.displayBalloon === 'function') {
        tray.displayBalloon({
          title: 'YouTube Music',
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

async function startRPC() {
  rpc = new RPC.Client({ transport: 'ipc' });
  rpc.on('ready', () => {
    rpcReady = true;
    console.log('Discord RPC ready');
  });
  try {
    await rpc.login({ clientId: CLIENT_ID });
  } catch (e) {
    console.error('RPC login failed:', e.message);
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

async function notifySong(song) {
  if (!Notification.isSupported()) return;
  const buf = song.image ? await fetchImageBuffer(song.image) : null;
  const icon = buf ? nativeImage.createFromBuffer(buf) : makeIcon();
  const n = new Notification({ title: song.title, body: song.artist, icon, silent: true });
  n.on('click', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });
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

ipcMain.handle('fetch-lyrics', async (_e, { title, artist, album, duration }) => {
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

  if (!hit) return null;
  if (hit.instrumental) return { instrumental: true };
  if (hit.syncedLyrics) {
    const synced = parseLrc(hit.syncedLyrics);
    if (synced.length) return { synced };
  }
  if (hit.plainLyrics) return { plain: hit.plainLyrics.split('\n') };
  return null;
});

ipcMain.handle('get-resume', () => loadState());
ipcMain.handle('fetch-image', (_e, url) => fetchImageBuffer(url));
ipcMain.on('save-state', (_e, state) => saveState(state));

ipcMain.on('open-plugins', (_e, x, y) => {
  pluginsMenu().popup({ window: win, x, y });
});

ipcMain.on('viz-data', (_e, data) => {
  if (win && !win.isDestroyed()) win.webContents.send('viz-data', data);
});

ipcMain.on('sleep-done', () => {
  sleepMode = 'off';
});

ipcMain.on('song-update', (_e, song) => {
  const s = loadState();

  if (!song.paused) {
    const key = `${song.title}|${song.artist}`;
    if (lastNotifyKey === null) {
      lastNotifyKey = key;
    } else if (key !== lastNotifyKey) {
      lastNotifyKey = key;
      if (s.notify !== false && win && !(win.isVisible() && win.isFocused())) notifySong(song);
    }
  }

  if (!rpcReady) return;

  const title = textOr(song.title, 'Unknown title');
  const artist = textOr(song.artist, 'Unknown artist');

  if (song.paused) {
    if (s.discordPaused === false) {
      rpc.clearActivity().catch(console.error);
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
    timestamps: { start: Date.now() - song.elapsed * 1000 },
    instance: false,
  };
  if (song.image) activity.assets = { large_image: song.image, large_text: title };
  if (s.discordButton !== false && song.url) {
    activity.buttons = [{ label: 'Listen on YouTube Music', url: song.url }];
  }
  setPresence(activity);
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.whenReady().then(() => {
  createWindow();
  createTray();
  registerMediaKeys();
  startRPC();
});

app.on('window-all-closed', () => app.quit());
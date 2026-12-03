const { ipcRenderer } = require('electron');

const VIZ_HEIGHT = 140;
const PLAYER_BAR_FALLBACK = 72;

const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_DEFAULTS = {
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

const FIXED_COLORS = {
  white: [255, 255, 255],
  red: [255, 70, 70],
  orange: [255, 150, 50],
  yellow: [255, 220, 60],
  green: [80, 220, 120],
  cyan: [60, 220, 230],
  blue: [70, 130, 255],
  purple: [170, 90, 255],
  pink: [255, 100, 190],
};

const MODES = ['off', 'cover', 'circle', 'wave', 'bottom', 'glow', 'topbar'];

let lastKey = '';
let lastElapsed = 0;
let lastSent = 0;
let lastSave = 0;
let currentSongKey = '';
let pendingKey = '';
let pendingSince = 0;
let pendingDur = 0;

let resume = null;
let resumeDone = false;
let resumeSince = 0;

let settings = {};
let vizMode = 'off';
let vizColor = 'cover';
let vizSens = 1;
let barCount = 64;
let vizFps = 60;
let glowEnabled = false;
let lrcEnabled = true;
let lrcOffset = 0;
let lrcScale = 1;
let songOffsets = {};
let miniActive = false;
let lyricsFresh = false;
let lyricsProbeKey = '';
let prefetchKey = '';

let videoCache = null;
let videoCacheTime = 0;

function parseClock(text) {
  const parts = String(text).trim().split(':').map(Number);
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function domDuration() {
  const text = document.querySelector('ytmusic-player-bar .time-info')?.textContent || '';
  const total = text.split('/')[1];
  if (total && total.trim()) {
    const value = parseClock(total);
    if (value) return value;
  }
  const max = document.querySelector('ytmusic-player-bar #progress-bar')?.getAttribute('aria-valuemax');
  const n = max === null || max === undefined ? NaN : Number(max);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function readDomTime() {
  const text = document.querySelector('ytmusic-player-bar .time-info')?.textContent || '';
  const current = text.split('/')[0];
  if (current && current.trim()) {
    const value = parseClock(current);
    if (value !== null) return value;
  }
  const now = document.querySelector('ytmusic-player-bar #progress-bar')?.getAttribute('aria-valuenow');
  const n = now === null || now === undefined ? NaN : Number(now);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

let timeOffset = 0;
let offsetSamples = [];
let lastDomSecond = -1;

function songTime(video) {
  const t = video.currentTime;
  return Math.abs(timeOffset) < 1 ? t : t - timeOffset;
}

function toVideoTime(songSeconds) {
  return Math.abs(timeOffset) < 1 ? songSeconds : songSeconds + timeOffset;
}

function calibrateTime(video) {
  const dom = readDomTime();
  if (dom === null || !isFinite(video.currentTime)) return;

  if (Math.abs(songTime(video) - dom) > 2) {
    timeOffset = video.currentTime - dom;
    offsetSamples = [timeOffset];
    lastDomSecond = dom;
    return;
  }

  if (dom === lastDomSecond) return;
  lastDomSecond = dom;

  offsetSamples.push(video.currentTime - dom);
  if (offsetSamples.length > 8) offsetSamples.shift();
  timeOffset = Math.min(...offsetSamples);
}

setInterval(() => {
  const video = getVideo();
  if (video) calibrateTime(video);
}, 100);

function getVideo() {
  const now = performance.now();
  if (videoCache && videoCache.isConnected && now - videoCacheTime < 200) return videoCache;

  const list = Array.from(document.querySelectorAll('video'));
  let picked = null;

  if (list.length === 1) {
    picked = list[0];
  } else if (list.length > 1) {
    const loaded = list.filter((v) => v.readyState >= 1 && isFinite(v.duration) && v.duration > 0);
    const playing = loaded.filter((v) => !v.paused && !v.ended);
    if (playing.length) picked = playing.slice(-1)[0];
    if (!picked) picked = loaded.length ? loaded.slice(-1)[0] : list[list.length - 1];
  }

  videoCache = picked;
  videoCacheTime = now;
  return picked;
}

function normalizeMode(mode) {
  return MODES.includes(mode) ? mode : 'cover';
}

function normalizeEq(p) {
  const out = { ...EQ_DEFAULTS, ...(p || {}) };
  out.bands = EQ_BANDS.map((_, i) => Number(p && p.bands && p.bands[i]) || 0);
  return out;
}

let eqParams = normalizeEq(null);

function applySettings(s) {
  settings = s || {};
  const prevLrc = lrcEnabled;
  vizMode = normalizeMode(settings.vizMode || (settings.visualizer === false ? 'off' : 'cover'));
  vizColor = settings.vizColor || 'cover';
  vizSens = settings.vizSens || 1;
  barCount = settings.vizBars || 64;
  vizFps = settings.vizFps === 30 ? 30 : 60;
  glowEnabled = settings.glow === true;
  eqParams = normalizeEq(settings.eqParams);
  lrcEnabled = settings.lrclib !== false;
  lrcOffset = settings.lrcOffset || 0;
  lrcScale = settings.lrcSize || 1;
  songOffsets = settings.lrcSongOffsets || {};
  miniActive = settings.miniOpen === true;
  if (document.documentElement) {
    document.documentElement.style.setProperty('--lrc-scale', String(lrcScale));
  }
  if (!lrcEnabled) hideLrc();
  else if (!prevLrc) lyricsKey = '';
  applyEq();
  applyLoop();
}

ipcRenderer.invoke('get-resume').then((s) => {
  s = s || {};
  resume = s.url ? s : null;
  resumeSince = Date.now();
  if (!resume) resumeDone = true;
  applySettings(s);
});

ipcRenderer.on('settings', (_e, s) => applySettings(s));

ipcRenderer.on('eq', (_e, p) => {
  eqParams = normalizeEq(p);
  applyEq();
});

const BAR_SELECTORS = [
  '#player-bar-background',
  'ytmusic-player-bar',
  'ytmusic-player-bar .left-controls',
  'ytmusic-player-bar .middle-controls',
  'ytmusic-player-bar .right-controls',
  'ytmusic-player-bar #progress-bar',
];

function playerBarTop() {
  let top = Infinity;
  for (const sel of BAR_SELECTORS) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (r.top < window.innerHeight / 2) continue;
    top = Math.min(top, r.top);
  }
  return top === Infinity ? null : top;
}

function contentBottom() {
  const top = playerBarTop();
  if (top !== null) return top;
  return window.innerWidth >= 700 ? window.innerHeight - PLAYER_BAR_FALLBACK : window.innerHeight;
}

function barEdge() {
  let top = Infinity;
  for (const sel of ['#player-bar-background', 'ytmusic-player-bar']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (r.top < window.innerHeight / 2) continue;
    top = Math.min(top, r.top);
  }
  if (top !== Infinity) return top;

  const slider = document.querySelector('ytmusic-player-bar #progress-bar');
  if (slider) {
    const r = slider.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1 && r.top > window.innerHeight / 2 - r.height) {
      return r.top + r.height / 2 - 3;
    }
  }
  return null;
}

function visualBottom() {
  const edge = barEdge();
  return edge !== null ? edge : contentBottom();
}

const LRC_CSS = `
  html.lrc-on ytmusic-description-shelf-renderer,
  html.lrc-on ytmusic-player-page ytmusic-message-renderer { visibility: hidden !important; }
  #lrc-overlay { position: fixed; display: none; flex-direction: column; z-index: 9000; background: transparent; font-family: Roboto, Arial, sans-serif; }
  #lrc-head { flex: none; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 0 6px; color: #fff; font-size: 24px; }
  #lrc-lines { position: relative; flex: 1; overflow-y: auto; padding: 8px 12px 45% 20px; scrollbar-width: none; -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 32px, #000 calc(100% - 48px), transparent 100%); mask-image: linear-gradient(to bottom, transparent 0, #000 32px, #000 calc(100% - 48px), transparent 100%); }
  #lrc-lines::-webkit-scrollbar { display: none; }
  .lrc-line { padding: 16px 0; font-size: calc(clamp(18px, 2.2vw, 30px) * var(--lrc-scale, 1)); font-weight: 700; line-height: 1.25; color: rgba(255, 255, 255, 0.28); cursor: pointer; transition: color 0.3s, text-shadow 0.3s; }
  .lrc-line:hover { color: rgba(255, 255, 255, 0.55); }
  .lrc-line.active { color: var(--c, #fff); text-shadow: 0 0 14px var(--cg, rgba(255, 255, 255, 0.85)); }
  .lrc-line.plain { cursor: default; color: rgba(255, 255, 255, 0.8); }
`;

let lyricsKey = '';
let lyricsData = null;
let lrcLines = [];
let lrcActive = -1;
let lrcShown = false;
let lrcScrollHold = 0;
let lrcOverlay = null;
let lrcList = null;

function makeCheckIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 24 24');
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '11');
  circle.setAttribute('fill', '#fff');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M7 12.5l3.2 3.2L17 9');
  path.setAttribute('stroke', '#000');
  path.setAttribute('stroke-width', '2.4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(circle, path);
  return svg;
}

function ensureLrcOverlay() {
  if (lrcOverlay || !document.body) return;
  const style = document.createElement('style');
  style.textContent = LRC_CSS;
  (document.head || document.documentElement).appendChild(style);

  lrcOverlay = document.createElement('div');
  lrcOverlay.id = 'lrc-overlay';

  const head = document.createElement('div');
  head.id = 'lrc-head';
  const name = document.createElement('span');
  name.textContent = 'LRCLib';
  head.append(makeCheckIcon(), name);

  lrcList = document.createElement('div');
  lrcList.id = 'lrc-lines';
  lrcList.addEventListener('wheel', () => { lrcScrollHold = Date.now() + 4000; });

  lrcOverlay.append(head, lrcList);
  document.body.appendChild(lrcOverlay);
}

function hideLrc() {
  lrcShown = false;
  document.documentElement.classList.remove('lrc-on');
  if (lrcOverlay) lrcOverlay.style.display = 'none';
}

function renderLyrics() {
  lrcActive = -1;
  lrcShown = false;
  lrcLines = [];
  if (lrcList) lrcList.textContent = '';
  if (!lyricsData) return;
  ensureLrcOverlay();
  if (!lrcList) return;

  let plain = false;
  if (lyricsData.instrumental) {
    lrcLines = [{ t: null, text: '♪ Instrumental' }];
    plain = true;
  } else if (lyricsData.synced) {
    lrcLines = [{ t: 0, text: '♪' }, ...lyricsData.synced];
  } else {
    lrcLines = lyricsData.plain.map((text) => ({ t: null, text }));
    plain = true;
  }

  for (const line of lrcLines) {
    const el = document.createElement('div');
    el.className = 'lrc-line' + (plain ? ' plain' : '');
    el.textContent = line.text || '♪';
    if (line.t != null) {
      el.addEventListener('click', () => {
        const v = getVideo();
        if (v) v.currentTime = toVideoTime(line.t);
      });
    }
    lrcList.appendChild(el);
  }
}

async function loadLyrics(id, title, artist, album, duration) {
  const fresh = lyricsFresh;
  lyricsFresh = false;
  let data = null;
  try {
    data = await ipcRenderer.invoke('fetch-lyrics', { title, artist, album, duration, fresh });
  } catch (e) {
    console.error('Lyrics failed:', e);
  }
  if (id !== lyricsKey) return;

  if (data && data.offline) {
    data = null;
    setTimeout(() => {
      if (lyricsKey === id && !lyricsData) lyricsKey = '';
    }, 15000);
  }

  if (data && data.synced && data.synced.length) {
    const total = domDuration();
    const last = data.synced[data.synced.length - 1].t;
    if (total && last > total + 20) data = null;
  }

  lyricsData = data;
  renderLyrics();
}

async function probeLyrics(id, title, artist) {
  let data;
  try {
    data = await ipcRenderer.invoke('fetch-lyrics', { title, artist, cacheOnly: true });
  } catch {
    return;
  }
  if (id !== currentSongKey || lyricsKey === id || (data && data.miss)) return;
  lyricsKey = id;
  lyricsData = data;
  renderLyrics();
}

function nextQueueSong() {
  const items = Array.from(document.querySelectorAll('ytmusic-player-queue-item'))
    .filter((i) => !i.closest('#counterpart-renderer'));
  const idx = items.findIndex((i) => i.hasAttribute('selected'));
  if (idx < 0 || idx + 1 >= items.length) return null;
  const item = items[idx + 1];
  const title = item.querySelector('.song-title')?.textContent.trim();
  const artist = (item.querySelector('.byline')?.textContent || '').split('•')[0].trim();
  const duration = parseClock(item.querySelector('.duration')?.textContent || '') || 0;
  return title && artist ? { title, artist, duration } : null;
}

function prefetchNext() {
  const next = nextQueueSong();
  if (!next) return;
  const key = `${next.title}|${next.artist}`;
  if (key === prefetchKey || key === currentSongKey) return;
  prefetchKey = key;
  ipcRenderer.send('prefetch-lyrics', { title: next.title, artist: next.artist, album: '', duration: next.duration });
}

function reloadLyrics() {
  lyricsKey = '';
  lyricsData = null;
  renderLyrics();
  lyricsFresh = true;
  lyricsProbeKey = currentSongKey;
  pendingSince = 0;
}

function currentOffset() {
  const own = songOffsets[currentSongKey];
  return typeof own === 'number' ? own : lrcOffset;
}

function activeLyricIndex() {
  if (!lyricsData || !lyricsData.synced) return -1;
  const video = getVideo();
  const now = video ? Math.max(0, songTime(video)) + 0.25 + currentOffset() : 0;
  let idx = -1;
  for (let i = 0; i < lrcLines.length; i++) {
    if (lrcLines[i].t <= now) idx = i;
    else break;
  }
  return idx;
}

ipcRenderer.on('lyrics-set', (_e, msg) => {
  if (!msg || msg.key !== currentSongKey) return;
  lyricsKey = msg.key;
  lyricsProbeKey = msg.key;
  lyricsData = msg.data;
  renderLyrics();
});

function lyricsTabEl() {
  const lists = document.querySelectorAll('ytmusic-player-page tp-yt-paper-tabs');
  for (const list of lists) {
    if (list.offsetParent === null) continue;
    const tab = list.querySelectorAll('tp-yt-paper-tab')[1];
    if (tab) return { list, tab };
  }
  return null;
}

function scrollLrcToActive(smooth) {
  const el = lrcList.children[lrcActive];
  if (!el || Date.now() < lrcScrollHold) return;
  lrcList.scrollTo({
    top: el.offsetTop - lrcList.clientHeight / 2 + el.offsetHeight / 2,
    behavior: smooth ? 'smooth' : 'auto',
  });
}

function colorLine(el, index) {
  const c = tgtColors[index % tgtColors.length];
  el.style.setProperty('--c', `rgb(${c[0]}, ${c[1]}, ${c[2]})`);
  el.style.setProperty('--cg', `rgba(${c[0]}, ${c[1]}, ${c[2]}, 0.85)`);
}

function updateLrc() {
  if (!lrcEnabled || !lyricsData) { hideLrc(); return; }
  const found = lyricsTabEl();
  if (!found) { hideLrc(); return; }
  const { list, tab } = found;

  if (tab.hasAttribute('disabled')) {
    tab.removeAttribute('disabled');
    tab.removeAttribute('aria-disabled');
  }

  const selected = tab.classList.contains('iron-selected') || tab.getAttribute('aria-selected') === 'true';
  if (!selected) { hideLrc(); return; }

  ensureLrcOverlay();
  if (!lrcOverlay) return;

  const r = list.getBoundingClientRect();
  const height = contentBottom() - r.bottom;
  if (height < 80) { hideLrc(); return; }

  Object.assign(lrcOverlay.style, {
    display: 'flex',
    left: r.left + 'px',
    top: r.bottom + 'px',
    width: r.width + 'px',
    height: height + 'px',
  });
  document.documentElement.classList.add('lrc-on');

  if (!lyricsData.synced) return;

  const idx = activeLyricIndex();

  const justShown = !lrcShown;
  lrcShown = true;

  if (idx !== lrcActive) {
    const els = lrcList.children;
    if (els[lrcActive]) els[lrcActive].classList.remove('active');
    if (els[idx]) {
      colorLine(els[idx], idx);
      els[idx].classList.add('active');
    }
    lrcActive = idx;
    scrollLrcToActive(!justShown);
  } else if (justShown) {
    scrollLrcToActive(false);
  }
}

setInterval(updateLrc, 150);

const DEFAULT_COLORS = [[255, 64, 129], [170, 70, 255], [60, 140, 255], [0, 220, 200]];
let curColors = DEFAULT_COLORS.map((c) => c.slice());
let tgtColors = DEFAULT_COLORS.map((c) => c.slice());
let lastCoverUrl = '';
let pal = curColors;

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

function extractPalette(data) {
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, h: 0, s: 0, l: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
    if (l < 0.12 || l > 0.92) continue;
    const w = 0.05 + s * (1 - Math.abs(l - 0.5) * 1.2);
    const b = buckets[Math.min(11, Math.floor(h * 12))];
    b.w += w; b.h += h * w; b.s += s * w; b.l += l * w;
  }
  const top = buckets.filter((b) => b.w > 0).sort((a, b) => b.w - a.w).slice(0, 4);
  if (!top.length) return null;

  const hsls = top.map((b) => {
    const h = b.h / b.w;
    const s = b.s / b.w;
    const l = b.l / b.w;
    const ns = s < 0.15 ? s : Math.min(0.95, Math.max(0.6, s));
    const nl = Math.min(0.68, Math.max(0.52, l));
    return [h, ns, nl];
  });
  for (let k = hsls.length; k < 4; k++) {
    hsls.push([hsls[0][0], hsls[0][1], k % 2 ? 0.74 : 0.46]);
  }
  return hsls.map((c) => hslToRgb(c[0], c[1], c[2]));
}

async function updatePalette(url) {
  if (!url || url === lastCoverUrl) return;
  lastCoverUrl = url;
  try {
    const buf = await ipcRenderer.invoke('fetch-image', url);
    if (!buf || url !== lastCoverUrl) return;
    const bmp = await createImageBitmap(new Blob([buf]));
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, 32, 32);
    const colors = extractPalette(ctx.getImageData(0, 0, 32, 32).data);
    if (colors) tgtColors = colors;
  } catch (e) {
    console.error('Palette failed:', e);
  }
}

function stepColors() {
  for (let k = 0; k < curColors.length; k++) {
    for (let j = 0; j < 3; j++) {
      curColors[k][j] += (tgtColors[k][j] - curColors[k][j]) * 0.06;
    }
  }
}

function palette() {
  if (vizColor === 'rainbow') {
    const t = (performance.now() / 1000) * 30;
    return Array.from({ length: 7 }, (_, k) => hslToRgb(((t + k * 60) % 360) / 360, 0.85, 0.6));
  }
  if (FIXED_COLORS[vizColor]) {
    const c = FIXED_COLORS[vizColor];
    return [c, c, c, c];
  }
  return curColors;
}

function rgbString(c) {
  return `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
}

function rgbaString(c, a) {
  return `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${a})`;
}

function gradientList(symmetric) {
  return symmetric ? [...pal, ...pal.slice(0, -1).reverse()] : pal;
}

let audioCtx = null;
let analyser = null;
let freqData = null;
let timeData = null;
let preamp = null;
let bassShelf = null;
let midPeak = null;
let trebleShelf = null;
let bandFilters = [];
let comp = null;
let compMakeup = null;
let dryGain = null;
let convolver = null;
let reverbWet = null;
let delayNode = null;
let echoFb = null;
let echoWet = null;
let limiter = null;
let masterGain = null;
let lastRoom = 0;
let roomTimer = null;
let sleepSongArmed = false;
let sleepSongKey = '';
let fadeTimer = null;
const mediaSources = new WeakMap();

function makeImpulse(ctx, seconds) {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * Math.min(6, Math.max(0.3, seconds))));
  const buffer = ctx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 3);
    }
  }
  return buffer;
}

function buildGraph() {
  audioCtx = new AudioContext();

  preamp = audioCtx.createGain();

  bassShelf = audioCtx.createBiquadFilter();
  bassShelf.type = 'lowshelf';
  bassShelf.frequency.value = 90;

  midPeak = audioCtx.createBiquadFilter();
  midPeak.type = 'peaking';
  midPeak.frequency.value = 1500;
  midPeak.Q.value = 0.8;

  trebleShelf = audioCtx.createBiquadFilter();
  trebleShelf.type = 'highshelf';
  trebleShelf.frequency.value = 8000;

  bandFilters = EQ_BANDS.map((freq) => {
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'peaking';
    filter.frequency.value = freq;
    filter.Q.value = 1.4;
    filter.gain.value = 0;
    return filter;
  });

  comp = audioCtx.createDynamicsCompressor();
  comp.knee.value = 20;
  comp.attack.value = 0.01;
  comp.release.value = 0.25;
  comp.threshold.value = -6;
  comp.ratio.value = 1;
  compMakeup = audioCtx.createGain();

  const fxIn = audioCtx.createGain();
  dryGain = audioCtx.createGain();
  convolver = audioCtx.createConvolver();
  convolver.buffer = makeImpulse(audioCtx, eqParams.room);
  lastRoom = eqParams.room;
  reverbWet = audioCtx.createGain();
  reverbWet.gain.value = 0;
  delayNode = audioCtx.createDelay(2);
  delayNode.delayTime.value = 0.3;
  echoFb = audioCtx.createGain();
  echoFb.gain.value = 0;
  echoWet = audioCtx.createGain();
  echoWet.gain.value = 0;
  const mix = audioCtx.createGain();

  limiter = audioCtx.createDynamicsCompressor();
  limiter.knee.value = 0;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.12;
  limiter.threshold.value = 0;
  limiter.ratio.value = 1;

  masterGain = audioCtx.createGain();

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.8;
  freqData = new Uint8Array(analyser.frequencyBinCount);
  timeData = new Uint8Array(analyser.fftSize);

  const chain = [preamp, bassShelf, midPeak, trebleShelf, ...bandFilters, comp, compMakeup, fxIn];
  for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);

  fxIn.connect(dryGain);
  dryGain.connect(mix);
  fxIn.connect(convolver);
  convolver.connect(reverbWet);
  reverbWet.connect(mix);
  fxIn.connect(delayNode);
  delayNode.connect(echoWet);
  echoWet.connect(mix);
  delayNode.connect(echoFb);
  echoFb.connect(delayNode);

  mix.connect(limiter);
  limiter.connect(masterGain);
  masterGain.connect(analyser);
  analyser.connect(audioCtx.destination);

  applyEq();
}

function connectAudio(video) {
  try {
    if (!audioCtx) buildGraph();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    if (mediaSources.has(video)) return;

    const source = audioCtx.createMediaElementSource(video);
    mediaSources.set(video, source);
    source.connect(preamp);

    video.addEventListener('ended', () => {
      if (sleepSongArmed) {
        video.pause();
        finishSleepSong();
      }
    });
  } catch (e) {
    mediaSources.set(video, null);
    console.error('Audio graph failed:', e);
  }
}

function connectAllVideos() {
  document.querySelectorAll('video').forEach(connectAudio);
}

setInterval(connectAllVideos, 200);

function applyEq() {
  if (!audioCtx || !preamp || !limiter) return;
  const p = eqParams.on ? eqParams : normalizeEq(null);
  const t = audioCtx.currentTime;
  const set = (param, value) => param.setTargetAtTime(value, t, 0.04);

  set(bassShelf.frequency, p.bassFreq);
  set(bassShelf.gain, p.bass);
  set(midPeak.gain, p.mid);
  set(trebleShelf.gain, p.treble);
  bandFilters.forEach((filter, i) => set(filter.gain, p.bands[i]));

  const peak = Math.max(0, p.bass, p.mid, p.treble, ...p.bands);
  set(preamp.gain, Math.pow(10, (p.preamp - peak * 0.45) / 20));

  const c = p.comp / 100;
  set(comp.threshold, -6 - c * 40);
  set(comp.ratio, 1 + c * 10);
  set(compMakeup.gain, Math.pow(10, (c * 9) / 20));

  const boosted = peak > 0 || p.preamp > 0 || p.comp > 0;
  set(limiter.threshold, boosted ? -2 : 0);
  set(limiter.ratio, boosted ? 20 : 1);

  const rv = p.reverb / 100;
  set(reverbWet.gain, rv * 1.1);
  set(dryGain.gain, 1 - rv * 0.3);
  if (Math.abs(p.room - lastRoom) > 0.05) {
    clearTimeout(roomTimer);
    roomTimer = setTimeout(() => {
      convolver.buffer = makeImpulse(audioCtx, p.room);
      lastRoom = p.room;
    }, 200);
  }

  set(delayNode.delayTime, p.echoTime / 1000);
  set(echoFb.gain, Math.min(0.9, p.echoFeedback / 100));
  set(echoWet.gain, (p.echo / 100) * 0.9);
}

function resetMasterGain() {
  if (!masterGain || !audioCtx) return;
  masterGain.gain.cancelScheduledValues(audioCtx.currentTime);
  masterGain.gain.setValueAtTime(1, audioCtx.currentTime);
}

function pauseAllVideos() {
  document.querySelectorAll('video').forEach((v) => v.pause());
}

function finishSleepSong() {
  sleepSongArmed = false;
  ipcRenderer.send('sleep-done');
}

function startFade() {
  if (masterGain && audioCtx) {
    const t = audioCtx.currentTime;
    masterGain.gain.cancelScheduledValues(t);
    masterGain.gain.setValueAtTime(masterGain.gain.value, t);
    masterGain.gain.linearRampToValueAtTime(0.0001, t + 6);
  }
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    pauseAllVideos();
    resetMasterGain();
  }, 6200);
}

function cancelSleep() {
  sleepSongArmed = false;
  clearTimeout(fadeTimer);
  resetMasterGain();
}

function clickBar(selector) {
  const el = document.querySelector(`ytmusic-player-bar ${selector}`);
  if (el) el.click();
}

ipcRenderer.on('command', (_e, cmd) => {
  const video = getVideo();
  if (cmd === 'playpause') {
    if (video) {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    }
  } else if (cmd === 'pause') {
    pauseAllVideos();
  } else if (cmd === 'next') {
    clickBar('.next-button');
  } else if (cmd === 'prev') {
    clickBar('.previous-button');
  } else if (cmd === 'sleep-fade') {
    startFade();
  } else if (cmd === 'sleep-song') {
    sleepSongArmed = true;
    sleepSongKey = currentSongKey;
  } else if (cmd === 'sleep-cancel') {
    cancelSleep();
  } else if (cmd === 'reload-lyrics') {
    reloadLyrics();
  } else if (cmd === 'diagnose') {
    ipcRenderer.send('diagnose-result', diagnose());
  }
});

ipcRenderer.on('seek', (_e, frac) => {
  const video = getVideo();
  const total = domDuration() || (video && isFinite(video.duration) ? video.duration : 0);
  if (video && total) video.currentTime = toVideoTime(frac * total);
});

const DIAG_CHECKS = [
  ['Player bar', 'ytmusic-player-bar'],
  ['Song title', '.title.ytmusic-player-bar'],
  ['Artist line', '.byline.ytmusic-player-bar'],
  ['Time text', 'ytmusic-player-bar .time-info'],
  ['Progress bar', 'ytmusic-player-bar #progress-bar'],
  ['Player bar background', '#player-bar-background'],
  ['Next button', 'ytmusic-player-bar .next-button'],
  ['Previous button', 'ytmusic-player-bar .previous-button'],
  ['Cover image', 'ytmusic-player-bar img.image'],
  ['Player page', 'ytmusic-player-page', true],
  ['Cover area', 'ytmusic-player-page ytmusic-player', true],
  ['Main panel', 'ytmusic-player-page #main-panel', true],
  ['Up next / Lyrics tabs', 'ytmusic-player-page tp-yt-paper-tabs', true],
  ['Up next queue', 'ytmusic-player-queue-item', true],
];

function diagnose() {
  const items = DIAG_CHECKS.map(([label, sel, pageOnly]) => {
    const count = document.querySelectorAll(sel).length;
    return { label, ok: count > 0, detail: count ? '' : sel + (pageOnly ? ', open the player page' : '') };
  });
  const videos = document.querySelectorAll('video').length;
  items.push({ label: 'Video element', ok: videos > 0, detail: videos > 1 ? `${videos} found` : '' });
  const found = lyricsTabEl();
  items.push({ label: 'Lyrics tab', ok: !!found, detail: found ? '' : 'open the player page' });
  const total = domDuration();
  items.push({ label: 'Song length readable', ok: total > 0, detail: total ? '' : 'start a song' });
  items.push({ label: 'Audio connected', ok: !!audioCtx && !!analyser, detail: audioCtx ? audioCtx.state : 'start a song' });
  const video = getVideo();
  const notes = [
    `Page: ${location.pathname}`,
    `Window: ${window.innerWidth}x${window.innerHeight}`,
    `Song: ${currentSongKey || 'none'}`,
    `Time offset: ${timeOffset.toFixed(2)} s, song time: ${video ? songTime(video).toFixed(1) : '-'} s, shown: ${readDomTime() ?? '-'} s`,
    `Lyrics: ${!lrcEnabled ? 'off' : lyricsData ? (lyricsData.synced ? 'synced' : lyricsData.plain ? 'plain' : 'instrumental') : 'none'}`,
  ];
  return { items, notes };
}

let canvas = null;
let g = null;
let glowCanvas = null;
let gg = null;
let rafId = null;
let topbarActive = false;
let lastTopSend = 0;
let wavePrev = [];
let lastDraw = 0;
let glowPrev = [];

function makeOverlayCanvas(z) {
  const c = document.createElement('canvas');
  Object.assign(c.style, {
    position: 'fixed',
    pointerEvents: 'none',
    zIndex: String(z),
    display: 'none',
  });
  document.body.appendChild(c);
  return c;
}

function ensureCanvases() {
  if (!document.body) return;
  if (!glowCanvas) {
    glowCanvas = makeOverlayCanvas(7000);
    gg = glowCanvas.getContext('2d');
  }
  if (!canvas) {
    canvas = makeOverlayCanvas(8000);
    g = canvas.getContext('2d');
  }
}

function placeCanvas(cv, ctx, x, y, w, h, opacity) {
  if (cv.style.display !== 'block') cv.style.display = 'block';
  const sig = x + '|' + y + '|' + w + '|' + h + '|' + opacity;
  if (cv._sig !== sig) {
    cv._sig = sig;
    Object.assign(cv.style, {
      left: x + 'px',
      top: y + 'px',
      width: w + 'px',
      height: h + 'px',
      opacity: String(opacity),
    });
  }
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (cv.width !== pw) cv.width = pw;
  if (cv.height !== ph) cv.height = ph;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  ctx.clearRect(0, 0, w, h);
}

function amp(v) {
  return Math.min(1, (v / 255) * vizSens);
}

function makeGradient(w, symmetric) {
  const list = gradientList(symmetric);
  const grad = g.createLinearGradient(0, 0, w, 0);
  list.forEach((c, k) => grad.addColorStop(list.length > 1 ? k / (list.length - 1) : 0, rgbString(c)));
  return grad;
}

function smoothPath(xs, ys) {
  g.beginPath();
  g.moveTo(xs[0], ys[0]);
  for (let i = 1; i < xs.length - 1; i++) {
    const xc = (xs[i] + xs[i + 1]) / 2;
    const yc = (ys[i] + ys[i + 1]) / 2;
    g.quadraticCurveTo(xs[i], ys[i], xc, yc);
  }
  g.lineTo(xs[xs.length - 1], ys[ys.length - 1]);
}

function drawAscending(w, h, count, gap) {
  g.fillStyle = makeGradient(w, false);
  const bw = Math.max(2, (w - gap * (count - 1)) / count);
  const usable = Math.floor(freqData.length * 0.75);
  g.beginPath();
  for (let i = 0; i < count; i++) {
    const v = amp(freqData[Math.floor((i / count) * usable)]);
    const bh = Math.max(3, Math.pow(v, 1.4) * h);
    g.roundRect(i * (bw + gap), h - bh, bw, bh, Math.min(bw / 2, 4));
  }
  g.fill();
}

function coverInfo() {
  const page = document.querySelector('ytmusic-player-page');
  if (!page || page.getClientRects().length === 0) return null;
  if (getComputedStyle(page).visibility === 'hidden') return null;
  const player = page.querySelector('ytmusic-player');
  if (!player) return null;

  const r = player.getBoundingClientRect();
  const vh = contentBottom();
  if (r.width < 80 || r.height < 80 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= window.innerWidth) {
    return null;
  }

  const video = getVideo();
  const aspect = video && video.videoWidth > 0 && video.videoHeight > 0
    ? video.videoWidth / video.videoHeight
    : 1;
  const cw = Math.min(r.width, r.height * aspect);
  const ch = cw / aspect;
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const cover = { x: cx - cw / 2, y: cy - ch / 2, w: cw, h: ch };

  const main = page.querySelector('#main-panel');
  const lim = main
    ? main.getBoundingClientRect()
    : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };

  return {
    cover,
    cx,
    cy,
    left: Math.max(0, lim.left),
    right: Math.min(window.innerWidth, lim.right),
    top: Math.max(0, lim.top),
    bottom: Math.min(vh, lim.bottom),
  };
}

function drawCover() {
  const info = coverInfo();
  if (!info) {
    canvas.style.display = 'none';
    return;
  }

  const { cover, cy, left, right, top, bottom } = info;
  const padX = cover.w * 0.55;
  const x0 = Math.max(left, cover.x - padX);
  const x1 = Math.min(right, cover.x + cover.w + padX);
  const half = Math.min(cover.h * 0.62, cy - top, bottom - cy);
  if (x1 - x0 < 100 || half < 30) {
    canvas.style.display = 'none';
    return;
  }

  const x = x0;
  const y = cy - half;
  const w = x1 - x0;
  const h = half * 2;
  placeCanvas(canvas, g, x, y, w, h, 0.85);
  g.fillStyle = makeGradient(w, true);

  const gap = barCount > 96 ? 2 : 4;
  const bw = Math.max(2, (w - gap * (barCount - 1)) / barCount);
  const usable = Math.floor(freqData.length * 0.75);

  g.beginPath();
  for (let i = 0; i < barCount; i++) {
    const bx = i * (bw + gap);
    const t = Math.abs(bx + bw / 2 - w / 2) / (w / 2);
    const bin = Math.min(usable - 1, Math.floor((1 - t) * usable));
    const v = amp(freqData[bin]);
    const bh = Math.max(4, Math.pow(v, 1.4) * h);
    g.roundRect(bx, (h - bh) / 2, bw, bh, bw / 2);
  }
  g.fill();

  g.clearRect(cover.x - x, cover.y - y, cover.w, cover.h);
}

function drawCircle() {
  const info = coverInfo();
  if (!info) {
    canvas.style.display = 'none';
    return;
  }

  const { cover, cx, cy, left, right, top, bottom } = info;
  const maxR = Math.min(cx - left, right - cx, cy - top, bottom - cy);
  if (maxR < 120) {
    canvas.style.display = 'none';
    return;
  }

  const n = barCount * 2;
  const rCirc = (Math.hypot(cover.w, cover.h) / 2) * 1.03;
  const roomy = maxR >= rCirc + 60;
  const r0 = roomy ? rCirc : maxR * 0.8;
  const lineWidth = Math.max(2, ((2 * Math.PI * r0) / n) * 0.55);
  const len = roomy ? Math.min(maxR - r0 - lineWidth, r0 * 0.4) : maxR - r0 - lineWidth / 2;
  const outer = Math.min(maxR, r0 + len + lineWidth);

  placeCanvas(canvas, g, cx - outer, cy - outer, outer * 2, outer * 2, 0.9);

  g.lineWidth = lineWidth;
  g.lineCap = 'round';

  const list = gradientList(true);
  const grad = g.createConicGradient(-Math.PI / 2, outer, outer);
  list.forEach((c, k) => grad.addColorStop(list.length > 1 ? k / (list.length - 1) : 0, rgbString(c)));
  g.strokeStyle = grad;

  const usable = Math.floor(freqData.length * 0.75);

  g.beginPath();
  for (let i = 0; i < n; i++) {
    const frac = i / n;
    const f = frac < 0.5 ? frac * 2 : (1 - frac) * 2;
    const bin = Math.min(usable - 1, Math.floor(f * usable));
    const v = amp(freqData[bin]);
    const length = Math.max(3, Math.pow(v, 1.4) * len);
    const angle = -Math.PI / 2 + frac * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    g.moveTo(outer + cos * r0, outer + sin * r0);
    g.lineTo(outer + cos * (r0 + length), outer + sin * (r0 + length));
  }
  g.stroke();
}

function drawWave() {
  const info = coverInfo();
  if (!info) {
    canvas.style.display = 'none';
    return;
  }

  const { cover, cy, left, right, top, bottom } = info;
  const w = right - left;
  const h = Math.min(cover.h * 0.9, Math.min(cy - top, bottom - cy) * 2);
  if (w < 100 || h < 60) {
    canvas.style.display = 'none';
    return;
  }

  const y = cy - h / 2;
  placeCanvas(canvas, g, left, y, w, h, 0.9);
  analyser.getByteTimeDomainData(timeData);

  const n = 120;
  const step = Math.floor(timeData.length / n);
  const xs = [];
  const ys = [];
  for (let i = 0; i < n; i++) {
    const sample = (timeData[i * step] - 128) / 128;
    const taper = Math.sin((Math.PI * i) / (n - 1));
    const target = sample * vizSens * 2.2 * taper;
    wavePrev[i] = (wavePrev[i] || 0) * 0.55 + target * 0.45;
    xs.push((i / (n - 1)) * w);
    ys.push(h / 2 + Math.max(-1, Math.min(1, wavePrev[i])) * h * 0.45);
  }

  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = makeGradient(w, true);
  g.shadowColor = rgbString(pal[0]);
  g.shadowBlur = 22;
  g.lineWidth = 4;
  smoothPath(xs, ys);
  g.stroke();
  g.shadowBlur = 0;

  g.clearRect(cover.x - left, cover.y - y, cover.w, cover.h);
}

function drawBottom() {
  const bottom = visualBottom();
  const w = window.innerWidth;
  const h = Math.min(VIZ_HEIGHT, bottom);
  placeCanvas(canvas, g, 0, bottom - h, w, h, 0.8);
  drawAscending(w, h, barCount, barCount > 96 ? 2 : 4);
}

function drawGlowLine() {
  const bottom = visualBottom();
  const w = window.innerWidth;
  const h = Math.min(100, bottom);
  placeCanvas(canvas, g, 0, bottom - h, w, h, 1);

  const n = 96;
  const usable = Math.floor(freqData.length * 0.75);
  const xs = [];
  const ys = [];
  for (let i = 0; i < n; i++) {
    const target = amp(freqData[Math.floor((i / n) * usable)]);
    glowPrev[i] = (glowPrev[i] || 0) * 0.6 + target * 0.4;
    xs.push((i / (n - 1)) * w);
    ys.push(h - 3 - Math.pow(glowPrev[i], 1.2) * (h - 10));
  }

  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = makeGradient(w, false);
  g.shadowColor = rgbString(pal[1] || pal[0]);
  g.shadowBlur = 18;
  g.lineWidth = 2.5;
  smoothPath(xs, ys);
  g.stroke();

  g.globalAlpha = 0.35;
  g.shadowBlur = 34;
  g.lineWidth = 7;
  smoothPath(xs, ys);
  g.stroke();
  g.globalAlpha = 1;
  g.shadowBlur = 0;
}

function drawGlowBackground() {
  if (!glowEnabled) {
    glowCanvas.style.display = 'none';
    return;
  }
  const info = coverInfo();
  if (!info) {
    glowCanvas.style.display = 'none';
    return;
  }

  const { cover, cx, cy, top, bottom } = info;
  const x0 = Math.max(0, cx - cover.w * 1.7);
  const x1 = Math.min(window.innerWidth, cx + cover.w * 1.7);
  const w = x1 - x0;
  const h = bottom - top;
  if (w < 100 || h < 100) {
    glowCanvas.style.display = 'none';
    return;
  }

  placeCanvas(glowCanvas, gg, x0, top, w, h, 1);

  let bass = 0;
  for (let i = 0; i < 6; i++) bass += freqData[i];
  bass = Math.min(1, (bass / 6 / 255) * vizSens);
  const alpha = 0.2 + bass * 0.3;
  const vertical = Math.min(cy - top, bottom - cy);
  const pick = (idx) => pal[Math.floor((idx * (pal.length - 1)) / 3)];

  const blobs = [
    [0, 1.3, 0, 1],
    [0.62, 0.95, 1, 0.8],
    [-0.55, 0.8, 2, 0.7],
  ];

  for (const [offsetX, scale, colorIndex, strength] of blobs) {
    const bx = cx - x0 + offsetX * cover.w;
    const by = cy - top;
    const rx = cover.w * scale;
    const ry = Math.min(vertical, rx * 0.95);
    const c = pick(colorIndex);

    gg.save();
    gg.translate(bx, by);
    gg.scale(1, ry / rx);
    const grad = gg.createRadialGradient(0, 0, 0, 0, 0, rx);
    grad.addColorStop(0, rgbaString(c, alpha * strength));
    grad.addColorStop(0.45, rgbaString(c, alpha * strength * 0.5));
    grad.addColorStop(1, rgbaString(c, 0));
    gg.fillStyle = grad;
    gg.fillRect(-rx, -rx, rx * 2, rx * 2);
    gg.restore();
  }

  gg.clearRect(cover.x - x0, cover.y - top, cover.w, cover.h);
}

function sendTopbar() {
  const now = performance.now();
  if (now - lastTopSend < 33) return;
  lastTopSend = now;
  const count = 48;
  const usable = Math.floor(freqData.length * 0.75);
  const bars = [];
  for (let i = 0; i < count; i++) {
    bars.push(Math.round(amp(freqData[Math.floor((i / count) * usable)]) * 255));
  }
  ipcRenderer.send('viz-data', {
    bars,
    colors: pal.map((c) => c.map((v) => Math.round(v))),
  });
  topbarActive = true;
}

function clearTopbar() {
  if (!topbarActive) return;
  ipcRenderer.send('viz-data', null);
  topbarActive = false;
}

function draw() {
  rafId = requestAnimationFrame(draw);
  if (!analyser || !canvas || !glowCanvas) return;
  const frameNow = performance.now();
  if (vizFps < 60 && frameNow - lastDraw < 1000 / vizFps - 4) return;
  lastDraw = frameNow;

  analyser.getByteFrequencyData(freqData);
  stepColors();
  pal = palette();

  drawGlowBackground();

  if (vizMode === 'off') {
    canvas.style.display = 'none';
    clearTopbar();
    return;
  }

  if (vizMode === 'topbar') {
    canvas.style.display = 'none';
    sendTopbar();
    return;
  }

  clearTopbar();
  if (vizMode === 'cover') drawCover();
  else if (vizMode === 'circle') drawCircle();
  else if (vizMode === 'wave') drawWave();
  else if (vizMode === 'bottom') drawBottom();
  else if (vizMode === 'glow') drawGlowLine();
}

function applyLoop() {
  ensureCanvases();
  const needed = vizMode !== 'off' || glowEnabled;
  if (needed) {
    if (analyser && !rafId) draw();
  } else {
    if (canvas) canvas.style.display = 'none';
    if (glowCanvas) glowCanvas.style.display = 'none';
    clearTopbar();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }
}

function currentVideoId() {
  return new URL(location.href).searchParams.get('v');
}

setInterval(() => {
  const video = getVideo();
  if (!video) return;

  connectAudio(video);
  if ((vizMode !== 'off' || glowEnabled) && !rafId) applyLoop();

  if (!resumeDone && resume) {
    const savedId = new URL(resume.url).searchParams.get('v');
    const id = currentVideoId();
    if (id === savedId && video.readyState >= 1) {
      video.currentTime = resume.time || 0;
      video.play().catch(() => {});
      resumeDone = true;
      return;
    }
    if ((id && id !== savedId) || Date.now() - resumeSince > 15000) {
      resumeDone = true;
    } else {
      return;
    }
  }

  const title = document.querySelector('.title.ytmusic-player-bar')?.textContent;
  const parts = (document.querySelector('.byline.ytmusic-player-bar')?.textContent || '')
    .split('•')
    .map((s) => s.trim());
  const artist = parts[0];
  const album = parts.length >= 3 && !/views|likes/i.test(parts[1]) ? parts[1] : '';
  if (!title) return;

  currentSongKey = `${title}|${artist}`;
  if (sleepSongArmed && currentSongKey !== sleepSongKey) {
    pauseAllVideos();
    finishSleepSong();
  }

  const domDur = domDuration();
  const duration = domDur || (isFinite(video.duration) ? Math.round(video.duration) : 0);

  if (currentSongKey !== pendingKey) {
    pendingKey = currentSongKey;
    pendingSince = Date.now();
    pendingDur = duration;
    if (lyricsKey !== '') {
      lyricsKey = '';
      lyricsData = null;
      renderLyrics();
    }
  } else if (duration !== pendingDur) {
    pendingDur = duration;
    pendingSince = Date.now();
  }

  if (lrcEnabled && lyricsProbeKey !== currentSongKey && currentSongKey !== lyricsKey) {
    lyricsProbeKey = currentSongKey;
    probeLyrics(currentSongKey, title, artist);
  }

  const settled = Date.now() - pendingSince > 1200;
  if (lrcEnabled && settled && currentSongKey !== lyricsKey && duration > 0) {
    lyricsKey = currentSongKey;
    lyricsData = null;
    renderLyrics();
    loadLyrics(currentSongKey, title, artist, album, duration);
  }

  if (lrcEnabled && settled && lyricsKey === currentSongKey) prefetchNext();

  const paused = video.paused;
  const songSeconds = Math.max(0, songTime(video));
  const elapsed = Math.floor(songSeconds);

  if (miniActive) {
    const idx = activeLyricIndex();
    ipcRenderer.send('mini-tick', {
      elapsed: songSeconds,
      duration,
      paused,
      line: idx > 0 && lrcLines[idx] ? lrcLines[idx].text || '♪' : '',
      colors: tgtColors.map((c) => c.map((v) => Math.round(v))),
    });
  }

  if (location.pathname === '/watch' && Date.now() - lastSave > 3000) {
    lastSave = Date.now();
    ipcRenderer.send('save-state', { url: location.href, time: elapsed });
  }

  let cover = document.querySelector('ytmusic-player-bar img.image')?.src || '';
  if (!cover.startsWith('http')) cover = '';
  const image = cover.replace(/=w\d+-h\d+.*$/, '=w512-h512');
  if (vizMode !== 'off' || glowEnabled || lrcEnabled) {
    updatePalette(cover.replace(/=w\d+-h\d+.*$/, '=w96-h96'));
  }

  const videoId = currentVideoId();
  const url = videoId ? `https://music.youtube.com/watch?v=${videoId}` : '';

  const key = `${title}|${artist}|${paused}|${duration}`;
  const expected = lastElapsed + (Date.now() - lastSent) / 1000;
  const seeked = !paused && Math.abs(elapsed - expected) > 3;

  if (key !== lastKey || seeked) {
    lastKey = key;
    lastElapsed = elapsed;
    lastSent = Date.now();
    ipcRenderer.send('song-update', { title, artist, album, elapsed, image, paused, url, duration });
  }
}, 500);
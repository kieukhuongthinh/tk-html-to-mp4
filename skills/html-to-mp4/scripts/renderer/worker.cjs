// Electron's side of html-to-mp4.mjs: draws one part of a page offscreen and pipes Chromium's own bitmaps, raw, into ffmpeg.
//
// One process draws one part and ends. Chromium remembers how it first drew a picture or a layer, so in a process that had
// drawn another part before, even on a page opened afresh, the same frame came out a few grey levels different.
//
// How a frame is matched to its time: Chromium paints when it likes, repeats a picture or skips one, so each frame also
// colours a strip just under the video's frame with the frame's number. A bitmap is taken only when its strip carries
// the number asked for, so no frame is shown late, twice or half drawn. No picture is encoded or decoded on the way,
// which is what made screenshots slow.
//
// The page runs in Chromium's sandbox, without Node, and may read local files only.
const { app, BrowserWindow, session } = require('electron');
const { spawn } = require('node:child_process');
const os = require('node:os');

const job = JSON.parse(process.env.PAGE_JOB);
const { url, width, height, scale, fps, gpu } = job;
const W = Math.round(width * scale), H = Math.floor(height * scale + 1e-6);
// the strip starts a few output pixels below the frame, so neither a rounded edge nor scaling mixes the two
const GAP = Math.ceil(4 / scale), STRIP = Math.ceil(8 / scale), VIEW = height + GAP + STRIP;
const STRIP_ROW = Math.round((height + GAP + STRIP / 2) * scale), CHECK = 77;
const FRAME_TIMEOUT = 30_000, READY_TIMEOUT = 60_000;

const say = (m) => process.send?.(m);
let failed = false;
const fail = (text) => { if (failed) return; failed = true; say({ error: String(text) }); setTimeout(() => app.exit(1), 200); };
const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
};

app.setPath('userData', job.profile);
if (!gpu) app.disableHardwareAcceleration();
app.commandLine.appendSwitch('allow-file-access-from-files'); // ES modules and canvas reads from file://
app.commandLine.appendSwitch('disable-checker-imaging');      // a picture is decoded before its frame is drawn, not after
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('force-device-scale-factor', '1'); // or the display's own scaling rounds the window a pixel wider

// What runs in the page. `draw` returns once the frame's pictures are decoded and the strip carries its number.
const PAGE_SIDE = `(() => {
  const strip = document.createElement('div'), decoded = new WeakMap(), awaited = new Set();
  strip.id = '__frame-strip';
  strip.style.cssText = 'position:fixed;left:0;top:${height + GAP}px;width:100%;height:${STRIP}px;z-index:2147483647;pointer-events:none';
  document.documentElement.append(strip);
  const pictures = () => Promise.all([...document.images].map(async (img) => {
    const src = img.currentSrc || img.src;
    if (!src || decoded.get(img) === src) return;
    awaited.add(src);
    try { await img.decode(); decoded.set(img, src); }
    catch { if ((img.currentSrc || img.src) === src) throw new Error('cannot load the picture ' + src); }
  }));
  window.__awaited = (src) => awaited.has(src);
  const running = () => document.getAnimations().find((a) => a.playState === 'running');
  window.__draw = async (t, id) => {
    try {
      await window.seek(t);
      await pictures();
      const a = running();
      if (a) throw new Error('a CSS animation or transition (' + (a.animationName || a.transitionProperty || 'script') + ' on <' + (a.effect?.target?.localName ?? '?')
        + ' class="' + (a.effect?.target?.className ?? '') + '">) runs on its own clock: pause it and set its currentTime in seek(t)');
      strip.style.background = 'rgb(' + (id & 255) + ',' + (id >> 8 & 255) + ',${CHECK})';
      return null;
    } catch (e) { return String(e?.stack || e); }
  };
})()`;

const START = `(async () => {
  try {
    if (typeof window.seek !== 'function') throw new Error('the page defines no window.seek(t)');
    await window.ready; await document.fonts.ready;
    return { video: window.video ?? null };
  } catch (e) { return { error: String(e?.stack || e) }; }
})()`;

// Pictures the page loads once it has said it is ready, until the frame that loaded them has looked at them.
let started = false; const seen = new Set(), late = [];
function watchRequests(ses) {
  ses.webRequest.onBeforeRequest((d, done) => {
    const local = /^(file|data|blob|devtools):/.test(d.url);
    if (!local) fail(`the page asked the network for ${d.url}: a video's page reads local files only`);
    if (started && d.resourceType === 'image' && d.url.startsWith('file:') && !seen.has(d.url)) { seen.add(d.url); late.push(d.url); }
    done({ cancel: !local });
  });
  ses.webRequest.onErrorOccurred((d) => {
    if (d.error === 'net::ERR_ABORTED' || !d.url.startsWith('file:')) return;
    if (d.resourceType === 'media') say({ note: `not found: ${d.url}` }); // a page may carry its sound for the browser preview
    else fail(`cannot load ${d.url} (${d.error})`);
  });
}

async function open() {
  const win = new BrowserWindow({ show: false, frame: false, useContentSize: true, enableLargerThanScreen: true, width, height: VIEW,
    webPreferences: { offscreen: { deviceScaleFactor: scale }, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => { e.preventDefault(); fail('the page tried to leave for another address'); });
  wc.on('render-process-gone', (_e, d) => fail(`the page's process stopped: ${d.reason}`));
  wc.on('console-message', (e) => { if (e.level === 'error') say({ note: `page: ${e.message}` }); });
  wc.setFrameRate(240);
  win.setContentSize(width, VIEW);
  await wc.loadURL(url);
  const r = await within(wc.executeJavaScript(START), READY_TIMEOUT, `window.ready did not settle in ${READY_TIMEOUT / 1000} s`);
  if (r.error) throw new Error(r.error);
  started = true;
  return { wc, video: r.video };
}

function lowerPriority() { // Chromium sets its own processes to normal or above
  for (const pid of [...app.getAppMetrics().map((m) => m.pid), encoder?.pid]) {
    if (!pid) continue;
    try { if (os.getPriority(pid) < os.constants.priority.PRIORITY_BELOW_NORMAL) os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it ended */ }
  }
}

let paused = false, encoder = null;
async function draw(wc, { from, to, out }) {
  await wc.executeJavaScript(PAGE_SIDE);
  let want = 0, take = null;
  const onPaint = (_e, _dirty, image) => {
    if (!take) return;
    const factor = image.getScaleFactors()[0], size = image.getSize(factor), bmp = image.toBitmap({ scaleFactor: factor });
    const row = W * 4, at = STRIP_ROW * row + 80;
    if (size.width !== W) { fail(`Chromium drew ${size.width} pixels across, not ${W}`); return; }
    if (at + 4 > bmp.length || bmp[at] !== CHECK || bmp[at + 1] !== (want >> 8 & 255) || bmp[at + 2] !== (want & 255)) return;
    const give = take; take = null; give(bmp.subarray(0, row * H));
  };
  wc.on('paint', onPaint);
  const ff = encoder = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-', ...job.encode, out], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let complaint = ''; ff.stderr.on('data', (d) => { complaint += d; });
  const closed = new Promise((ok) => ff.on('close', ok));
  ff.stdin.on('error', () => { /* ffmpeg's own message is reported when it closes */ });
  for (let f = from; f < to; f++) {
    while (paused) await new Promise((r) => setTimeout(r, 300));
    want = (f + 1) & 0xffff;
    const shot = new Promise((ok) => { take = ok; });
    const wrong = await within(wc.executeJavaScript(`__draw(${f / fps}, ${want})`), FRAME_TIMEOUT, `seek(${(f / fps).toFixed(3)}) did not return in ${FRAME_TIMEOUT / 1000} s`);
    if (wrong) throw new Error(`at ${(f / fps).toFixed(3)} s: ${wrong}`);
    // a picture in an <img> was waited for; one loaded only now for CSS or a canvas may have missed this frame
    for (const src of late.splice(0)) if (!await wc.executeJavaScript(`__awaited(${JSON.stringify(src)})`)) say({ late: src });
    const again = setInterval(() => wc.invalidate(), 250);
    const bmp = await within(shot, FRAME_TIMEOUT, `no picture of ${(f / fps).toFixed(3)} s in ${FRAME_TIMEOUT / 1000} s`).finally(() => clearInterval(again));
    if (ff.exitCode !== null) break;
    if (!ff.stdin.write(bmp)) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), closed]);
  }
  ff.stdin.end();
  const code = await closed;
  if (code !== 0) throw new Error(`ffmpeg failed on ${out}: ${complaint.trim()}`);
}

process.on('message', (m) => { paused = m.pause; });
process.on('disconnect', () => app.exit(1)); // the exporter is gone
app.whenReady().then(async () => {
  lowerPriority(); setInterval(lowerPriority, 1000);
  watchRequests(session.defaultSession);
  const { wc, video } = await open();
  if (job.probe) say({ video }); else await draw(wc, job);
  if (!failed) setTimeout(() => app.exit(0), 50); // the message above is on its way
}).catch((e) => fail(e.message));

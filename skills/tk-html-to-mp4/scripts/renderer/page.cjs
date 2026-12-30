// What both renderers do with the video's page: open it offscreen, ask it for a frame, and know which frame a picture is.
//
// How a frame is matched to its time: Chromium paints when it likes, repeats a picture or skips one, so each frame also
// colours a strip just under the video's frame with the frame's number. A picture is taken only when its strip carries
// the number asked for, so no frame is shown late, twice or half drawn.
//
// The page runs in Chromium's sandbox, without Node. It may read this computer's files, and gets no network and no
// permission (camera, microphone, screen, clipboard, other apps). The request filter in open() names what a page asked
// for; WebRTC, WebTransport and DNS lookups never reach that filter, so the proxy and the resolver below lead nowhere,
// and WebRTC may use nothing but the proxy.
const { app, BrowserWindow, session } = require('electron');
const os = require('node:os');

const job = JSON.parse(process.env.PAGE_JOB);
const { url, width, height, scale } = job;
const W = Math.floor(width * scale + 1e-6), H = Math.floor(height * scale + 1e-6); // Chromium rounds down
// the strip starts a few output pixels below the frame, so neither a rounded edge nor scaling mixes the two
const GAP = Math.ceil(4 / scale), STRIP = Math.ceil(8 / scale), VIEW = height + GAP + STRIP;
const STRIP_ROW = Math.round((height + GAP + STRIP / 2) * scale), CHECK = 77;
const FRAME_TIMEOUT = 30_000, READY_TIMEOUT = 60_000;

const say = (m) => process.send?.(m);
/** Text a page wrote, for the command's output: every line after the first says where it comes from, and no code in it
 *  reaches the terminal. */
const fromPage = (text) => String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').slice(0, 2000).replaceAll('\n', '\npage: ');
let failed = false;
/** Ends the process with a reason. `gpu` says the graphics card is to blame, not the page: true when another try may work,
 *  'unable' when the card cannot do it at all. */
const fail = (text, gpu = false) => { if (failed) return; failed = true; say({ error: String(text), gpu }); setTimeout(() => app.exit(1), 200); };
const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
};

app.setPath('userData', job.profile);
app.commandLine.appendSwitch('allow-file-access-from-files'); // ES modules and canvas reads from file://
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
app.commandLine.appendSwitch('hide-scrollbars');              // one along the bottom would cover the strip
app.commandLine.appendSwitch('disable-checker-imaging');      // a picture is decoded before its frame is drawn, not after
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('force-device-scale-factor', '1'); // or the display's own scaling rounds the window a pixel wider

// What runs in the page. `draw` returns once the frame's pictures are decoded and the strip carries its number.
const PAGE_SIDE = `(() => {
  const strip = document.createElement('div'), decoded = new WeakMap(), awaited = new Set();
  strip.id = '__frame-strip';
  // the page's own rules, such as div { margin: 20px } or * { transition: all .3s }, must not reach the strip
  strip.style.cssText = 'all:initial;position:fixed;left:0;top:${height + GAP}px;width:100%;height:${STRIP}px;z-index:2147483647;pointer-events:none'.replaceAll(/;|$/g, ' !important;');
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
      strip.style.setProperty('background', 'rgb(' + (id & 255) + ',' + (id >> 8 & 255) + ',${CHECK})', 'important');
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

/** Whether a file: address stays here: file://host/share/… is another computer's, unless the page itself is there. */
function onThisComputer(address) {
  const { host, pathname } = new URL(address);
  return (!host || host === new URL(url).host) && !/^\/[\\/]/.test(pathname);
}

/** Opens the page. `offscreen` adds to Electron's own option of that name; `partition` gives the page a session of its own. */
async function open({ offscreen = {}, partition } = {}) {
  // pictures the page loads once it has said it is ready, until the frame that loaded them has looked at them
  let started = false; const seen = new Set(), late = [];
  const ses = partition ? session.fromPartition(partition) : session.defaultSession;
  await ses.setProxy({ proxyRules: '127.0.0.1:9', proxyBypassRules: '<-loopback>' });
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_wc, what, done) => { say({ note: `the page asked for a permission (${what}): refused` }); done(false); });
  ses.on('will-download', (e) => { e.preventDefault(); say({ note: 'the page started a download: refused' }); });
  ses.webRequest.onBeforeRequest((d, done) => {
    const local = d.url.startsWith('file:') ? onThisComputer(d.url) : /^(data|blob|devtools):/.test(d.url);
    if (!local) fail(`the page asked the network for ${d.url}: a video's page reads local files only`);
    if (started && d.resourceType === 'image' && d.url.startsWith('file:') && !seen.has(d.url)) { seen.add(d.url); late.push(d.url); }
    done({ cancel: !local });
  });
  ses.webRequest.onErrorOccurred((d) => {
    if (d.error === 'net::ERR_ABORTED' || !d.url.startsWith('file:')) return;
    if (d.resourceType === 'media') say({ note: `not found: ${d.url}` }); // a page may carry its sound for the browser preview
    else fail(`cannot load ${d.url} (${d.error})`);
  });

  const win = new BrowserWindow({ show: false, frame: false, useContentSize: true, enableLargerThanScreen: true, width, height: VIEW,
    webPreferences: { offscreen: { deviceScaleFactor: scale, ...offscreen }, session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => { e.preventDefault(); fail('the page tried to leave for another address'); });
  wc.on('render-process-gone', (_e, d) => fail(`the page's process stopped: ${d.reason}`, job.gpu && 'unable'));
  wc.on('console-message', (e) => { if (e.level === 'error') say({ note: `page: ${fromPage(e.message)}` }); });
  // Chromium has about ten textures to paint on, and each has to be given back: a page that moves before its first frame is
  // asked for would use them all up. Whoever draws takes this off once it listens itself.
  const early = (e) => e.texture?.release();
  wc.on('paint', early);
  wc.setFrameRate(240);
  win.setContentSize(width, VIEW);
  await wc.loadURL(url);
  const r = await within(wc.executeJavaScript(START), READY_TIMEOUT, `window.ready did not settle in ${READY_TIMEOUT / 1000} s`);
  if (r.error) throw new Error(fromPage(r.error));
  started = true;
  await wc.executeJavaScript(PAGE_SIDE);

  /** Has the page draw the moment t, its strip carrying `id`. */
  async function ask(t, id) {
    const wrong = await within(wc.executeJavaScript(`__draw(${t}, ${id})`), FRAME_TIMEOUT, `seek(${t.toFixed(3)}) did not return in ${FRAME_TIMEOUT / 1000} s`);
    if (wrong) throw new Error(`at ${t.toFixed(3)} s: ${fromPage(wrong)}`);
    // a picture in an <img> was waited for; one loaded only now for CSS or a canvas may have missed this frame
    for (const src of late.splice(0)) if (!await wc.executeJavaScript(`__awaited(${JSON.stringify(src)})`)) say({ late: src });
  }
  return { win, wc, video: r.video, ask, early };
}

/** Keeps this process, the ones Chromium started and `others()` (pids) below normal priority; Chromium sets its own to normal or above. */
function stayBelowNormal(others = () => []) {
  const lower = () => {
    for (const pid of [...app.getAppMetrics().map((m) => m.pid), ...others()]) {
      if (!pid) continue;
      try { if (os.getPriority(pid) < os.constants.priority.PRIORITY_BELOW_NORMAL) os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it ended */ }
    }
  };
  lower(); setInterval(lower, 1000);
}

/** Resolves when the exporter does not ask for a pause (it does when RAM runs short). */
let paused = !!job.paused;
process.on('message', (m) => { if ('pause' in m) paused = m.pause; });
process.on('disconnect', () => app.exit(1)); // the exporter is gone
const unpaused = async () => { while (paused) await new Promise((r) => setTimeout(r, 300)); };

module.exports = { job, W, H, STRIP_ROW, CHECK, FRAME_TIMEOUT, say, fail, hasFailed: () => failed, within, open, stayBelowNormal, unpaused };

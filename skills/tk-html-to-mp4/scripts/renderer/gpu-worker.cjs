// Electron's side of html-to-mp4.mjs on the graphics card: draws a page's parts and encodes them on the card that drew
// them. A frame stays in that card's memory: Electron shares the texture Chromium painted with a second, hidden page
// (encoder-preload.cjs), which hands it to Chromium's own hardware encoder. Only the encoded video comes back, and
// ffmpeg puts it in a file without touching it.
//
// One process draws every part, since starting Chromium on the card takes seconds. Each part gets a page opened afresh, so
// what a page may have kept from earlier frames ends with the part, as on the CPU; the next one is opened ahead of time.
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { job, W, H, STRIP_ROW, CHECK, FRAME_TIMEOUT, say, fail, hasFailed, within, open, stayBelowNormal, unpaused } = require('./page.cjs');

const { fps, parts } = job;
const IN_FLIGHT = 4;          // frames handed to the encoder and not back yet: Chromium has about ten textures to paint on
const onCard = (e) => Object.assign(e, { gpu: e.gpu ?? true });
// A card that has given no picture yet most likely never will: it gets less time, and no second start.
const FIRST_TIMEOUT = 10_000;
let pictures = 0, chunks = 0;
const patience = (before, promise, what) => within(promise, before ? FRAME_TIMEOUT : FIRST_TIMEOUT, `${what} in ${(before ? FRAME_TIMEOUT : FIRST_TIMEOUT) / 1000} s`)
  .catch((e) => { throw Object.assign(e, { gpu: before ? true : 'unable' }); });

let encoder, encoded = () => {};
async function startEncoder() {
  encoder = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'encoder-preload.cjs'), partition: 'encoder', sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  encoder.webContents.on('render-process-gone', (_e, d) => fail(`the encoder's process stopped: ${d.reason}`, true));
  encoder.webContents.on('preload-error', (_e, _file, e) => fail(`the encoder's page broke: ${e.message}`, true));
  await encoder.loadFile(path.join(__dirname, 'encoder.html'));
  const mine = (then) => (e, m) => { if (e.sender === encoder.webContents) then(m); };
  ipcMain.on('chunk', mine((bytes) => encoded(bytes)));
  ipcMain.on('error', mine((text) => fail(`the graphics card's encoder: ${text}`, true)));
  const answer = new Promise((ok) => ipcMain.once('ready', mine(ok)));
  encoder.webContents.send('start', { width: job.w, height: job.h, pageWidth: W, pageHeight: H, fps, qp: job.qp, stripRow: STRIP_ROW, check: CHECK });
  const wrong = await within(answer, FRAME_TIMEOUT, 'the encoder did not start'); // Chromium takes 4 to 7 s to look up the encoders, and over 10 on a busy machine
  if (wrong) throw Object.assign(new Error(wrong), { gpu: 'unable' });
}

async function draw(page, { from, to, out }) {
  const { win, wc, ask, early } = page;
  const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'h264', '-framerate', String(fps), '-i', '-', '-c', 'copy',
    '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0', out], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let complaint = ''; ff.stderr.on('data', (d) => { complaint += d; });
  ff.stdin.on('error', () => { /* ffmpeg's own message is reported when it closes */ });
  const closed = new Promise((ok) => ff.on('close', ok));

  let sent = 0, back = 0, moved = () => {};
  encoded = (bytes) => { ff.stdin.write(bytes); back++; chunks++; moved(); };
  /** Waits until at most `n` frames are inside the encoder. It is never flushed: flush() stopped its page for good on a
   *  Radeon 780M, and each frame comes out by itself. */
  const waitFor = (n) => patience(chunks, new Promise((ok) => { moved = () => { if (sent - back <= n) ok(); }; moved(); }), `the encoder gave none of ${sent - back} frames back`);

  let want = 0, take = null, newest = null, looking = false, over = false;
  // One texture is looked at a time. Of those that come meanwhile only the newest is kept: the first may still carry the
  // number before.
  const look = async () => {
    if (looking) return;
    looking = true;
    try {
      while (newest) {
        const texture = newest, asked = want; newest = null;
        const shared = sharedTexture.importSharedTexture({ textureInfo: texture.textureInfo, allReferencesReleased: () => texture.release() });
        const seen = new Promise((ok) => ipcMain.once('seen', (_e, right) => ok(right)));
        await sharedTexture.sendSharedTexture({ frame: encoder.webContents.mainFrame, importedSharedTexture: shared }, { id: asked, key: asked === ((from + 1) & 0xffff), wanted: !!take && !over });
        shared.release();
        if (await seen && take && asked === want) { sent++; pictures++; const done = take; take = null; done(); }
      }
    } catch (e) { fail(e.message, true); } finally { looking = false; }
  };
  wc.on('paint', (e) => {
    if (!e.texture) return; // the card has none ready: the next paint will bring one
    if (over) { e.texture.release(); return; }
    newest?.release();
    newest = e.texture;
    look();
  });
  wc.off('paint', early);

  for (let f = from; f < to; f++) {
    await unpaused();
    await waitFor(IN_FLIGHT - 1);
    const shot = new Promise((ok) => { take = ok; });
    want = (f + 1) & 0xffff;
    await ask(f / fps, want);
    const again = setInterval(() => wc.invalidate(), 250);
    await patience(pictures, shot, `no picture of ${(f / fps).toFixed(3)} s`).finally(() => clearInterval(again));
  }
  over = true;
  newest?.release(); newest = null;
  await waitFor(0);
  win.destroy();
  ff.stdin.end();
  if (await closed !== 0) throw Object.assign(new Error(`ffmpeg could not wrap ${out}: ${complaint.trim()}`), { gpu: 'unable' });
}

app.on('child-process-gone', (_e, d) => { if (d.type === 'GPU') fail(`Chromium's graphics process stopped: ${d.reason}`, true); });
app.on('window-all-closed', () => { /* the next part opens another */ });
app.whenReady().then(async () => {
  stayBelowNormal();
  const fresh = (i) => { const page = open({ offscreen: { useSharedTexture: true }, partition: `part-${i}` }); page.catch(() => { /* reported when the part is drawn */ }); return page; };
  let next = fresh(0);
  await startEncoder().catch((e) => { throw onCard(e); });
  for (let i = 0; i < parts.length; i++) {
    const page = await next;
    next = i + 1 < parts.length ? fresh(i + 1) : null;
    await draw(page, parts[i]);
    say({ drawn: parts[i].index });
  }
  if (!hasFailed()) setTimeout(() => app.exit(0), 50); // the message above is on its way
}).catch((e) => fail(e.message, e.gpu));

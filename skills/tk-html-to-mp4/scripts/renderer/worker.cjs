// Electron's side of html-to-mp4.mjs on the CPU: draws one part of a page offscreen and pipes Chromium's own bitmaps, raw,
// into ffmpeg. No picture is encoded or decoded on the way, which is what made screenshots slow. A page with webgl: true
// is drawn on the graphics card here too, and its bitmaps are copied back.
//
// One process draws one part and ends. Chromium remembers how it first drew a picture or a layer, so in a process that had
// drawn another part before, even on a page opened afresh, the same frame came out a few grey levels different.
const { app } = require('electron');
const { spawn } = require('node:child_process');
const { job, W, H, STRIP_ROW, CHECK, FRAME_TIMEOUT, say, fail, hasFailed, within, open, stayBelowNormal, unpaused } = require('./page.cjs');

const { fps } = job;
if (!job.gpu) app.disableHardwareAcceleration();

let encoder = null;
async function draw({ wc, ask }, { from, to, out }) {
  let want = 0, take = null;
  const onPaint = (_e, _dirty, image) => {
    if (!take || image.isEmpty()) return; // an empty picture comes when the graphics card has none ready: the next one will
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
    await unpaused();
    want = (f + 1) & 0xffff;
    const shot = new Promise((ok) => { take = ok; });
    await ask(f / fps, want);
    const again = setInterval(() => wc.invalidate(), 250);
    const bmp = await within(shot, FRAME_TIMEOUT, `no picture of ${(f / fps).toFixed(3)} s in ${FRAME_TIMEOUT / 1000} s`).finally(() => clearInterval(again));
    if (ff.exitCode !== null) break;
    if (!ff.stdin.write(bmp)) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), closed]);
  }
  ff.stdin.end();
  const code = await closed;
  if (code !== 0) throw new Error(`ffmpeg failed on ${out}: ${complaint.trim()}`);
}

app.whenReady().then(async () => {
  stayBelowNormal(() => [encoder?.pid]);
  const page = await open();
  if (job.probe) say({ video: page.video }); else await draw(page, job);
  if (!hasFailed()) setTimeout(() => app.exit(0), 50); // the message above is on its way
}).catch((e) => fail(e.message));

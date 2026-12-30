#!/usr/bin/env node
// Turn an HTML page into an mp4, without taking screenshots.
//
//   node html-to-mp4.mjs <page.html> <folder> [--name <name>] [--audio <mix.wav>] [--final] [--version <n>]
//        [--query <a=1&b=2>] [--scale <n>] [--from <s>] [--to <s>] [--workers <n>] [--spec <file>] [--no-gpu] [--keep-parts]
//
// A draft is the default, small and quick to look at: <folder>/<name>-draft-v<n>.mp4. --final writes
// <name>-final-v<n>.mp4 at full size; --scale 2 doubles that (4K). n is the next free number, so nothing is overwritten. Without --name the video
// takes the page's own name.
// Sizes, frame rates and encoder settings are in video-spec.json; --spec takes another file of the same shape, which may
// also fix the long side ("long") and a final's loudness ("lufs", "lufsTolerance", "truePeak"). The file is checked at
// the end, and the command exits 1 when it is not what was asked for. --from and --to export a stretch, in seconds;
// --audio is then cut to it.
//
// The page draws, and nothing else. It defines:
//     window.video = { duration, width, height, fps, webgl }
//                       the length in seconds, the frame in CSS px (default 1080 x 1920; a page laid out at 432 x 768 is
//                       drawn at 2.5), the final's frame rate (default 30), and webgl: true when it draws with WebGL
//     window.seek(t)    draws the moment t, in seconds; it may return a promise. It is called with rising times, starting
//                       anywhere, and the picture depends on t alone, never on a clock, on chance or on the frame before
//     window.ready      optional, a promise: fonts and pictures are loaded
// Pictures in <img> are waited for at every frame; a picture used in CSS has to be loaded before window.ready.
// The page's window is a little taller than the frame: lay out in px of the frame, not in vh or from the window's bottom.
//
// On Windows a page is drawn and encoded on the graphics card, which leaves the CPU to your other work. When the card has
// no slot free, has no encoder for the video or fails, the whole video is drawn on the CPU instead, by several processes
// within a budget all exports on the machine share (budget.mjs); one video never mixes the two. --no-gpu keeps everything
// on the CPU: then the same page gives the same file on every run on one machine, however many workers draw it, since the
// video is cut into parts of a fixed length, not by the worker. A page with webgl: true needs the card either way, and
// --no-gpu refuses it with exit code 3.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SLOTS, alive, freeGB, hold, releaseSlots, sleep, takeGpuSlot, takeSlots, watchMachine, workersByRam } from './budget.mjs';
import { check, probe } from './check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), RENDERER = path.join(HERE, 'renderer');
export const SPEC = JSON.parse(fs.readFileSync(path.join(HERE, 'video-spec.json'), 'utf8'));
const SUPPORT = 'html-to-mp4 is free. If it saves you time, you can support it: https://buymeacoffee.com/kieukhuongthinh or https://paypal.me/kieukhuongthinh';
const ENCODER = { mp3: 'libmp3lame', aac: 'aac' };
export const NEEDS_GPU = 3;     // the exit code of a page with webgl: true under --no-gpu
const PART_S = 4;        // seconds of video in a part
/** RAM of one worker, its ffmpeg included, for a frame of w x h: 0.9 GB measured at 1080 x 1920 and 2.4 at twice that, and
 *  room for heavier pages. An export on the graphics card took 1 to 2 GB; it asks for the same, so it starts wherever one
 *  worker would. */
export const workerGB = ({ w, h }) => 1.4 + 0.3 * Math.max(0, w * h / 1e6 - 2.1);
const GPU_TRIES = 3;     // starts of the graphics card's renderer without a new part drawn, before the CPU takes over

/** The output of a page: its size, the scale it is drawn at, and its frame rate. Throws when the spec has no such file. */
export function plan(video, kind, multiple = 1, spec = SPEC) {
  const { duration, width = 1080, height = 1920, fps = 30 } = video ?? {}, s = spec[kind];
  if (!(duration > 0)) throw new Error('window.video.duration is missing: the page says how long the video is, in seconds');
  if (multiple !== 1 && (kind !== 'final' || !Number.isInteger(multiple) || multiple < 1)) throw new Error('--scale is a whole number, for a final');
  const scale = s.short * multiple / Math.min(width, height), even = (n) => 2 * Math.round(n / 2 - 1e-6);
  const w = even(width * scale), h = even(height * scale);
  if (s.long && Math.abs(Math.max(w, h) - s.long * multiple) > 1) throw new Error(`the page is ${width}x${height}, which does not fit the ${kind}'s ${s.short}x${s.long}`);
  const rate = kind === 'final' ? fps : s.fps[0];
  if (!s.fps.includes(rate)) throw new Error(`fps ${rate} in window.video: a ${kind} runs at ${s.fps.join(' or ')}`);
  return { width, height, w, h, scale, fps: rate, duration };
}

/** Frames [from, to) cut into parts of a fixed length, counted from the video's start. */
export function parts(from, to, fps) {
  const step = PART_S * fps, out = [];
  for (let a = from; a < to;) {
    const b = Math.min(to, (Math.floor(a / step) + 1) * step);
    out.push({ from: a, to: b });
    a = b;
  }
  return out;
}

/** The number after the highest one in `folder`. One too long to count on from, such as a time stamp with milliseconds, is
 *  passed over: adding 1 to it gives the same number again. */
export function nextVersion(folder, stem) {
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [], start = `${stem}-v`.toLowerCase(); // Film and film are one file on Windows
  const found = names.filter((n) => n.toLowerCase().startsWith(start)).map((n) => parseInt(n.slice(stem.length + 2), 10)).filter((n) => n < 1e15);
  return Math.max(0, ...found) + 1;
}

export function encodeArgs({ preset, crf }, { w, h }) {
  return ['-vf', `scale=${w}:${h}:out_color_matrix=bt709:out_range=tv,format=yuv420p`, '-c:v', 'libx264', '-profile:v', 'high', '-preset', preset, '-crf', String(crf),
    '-threads', '2', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
}

/** The quantizer of the card's encoder, 0 to 51, lower is better: `gpu.qp` in the spec, or one that looks like its x264's crf. */
export const gpuQuality = ({ gpu, x264 }) => gpu?.qp ?? x264.crf + 3;

/** Draws `all` parts on the graphics card with `once(left, drawn)`, which starts its renderer on the parts left and calls
 *  drawn(index) for each one done. After a failure of the card it is started again on what is left; it throws what failed
 *  when that brings no new part GPU_TRIES times in a row, when the card cannot do it at all, or when the page is to blame. */
export async function drawAgain(all, once, note) {
  for (let left = all, tries = 0; left.length;) {
    const before = left.length;
    try { await once(left, (index) => { left = left.filter((x) => x.index !== index); }); }
    catch (e) {
      tries = left.length < before ? 1 : tries + 1;
      if (e.gpu !== true || tries >= GPU_TRIES) throw e;
      note(`the graphics card failed (${e.message}): starting it again`);
      continue;
    }
    if (left.length) throw Object.assign(new Error('its renderer ended early'), { gpu: 'unable' });
  }
}

/** Deletes the work folders of exports that are gone: one that failed on a busy machine may have left its own behind. */
export function sweep(tmp = os.tmpdir()) {
  let names = [];
  try { names = fs.readdirSync(tmp); } catch { /* a temporary folder that cannot be listed */ }
  for (const n of names) {
    const pid = /^html-to-mp4-(\d+)-/.exec(n)?.[1];
    if (!pid || alive(Number(pid))) continue;
    const f = path.join(tmp, n);
    try {
      // the temporary folder may be shared: only a real folder of this user's is an export's
      const st = fs.lstatSync(f);
      if (st.isDirectory() && (!process.getuid || st.uid === process.getuid())) fs.rmSync(f, { recursive: true, force: true });
    } catch { /* the next export tries again */ }
  }
}

/** The pinned Electron, installed once per machine from renderer/'s lockfile, outside the skill's folder. */
async function electron() {
  const home = path.join(os.homedir(), '.local/share/html-to-mp4'), lock = 'package-lock.json';
  const module = path.join(home, 'node_modules/electron');
  const read = (folder) => fs.readFileSync(path.join(folder, lock), 'utf8').replaceAll('\r\n', '\n'); // git may change the line ends
  const same = () => { try { return read(home) === read(RENDERER); } catch { return false; } };
  const binary = () => { try { return path.join(module, 'dist', fs.readFileSync(path.join(module, 'path.txt'), 'utf8').trim()); } catch { return null; } };
  const installed = () => same() && binary() && fs.existsSync(binary()), one = path.join(home, 'installing');
  if (installed()) return binary();
  // exports started together would install into each other's files
  fs.mkdirSync(home, { recursive: true });
  for (let waited = 0; !hold(one); waited++) {
    if (waited === 900) throw new Error(`another export has been installing Electron for 15 minutes; if none is, delete ${one}`);
    if (waited % 60 === 0) console.log(`waiting: another export is installing Electron (${one})`);
    await sleep(1000);
  }
  try { if (!installed()) install(home, module); } finally { releaseSlots([one]); }
  return binary();
}

function install(home, module) {
  console.log(`installing Electron into ${home} (about 160 MB, once per machine)`);
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(RENDERER, f), path.join(home, f));
  try {
    execFileSync('npm ci --ignore-scripts --no-audit --no-fund', { cwd: home, stdio: ['ignore', 'ignore', 'inherit'], shell: true });
    execFileSync(process.execPath, [path.join(module, 'install.js')], { cwd: home, stdio: 'inherit' });
  } catch (e) {
    fs.rmSync(path.join(home, 'package-lock.json'), { force: true });
    throw new Error(`Electron could not be installed: ${e.message}`);
  }
  console.log(SUPPORT);
}

/** Ends a process and what it started. */
export function kill(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
}

/** Starts one Electron on a job; `on` gets its messages. The promise settles when it ends, and fails when it failed, with
 *  gpu set on the error when the graphics card is to blame and not the page (see renderer/page.cjs). */
function start(bin, job, on, running, script = 'worker.cjs') {
  const child = spawn(bin, [path.join(RENDERER, script)], { env: { ...process.env, PAGE_JOB: JSON.stringify(job) }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  running.add(child);
  return new Promise((ok, no) => {
    child.on('message', (m) => {
      if (!m.error) { on(m, child); return; }
      kill(child); // it may hang, and hold the file the next one writes
      no(Object.assign(new Error(m.error), { gpu: m.gpu }));
    });
    child.on('error', no);
    child.on('exit', (code) => { running.delete(child); if (code === 0) ok(); else no(Object.assign(new Error(`the page's renderer stopped (exit ${code})`), { gpu: script !== 'worker.cjs' })); });
  });
}

/**
 * An HTML page as the source of a video's pictures. main() takes any source: it says the video's numbers and draws one
 * part into a file, and main() does the rest (the budget, the parts, the join, the sound, the check). `open` gets
 * { file, kind, query, work, note } and resolves to
 *     { video, workerGB, perSlot, draw({ from, to, index, out, encode, ...plan }), pause(on), stop() }
 * video is window.video's object; workerGB the RAM of drawing one part, its encoder included, a number or a function of
 * the plan, { w, h, … }; perSlot how many parts one
 * slot (four threads) may draw at a time while the RAM allows it, 1 when left out; stop() ends every process it started.
 * A source may also have drawOnGpu({ parts, qp, ...plan }), which draws every part into its file on the graphics card, and
 * gpuGB, the RAM that takes, given like workerGB. It fails with gpu: true on the error when the card is to blame; the CPU then draws them all.
 * A script that wraps openPage to draw in its own way has to leave out drawOnGpu, or the card is used without it.
 */
export async function openPage({ file, query, work, note }) {
  const url = pathToFileURL(file).href + (query ? `?${query}` : ''), bin = await electron(), running = new Set();
  let paused = false; // a renderer started while the RAM is short waits too
  let ended = false;  // after stop() a renderer that was ended is no failure, and none is started again
  const over = () => new Error('the export was stopped');
  const run = async (...job) => {
    if (ended) throw over();
    try { await start(bin, ...job); } catch (e) { throw ended ? over() : e; }
  };
  // the page says its own size and length, and the scale has to be set before it is opened to be drawn
  let video;
  await run({ url, width: 1080, height: 1920, scale: 1, probe: true, gpu: false, profile: path.join(work, 'probe') }, (m) => { if ('video' in m) video = m.video; }, running);
  const heard = (m) => {
    if (m.note) note(m.note);
    if (m.late) note(`loaded during the video, so a frame may lack it: ${m.late}: load it before window.ready`);
  };
  return {
    video, workerGB,
    draw: ({ width, height, scale, fps, from, to, index, out, encode }) => run(
      { url, width, height, scale, fps, gpu: !!video.webgl, encode, from, to, out, paused, profile: path.join(work, `profile-${index}`) }, heard, running),
    // the card's encoder is reached through Direct3D textures here, so elsewhere the CPU draws
    ...(process.platform === 'win32' && { gpuGB: workerGB, drawOnGpu: ({ width, height, scale, fps, w, h, parts: all, qp }) => {
      let starts = 0;
      return drawAgain(all, (left, drawn) => run({ url, width, height, scale, fps, w, h, qp, gpu: true, parts: left, paused, profile: path.join(work, `profile-gpu-${starts++}`) },
        (m) => { heard(m); if ('drawn' in m) drawn(m.drawn); }, running, 'gpu-worker.cjs'), note);
    } }),
    pause: (on) => { paused = on; for (const c of running) if (c.connected) c.send({ pause: on }); },
    stop: () => { ended = true; for (const c of running) kill(c); },
  };
}

// Ctrl+C ends every export this process runs, not only the first one started.
const live = new Set(), SIGNALS = ['SIGINT', 'SIGTERM'];
const interrupted = (signal) => { console.log(`stopped (${signal})`); for (const end of live) end(); process.exit(130); };
function track(cleanup) { if (!live.size) for (const s of SIGNALS) process.on(s, interrupted); live.add(cleanup); }
function untrack(cleanup) { live.delete(cleanup); if (!live.size) for (const s of SIGNALS) process.off(s, interrupted); }

/** Puts a finished file into `folder` under the version asked for, or the next free one: an export that ran meanwhile may
 *  have taken the number that was free at the start. */
function deliver(made, folder, stem, version) {
  for (let n = version ?? nextVersion(folder, stem); ; n++) {
    const out = path.join(folder, `${stem}-v${n}.mp4`);
    try { fs.copyFileSync(made, out, fs.constants.COPYFILE_EXCL); return out; }
    catch (e) {
      if (e.code !== 'EEXIST') { fs.rmSync(out, { force: true }); throw e; }
      if (version !== undefined) throw new Error(`${out} exists: give the new version a new number`);
    }
  }
}

/** The command. Resolves to its exit code, or throws; `args` is what follows the script on the command line. */
export async function main(args = process.argv.slice(2), open = openPage) {
  const { values: o, positionals } = parseArgs({ args, allowPositionals: true, options: {
    name: { type: 'string' }, audio: { type: 'string' }, final: { type: 'boolean' }, version: { type: 'string' }, spec: { type: 'string' }, 'no-gpu': { type: 'boolean' }, query: { type: 'string' }, scale: { type: 'string' },
    from: { type: 'string' }, to: { type: 'string' }, workers: { type: 'string' }, 'keep-parts': { type: 'boolean' } } });
  const [page, dir] = positionals, [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) throw new Error(`Node ${process.versions.node} is too old: 22.12 or later is needed`);
  if (!page || !dir) throw new Error('usage: node html-to-mp4.mjs <page.html> <folder> [--name <name>] [--audio <mix.wav>] [--final]');
  for (const tool of ['ffmpeg', 'ffprobe']) if (spawnSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true }).error) throw new Error(`${tool} is not on the PATH: install ffmpeg first (https://ffmpeg.org/download.html)`);
  if (process.platform === 'win32' && /[<>:"|?*]/.test(o.name ?? '')) throw new Error(`--name ${o.name}: Windows allows none of < > : " | ? * in a file's name`);
  if (o.workers !== undefined && !(Number.isInteger(Number(o.workers)) && Number(o.workers) > 0)) throw new Error(`--workers ${o.workers}: a whole number from 1 up`);
  if (!fs.existsSync(page)) throw new Error(`no page ${page}`);
  if (o.audio && !fs.existsSync(o.audio)) throw new Error(`no audio file ${o.audio}`);
  const spec = o.spec ? JSON.parse(fs.readFileSync(o.spec, 'utf8')) : SPEC;
  const kind = o.final ? 'final' : 'draft', folder = path.resolve(dir), stem = `${o.name || path.parse(page).name}-${kind}`, t0 = Date.now();
  const asked = path.join(folder, `${stem}-v${o.version}.mp4`);
  if (o.version !== undefined && fs.existsSync(asked)) throw new Error(`${asked} exists: give the new version a new number`);
  fs.mkdirSync(folder, { recursive: true });
  sweep();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `html-to-mp4-${o['keep-parts'] ? 'parts' : process.pid}-`));
  let unwatch = () => {}, slots = [], source, want, out;
  const cleanup = () => {
    unwatch();
    source?.stop();
    releaseSlots(slots);
    if (o['keep-parts']) { console.log(`parts kept in ${work}`); return; }
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.log(`left behind: ${work}`); }
  };
  track(cleanup);
  try {
    const notes = new Set(), note = (text) => { if (!notes.has(text)) { notes.add(text); console.log(text); } };
    source = await open({ file: path.resolve(page), kind, query: o.query, work, note });
    const { video, perSlot = 1 } = source;
    const p = plan(video, kind, Number(o.scale ?? 1), spec), ram = (gb) => typeof gb === 'function' ? gb(p) : gb;
    if (video.webgl && o['no-gpu']) throw Object.assign(new Error('the page draws with WebGL (webgl: true), and --no-gpu was given'), { code: NEEDS_GPU });
    const last = Math.round(p.duration * p.fps), at = (s, d) => s === undefined ? d : Math.min(last, Math.max(0, Math.round(Number(s) * p.fps)));
    const from = at(o.from, 0), to = at(o.to, last);
    if (!(to > from)) throw new Error('nothing to export between --from and --to');
    const todo = parts(from, to, p.fps).map((x, index) => ({ ...x, index, out: path.join(work, `part-${index}.mp4`) })), files = todo.map((x) => x.out);

    const list = path.join(work, 'parts.txt'), silent = path.join(work, 'silent.mp4'), sounded = path.join(work, 'sounded.mp4');
    const join = () => {
      fs.writeFileSync(list, files.map((f) => `file '${path.basename(f)}'\n`).join(''));
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', silent]);
      const got = Math.round((probe(silent)?.seconds ?? 0) * p.fps);
      if (got !== to - from) throw new Error(`the parts join to ${got} frames, not ${to - from}`);
    };

    let stop, how;
    const stopped = new Promise((_, no) => { stop = (why) => no(new Error(`render stopped: ${why}`)); });
    stopped.catch(() => { /* heard by whichever race below is on */ });
    if (source.drawOnGpu && !o['no-gpu']) {
      // a page with webgl: true is drawn on the card by those processes too, and its frames are copied back
      const instead = video.webgl ? 'drawing in separate processes and encoding on the CPU' : 'drawing on the CPU';
      slots = takeGpuSlot(ram(source.gpuGB));
      if (!slots.length) console.log(`the graphics card has no slot free, or the RAM is short: ${instead}`);
      else {
        unwatch = watchMachine(work, { stop, pause: source.pause });
        try {
          await Promise.race([source.drawOnGpu({ ...p, parts: todo, qp: gpuQuality(spec[kind]) }), stopped]);
          try { join(); } catch (e) { throw Object.assign(e, { gpu: 'unable' }); }
          how = 'on the graphics card';
        } catch (e) {
          if (!e.gpu) throw e;
          console.log(`the graphics card failed (${e.message}): starting the whole video again, ${instead}`);
        }
        unwatch(); releaseSlots(slots);
        source.pause(false); // the next watch starts from a machine that has the RAM: takeSlots waits for it
      }
    }
    if (!how) {
      const each = ram(source.workerGB);
      slots = await takeSlots(Math.min(Number(o.workers ?? SLOTS), todo.length), each);
      const n = Math.min(Math.max(slots.length, Math.min(slots.length * perSlot, workersByRam(freeGB(), each))), todo.length);
      unwatch = watchMachine(work, { stop, pause: source.pause });
      const encode = encodeArgs(spec[kind].x264, p);
      const workers = Array.from({ length: n }, async () => { for (let x; (x = todo.shift());) await source.draw({ ...p, ...x, encode }); });
      await Promise.race([Promise.all(workers), stopped]);
      how = `${n} worker${n > 1 ? 's' : ''}`;
      join();
    }

    const seconds = (to - from) / p.fps, sound = o.audio ? spec[kind].audio : null;
    if (sound) execFileSync('ffmpeg', ['-v', 'error', '-n', '-i', silent, '-ss', (from / p.fps).toFixed(6), '-i', path.resolve(o.audio), '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
      '-c:a', ENCODER[sound], '-b:a', '192k', '-ar', '48000', '-t', seconds.toFixed(6), '-movflags', '+faststart', sounded], { stdio: ['ignore', 'ignore', 'inherit'] });
    out = deliver(sound ? sounded : silent, folder, stem, o.version);
    want = { w: p.w, h: p.h, fps: p.fps, seconds, audio: sound };
    console.log(`${to - from} frames, ${how}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  } finally { untrack(cleanup); cleanup(); }
  const whole = o.from === undefined && o.to === undefined; // a stretch is not as loud as the video it is cut from
  return check(out, want, whole ? spec[kind] : {}) ? 0 : 1;
}

/** Whether this file is what node was started on. A skill is often installed as a link to one shared copy, and node names
 *  the script by the link in argv and by the real file in import.meta.url. */
function started() {
  const real = (f) => { try { return fs.realpathSync.native(f); } catch { return path.resolve(f); } };
  return !!process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}
if (started()) {
  main().then((code) => process.exit(code), (e) => { console.error(`html-to-mp4: ${e.message}`); process.exit(e.code === NEEDS_GPU ? NEEDS_GPU : 1); });
}

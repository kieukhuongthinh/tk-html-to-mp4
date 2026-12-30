// The machine's budget for exports: all of them together use at most about three quarters of its CPU threads and always
// leave a fifth of its RAM free (6 GB at most), so your own apps never freeze. Running out of RAM freezes a machine; a
// full CPU only slows it.
//
// The threads are shared through slots, one file per slot in ~/.render-slots holding its export's pid, so exports
// started from different terminals or agent sessions wait for each other. The graphics card has slots of its own, for the
// few exports that may draw on it at a time; nobody waits for those, since the CPU can always do the work.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GB = 2 ** 30, WORKER_THREADS = 4;

/** What a machine of `threads` logical CPUs and `totalGB` of RAM may spend. */
export function budgetOf(threads, totalGB) {
  const floorGB = Math.min(6, totalGB * 0.2);
  return { slots: Math.max(1, Math.floor(threads * 0.75 / WORKER_THREADS)), floorGB, pauseGB: floorGB * 2 / 3, abortGB: floorGB * 5 / 12, diskGB: 5 };
}
export const BUDGET = budgetOf(os.cpus().length, os.totalmem() / GB);
export const SLOTS = BUDGET.slots;
export const GPU_SLOTS = 2; // two whole videos at once were drawn on one laptop's integrated card without slowing much
const SLOT_DIR = process.env.RENDER_SLOTS_DIR || path.join(os.homedir(), '.render-slots');

/** The RAM macOS can hand out, from the text of `vm_stat`: os.freemem() leaves out what it would free on demand. */
export function vmStatBytes(text) {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
  const pages = (name) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
  return size * (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable'));
}
export function freeGB() {
  if (process.platform === 'darwin') { try { return vmStatBytes(execFileSync('vm_stat', { encoding: 'utf8' })) / GB; } catch { /* the plain number below */ } }
  return os.freemem() / GB;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const held = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/** How many workers of `workerGB` each the free RAM allows above the floor. */
export const workersByRam = (free, workerGB, floorGB = BUDGET.floorGB) => Math.max(0, Math.floor((free - floorGB) / workerGB));

/** Whether whoever wrote `owner` into the file `f` is gone. One from before the machine's last start is, though its pid
 *  may be another program's by now. One that holds no pid was left by a full disk or a crash between making the file and
 *  writing it, unless it is only just being written. */
function abandoned(f, owner) {
  if (/^[1-9]\d*$/.test(owner) && !alive(Number(owner))) return true;
  let age;
  try { age = (Date.now() - fs.statSync(f).mtimeMs) / 1000; } catch { return false; }
  return age > (/^[1-9]\d*$/.test(owner) ? os.uptime() + 60 : 5);
}

/** Takes the file `f` for this process, also from one that is gone. False when another export holds it, in this process or
 *  not; throws when it cannot be written at all, since waiting would never end. */
export function hold(f) {
  const owner = held(f);
  if (owner !== null && abandoned(f, owner) && held(f) === owner) fs.rmSync(f, { force: true });
  for (let tries = 1; ; tries++) {
    try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); return true; }
    catch (e) {
      if (e.code === 'EEXIST') return false;
      // Windows refuses for a moment while another process deletes the file
      if (tries === 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Takes up to `want` slots. One that the system refuses costs only that slot; throws when it refuses all of them. */
function grab(want, kind = 'slot', slots = SLOTS) {
  fs.mkdirSync(SLOT_DIR, { recursive: true });
  const taken = [];
  let refused = 0, wrong;
  for (let i = 0; i < slots && taken.length < want; i++) {
    const f = path.join(SLOT_DIR, `${kind}-${i}`);
    try { if (hold(f)) taken.push(f); } catch (e) { refused++; wrong = e; }
  }
  if (refused === slots) throw wrong;
  return taken;
}

/** Takes up to `want` slots, waiting until the RAM and the other exports leave at least one. Returns them, for
 *  releaseSlots. Throws when this machine could never give a worker its RAM. */
export async function takeSlots(want, workerGB, log = console.log) {
  if (!(workerGB >= 0)) throw new Error(`workerGB is ${workerGB}: a source gives the GB of one part, or a function of the plan that does`);
  if (workerGB + BUDGET.floorGB > os.totalmem() / GB) throw new Error(`a video of this size needs ${workerGB.toFixed(1)} GB of RAM beside the ${BUDGET.floorGB.toFixed(1)} GB kept free, more than this machine has`);
  for (let waited = 0; ; waited += 5) {
    const byRam = workersByRam(freeGB(), workerGB), taken = byRam > 0 ? grab(Math.min(want, byRam)) : [];
    if (taken.length) return taken;
    if (waited % 60 === 0) log(`waiting: ${freeGB().toFixed(1)} GB of RAM free (a worker needs ${(BUDGET.floorGB + workerGB).toFixed(1)} GB), or all ${SLOTS} render slots are taken`);
    await sleep(5000);
  }
}

/** Takes a slot of the graphics card when one is free and the RAM allows an export of `workerGB`. Returns it in a list, for
 *  releaseSlots; the list is empty when there is none, since the CPU can draw the video too. Never waits. */
export function takeGpuSlot(workerGB) {
  try { return workersByRam(freeGB(), workerGB) > 0 ? grab(1, 'gpu', GPU_SLOTS) : []; } catch { return []; }
}

/** Gives back the slots in `taken`, and empties it. */
export function releaseSlots(taken) {
  for (const f of taken.splice(0)) if (held(f) === String(process.pid)) fs.rmSync(f, { force: true });
}

/**
 * Watches the RAM and the disk of `folder` every 2 s: calls pause(true) when the RAM runs short and pause(false) when it
 * is back above the floor, and stop(reason) when it stays very short for 10 s or the disk is nearly full.
 * Returns the function that ends the watch.
 */
export function watchMachine(folder, { pause, stop, log = console.log, ram = freeGB }) {
  let paused = false, lowSince = null;
  const timer = setInterval(() => {
    const free = ram();
    if (free < BUDGET.abortGB) {
      lowSince ??= Date.now();
      if (Date.now() - lowSince > 10_000) stop(`only ${free.toFixed(1)} GB of RAM free for 10 s`);
    } else lowSince = null;
    if (!paused && free < BUDGET.pauseGB) { paused = true; log(`paused: ${free.toFixed(1)} GB of RAM free, waiting for ${BUDGET.floorGB.toFixed(1)} GB`); pause(true); }
    else if (paused && free >= BUDGET.floorGB) { paused = false; log(`resumed: ${free.toFixed(1)} GB of RAM free`); pause(false); }
    try {
      const st = fs.statfsSync(folder);
      if (st.bavail * st.bsize / GB < BUDGET.diskGB) stop(`under ${BUDGET.diskGB} GB free on the drive of ${folder}`);
    } catch { /* the folder is being removed */ }
  }, 2000);
  return () => clearInterval(timer);
}

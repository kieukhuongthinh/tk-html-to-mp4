// html-to-mp4.mjs: its parts on their own, the command with pictures made by ffmpeg in place of a page, and the whole of
// it on tests/pages/clock.html, whose every frame says its own number.
//   node --test skills/tk-html-to-mp4/scripts/tests/html-to-mp4.test.mjs
// Needs ffmpeg; the first run on a machine installs Electron. The tests "on the graphics card" need Windows and a card with
// an H.264 encoder and skip themselves without one, but fail when the card is there and does not work;
// --test-skip-pattern "^on the graphics card" leaves them out.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const HERE = import.meta.dirname, EXPORT = path.join(HERE, '../html-to-mp4.mjs'), PAGE = path.join(HERE, 'pages/clock.html');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-test-')), tmp = path.join(dir, 'tmp'), slots = path.join(dir, 'slots');
// a temporary folder and render slots of the tests' own: other exports on the machine neither block nor fail them
for (const d of [tmp, slots]) fs.mkdirSync(d);
Object.assign(process.env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp, RENDER_SLOTS_DIR: slots });
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const { BUDGET, SLOTS, budgetOf, hold, releaseSlots, takeGpuSlot, takeSlots, vmStatBytes, watchMachine, workersByRam } = await import('../budget.mjs');
const { probe, problems } = await import('../check.mjs');
const { SPEC, drawAgain, encodeArgs, gpuQuality, main, nextVersion, openPage, parts, plan, sweep, workerGB } = await import('../html-to-mp4.mjs');

const command = (...args) => {
  const r = spawnSync(process.execPath, [EXPORT, PAGE, dir, ...args], { encoding: 'utf8', timeout: 180_000 });
  return { code: r.status, text: r.stdout + r.stderr };
};
const run = (...args) => command(...args, '--no-gpu');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 2 ** 28 });
const md5 = (name) => createHash('md5').update(fs.readFileSync(path.join(dir, name))).digest('hex');
const raw = (name, vf, fmt) => ffmpeg('-i', path.join(dir, name), '-vf', vf, '-f', 'rawvideo', '-pix_fmt', fmt, '-');
const gone = spawnSync(process.execPath, ['-e', '']).pid; // of a process that has ended

/** The number each frame of a video says, read from its 12 blocks, and the colour of its picture. */
function read(name, scale) {
  const px = (n) => Math.round(n * scale);
  const bits = raw(name, `crop=${px(384)}:${px(16)}:${px(24)}:${px(108)},scale=12:1:flags=area`, 'gray');
  const pic = raw(name, `crop=${px(80)}:${px(80)}:${px(140)}:${px(520)},scale=1:1:flags=area`, 'rgb24');
  return Array.from({ length: bits.length / 12 }, (_, n) => ({
    frame: [...bits.subarray(n * 12, n * 12 + 12)].reduce((sum, v, i) => sum + (v < 128 ? 1 << i : 0), 0),
    picture: pic[n * 3 + 2] > pic[n * 3 + 1] ? 1 : 0,
  }));
}
const numbers = (name, scale = 2.5) => read(name, scale).map((s) => s.frame);
const count = (n, f = (i) => i) => Array.from({ length: n }, (_, i) => f(i));

/** The first frame's background, ball and picture have the colours the page gives them, by the file's bt709 tags. */
function rightColours(name, scale) {
  const px = (n) => 2 * Math.round(n * scale / 2);
  for (const [what, x, y, want] of [['background', 380, 700, [255, 243, 214]], ['ball', 48, 324, [225, 29, 72]], ['picture', 160, 540, [0, 255, 0]]]) {
    const got = [...raw(name, `select=eq(n\\,0),crop=${px(32)}:${px(32)}:${px(x)}:${px(y)},scale=1:1:flags=area:in_color_matrix=bt709:in_range=tv`, 'rgb24')];
    got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 8, `${what}: ${got}, not ${want}`));
  }
}

/** Pictures from ffmpeg in place of a page. `seconds` long; draws each part with `args`, and on the card with `drawOnGpu`. */
function source({ seconds = 9, video = {}, args = (x) => x, drawOnGpu } = {}) {
  const drawn = [], asked = [];
  const make = (by) => (x) => {
    const { w, h, fps, from, to, index, out, encode = ['-c:v', 'libx264', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'] } = args(x);
    drawn.push(`${by} ${index}`);
    ffmpeg('-y', '-f', 'lavfi', '-i', `testsrc=s=${w}x${h}:r=${fps}`, '-frames:v', String(to - from), ...encode, out);
  };
  const open = async (what) => {
    asked.push(what);
    return { video: { duration: seconds, width: 1080, height: 1920, ...video }, workerGB: 0.1, gpuGB: 0.1, perSlot: 2, draw: async (x) => make('cpu')(x),
      ...(drawOnGpu && { drawOnGpu: (x) => drawOnGpu(x, make('card')) }), pause(on) { asked.push(`pause ${on}`); }, stop() { asked.push('stopped'); } };
  };
  return { drawn, asked, open };
}
const from = (s, name, ...args) => main([PAGE, dir, '--name', name, ...args], s.open);
const made = (name) => fs.readdirSync(dir).filter((n) => n.startsWith(name));

// --- the parts on their own ----------------------------------------------------------------------------------------

test('a page is drawn at the size its spec asks for', () => {
  assert.equal(plan({ duration: 1, width: 432, height: 768 }, 'final').scale, 2.5);
  assert.deepEqual(plan({ duration: 1, width: 1920, height: 1080 }, 'final', 2), { width: 1920, height: 1080, w: 3840, h: 2160, scale: 2, fps: 30, duration: 1 });
  assert.equal(plan({ duration: 1, fps: 24 }, 'draft').fps, 15);
  const square = plan({ duration: 1, width: 540, height: 540 }, 'final');
  assert.deepEqual([square.w, square.h, square.scale], [1080, 1080, 2]);
  const draft = plan({ duration: 1 }, 'draft');
  assert.deepEqual([draft.w, draft.h], [480, 854]);
  assert.throws(() => plan({ duration: 1, fps: 12 }, 'final'), /fps 12/);
  const strict = { ...SPEC, final: { ...SPEC.final, long: 1920 } };
  assert.throws(() => plan({ duration: 1, width: 1000, height: 1000 }, 'final', 1, strict), /does not fit/);
  assert.equal(plan({ duration: 1 }, 'final', 2, strict).h, 3840);
  assert.throws(() => plan(null, 'final'), /duration is missing/);
});

test('the cuts between parts do not move with the stretch exported', () => {
  assert.deepEqual(parts(0, 250, 30), [{ from: 0, to: 120 }, { from: 120, to: 240 }, { from: 240, to: 250 }]);
  assert.deepEqual(parts(100, 130, 30), [{ from: 100, to: 120 }, { from: 120, to: 130 }]);
});

test('a file that is not what was asked for is named so', () => {
  const info = { width: 1080, height: 1920, fps: 30, colour: ['bt709', 'bt709', 'bt709'], audio: null, seconds: 6, audioSeconds: null };
  assert.deepEqual(problems(info, { w: 1080, h: 1920, fps: 30, seconds: 6, audio: null }), []);
  assert.equal(problems(info, { w: 1920, h: 1080, fps: 24, seconds: 8, audio: 'aac' }).length, 4);
});

test('versions count on from the highest one there', () => {
  const d = path.join(dir, 'versions'); fs.mkdirSync(d);
  for (const n of ['a-draft-v2.mp4', 'a-draft-v10.wav', 'ab-draft-v40.mp4', 'a-draft-vx.mp4']) fs.writeFileSync(path.join(d, n), '');
  assert.equal(nextVersion(d, 'a-draft'), 11);
  assert.equal(nextVersion(d, 'A-draft'), 11);
  fs.writeFileSync(path.join(d, 'a-draft-v20261230174512345.mp4'), '');
  assert.equal(nextVersion(d, 'a-draft'), 11, 'a number too long to add 1 to is not counted on from');
  assert.equal(nextVersion(path.join(d, 'none'), 'a-draft'), 1);
});

test('the RAM floor is kept free', () => {
  assert.equal(workersByRam(10, 1.4, 6), 2);
  assert.equal(workersByRam(6.5, 1.4, 6), 0);
  assert.deepEqual(budgetOf(16, 32), { slots: 3, floorGB: 6, pauseGB: 4, abortGB: 2.5, diskGB: 5 });
  assert.equal(budgetOf(4, 8).slots, 1);
  assert.equal(workerGB(plan({ duration: 1 }, 'final')), 1.4);
  assert.ok(workerGB(plan({ duration: 1 }, 'final', 2)) > 3, 'a 4K frame takes more');
  assert.equal(vmStatBytes('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      100.\nPages inactive:    50.\nPages speculative:   10.\nPages purgeable:   5.\n'), 165 * 16384);
});

test('an export pauses when RAM runs short, goes on when it is back, and stops when it stays very short', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const said = [];
  let free = BUDGET.floorGB + 1;
  const unwatch = watchMachine(path.join(dir, 'no-such-folder'), { pause: (on) => said.push(on ? 'pause' : 'go on'), stop: (why) => said.push(why), log() {}, ram: () => free });
  const after = (seconds, gb) => { free = gb; for (let s = 0; s < seconds; s += 2) t.mock.timers.tick(2000); return said.splice(0); };
  assert.deepEqual(after(4, BUDGET.floorGB + 1), []);
  assert.deepEqual(after(4, BUDGET.pauseGB - 0.1), ['pause']);
  assert.deepEqual(after(4, BUDGET.floorGB - 0.1), [], 'it waits for the whole floor');
  assert.deepEqual(after(4, BUDGET.floorGB), ['go on']);
  assert.deepEqual(after(8, BUDGET.abortGB - 0.1), ['pause']);
  assert.match(after(6, BUDGET.abortGB - 0.1)[0], /GB of RAM free for 10 s/);
  unwatch();
  assert.deepEqual(after(20, 0), []);
});

test('a slot is free again once its export is gone', () => {
  const slot = (n) => path.join(slots, `gpu-${n}`);
  fs.writeFileSync(slot(0), String(process.pid)); fs.writeFileSync(slot(1), String(process.pid));
  assert.deepEqual(takeGpuSlot(0), [], 'both are held by an export that runs');
  fs.writeFileSync(slot(1), '');
  assert.deepEqual(takeGpuSlot(0), [], 'an empty one may be on its way to being written');
  const old = () => { fs.writeFileSync(slot(1), ''); fs.utimesSync(slot(1), 1, 1); };
  for (const left of [() => fs.writeFileSync(slot(1), String(gone)), old]) {
    left();
    const taken = takeGpuSlot(0);
    assert.deepEqual(taken, [slot(1)]);
    assert.equal(fs.readFileSync(slot(1), 'utf8'), String(process.pid));
    releaseSlots(taken);
    assert.deepEqual(fs.readdirSync(slots), ['gpu-0'], 'only its own slot is given back');
  }
  fs.utimesSync(slot(0), 1, 1);
  const before = takeGpuSlot(0);
  assert.deepEqual(before, [slot(0)], 'one from before the machine started is nobody\'s, whatever runs under its pid now');
  releaseSlots(before);
  assert.throws(() => hold(path.join(dir, 'no-such-folder/slot')), /ENOENT/, 'a file that cannot be written is not waited for');
});

test('a slot that the system refuses costs that slot, not the export', async (t) => {
  const write = fs.writeFileSync, slot = (name) => path.join(slots, name);
  let stuck = [slot('gpu-0'), slot('slot-0')];
  t.mock.method(fs, 'writeFileSync', (f, ...rest) => { if (stuck.includes(f)) throw Object.assign(new Error(`EPERM: ${f}`), { code: 'EPERM' }); return write(f, ...rest); });
  const card = takeGpuSlot(0);
  assert.deepEqual(card, [slot('gpu-1')]);
  releaseSlots(card);
  if (SLOTS > 1) {
    const taken = await takeSlots(SLOTS, 0);
    assert.deepEqual(taken, count(SLOTS - 1, (n) => slot(`slot-${n + 1}`)));
    releaseSlots(taken);
  }
  stuck = [slot('gpu-0'), slot('gpu-1'), ...count(SLOTS, (n) => slot(`slot-${n}`))];
  assert.deepEqual(takeGpuSlot(0), [], 'the CPU is left');
  await assert.rejects(takeSlots(1, 0), /EPERM/, 'nothing to wait for');
  assert.deepEqual(fs.readdirSync(slots), []);
});

test('a card that fails is started again on the parts left, and given up after three starts in vain', async () => {
  const all = [0, 1, 2].map((index) => ({ index })), failing = (gpu) => Object.assign(new Error('it stopped'), { gpu });
  const draw = async (...starts) => {
    const got = [], notes = [];
    const once = async (left, drawn) => { got.push(left.map((x) => x.index).join('')); const [done, gpu] = starts.shift(); done.forEach(drawn); if (gpu !== undefined) throw failing(gpu); };
    return { got, notes, failed: await drawAgain(all, once, (n) => notes.push(n)).then(() => false, (e) => e.message) };
  };
  assert.deepEqual(await draw([[0, 1, 2]]), { got: ['012'], notes: [], failed: false });
  const twice = await draw([[], true], [[0], true], [[], true], [[1, 2]]);
  assert.deepEqual([twice.got, twice.notes.length, twice.failed], [['012', '012', '12', '12'], 3, false]);
  assert.deepEqual((await draw([[], true], [[], true], [[], true])).got.length, 3);
  assert.equal((await draw([[], true], [[], true], [[], true])).failed, 'it stopped');
  for (const never of ['unable', false]) assert.deepEqual((await draw([[0], never])).got, ['012'], `gpu: ${never}`);
  assert.equal((await draw([[0]])).failed, 'its renderer ended early');
});

test('the work folder of an export that is gone is deleted, and no other', () => {
  const names = [`html-to-mp4-${gone}-a`, `html-to-mp4-${process.pid}-b`, 'html-to-mp4-parts-c', 'something-else'];
  for (const n of names) fs.mkdirSync(path.join(tmp, n, 'inside'), { recursive: true });
  const link = path.join(tmp, `html-to-mp4-${gone}-link`), target = path.join(tmp, 'something-else');
  fs.symlinkSync(target, link, 'junction');
  sweep(tmp);
  assert.deepEqual(names.filter((n) => fs.existsSync(path.join(tmp, n))), names.slice(1));
  assert.ok(fs.existsSync(path.join(target, 'inside')) && fs.lstatSync(link).isSymbolicLink(), 'a link is not a work folder');
  fs.rmSync(link);
  for (const n of names) fs.rmSync(path.join(tmp, n), { recursive: true, force: true });
});

// --- the command, with pictures from ffmpeg ------------------------------------------------------------------------

test('another source of pictures goes through the same command', async () => {
  const file = path.join(dir, 'pictures.txt'), out = path.join(dir, 'unnamed'), s = source();
  fs.writeFileSync(file, 'read by the source, not by the command');
  assert.equal(await main([file, out], s.open), 0);
  assert.deepEqual([s.asked[0].file, s.asked[0].kind, s.asked.at(-1)], [file, 'draft', 'stopped']);
  assert.deepEqual(s.drawn.sort(), ['cpu 0', 'cpu 1', 'cpu 2']);
  assert.deepEqual(fs.readdirSync(out), ['pictures-draft-v1.mp4'], 'without --name the video takes the name of its source');
});

test('--spec and --scale set the size of the file', async () => {
  const spec = path.join(dir, 'small.json'), s = source({ seconds: 0.2 });
  fs.writeFileSync(spec, JSON.stringify({ final: { ...SPEC.final, short: 180 } }));
  assert.equal(await from(s, 'scaled', '--final', '--spec', spec, '--scale', '2'), 0);
  const { width, height } = probe(path.join(dir, 'scaled-final-v1.mp4'));
  assert.deepEqual([width, height], [360, 640]);
});

test('the sound of a stretch is the sound of those seconds', async () => {
  const wav = path.join(dir, 'late.wav');
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-af', 'volume=enable=lt(t\\,3):volume=0', wav);
  assert.equal(await from(source({ seconds: 6 }), 'stretch', '--audio', wav, '--from', '3', '--to', '5'), 0);
  const pcm = ffmpeg('-i', path.join(dir, 'stretch-draft-v1.mp4'), '-ss', '0.2', '-t', '0.5', '-f', 's16le', '-ac', '1', '-');
  assert.ok(Math.max(...new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1)) > 1000, 'the first seconds asked for are silent');
});

test('a file there already is never written over', async () => {
  fs.writeFileSync(path.join(dir, 'kept-draft-v1.mp4'), 'mine');
  await assert.rejects(from(source({ seconds: 1 }), 'kept', '--version', '1'), /exists: give the new version a new number/);
  assert.equal(fs.readFileSync(path.join(dir, 'kept-draft-v1.mp4'), 'utf8'), 'mine');
});

test('two exports in one process share the slots, and neither writes over the other', async () => {
  let now = 0, most = 0;
  const open = () => {
    const s = source({ seconds: 4 * SLOTS });
    return async (what) => { const own = await s.open(what); return { ...own, perSlot: 1, draw: async (x) => { most = Math.max(most, ++now); await wait(300); await own.draw(x); now--; } }; };
  };
  assert.deepEqual(await Promise.all([1, 2].map(() => main([PAGE, dir, '--name', 'twins'], open()))), [0, 0]);
  assert.deepEqual(made('twins').sort(), ['twins-draft-v1.mp4', 'twins-draft-v2.mp4']);
  assert.equal(most, SLOTS);
  assert.equal(process.listenerCount('SIGINT'), 0);
});

test('an export finds a free number for a name it cannot see in its folder', async () => {
  fs.mkdirSync(path.join(dir, 'sub'));
  for (const n of [1, 2]) assert.equal(await from(source({ seconds: 1 }), 'sub/one'), 0, `export ${n}`);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), ['one-draft-v1.mp4', 'one-draft-v2.mp4']);
  if (process.platform === 'win32') await assert.rejects(from(source({ seconds: 1 }), 'Talk 1: intro'), /Windows allows none of/);
});

test('a video that this machine could never draw is refused, not waited for', async () => {
  const s = source({ seconds: 1 });
  await assert.rejects(main([PAGE, dir, '--name', 'huge'], async (x) => ({ ...await s.open(x), workerGB: ({ w }) => w * 1000 })), /more than this machine has/);
});

test('--workers that is no number of processes is refused, not waited for', async () => {
  for (const n of ['0', 'abc', '1.5', '']) await assert.rejects(from(source({ seconds: 1 }), 'nobody', `--workers=${n}`), /a whole number from 1 up/, n);
});

test('a wrong file does not end in success', async () => {
  const untagged = source({ seconds: 1, args: (x) => ({ ...x, encode: ['-c:v', 'libx264'] }) });
  assert.equal(await from(untagged, 'untagged'), 1);
  const short = source({ seconds: 1, args: (x) => ({ ...x, to: x.to - 2 }) });
  await assert.rejects(from(short, 'short'), /the parts join to 13 frames, not 15/);
  assert.deepEqual(made('short-'), []);
});

test('a spec that sets a loudness has it checked', async () => {
  const wav = path.join(dir, 'tone.wav'), spec = (lufs) => { const f = path.join(dir, `loud${lufs}.json`); fs.writeFileSync(f, JSON.stringify({ draft: { ...SPEC.draft, lufs, lufsTolerance: 2 } })); return f; };
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=1000:duration=3', wav); // about -21 LUFS
  assert.equal(await from(source({ seconds: 3 }), 'loud', '--audio', wav, '--spec', spec(-21)), 0);
  assert.equal(await from(source({ seconds: 3 }), 'loud', '--audio', wav, '--spec', spec(-14)), 1);
});

test('the graphics card draws every part at a quality of its own, unless --no-gpu is given', async () => {
  assert.equal(gpuQuality({ x264: { crf: 17 }, gpu: { qp: 25 } }), 25);
  const s = source({ drawOnGpu: async ({ parts: all, qp, ...p }, make) => { assert.equal(qp, SPEC.draft.x264.crf + 3); for (const x of all) make({ ...p, ...x }); } });
  assert.equal(await from(s, 'card'), 0);
  assert.deepEqual(s.drawn, ['card 0', 'card 1', 'card 2']);
  const cpu = source({ seconds: 1, drawOnGpu: () => assert.fail('--no-gpu was given') });
  assert.equal(await from(cpu, 'card', '--no-gpu'), 0);
  assert.deepEqual(cpu.drawn, ['cpu 0']);
});

test('a card that fails halfway leaves the whole video to the CPU, and a page that fails stops', async () => {
  const s = source({ drawOnGpu: async ({ parts: all, ...p }, make) => { make({ ...p, ...all[0] }); throw Object.assign(new Error('the card is gone'), { gpu: true }); } });
  assert.equal(await from(s, 'fallback'), 0);
  assert.deepEqual([s.drawn[0], s.drawn.slice(1).sort()], ['card 0', ['cpu 0', 'cpu 1', 'cpu 2']]);
  assert.equal(s.asked[1], 'pause false', 'a pause on the card must not hold the CPU');
  const lost = source({ drawOnGpu: async ({ parts: all, ...p }, make) => { for (const x of all) make({ ...p, ...x, to: x.to - 1 }); } });
  assert.equal(await from(lost, 'fallback'), 0);
  assert.equal(lost.drawn.filter((d) => d.startsWith('cpu')).length, 3, 'frames the card lost are drawn by the CPU');
  const wrong = source({ drawOnGpu: async () => { throw new Error('at 1.000 s: the page broke here'); } });
  await assert.rejects(from(wrong, 'wrong-page'), /the page broke here/);
  assert.deepEqual(wrong.drawn, []);
});

test('an export does not wait for the graphics card', async () => {
  for (const n of [0, 1]) fs.writeFileSync(path.join(slots, `gpu-${n}`), String(process.pid));
  const s = source({ seconds: 1, drawOnGpu: () => assert.fail('no slot was free') });
  assert.equal(await from(s, 'no-slot'), 0);
  assert.deepEqual(s.drawn, ['cpu 0']);
  assert.deepEqual(fs.readdirSync(slots), ['gpu-0', 'gpu-1']);
  for (const n of [0, 1]) fs.rmSync(path.join(slots, `gpu-${n}`));
});

// --- the whole of it, on a page ------------------------------------------------------------------------------------

test('every frame of a final shows its own moment, with its own picture, in the page\'s colours', () => {
  const r = run('--name', 'film', '--final', '--query', 'duration=9');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(read('film-final-v1.mp4', 2.5), count(270, (n) => ({ frame: n, picture: Math.floor(n / 15) % 2 })));
  rightColours('film-final-v1.mp4', 2.5);
});

test('the file is the same whatever the number of workers', () => {
  const r = run('--name', 'film', '--final', '--query', 'duration=9', '--workers', '1');
  assert.equal(r.code, 0, r.text);
  assert.equal(md5('film-final-v2.mp4'), md5('film-final-v1.mp4'));
});

test('a draft runs at the draft\'s rate, and its sound is mp3', () => {
  const wav = path.join(dir, 'mix.wav');
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', wav);
  const r = run('--name', 'film', '--audio', wav, '--from', '1', '--to', '6');
  assert.equal(r.code, 0, r.text);
  const info = probe(path.join(dir, 'film-draft-v1.mp4'));
  assert.deepEqual([info.width, info.height, info.fps, info.audio], [480, 854, 15, 'mp3']);
  assert.deepEqual(numbers('film-draft-v1.mp4', 480 / 432), count(75, (n) => 30 + 2 * n));
});

test('a page may take its time: window.ready and the promise of seek(t) are waited for', () => {
  const r = run('--name', 'slow', '--query', 'slow=1&duration=2');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(numbers('slow-draft-v1.mp4', 480 / 432), count(30, (n) => 2 * n));
});

test('what a page says is marked as the page\'s, line by line', () => {
  const r = run('--name', 'talk', '--query', 'talk=1&duration=1');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^page: one\r?\npage: \[31mtwo$/m);
});

test('a picture loaded in the middle of the video is named', () => {
  const r = run('--name', 'late', '--query', 'late=1&duration=1');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /loaded during the video, so a frame may lack it: \S+dot\.svg/);
});

for (const [wrong, says] of [
  ['no-seek', /defines no window\.seek/],
  ['throw', /at 0\.\d+ s: Error: the page broke here/],
  ['picture', /no-such-picture\.png/],
  ['network', /asked the network for https:\/\/example\.com/],
  ['share', /asked the network for file:\/\/127\.0\.0\.1\/none/],
  ['clock', /animation or transition \(spin on <div class="spin">\) runs on its own clock/],
]) test(`stops and says why: ${wrong}`, () => {
  const r = run('--name', `wrong-${wrong}`, '--query', `break=${wrong}&duration=2`);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, says);
  assert.deepEqual(made('wrong-'), []);
});

test('--no-gpu refuses a page that draws with WebGL, with an exit code of its own', () => {
  const r = run('--name', 'wrong-webgl', '--query', 'break=webgl&duration=2');
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /--no-gpu was given/);
});

test('the command works through a link to the skill, as installers make one', () => {
  const link = path.join(dir, 'linked');
  fs.symlinkSync(path.join(HERE, '../..'), link, 'junction');
  const r = spawnSync(process.execPath, [path.join(link, 'scripts/html-to-mp4.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: node html-to-mp4\.mjs/);
});

test('a page of any shape exports, whatever lies outside its frame and whatever its rules match', () => {
  const r = run('--name', 'wide', '--query', 'width=1366&outside=1&duration=1');
  assert.equal(r.code, 0, r.text);
  const { width, height } = probe(path.join(dir, 'wide-draft-v1.mp4'));
  assert.deepEqual([width, height], [854, 480]);
  assert.deepEqual(numbers('wide-draft-v1.mp4', 480 / 768), count(15, (n) => 2 * n));
});

test('a part started while the RAM is short waits', async () => {
  const work = path.join(dir, 'paused'), out = path.join(work, 'part.mp4'), p = plan({ duration: 1, width: 432, height: 768 }, 'draft');
  fs.mkdirSync(work);
  const page = await openPage({ file: PAGE, query: 'duration=1', work, note() {} });
  try {
    page.pause(true);
    let done = false;
    const drawing = page.draw({ ...p, from: 0, to: 15, index: 0, out, encode: encodeArgs(SPEC.draft.x264, p) }).then(() => { done = true; });
    await wait(4000);
    assert.equal(done, false);
    page.pause(false);
    await drawing;
    assert.equal(probe(out).seconds, 1);
  } finally { page.stop(); }
});

test('nothing is started once an export has been stopped', async () => {
  const work = path.join(dir, 'stopped');
  fs.mkdirSync(work);
  const page = await openPage({ file: PAGE, query: 'duration=1', work, note() {} });
  page.stop();
  await assert.rejects(page.draw({ ...plan({ duration: 1 }, 'draft'), from: 0, to: 15, index: 0, out: path.join(work, 'part.mp4'), encode: [] }), /the export was stopped/);
});

/** A page that tries every way out: nothing arrives, and what it asked for is said. */
async function sneaks(name, ...args) {
  const heard = [], socket = dgram.createSocket('udp4').on('message', (m) => heard.push(m));
  await new Promise((ok) => socket.bind(0, '127.0.0.1', ok));
  const r = command('--name', name, '--query', `sneak=${socket.address().port}&duration=1`, ...args);
  await wait(300); // what came while the command ran is read now
  socket.close();
  assert.equal(r.code, 0, r.text);
  assert.equal(heard.length, 0, 'packets left the page');
  assert.match(r.text, /asked for a permission \(media\): refused/);
  return r;
}
test('a page gets no network by any other door, and no permission', () => sneaks('sneak', '--no-gpu'));

test('an ffmpeg lying in the current folder is not run', { skip: process.platform !== 'win32' && 'Windows looks there first' }, () => {
  const cwd = path.join(dir, 'planted'), env = { ...process.env };
  fs.mkdirSync(cwd);
  for (const n of ['ffmpeg.exe', 'ffprobe.exe']) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/whoami.exe'), path.join(cwd, n));
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') delete env[k];
  const r = spawnSync(process.execPath, [EXPORT, PAGE, dir, '--name', 'planted-video', '--query', 'duration=1', '--no-gpu'], { cwd, env, encoding: 'utf8', timeout: 180_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

/** Skips the test when an export's output says that this machine has no card to use now. */
function noCard(t, text) {
  const none = /has no slot free, or the RAM is short|has no H\.264 encoder/.test(text);
  if (none) t.skip(text.trim().split('\n')[0]);
  return none;
}

/** Exports on the card. Skips the test when this machine has none to use; a card that is there and fails is a failure. */
function onCard(t, ...args) {
  if (process.platform !== 'win32') { t.skip('the card is used on Windows only'); return false; }
  const r = command(...args);
  if (noCard(t, r.text)) return false;
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /on the graphics card, /);
  assert.doesNotMatch(r.text, /failed/, 'the card works only after another start');
  return true;
}

test('on the graphics card, every frame shows its own moment, with its own picture, in the page\'s colours', (t) => {
  if (!onCard(t, '--name', 'on-card', '--final', '--query', 'duration=9')) return;
  assert.deepEqual(read('on-card-final-v1.mp4', 2.5), count(270, (n) => ({ frame: n, picture: Math.floor(n / 15) % 2 })));
  rightColours('on-card-final-v1.mp4', 2.5);
});

test('on the graphics card, what a page keeps ends with its part, as on the CPU', (t) => {
  if (!onCard(t, '--name', 'on-card-kept', '--query', 'duration=9&count=1')) return;
  assert.deepEqual(numbers('on-card-kept-draft-v1.mp4', 480 / 432), count(135, (n) => n % 60));
});

test('on the graphics card, a page may take its time, and no picture painted meanwhile is taken', (t) => {
  if (!onCard(t, '--name', 'on-card-slow', '--query', 'slow=1&duration=2')) return;
  assert.deepEqual(numbers('on-card-slow-draft-v1.mp4', 480 / 432), count(30, (n) => 2 * n));
});

test('on the graphics card, a page that moves before it is asked for a frame does not use up the pictures', (t) => {
  if (!onCard(t, '--name', 'on-card-restless', '--query', 'restless=1&slow=1&duration=9')) return;
  assert.deepEqual(numbers('on-card-restless-draft-v1.mp4', 480 / 432), count(135, (n) => 2 * n));
});

test('on the graphics card, an export that is stopped does not start again', async (t) => {
  if (!onCard(t, '--name', 'on-card-before-stop', '--query', 'duration=1')) return;
  const work = path.join(dir, 'stopped-card'), notes = [], p = plan({ duration: 60, width: 432, height: 768 }, 'final');
  fs.mkdirSync(work);
  const page = await openPage({ file: PAGE, query: 'duration=60', work, note: (n) => notes.push(n) });
  const drawing = page.drawOnGpu({ ...p, qp: 24, parts: parts(0, 1800, 30).map((x, index) => ({ ...x, index, out: path.join(work, `part-${index}.mp4`) })) });
  setTimeout(() => page.stop(), 5000);
  await assert.rejects(drawing, (e) => /the export was stopped/.test(e.message) && !e.gpu);
  assert.deepEqual(notes, []);
});

test('on the graphics card, a page gets no network and no permission either', async (t) => {
  if (!onCard(t, '--name', 'on-card-warm', '--query', 'duration=1')) return;
  assert.match((await sneaks('on-card-sneak')).text, /on the graphics card, /);
});

test('on the graphics card, a page of any shape exports, whatever lies outside its frame', (t) => {
  if (!onCard(t, '--name', 'on-card-wide', '--query', 'width=1366&outside=1&duration=1')) return;
  assert.deepEqual(numbers('on-card-wide-draft-v1.mp4', 480 / 768), count(15, (n) => 2 * n));
});

test('on the graphics card, a page that breaks stops the export at once', (t) => {
  if (process.platform !== 'win32') { t.skip('the card is used on Windows only'); return; }
  const r = command('--name', 'wrong-card', '--query', 'break=throw&duration=2');
  if (noCard(t, r.text)) return;
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /at 0\.\d+ s: Error: the page broke here/);
  assert.doesNotMatch(r.text, /failed/);
  assert.deepEqual(made('wrong-'), []);
});

test('nothing is left behind', () => {
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('html-to-mp4-')), []);
  assert.deepEqual(fs.readdirSync(slots), []);
});

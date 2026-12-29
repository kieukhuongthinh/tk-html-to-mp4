// html-to-mp4.mjs, end to end on tests/pages/clock.html, whose every frame says its own number.
//   node --test skills/tk-html-to-mp4/scripts/tests/html-to-mp4.test.mjs
// Needs ffmpeg; the first run on a machine installs Electron. No GPU.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { budgetOf, vmStatBytes, workersByRam } from '../budget.mjs';
import { probe, problems } from '../check.mjs';
import { SPEC, main, nextVersion, parts, plan } from '../html-to-mp4.mjs';

const HERE = import.meta.dirname, EXPORT = path.join(HERE, '../html-to-mp4.mjs'), PAGE = path.join(HERE, 'pages/clock.html');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'html-to-mp4-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = (...args) => {
  const r = spawnSync(process.execPath, [EXPORT, PAGE, dir, ...args], { encoding: 'utf8', timeout: 180_000 });
  return { code: r.status, text: r.stdout + r.stderr };
};
const md5 = (name) => createHash('md5').update(fs.readFileSync(path.join(dir, name))).digest('hex');
const raw = (name, vf, fmt) => execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(dir, name), '-vf', vf, '-f', 'rawvideo', '-pix_fmt', fmt, '-'], { maxBuffer: 2 ** 28 });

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
  assert.equal(nextVersion(path.join(d, 'none'), 'a-draft'), 1);
});

test('the RAM floor is kept free', () => {
  assert.equal(workersByRam(10, 1.4, 6), 2);
  assert.equal(workersByRam(6.5, 1.4, 6), 0);
  assert.deepEqual(budgetOf(16, 32), { slots: 3, floorGB: 6, pauseGB: 4, abortGB: 2.5, diskGB: 5 });
  assert.equal(budgetOf(4, 8).slots, 1);
  assert.equal(vmStatBytes('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      100.\nPages inactive:    50.\nPages speculative:   10.\nPages purgeable:   5.\n'), 165 * 16384);
});

test('every frame of a final shows its own moment, with its own picture', () => {
  const r = run('--name', 'film', '--final', '--query', 'duration=13');
  assert.equal(r.code, 0, r.text);
  const seen = read('film-final-v1.mp4', 2.5);
  assert.equal(seen.length, 390);
  seen.forEach((s, n) => assert.deepEqual(s, { frame: n, picture: Math.floor(n / 15) % 2 }, `frame ${n}`));
});

test('the file is the same whatever the number of workers', () => {
  const r = run('--name', 'film', '--final', '--query', 'duration=13', '--workers', '1');
  assert.equal(r.code, 0, r.text);
  assert.equal(md5('film-final-v2.mp4'), md5('film-final-v1.mp4'));
});

test('a draft runs at the draft\'s rate, and its sound is mp3', () => {
  const wav = path.join(dir, 'mix.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', wav]);
  const r = run('--name', 'film', '--audio', wav, '--from', '1', '--to', '6');
  assert.equal(r.code, 0, r.text);
  const info = probe(path.join(dir, 'film-draft-v1.mp4'));
  assert.deepEqual([info.width, info.height, info.fps, info.audio], [480, 854, 15, 'mp3']);
  assert.deepEqual(read('film-draft-v1.mp4', 480 / 432).map((s) => s.frame), Array.from({ length: 75 }, (_, n) => 30 + 2 * n));
});

for (const [wrong, says] of [
  ['no-seek', /defines no window\.seek/],
  ['throw', /at 0\.\d+ s: Error: the page broke here/],
  ['picture', /no-such-picture\.png/],
  ['network', /asked the network for https:\/\/example\.com/],
  ['clock', /animation or transition \(spin on <div class="spin">\) runs on its own clock/],
]) test(`stops and says why: ${wrong}`, () => {
  const r = run('--name', `wrong-${wrong}`, '--query', `break=${wrong}&duration=2`);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, says);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('wrong-')), []);
});

test('--no-gpu refuses a page that draws with WebGL, with an exit code of its own', () => {
  const r = run('--name', 'wrong-webgl', '--query', 'break=webgl&duration=2', '--no-gpu');
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /--no-gpu was given/);
});

test('another source of pictures goes through the same command', async () => {
  const file = path.join(dir, 'source.txt'), drawn = [];
  fs.writeFileSync(file, 'read by the source below, not by the command');
  let stopped = false;
  const open = async (asked) => {
    assert.equal(asked.file, file);
    assert.equal(asked.kind, 'draft');
    return {
      video: { duration: 9, width: 1080, height: 1920 }, workerGB: 0.1, perSlot: 2,
      draw: async ({ w, h, fps, from, to, index, out, encode }) => {
        drawn[index] = [from, to];
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=s=${w}x${h}:r=${fps}`, '-frames:v', String(to - from), ...encode, out]);
      },
      pause() {}, stop() { stopped = true; },
    };
  };
  assert.equal(await main([file, dir, '--name', 'source'], open), 0);
  assert.deepEqual(drawn, [[0, 60], [60, 120], [120, 135]]);
  assert.ok(stopped);

  const out = path.join(dir, 'unnamed');
  assert.equal(await main([file, out], open), 0);
  assert.deepEqual(fs.readdirSync(out), ['source-draft-v1.mp4'], 'without --name the video takes the name of its source');
});

test('nothing is left behind', () => {
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => /^html-to-mp4-(?!test-)/.test(n)), []);
});

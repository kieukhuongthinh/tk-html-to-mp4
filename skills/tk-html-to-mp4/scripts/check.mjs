// Checks an exported file against what was asked of it: size, frame rate, length, sound codec, colour tags, and the
// loudness when the spec sets one.
import { spawnSync } from 'node:child_process';

// Windows looks for a program in the current folder before the PATH, so an ffmpeg.exe lying beside someone's page would be
// run. This turns that off for this process and the ones it starts (html-to-mp4.mjs imports this file).
process.env.NoDefaultCurrentDirectoryInExePath = '1';

export function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  const { streams = [] } = JSON.parse(r.stdout);
  const v = streams.find((s) => s.codec_type === 'video'), a = streams.find((s) => s.codec_type === 'audio');
  if (!v) return null;
  const [n, d] = v.r_frame_rate.split('/').map(Number);
  return { width: v.width, height: v.height, fps: n / d, colour: [v.color_space, v.color_transfer, v.color_primaries],
    audio: a?.codec_name ?? null, seconds: Number(v.duration), audioSeconds: a ? Number(a.duration) : null };
}

/** What is wrong with a file, as sentences; [] when it is what `want` says: { w, h, fps, seconds, audio }. */
export function problems(info, want) {
  const out = [];
  if (info.width !== want.w || info.height !== want.h) out.push(`the frame is ${info.width}x${info.height}, not ${want.w}x${want.h}`);
  if (Math.abs(info.fps - want.fps) > 0.01) out.push(`it runs at ${+info.fps.toFixed(2)} fps, not ${want.fps}`);
  if (Math.abs(info.seconds - want.seconds) > 1 / want.fps) out.push(`it lasts ${info.seconds} s, not ${want.seconds} s`);
  if (info.audio !== want.audio) out.push(`its sound is ${info.audio ?? 'missing'}, not ${want.audio ?? 'none'}`);
  if (want.audio && info.audio && Math.abs(info.audioSeconds - info.seconds) > 1 / want.fps + 0.05) out.push(`the sound lasts ${info.audioSeconds} s, the picture ${info.seconds} s`);
  if (info.colour.some((c) => c !== 'bt709')) out.push('its colour is not tagged bt709');
  return out;
}

export function loudness(file, spec) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  const end = r.stderr.slice(r.stderr.lastIndexOf('Summary:')), out = [];
  const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(end)?.[1]), peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(end)?.[1]);
  if (spec.lufs !== undefined && !(Math.abs(lufs - spec.lufs) <= (spec.lufsTolerance ?? 0.5))) out.push(`its loudness is ${lufs} LUFS, not ${spec.lufs}`);
  if (spec.truePeak !== undefined && !(peak <= spec.truePeak)) out.push(`its true peak is ${peak} dBTP, over ${spec.truePeak}`);
  return { lufs, peak, problems: out };
}

/** Checks `file`, prints one line about it and says whether it is right. */
export function check(file, want, spec) {
  const info = probe(file);
  if (!info) { console.log(`${file}: ffprobe reads no video in it`); return false; }
  const found = problems(info, want);
  let level = '';
  if (info.audio && (spec.lufs !== undefined || spec.truePeak !== undefined)) {
    const l = loudness(file, spec);
    found.push(...l.problems); level = `, ${l.lufs} LUFS, ${l.peak} dBTP`;
  }
  console.log(`${file}: ${info.width}x${info.height}, ${+info.fps.toFixed(2)} fps, ${info.audio ?? 'no sound'}, ${info.seconds.toFixed(2)} s${level}: ${found.length ? `WRONG: ${found.join('; ')}` : 'ok'}`);
  return !found.length;
}

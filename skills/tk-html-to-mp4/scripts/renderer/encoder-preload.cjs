// The hidden page of gpu-worker.cjs that encodes. It gets each picture as a texture on the graphics card, reads the four
// pixels that carry its number, and hands it to Chromium's hardware encoder, cut to the video's frame.
const { ipcRenderer, sharedTexture } = require('electron');

let is, encoder, sized = null, count = 0, failed = false;
const fail = (e) => { if (!failed) { failed = true; ipcRenderer.send('error', String(e?.message || e)); } };
const spot = new OffscreenCanvas(4, 1).getContext('2d');

ipcRenderer.on('start', async (_e, asked) => {
  try {
    is = asked;
    // High profile, level 5.2: up to 4K at 60 fps. The quality is set per frame, so a still scene costs few bytes.
    const config = { codec: 'avc1.640034', width: is.width, height: is.height, framerate: is.fps, avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware', bitrateMode: 'quantizer', latencyMode: 'quality' };
    if (!(await VideoEncoder.isConfigSupported(config)).supported) { ipcRenderer.send('ready', `it has no H.264 encoder for ${is.width}x${is.height}`); return; }
    encoder = new VideoEncoder({ error: fail, output: (chunk) => { const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes); ipcRenderer.send('chunk', bytes); } });
    encoder.configure(config);
    // a page drawn at 480x853 for a video of 480x854 is stretched to it, on the card too: the encoder takes even sizes only
    if (is.pageWidth !== is.width || is.pageHeight !== is.height) { sized = new OffscreenCanvas(is.width, is.height).getContext('2d'); sized.imageSmoothingQuality = 'high'; }
    ipcRenderer.send('ready', null);
  } catch (e) { ipcRenderer.send('ready', String(e?.message || e)); }
});

sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: texture }, { id, key, wanted }) => {
  let picture, right = false;
  try {
    if (!wanted || failed) return;
    picture = texture.getVideoFrame();
    spot.drawImage(picture, 40, is.stripRow, 4, 1, 0, 0, 4, 1);
    const [r, g, b] = spot.getImageData(0, 0, 1, 1).data;
    if (b !== is.check || r !== (id & 255) || g !== (id >> 8 & 255)) return;
    const time = { timestamp: Math.round(count++ * 1e6 / is.fps), duration: Math.round(1e6 / is.fps) };
    sized?.drawImage(picture, 0, 0, is.pageWidth, is.pageHeight, 0, 0, is.width, is.height);
    const frame = sized ? new VideoFrame(sized.canvas, { ...time, alpha: 'discard' }) : new VideoFrame(picture, { ...time, visibleRect: { x: 0, y: 0, width: is.pageWidth, height: is.pageHeight } });
    encoder.encode(frame, { keyFrame: key, avc: { quantizer: is.qp } });
    frame.close();
    right = true;
  } catch (e) { fail(e); } finally { picture?.close(); texture.release(); ipcRenderer.send('seen', right); }
});

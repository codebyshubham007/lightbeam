/* Background thread that builds QR frames ahead of time, so the sender's
   screen never stutters while a new code is being calculated. */
importScripts('../vendor/qrcode.js', 'core.js', 'qrgen.js');

let encoder = null;

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'start') {
    encoder = new LB.Encoder(new Uint8Array(m.payload), m.blockSize, m.fileId);
    return;
  }
  if (m.type === 'need' && encoder) {
    const { frames, seed } = LBQr.frames(encoder, m.seed, m.n, m.codes, m.layers);
    const transfer = [];
    for (const f of frames) for (const s of f) for (const l of s) transfer.push(l.bits.buffer);
    self.postMessage({ type: 'frames', job: m.job, frames, seed }, transfer);
  }
};

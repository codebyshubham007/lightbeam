/*
 * Turns fountain packets into QR module grids. Used by the frame worker
 * (js/frame-worker.js) and, when workers are not available (file://), by the
 * page itself. No DOM code.
 */
(function (root) {
  'use strict';

  function makeQr(text) {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Alphanumeric');
    qr.make();
    return qr;
  }

  /** One QR as { count, bits } where bits[r * count + c] = 1 for dark. */
  function modules(text) {
    const qr = makeQr(text);
    const count = qr.getModuleCount();
    const bits = new Uint8Array(count * count);
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) bits[r * count + c] = 1;
    return { count, bits };
  }

  /**
   * Build `n` frames starting at `seed`. Each frame has `codes` QR slots and
   * each slot has `layers` (1 = black & white, 3 = red/green/blue) layers,
   * every one a different fountain packet.
   */
  function frames(encoder, seed, n, codes, layers) {
    const out = [];
    for (let f = 0; f < n; f++) {
      const slots = [];
      for (let s = 0; s < codes; s++) {
        const ls = [];
        for (let l = 0; l < layers; l++) ls.push(modules(encoder.frame(seed++)));
        slots.push(ls);
      }
      out.push(slots);
    }
    return { frames: out, seed };
  }

  /** QR version and module count for a given block size (for estimates). */
  function info(blockSize, header) {
    const n = header + blockSize;
    const chars = Math.floor(n / 2) * 3 + (n % 2 ? 2 : 0);
    const count = makeQr('A'.repeat(chars)).getModuleCount();
    return { version: (count - 17) / 4, modules: count, chars };
  }

  root.LBQr = { modules, frames, info };
})(typeof self !== 'undefined' ? self : globalThis);

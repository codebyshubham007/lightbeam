/*
 * Finds EVERY QR code in one camera picture with jsQR (which only returns
 * one): find a code, paint over it with white, look again. Used by the scan
 * workers (js/scan-worker.js) and, without workers, by the page itself.
 * No DOM code.
 */
(function (root) {
  'use strict';

  function blank(d, w, h, loc) {
    const pts = [loc.topLeftCorner, loc.topRightCorner, loc.bottomLeftCorner, loc.bottomRightCorner];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const pad = Math.max(x1 - x0, y1 - y0) * 0.03;
    x0 = Math.max(0, Math.floor(x0 - pad)); y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(w - 1, Math.ceil(x1 + pad)); y1 = Math.min(h - 1, Math.ceil(y1 + pad));
    for (let y = y0; y <= y1; y++) d.fill(255, (y * w + x0) * 4, (y * w + x1 + 1) * 4);
  }

  /** All codes in one RGBA image (modified in place). */
  function findAll(d, w, h, max) {
    const out = [];
    for (let i = 0; i < max; i++) {
      const r = jsQR(d, w, h, { inversionAttempts: 'dontInvert' });
      if (!r || !r.data) break;
      out.push(r.data);
      blank(d, w, h, r.location);
    }
    return out;
  }

  /** One colour channel as a grey RGBA image. */
  function channel(src, ch) {
    const d = new Uint8ClampedArray(src.length);
    for (let i = 0; i < src.length; i += 4) {
      const v = src[i + ch];
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    return d;
  }

  function crop(d, w, x, y, cw, ch) {
    const out = new Uint8ClampedArray(cw * ch * 4);
    for (let r = 0; r < ch; r++) out.set(d.subarray(((y + r) * w + x) * 4, ((y + r) * w + x + cw) * 4), r * cw * 4);
    return out;
  }

  /*
   * With several codes side by side, jsQR mixes up the corner squares of
   * different codes and finds nothing. So first cut the picture along the
   * white gaps between codes: a column (or row) in the middle part of the
   * picture with almost no dark pixels. This gives 1, 2 or 4 pieces, each
   * holding one code, wherever the codes sit in the picture.
   */
  function darkMask(d, w, h) {
    const n = w * h;
    const g = new Uint8Array(n);
    let sum = 0;
    for (let i = 0, j = 0; i < n; i++, j += 4) { const v = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8; g[i] = v; sum += v; }
    const t = sum / n;
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = g[i] < t ? 1 : 0;
    return m;
  }

  /** Best gap line along an axis inside a box, or -1 if there is none. */
  function gap(m, w, x0, y0, x1, y1, vertical) {
    const len = vertical ? x1 - x0 : y1 - y0;
    if (len < 120) return -1;
    const prof = new Float32Array(len);
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) if (m[row + x]) prof[vertical ? x - x0 : y - y0]++;
    }
    const sorted = Array.from(prof).sort((a, b) => a - b);
    const typical = sorted[Math.floor(len * 0.7)];
    if (typical < 4) return -1;
    // Only look in the middle of where the codes are, not in the empty
    // margins around them: the longest run of nearly-empty lines there.
    let lo = 0, hi = len - 1;
    while (lo < len && prof[lo] < typical * 0.25) lo++;
    while (hi > lo && prof[hi] < typical * 0.25) hi--;
    const span = hi - lo;
    if (span < 100) return -1;
    const lim = typical * 0.08 + 1;
    let best = -1, bestLen = 0, run = 0;
    for (let i = lo + Math.floor(span * 0.25); i <= lo + Math.ceil(span * 0.75); i++) {
      if (prof[i] <= lim) { run++; if (run > bestLen) { bestLen = run; best = i - Math.floor(run / 2); } } else run = 0;
    }
    return bestLen >= Math.max(3, span * 0.01) ? best + (vertical ? x0 : y0) : -1;
  }

  function regions(m, w, h) {
    const out = [];
    const cut = (x0, y0, x1, y1, depth) => {
      if (depth < 2) {
        const v = gap(m, w, x0, y0, x1, y1, true);
        if (v > 0) { cut(x0, y0, v, y1, depth + 1); cut(v, y0, x1, y1, depth + 1); return; }
        const hz = gap(m, w, x0, y0, x1, y1, false);
        if (hz > 0) { cut(x0, y0, x1, hz, depth + 1); cut(x0, hz, x1, y1, depth + 1); return; }
      }
      out.push([x0, y0, x1 - x0, y1 - y0]);
    };
    cut(0, 0, w, h, 0);
    return out;
  }

  function layer(d, w, h, max) {
    const parts = regions(darkMask(d, w, h), w, h);
    let texts = [];
    if (parts.length > 1) {
      for (const [x, y, cw, ch] of parts) texts.push(...findAll(crop(d, w, x, y, cw, ch), cw, ch, 2));
    }
    if (!texts.length) texts = findAll(new Uint8ClampedArray(d), w, h, max);
    return { texts: [...new Set(texts)], pieces: parts.length };
  }

  /**
   * mode: 'bw' plain codes, 'rgb' three colour layers, 'auto' tries black &
   * white first and colour only if nothing was found.
   * Returns { texts, mode } with the mode that worked.
   */
  function scan(data, w, h, mode, max) {
    if (mode !== 'rgb') {
      const r = layer(data, w, h, max);
      if (r.texts.length || mode === 'bw') return { texts: r.texts, mode: 'bw' };
    }
    const texts = [];
    for (let ch = 0; ch < 3; ch++) texts.push(...layer(channel(data, ch), w, h, max).texts);
    return { texts, mode: 'rgb' };
  }

  root.LBScan = { scan };
})(typeof self !== 'undefined' ? self : globalThis);

/* Sender: draws the endless stream of fountain-coded QR frames. */
(function () {
  'use strict';

  // Each colour is three bits: is the red / green / blue QR light here?
  // Light module = channel on, dark module = channel off. In black & white
  // mode all three QRs are the same, so this gives plain black and white.
  function makeQr(text) {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Alphanumeric');
    qr.make();
    return qr;
  }

  /** QR version and module count for a given block size (for estimates). */
  function qrInfo(blockSize) {
    const n = LB.HEADER + blockSize;
    const chars = Math.floor(n / 2) * 3 + (n % 2 ? 2 : 0);
    const qr = makeQr('0'.repeat(chars));
    const count = qr.getModuleCount();
    return { version: (count - 17) / 4, modules: count, chars };
  }

  const QUIET = 4; // white border in modules, required by scanners

  class Sender {
    constructor(canvas, statsEl) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.statsEl = statsEl;
      this.small = document.createElement('canvas'); // 1 px per module
      this.sctx = this.small.getContext('2d');
      this.raf = 0;
      this.running = false;
      this.paused = false;
    }

    start({ payload, blockSize, fps, rgb, label }) {
      this.stop();
      this.encoder = new LB.Encoder(payload, blockSize, (Math.random() * 2 ** 32) >>> 0);
      this.fps = fps;
      this.rgb = rgb;
      this.label = label;
      this.seed = 0;
      this.frames = 0;
      this.startedAt = performance.now();
      this.nextAt = 0;
      this.running = true;
      this.paused = false;
      this._requestWakeLock();
      this._onResize = () => this._layout(true);
      window.addEventListener('resize', this._onResize);
      this.raf = requestAnimationFrame((t) => this._loop(t));
    }

    stop() {
      this.running = false;
      cancelAnimationFrame(this.raf);
      if (this._onResize) window.removeEventListener('resize', this._onResize);
      if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
    }

    setFps(fps) { this.fps = fps; this.nextAt = 0; }

    togglePause() {
      this.paused = !this.paused;
      this.nextAt = 0;
      return this.paused;
    }

    async _requestWakeLock() {
      try { if ('wakeLock' in navigator) this.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* optional */ }
    }

    _loop(now) {
      if (!this.running) return;
      this.raf = requestAnimationFrame((t) => this._loop(t));
      if (this.paused) return;
      const interval = 1000 / this.fps;
      if (now < this.nextAt) return;
      // Keep a steady rhythm, but never try to "catch up" after a stall.
      this.nextAt = now - this.nextAt > interval * 2 ? now + interval : this.nextAt + interval;
      this._drawFrame();
      if (this.frames % 5 === 0) this._stats(now);
    }

    _drawFrame() {
      const layers = this.rgb ? 3 : 1;
      const qrs = [];
      for (let i = 0; i < layers; i++) qrs.push(makeQr(this.encoder.frame(this.seed++)));
      this.frames++;
      const count = qrs[0].getModuleCount();
      if (qrs.some((q) => q.getModuleCount() !== count)) throw new Error('QR layers differ in size');
      const side = count + QUIET * 2;
      if (this.small.width !== side) {
        this.small.width = this.small.height = side;
        this.img = this.sctx.createImageData(side, side);
        this.img.data.fill(255);
        this._layout(true);
      }
      const px = this.img.data;
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          const o = ((r + QUIET) * side + (c + QUIET)) * 4;
          if (layers === 1) {
            const v = qrs[0].isDark(r, c) ? 0 : 255;
            px[o] = px[o + 1] = px[o + 2] = v;
          } else {
            px[o] = qrs[0].isDark(r, c) ? 0 : 255;
            px[o + 1] = qrs[1].isDark(r, c) ? 0 : 255;
            px[o + 2] = qrs[2].isDark(r, c) ? 0 : 255;
          }
        }
      }
      this.sctx.putImageData(this.img, 0, 0);
      this._layout(false);
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(this.small, 0, 0, this.canvas.width, this.canvas.height);
      this.modules = count;
    }

    /** Size the canvas to a whole number of device pixels per module. */
    _layout(force) {
      const side = this.small.width;
      if (!side) return;
      const wrap = this.canvas.parentElement;
      const dpr = window.devicePixelRatio || 1;
      const avail = Math.max(100, Math.min(wrap.clientWidth, wrap.clientHeight || wrap.clientWidth) - 8) * dpr;
      const scale = Math.max(1, Math.floor(avail / side));
      const size = scale * side;
      if (!force && this.canvas.width === size) return;
      this.canvas.width = this.canvas.height = size;
      this.canvas.style.width = this.canvas.style.height = size / dpr + 'px';
      if (this.img) {
        this.ctx.imageSmoothingEnabled = false;
        this.ctx.drawImage(this.small, 0, 0, size, size);
      }
    }

    _stats(now) {
      const e = this.encoder;
      const layers = this.rgb ? 3 : 1;
      const rate = this.fps * layers * e.blockSize; // bytes/s on screen
      const eta = (e.K * 1.05) / (this.fps * layers);
      this.statsEl.innerHTML =
        `<span class="big">${fmtRate(rate)}</span>` +
        `<span><b>${escapeHtml(this.label)}</b></span>` +
        `<span>${fmtBytes(e.payload.length)} → ${e.K} blocks</span>` +
        `<span>QR v${(this.modules - 17) / 4} ${this.rgb ? '× 3 colours' : ''}</span>` +
        `<span>frame ${this.frames}</span>` +
        `<span>receive time ≈ ${fmtTime(eta)}</span>`;
    }
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function fmtRate(bps) { return fmtBytes(Math.round(bps)) + '/s'; }
  function fmtTime(s) {
    if (s < 1) return '<1 s';
    if (s < 90) return Math.round(s) + ' s';
    if (s < 5400) return Math.round(s / 60) + ' min';
    return (s / 3600).toFixed(1) + ' h';
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  window.LBSender = { Sender, qrInfo, fmtBytes, fmtRate, fmtTime, escapeHtml };
})();

/*
 * Sender: shows an endless stream of fountain-coded QR frames.
 *
 * Speed comes from three things multiplied together:
 *   codes on screen (1, 2 or 4 QR codes side by side, each a different packet)
 * × colour layers   (1 for black & white, 3 for red/green/blue)
 * × frames per second.
 * The QR maths runs in a background worker that keeps about a second of
 * frames ready, so the screen just copies pixels and never stutters.
 */
(function () {
  'use strict';

  const QUIET = 4; // white border in modules, required by scanners
  const GAP = 2;   // extra white space between neighbouring codes

  function qrInfo(blockSize) { return LBQr.info(blockSize, LB.HEADER); }

  /** Grid shape for n codes in a box of the given aspect ratio. */
  function gridFor(n, wide) {
    if (n === 1) return [1, 1];
    if (n === 2) return wide ? [2, 1] : [1, 2];
    return [2, 2];
  }

  class Sender {
    constructor(canvas, statsEl) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false });
      this.statsEl = statsEl;
      this.small = document.createElement('canvas'); // 1 px per module
      this.sctx = this.small.getContext('2d');
      this.raf = 0;
      this.running = false;
      this.paused = false;
      this.worker = null;
    }

    start({ payload, blockSize, fps, rgb, codes, label }) {
      this.stop();
      this.fileId = (Math.random() * 2 ** 32) >>> 0;
      this.blockSize = blockSize;
      this.K = Math.ceil(payload.length / blockSize);
      this.payloadLen = payload.length;
      this.fps = fps;
      this.layers = rgb ? 3 : 1;
      this.codes = codes || 1;
      this.label = label;
      this.queue = [];
      this.nextSeed = 0;
      this.pending = false;
      this.job = 0;
      this.frames = 0;
      this.nextAt = 0;
      this.running = true;
      this.paused = false;
      this.modules = 0;
      this._startProducer(payload);
      this._requestWakeLock();
      this._onResize = () => this._layout(true);
      window.addEventListener('resize', this._onResize);
      this.raf = requestAnimationFrame((t) => this._loop(t));
    }

    stop() {
      this.running = false;
      cancelAnimationFrame(this.raf);
      if (this.worker) { this.worker.terminate(); this.worker = null; }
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

    // ------------------------------------------------------------ producer
    _startProducer(payload) {
      this.encoder = null;
      try {
        this.worker = new Worker('js/frame-worker.js');
        this.worker.onmessage = (e) => this._gotFrames(e.data);
        this.worker.onerror = (e) => { e.preventDefault(); this._fallback(payload); };
        this.worker.postMessage({ type: 'start', payload: payload.slice().buffer, blockSize: this.blockSize, fileId: this.fileId });
      } catch (_) {
        this._fallback(payload); // file:// pages cannot start workers
      }
      this._refill();
    }

    _fallback(payload) {
      if (this.worker) { this.worker.terminate(); this.worker = null; }
      this.encoder = new LB.Encoder(payload, this.blockSize, this.fileId);
      this.pending = false;
      this._refill();
    }

    _refill() {
      if (!this.running || this.pending) return;
      const want = Math.max(4, Math.ceil(this.fps)); // about one second ahead
      if (this.queue.length >= want) return;
      const n = Math.min(want - this.queue.length, 8);
      if (this.worker) {
        this.pending = true;
        this.worker.postMessage({ type: 'need', job: ++this.job, seed: this.nextSeed, n, codes: this.codes, layers: this.layers });
      } else if (this.encoder) {
        // No worker: make just a couple of frames per call to stay smooth.
        const r = LBQr.frames(this.encoder, this.nextSeed, Math.min(n, 2), this.codes, this.layers);
        this.queue.push(...r.frames);
        this.nextSeed = r.seed;
      }
    }

    _gotFrames(m) {
      this.pending = false;
      if (!this.running || m.job !== this.job) return;
      this.queue.push(...m.frames);
      this.nextSeed = m.seed;
      this._refill();
    }

    // ------------------------------------------------------------ display
    _loop(now) {
      if (!this.running) return;
      this.raf = requestAnimationFrame((t) => this._loop(t));
      if (this.paused) return;
      const interval = 1000 / this.fps;
      if (now >= this.nextAt && this.queue.length) {
        // Keep a steady rhythm, but never try to "catch up" after a stall.
        this.nextAt = now - this.nextAt > interval * 2 ? now + interval : this.nextAt + interval;
        this._draw(this.queue.shift());
        if (this.frames % 5 === 0) this._stats();
      }
      this._refill();
    }

    _draw(frame) {
      const count = frame[0][0].count;
      const side = count + QUIET * 2;
      const wrap = this.canvas.parentElement;
      const wide = (wrap.clientWidth || 1) >= (wrap.clientHeight || 1);
      const [cols, rows] = gridFor(this.codes, wide);
      const W = cols * side + (cols - 1) * GAP, H = rows * side + (rows - 1) * GAP;
      if (this.small.width !== W || this.small.height !== H) {
        this.small.width = W;
        this.small.height = H;
        this.img = this.sctx.createImageData(W, H);
        this.img.data.fill(255);
        this._layout(true);
      }
      const px = this.img.data;
      for (let s = 0; s < frame.length; s++) {
        const ox = (s % cols) * (side + GAP) + QUIET, oy = Math.floor(s / cols) * (side + GAP) + QUIET;
        const ls = frame[s];
        const a = ls[0].bits, b = (ls[1] || ls[0]).bits, c = (ls[2] || ls[0]).bits;
        for (let r = 0; r < count; r++) {
          let o = ((oy + r) * W + ox) * 4, i = r * count;
          for (let k = 0; k < count; k++, i++, o += 4) {
            px[o] = a[i] ? 0 : 255;
            px[o + 1] = b[i] ? 0 : 255;
            px[o + 2] = c[i] ? 0 : 255;
          }
        }
      }
      this.sctx.putImageData(this.img, 0, 0);
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(this.small, 0, 0, this.canvas.width, this.canvas.height);
      this.modules = count;
      this.frames++;
    }

    /** Size the canvas to a whole number of device pixels per module. */
    _layout(force) {
      const W = this.small.width, H = this.small.height;
      if (!W) return;
      const wrap = this.canvas.parentElement;
      const dpr = window.devicePixelRatio || 1;
      const aw = Math.max(100, (wrap.clientWidth || 300) - 8) * dpr;
      const ah = Math.max(100, (wrap.clientHeight || wrap.clientWidth || 300) - 8) * dpr;
      const scale = Math.max(1, Math.floor(Math.min(aw / W, ah / H)));
      if (!force && this.canvas.width === W * scale && this.canvas.height === H * scale) return;
      this.canvas.width = W * scale;
      this.canvas.height = H * scale;
      this.canvas.style.width = (W * scale) / dpr + 'px';
      this.canvas.style.height = (H * scale) / dpr + 'px';
      if (this.img) {
        this.ctx.imageSmoothingEnabled = false;
        this.ctx.drawImage(this.small, 0, 0, this.canvas.width, this.canvas.height);
      }
    }

    _stats() {
      const per = this.codes * this.layers;
      const rate = this.fps * per * this.blockSize; // bytes/s on screen
      const eta = (this.K * 1.05) / (this.fps * per);
      this.statsEl.innerHTML =
        `<span class="big">${fmtRate(rate)}</span>` +
        `<span><b>${escapeHtml(this.label)}</b></span>` +
        `<span>${fmtBytes(this.payloadLen)} → ${this.K} blocks</span>` +
        `<span>${this.codes} × QR v${(this.modules - 17) / 4}${this.layers === 3 ? ' × 3 colours' : ''}</span>` +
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

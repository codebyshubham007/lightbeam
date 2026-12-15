/* Receiver: reads QR frames from the camera and rebuilds the file. */
(function () {
  'use strict';

  const { fmtBytes, fmtRate, fmtTime } = window.LBSender;

  class Receiver {
    constructor(els, onDone) {
      this.els = els; // video, msg, aim, grid, bar, stats, mode, switchCam
      this.onDone = onDone;
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
      this.chan = document.createElement('canvas');
      this.chanCtx = this.chan.getContext('2d', { willReadFrequently: true });
      this.running = false;
      this.detector = null;
      this.deviceIndex = -1;
    }

    async start() {
      this.reset();
      this.running = true;
      await this._initDetector();
      await this._openCamera();
      this._requestWakeLock();
      this._schedule();
    }

    stop() {
      this.running = false;
      if (this.pool) { this.pool.forEach((w) => w.terminate()); this.pool = null; }
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.els.video.srcObject = null;
      if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
    }

    reset() {
      this.decoder = null;
      this.foreign = 0;
      this.firstAt = 0;
      this.scans = 0;
      this.reads = 0;
      this.scanWindow = [];
      this.locked = null; // 'bw' or 'rgb' once one works
      this.misses = 0;
      this.autoTick = 0;
      this.inView = 0;
      this.inflight = 0;
      this.finishing = false;
      this._drawGrid();
      this.els.bar.style.width = '0%';
      this.els.stats.textContent = 'Point the camera at the moving QR code.';
    }

    async _initDetector() {
      if (this.detector !== null) return;
      this.detector = false;
      try {
        if ('BarcodeDetector' in window) {
          const formats = await BarcodeDetector.getSupportedFormats();
          if (formats.includes('qr_code')) this.detector = new BarcodeDetector({ formats: ['qr_code'] });
        }
      } catch (_) { this.detector = false; }
    }

    async _openCamera() {
      const { video, msg } = this.els;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        msg.textContent = location.protocol === 'file:'
          ? 'The camera needs the app to be opened over https or localhost (see README).'
          : 'This browser cannot use the camera.';
        throw new Error('no camera');
      }
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      const base = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
      const constraints = this.deviceId
        ? { video: { ...base, deviceId: { exact: this.deviceId } }, audio: false }
        : { video: { ...base, facingMode: { ideal: 'environment' } }, audio: false };
      try {
        this.stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        msg.textContent = err.name === 'NotAllowedError'
          ? 'Camera permission was denied. Allow it in the browser settings and try again.'
          : 'Could not open the camera: ' + err.message;
        throw err;
      }
      video.srcObject = this.stream;
      await video.play().catch(() => {});
      const track = this.stream.getVideoTracks()[0];
      try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) { /* optional */ }
      // Filming a bright screen: one step darker exposure so the codes don't
      // wash out, and a shorter exposure means less blur from a shaky hand.
      try {
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        const ec = caps.exposureCompensation;
        if (ec && ec.min < 0) await track.applyConstraints({ advanced: [{ exposureCompensation: Math.max(ec.min, -1) }] });
      } catch (_) { /* optional */ }
      this.track = track;
      msg.textContent = this.detector ? 'Scanning (fast built-in scanner)' : 'Scanning';
      try {
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        this.cameras = cams;
        this.els.switchCam.hidden = cams.length < 2;
      } catch (_) { /* optional */ }
    }

    async switchCamera() {
      if (!this.cameras || this.cameras.length < 2) return;
      this.deviceIndex = (this.deviceIndex + 1) % this.cameras.length;
      this.deviceId = this.cameras[this.deviceIndex].deviceId;
      await this._openCamera();
      this.els.msg.textContent = `Camera ${this.deviceIndex + 1} of ${this.cameras.length}`;
    }

    async _requestWakeLock() {
      try { if ('wakeLock' in navigator) this.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* optional */ }
    }

    _schedule() {
      if (!this.running) return;
      const v = this.els.video;
      const next = () => this._tick();
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(next);
      else requestAnimationFrame(next);
    }

    /**
     * Every new camera picture goes to whichever scanner is free right now.
     * Scanning happens off the main thread (or inside the browser's own
     * detector), so several pictures are read at the same time.
     */
    _tick() {
      if (!this.running) return;
      try {
        if (this.els.video.readyState >= 2) this._dispatch();
      } catch (err) {
        console.error(err);
      }
      this._schedule();
    }

    /**
     * In Auto, while nothing is locked, only every 4th picture also tries the
     * slow 8-colour scan, so aiming stays quick and smooth.
     */
    _jobMode() {
      const mode = this.els.mode.value;
      if (mode !== 'auto') return mode;
      if (this.locked) return this.locked;
      return ++this.autoTick % 4 === 0 ? 'auto' : 'bw';
    }

    /** Tap the camera view to focus there (where the browser allows it). */
    async focusAt(fx, fy) {
      const t = this.track;
      if (!t || !t.getCapabilities) return;
      const caps = t.getCapabilities();
      try {
        const adv = {};
        if (caps.pointsOfInterest !== undefined || 'pointsOfInterest' in caps) adv.pointsOfInterest = [{ x: fx, y: fy }];
        if (caps.focusMode && caps.focusMode.includes('single-shot')) adv.focusMode = 'single-shot';
        if (Object.keys(adv).length) await t.applyConstraints({ advanced: [adv] });
        setTimeout(() => t.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}), 3000);
      } catch (_) { /* optional */ }
    }

    _startPool() {
      if (this.pool) return;
      this.pool = [];
      const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
      try {
        for (let i = 0; i < n; i++) {
          const w = new Worker('js/scan-worker.js');
          w.busy = false;
          w.onmessage = (e) => { w.busy = false; this._results(e.data.texts, e.data.mode, e.data.tiling); };
          w.onerror = (e) => { e.preventDefault(); w.busy = false; };
          this.pool.push(w);
        }
      } catch (_) {
        this.pool = []; // no workers: scan on the page itself
      }
    }

    _dispatch() {
      const mode = this._jobMode();
      if (this.detector) {
        if (this.inflight >= 2) return;
        const S = this._grab(1600);
        if (!S) return;
        this._counted();
        this.inflight++;
        const p = mode === 'rgb' ? this._detectRgb() : this._detectBw(mode);
        p.then((r) => this._results(r.texts, r.mode))
          .catch(() => {})
          .finally(() => { this.inflight--; });
        return;
      }
      this._startPool();
      const S0 = (navigator.hardwareConcurrency || 2) >= 4 ? 1100 : 900;
      if (!this.pool.length) {
        if (this.inflight) return;
        if (!this._grab(800)) return;
        this._counted();
        const img = this.ctx.getImageData(0, 0, this.gw, this.gh);
        const r = LBScan.scan(img.data, this.gw, this.gh, mode, 4, this.tiling);
        this._results(r.texts, r.mode, r.tiling);
        return;
      }
      const w = this.pool.find((x) => !x.busy);
      if (!w) return; // every scanner is busy: skip this picture
      if (!this._grab(S0)) return;
      this._counted();
      const img = this.ctx.getImageData(0, 0, this.gw, this.gh);
      w.busy = true;
      w.postMessage({ buf: img.data.buffer, w: this.gw, h: this.gh, mode, max: 4, prefer: this.tiling }, [img.data.buffer]);
    }

    _counted() {
      this.scans++;
      const now = performance.now();
      this.scanWindow.push(now);
      while (this.scanWindow.length && now - this.scanWindow[0] > 2000) this.scanWindow.shift();
    }

    /** Grab the whole camera picture, long side scaled to `maxSide`. */
    _grab(maxSide) {
      const v = this.els.video;
      const vw = v.videoWidth, vh = v.videoHeight;
      if (!vw || !vh) return null;
      const k = Math.min(1, maxSide / Math.max(vw, vh));
      const w = Math.round(vw * k), h = Math.round(vh * k);
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.ctx.drawImage(v, 0, 0, w, h);
      this.gw = w; this.gh = h;
      return w;
    }

    async _detectBw(mode) {
      const texts = (await this.detector.detect(this.canvas)).map((c) => c.rawValue);
      if (texts.length || mode === 'bw') return { texts, mode: 'bw' };
      return this._detectRgb();
    }

    /** 8-colour mode: split red, green and blue into three grey images. */
    async _detectRgb() {
      const W = this.gw, H = this.gh;
      const src = this.ctx.getImageData(0, 0, W, H).data;
      if (this.chan.width !== W || this.chan.height !== H) { this.chan.width = W; this.chan.height = H; }
      const texts = [];
      for (let ch = 0; ch < 3; ch++) {
        const img = this.chanCtx.createImageData(W, H);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          const v = src[i + ch];
          d[i] = d[i + 1] = d[i + 2] = v;
          d[i + 3] = 255;
        }
        this.chanCtx.putImageData(img, 0, 0);
        texts.push(...(await this.detector.detect(this.chan)).map((c) => c.rawValue));
      }
      return { texts, mode: 'rgb' };
    }

    _results(texts, mode, tiling) {
      if (!this.running) return;
      let got = 0;
      for (const t of texts) if (this._handleText(t)) got++;
      if (got) { this.misses = 0; this.locked = mode; if (tiling) this.tiling = tiling; }
      else if (++this.misses > 20) { this.locked = null; this.tiling = null; }
      this.els.aim.classList.toggle('hit', got > 0);
      const now = performance.now();
      if (this.decoder && (now - (this.lastUi || 0) > 120 || this.decoder.done)) { this.lastUi = now; this._ui(); }
      if (this.decoder && this.decoder.done && !this.finishing) this._finish();
    }

    _handleText(text) {
      const bytes = LB.base45Decode(text);
      const p = bytes && LB.parsePacket(bytes);
      if (!p) return false; // some other QR code
      this.reads++;
      if (!this.decoder) {
        this.decoder = new LB.Decoder(p);
        this.firstAt = performance.now();
      } else if (!this.decoder.matches(p)) {
        // A different file. Switch only if the sender has clearly moved on.
        if (++this.foreign < 12) return false;
        this.decoder = new LB.Decoder(p);
        this.firstAt = performance.now();
      }
      this.foreign = 0;
      this.decoder.add(p);
      return true;
    }

    _ui() {
      const d = this.decoder;
      // Fountain decoding unlocks most blocks in a rush near the end, so
      // measure progress by useful frames caught (about K are needed).
      const need = d.K * 1.03;
      const frac = d.done ? 1 : Math.min(0.99, Math.max(d.solved / d.K, d.received / need));
      const secs = (performance.now() - this.firstAt) / 1000;
      const perSec = secs > 0.5 ? d.received / secs : 0;
      const rate = perSec * d.blockSize;
      const eta = perSec > 0 ? Math.max(0, need - d.received) / perSec : 0;
      const scanFps = this.scanWindow.length / 2;
      const perPic = this.scans ? this.reads / this.scans : 0;
      this.els.bar.style.width = (frac * 100).toFixed(1) + '%';
      this.els.stats.innerHTML =
        `<span class="big">${Math.floor(frac * 100)}%</span>` +
        `<span><b>${fmtRate(rate)}</b></span>` +
        `<span>${d.solved}/${d.K} blocks unlocked · ${fmtBytes(d.totalLen)}</span>` +
        `<span>${d.received} frames caught</span>` +
        `<span>${secs.toFixed(1)} s${eta && frac < 1 ? ` · ~${fmtTime(eta)} left` : ''}</span>` +
        `<span>camera ${scanFps.toFixed(0)} pictures/s · ${perPic.toFixed(1)} codes each${this.locked === 'rgb' ? ' · 8-colour' : ''}</span>`;
      this._drawGrid();
    }

    /** One little square per block: lights up when that block is known. */
    _drawGrid() {
      const c = this.els.grid;
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr);
      if (!W || !H) return;
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      const g = c.getContext('2d');
      g.clearRect(0, 0, W, H);
      const d = this.decoder;
      if (!d) return;
      const K = d.K;
      const cols = Math.max(1, Math.ceil(Math.sqrt((K * W) / H)));
      const rows = Math.ceil(K / cols);
      const cw = W / cols, ch = H / rows;
      const gap = cw > 4 && ch > 4 ? 1 : 0;
      g.fillStyle = '#24303d';
      for (let i = 0; i < K; i++) if (!d.blocks[i]) g.fillRect((i % cols) * cw, Math.floor(i / cols) * ch, cw - gap, ch - gap);
      g.fillStyle = '#43f5a5';
      for (let i = 0; i < K; i++) if (d.blocks[i]) g.fillRect((i % cols) * cw, Math.floor(i / cols) * ch, cw - gap, ch - gap);
    }

    async _finish() {
      this.finishing = true;
      const d = this.decoder;
      const secs = (performance.now() - this.firstAt) / 1000;
      try {
        const payload = d.result();
        const file = await LB.unpackFile(payload);
        this.stop();
        this.onDone({ file, secs, payloadSize: d.totalLen, frames: d.received, blocks: d.K });
      } catch (err) {
        this.els.msg.textContent = err.message + ' Starting again…';
        this.reset();
      }
    }
  }

  window.LBReceiver = { Receiver };
})();

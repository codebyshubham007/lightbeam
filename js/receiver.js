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

    async _tick() {
      if (!this.running) return;
      try {
        if (this.els.video.readyState >= 2) await this._scan();
      } catch (err) {
        console.error(err);
      }
      this._schedule();
    }

    /** Grab the centre square (what the on-screen target shows). */
    _grab(maxSide) {
      const v = this.els.video;
      const vw = v.videoWidth, vh = v.videoHeight;
      if (!vw || !vh) return null;
      const side = Math.floor(Math.min(vw, vh) * 0.86);
      const S = Math.min(side, maxSide);
      if (this.canvas.width !== S) this.canvas.width = this.canvas.height = S;
      this.ctx.drawImage(v, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, S, S);
      return S;
    }

    async _decodeImage(source, S, imageData) {
      if (this.detector) {
        const codes = await this.detector.detect(source);
        return codes.map((c) => c.rawValue);
      }
      const r = jsQR(imageData.data, S, S, { inversionAttempts: 'dontInvert' });
      return r ? [r.data] : [];
    }

    async _tryBw(S) {
      const img = this.detector ? null : this.ctx.getImageData(0, 0, S, S);
      return this._decodeImage(this.canvas, S, img);
    }

    /** 8-colour mode: split red, green and blue into three grey images. */
    async _tryRgb(S) {
      const src = this.ctx.getImageData(0, 0, S, S).data;
      if (this.chan.width !== S) this.chan.width = this.chan.height = S;
      const texts = [];
      for (let ch = 0; ch < 3; ch++) {
        const img = this.chanCtx.createImageData(S, S);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          const v = src[i + ch];
          d[i] = d[i + 1] = d[i + 2] = v;
          d[i + 3] = 255;
        }
        if (this.detector) {
          this.chanCtx.putImageData(img, 0, 0);
          texts.push(...(await this.detector.detect(this.chan)).map((c) => c.rawValue));
        } else {
          const r = jsQR(d, S, S, { inversionAttempts: 'dontInvert' });
          if (r) texts.push(r.data);
        }
      }
      return texts;
    }

    async _scan() {
      const mode = this.els.mode.value;
      // jsQR is pure JavaScript, so give it a smaller picture than the
      // built-in scanner to keep the frame rate up.
      const S = this._grab(this.detector ? 1100 : 720);
      if (!S) return;
      this.scans++;
      const now = performance.now();
      this.scanWindow.push(now);
      while (this.scanWindow.length && now - this.scanWindow[0] > 2000) this.scanWindow.shift();

      let order;
      if (mode === 'bw') order = ['bw'];
      else if (mode === 'rgb') order = ['rgb'];
      else order = this.locked ? [this.locked] : ['bw', 'rgb'];

      let got = 0;
      for (const m of order) {
        const texts = m === 'bw' ? await this._tryBw(S) : await this._tryRgb(S);
        for (const t of texts) if (this._handleText(t)) got++;
        if (got) { this.locked = m; break; }
      }
      if (got) this.misses = 0;
      else if (++this.misses > 20) this.locked = null;
      this.els.aim.classList.toggle('hit', got > 0);
      if (this.decoder && (this.scans % 3 === 0 || this.decoder.done)) this._ui();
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
      this.els.bar.style.width = (frac * 100).toFixed(1) + '%';
      this.els.stats.innerHTML =
        `<span class="big">${Math.floor(frac * 100)}%</span>` +
        `<span><b>${fmtRate(rate)}</b></span>` +
        `<span>${d.solved}/${d.K} blocks unlocked · ${fmtBytes(d.totalLen)}</span>` +
        `<span>${d.received} frames caught</span>` +
        `<span>${secs.toFixed(1)} s${eta && frac < 1 ? ` · ~${fmtTime(eta)} left` : ''}</span>` +
        `<span>camera ${scanFps.toFixed(0)} scans/s${this.locked === 'rgb' ? ' · 8-colour' : ''}</span>`;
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

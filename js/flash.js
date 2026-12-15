/* Flashlight mode UI: blink a message, or watch the blinks with a camera. */
(function () {
  'use strict';

  const { escapeHtml } = window.LBSender;
  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();

  function fmtDuration(ms) {
    const s = ms / 1000;
    if (s < 60) return s.toFixed(s < 10 ? 1 : 0) + ' s';
    return Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
  }

  // ------------------------------------------------------------ torch
  /**
   * The phone flashlight, through the camera API. Only some browsers allow
   * this (Chrome on most Android phones); iPhones do not.
   */
  class Torch {
    async open() {
      if (this.track) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('This browser cannot reach the camera or flashlight here (it needs https).');
      }
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      this.track = this.stream.getVideoTracks()[0];
      // Some phones only switch the torch while the camera is actually running.
      this.video = document.createElement('video');
      this.video.muted = true;
      this.video.playsInline = true;
      this.video.srcObject = this.stream;
      await this.video.play().catch(() => {});
      const caps = this.track.getCapabilities ? this.track.getCapabilities() : {};
      if (!caps.torch) {
        this.close();
        throw new Error('This phone or browser does not let web pages control the flashlight. Use "Screen flash" instead.');
      }
      this.on = false;
    }

    async set(on) {
      await this.track.applyConstraints({ advanced: [{ torch: on }] });
      this.on = on;
    }

    close() {
      if (this.track) { try { this.track.applyConstraints({ advanced: [{ torch: false }] }); } catch (_) { /* ignore */ } }
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = this.track = this.video = null;
    }

    /** Average time the browser takes to switch the torch, in ms. */
    async measure(times = 10) {
      await this.open();
      const lat = [];
      for (let i = 0; i < times; i++) {
        const t0 = performance.now();
        await this.set(i % 2 === 0);
        lat.push(performance.now() - t0);
      }
      await this.set(false);
      lat.sort((a, b) => a - b);
      return lat[Math.floor(lat.length / 2)];
    }
  }

  // ------------------------------------------------------------ sender
  class FlashSender {
    constructor() {
      this.torch = new Torch();
      this.running = false;
    }

    async start({ text, T, repeat, source }) {
      this.stop();
      const bytes = enc.encode(text);
      this.bits = LBFlash.encode(bytes);
      this.gap = Math.max(12, Math.ceil(1500 / T)); // dark pause between repeats
      this.seq = this.bits.concat(new Array(repeat ? this.gap : 12).fill(0));
      this.T = T;
      this.repeat = repeat;
      this.source = source;
      this.text = text;
      this.charOfByte = byteToCharMap(text);
      if (source === 'torch') await this.torch.open();
      this.running = true;
      this.level = 0;
      this.wanted = 0;
      this.busy = false;
      this.passes = 0;
      this.t0 = performance.now() + 400;
      this.startedAt = this.t0;
      document.body.classList.toggle('flashing', source === 'screen');
      this._lastUi = -1;
      this._loop();
      try { if ('wakeLock' in navigator) this.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* optional */ }
    }

    stop() {
      this.running = false;
      clearTimeout(this.timer);
      document.body.classList.remove('flashing');
      $('flash-screen').style.background = '#000';
      this.torch.close();
      if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
    }

    _loop() {
      if (!this.running) return;
      const now = performance.now();
      let i = Math.floor((now - this.t0) / this.T);
      if (i >= this.seq.length) {
        if (!this.repeat) {
          this._setLevel(0);
          this.running = false;
          this._ui(this.seq.length - 1, true);
          return;
        }
        this.t0 += this.seq.length * this.T;
        this.passes++;
        i -= this.seq.length;
      }
      const level = i >= 0 ? this.seq[i] : 0;
      this._setLevel(level);
      if (i !== this._lastUi) { this._lastUi = i; this._ui(i, false); }
      const next = this.t0 + (i + 1) * this.T;
      this.timer = setTimeout(() => this._loop(), Math.max(1, next - performance.now()));
    }

    _setLevel(level) {
      this.wanted = level;
      $('lamp').classList.toggle('on', !!level);
      if (this.source === 'screen') {
        $('flash-screen').style.background = level ? '#fff' : '#000';
        this.level = level;
        return;
      }
      this._pushTorch();
    }

    /** Never overlap two torch calls; always end at the latest wanted state. */
    async _pushTorch() {
      if (this.busy || this.wanted === this.level || !this.torch.track) return;
      this.busy = true;
      const target = this.wanted;
      try { await this.torch.set(!!target); this.level = target; } catch (_) { /* keep going */ }
      this.busy = false;
      if (this.running && this.wanted !== this.level) this._pushTorch();
    }

    _ui(i, finished) {
      const pre = LBFlash.PRE_ON + LBFlash.PRE_OFF;
      const nBytes = enc.encode(this.text).length;
      const totalFrames = nBytes + 3;
      let frame = -1, bitInFrame = -1, label = 'warming up';
      if (i < 0) label = 'get ready';
      else if (i < pre) label = 'preamble (sync)';
      else if (i < this.bits.length) {
        frame = Math.floor((i - pre) / 10);
        bitInFrame = (i - pre) % 10;
        label = frame === 0 ? 'start byte' : frame === 1 ? 'length byte' : frame === totalFrames - 1 ? 'checksum' : `byte ${frame - 1} of ${nBytes}`;
      } else label = finished ? 'done' : 'pause before repeat';

      // Message with the current character highlighted.
      const dataByte = frame >= 2 && frame < totalFrames - 1 ? frame - 2 : -1;
      const curChar = dataByte >= 0 ? this.charOfByte[dataByte] : -1;
      const sentAll = i >= this.bits.length - 10;
      const chars = Array.from(this.text);
      $('flash-msg').innerHTML = chars.map((c, k) => {
        const cls = k === curChar ? 'now' : (sentAll || (curChar >= 0 && k < curChar)) ? 'done' : '';
        return `<span class="${cls}">${escapeHtml(c)}</span>`;
      }).join('');

      // The 10 bits of the current byte: start, 8 data bits, stop.
      if (frame >= 0) {
        const base = pre + frame * 10;
        $('bitstrip').innerHTML = this.bits.slice(base, base + 10).map((b, k) =>
          `<span class="${b ? 'one' : ''} ${k === bitInFrame ? 'cur' : ''} ${k === 0 || k === 9 ? 'ctl' : ''}" title="${k === 0 ? 'start bit' : k === 9 ? 'stop bit' : 'data bit ' + (k - 1)}">${b}</span>`).join('');
      } else $('bitstrip').innerHTML = '';

      const msgMs = this.bits.length * this.T;
      $('fsend-stats').innerHTML =
        `<span class="big">${(1000 / this.T).toFixed(1)} bits/s</span>` +
        `<span><b>${escapeHtml(label)}</b></span>` +
        `<span>${nBytes} bytes → ${this.bits.length} bits</span>` +
        `<span>one message takes ${fmtDuration(msgMs)}</span>` +
        (this.repeat ? `<span>sent ${this.passes}×</span>` : '');
    }
  }

  /** For each UTF-8 byte of `text`, the index of the character it belongs to. */
  function byteToCharMap(text) {
    const map = [];
    Array.from(text).forEach((ch, k) => { for (let n = enc.encode(ch).length; n > 0; n--) map.push(k); });
    return map;
  }

  // ------------------------------------------------------------ receiver
  class FlashReceiver {
    constructor() {
      this.canvas = document.createElement('canvas');
      this.canvas.width = 64; this.canvas.height = 48;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
      this.running = false;
      this.hist = new Uint32Array(256);
    }

    async start() {
      this.stop();
      this.samples = [];
      this.live = [];
      this.count = 0;
      this.decoder = new LBFlash.FlashDecoder({
        onByte: () => this._live(),
        onMessage: (m) => this._message(m),
        onError: (e) => { this.lastError = e; $('flive').textContent = ''; },
      });
      const video = $('fvideo');
      const msg = $('fcam-msg');
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        msg.textContent = 'The camera needs the app to be opened over https or localhost.';
        return;
      }
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, frameRate: { ideal: 60 }, width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
      } catch (err) {
        msg.textContent = err.name === 'NotAllowedError' ? 'Camera permission was denied.' : 'Could not open the camera: ' + err.message;
        return;
      }
      video.srcObject = this.stream;
      await video.play().catch(() => {});
      const fps = this.stream.getVideoTracks()[0].getSettings().frameRate;
      msg.textContent = `Watching for light${fps ? ` · camera ${Math.round(fps)} fps` : ''}`;
      this.running = true;
      this.startedAt = performance.now();
      try { if ('wakeLock' in navigator) this.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* optional */ }
      this._schedule();
    }

    stop() {
      this.running = false;
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      $('fvideo').srcObject = null;
      if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
    }

    _schedule() {
      if (!this.running) return;
      const v = $('fvideo');
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now, meta) => this._frame(meta.captureTime || meta.presentationTime || now));
      else requestAnimationFrame((now) => this._frame(now));
    }

    /**
     * Brightness of a frame: the average of its brightest 10% of pixels. That
     * follows the light spot wherever it is in the picture, and is not fooled
     * when auto-exposure darkens everything else.
     */
    _brightness() {
      const v = $('fvideo');
      if (v.readyState < 2) return null;
      this.ctx.drawImage(v, 0, 0, 64, 48);
      const d = this.ctx.getImageData(0, 0, 64, 48).data;
      const h = this.hist;
      h.fill(0);
      for (let i = 0; i < d.length; i += 4) h[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
      let want = Math.ceil((64 * 48) / 10), sum = 0, n = 0;
      for (let b = 255; b >= 0 && want > 0; b--) {
        const take = Math.min(h[b], want);
        sum += take * b; n += take; want -= take;
      }
      return n ? sum / n : 0;
    }

    _frame(t) {
      if (!this.running) return;
      const v = this._brightness();
      if (v !== null) {
        this.decoder.push(t, v);
        this.samples.push([t, v, this.decoder.level]);
        while (this.samples.length && t - this.samples[0][0] > 5000) this.samples.shift();
        if (++this.count % 2 === 0) { this._draw(t); this._stats(); }
      }
      this._schedule();
    }

    _live() {
      const d = this.decoder;
      const data = Uint8Array.from(d.bytes.slice(2));
      $('flive').textContent = new TextDecoder().decode(data) + (d.len ? ` (${data.length}/${d.len})` : '');
    }

    _message(m) {
      const text = new TextDecoder().decode(m.data);
      const secs = (performance.now() - m.startT) / 1000;
      const li = document.createElement('li');
      li.innerHTML = `<b></b><small>✓ checksum OK · ${m.data.length} bytes · ${m.bitsPerSecond.toFixed(1)} bits/s (${Math.round(m.T)} ms per bit) · ${secs.toFixed(1)} s</small>`;
      li.querySelector('b').textContent = text;
      const list = $('fmessages');
      if (list.firstChild && list.firstChild.dataset.text === text) {
        // Same message repeated: just count it.
        const c = +(list.firstChild.dataset.count || 1) + 1;
        list.firstChild.dataset.count = c;
        list.firstChild.querySelector('small').textContent += ` · received ${c}×`;
      } else {
        li.dataset.text = text;
        list.prepend(li);
      }
      $('flive').textContent = '';
      this.lastError = null;
    }

    _stats() {
      const d = this.decoder;
      const state = {
        nolight: 'No blinking light seen yet',
        hunt: 'Light seen, waiting for the start signal',
        data: `Receiving at ${(1000 / d.T).toFixed(1)} bits/s (${Math.round(d.T)} ms per bit)`,
      }[d.state];
      $('frecv-stats').innerHTML = `<span><b>${state}</b></span>` +
        `<span>contrast ${Math.max(0, Math.round(d.hi - d.lo))}</span>` +
        (this.lastError ? `<span class="warn-text">last try: ${escapeHtml(this.lastError)}, waiting for the repeat</span>` : '');
    }

    /** Brightness over the last 5 s, the threshold, and the 0/1 decision. */
    _draw(now) {
      const c = $('wave');
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr);
      if (!W || !H) return;
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      const g = c.getContext('2d');
      g.clearRect(0, 0, W, H);
      const x = (t) => W - ((now - t) / 5000) * W;
      const y = (v) => H - 6 - (v / 255) * (H - 12);
      // 0/1 decision as shaded bands.
      g.fillStyle = 'rgba(255, 209, 102, .16)';
      let runStart = null;
      this.samples.forEach(([t, , lv], i) => {
        if (lv && runStart === null) runStart = t;
        const last = i === this.samples.length - 1;
        if (runStart !== null && (!lv || last)) {
          const x0 = Math.floor(x(runStart));
          g.fillRect(x0, 0, Math.ceil(x(t)) - x0, H);
          runStart = null;
        }
      });
      const d = this.decoder;
      if (d.state !== 'nolight') {
        g.strokeStyle = 'rgba(255,255,255,.35)';
        g.setLineDash([5 * dpr, 5 * dpr]);
        g.beginPath(); g.moveTo(0, y(d.mid)); g.lineTo(W, y(d.mid)); g.stroke();
        g.setLineDash([]);
      }
      g.strokeStyle = '#ffd166';
      g.lineWidth = 2 * dpr;
      g.beginPath();
      this.samples.forEach(([t, v], i) => (i ? g.lineTo(x(t), y(v)) : g.moveTo(x(t), y(v))));
      g.stroke();
    }
  }

  // ------------------------------------------------------------ wiring
  const sender = new FlashSender();
  const receiver = new FlashReceiver();
  let source = 'torch';
  let T = 150;

  function setSource(src) {
    source = src;
    document.querySelectorAll('#flash-source .preset').forEach((b) => b.classList.toggle('active', b.dataset.src === src));
    $('torch-row').hidden = src !== 'torch';
    estimate();
  }
  document.querySelectorAll('#flash-source .preset').forEach((b) => b.addEventListener('click', () => setSource(b.dataset.src)));
  document.querySelectorAll('#flash-speed .preset').forEach((b) => b.addEventListener('click', () => {
    T = +b.dataset.t;
    document.querySelectorAll('#flash-speed .preset').forEach((x) => x.classList.toggle('active', x === b));
    estimate();
  }));
  $('flash-text').addEventListener('input', estimate);
  $('flash-repeat').addEventListener('change', estimate);

  function estimate() {
    const text = $('flash-text').value;
    const n = enc.encode(text).length;
    $('flash-start').disabled = n === 0 || n > 255;
    if (!n) { $('flash-estimate').textContent = 'Type a message.'; return; }
    if (n > 255) { $('flash-estimate').innerHTML = '<span class="warn">Too long: 255 bytes at most.</span>'; return; }
    const bits = LBFlash.slotsFor(n);
    const qrBytesPerSec = 3000; // Motion QR, Normal preset
    $('flash-estimate').innerHTML =
      `<b>${n} bytes</b> → ${bits} light pulses (${n * 8} data bits plus sync, start/stop bits and checksum)` +
      `<br>At <b>${(1000 / T).toFixed(1)} bits/s</b> one message takes <b>${fmtDuration(bits * T)}</b>.` +
      ` Motion QR would send it in about ${Math.max(0.1, n / qrBytesPerSec).toFixed(1)} s.`;
  }

  $('torch-test').addEventListener('click', async () => {
    const out = $('torch-status');
    out.textContent = 'Testing…';
    try {
      const ms = await sender.torch.measure();
      sender.torch.close();
      const pick = [100, 150, 250].find((t) => t >= ms * 3) || 250;
      out.textContent = `Your flashlight switches in about ${Math.round(ms)} ms. Suggested speed: ${pick} ms per bit.`;
      const btn = document.querySelector(`#flash-speed .preset[data-t="${pick}"]`);
      if (btn) btn.click();
    } catch (err) {
      sender.torch.close();
      out.textContent = err.message;
      if (/Screen flash/.test(err.message)) setSource('screen');
    }
  });

  $('flash-start').addEventListener('click', async () => {
    const text = $('flash-text').value;
    try {
      window.LBApp.show('v-fbeam');
      await sender.start({ text, T, repeat: $('flash-repeat').checked, source });
    } catch (err) {
      history.back();
      $('torch-status').textContent = err.message;
      if (/Screen flash/.test(err.message)) setSource('screen');
    }
  });
  $('flash-stop').addEventListener('click', () => history.back());

  estimate();

  window.LBFlashUI = {
    enter(id) { if (id === 'v-frecv') receiver.start(); },
    leave(id) {
      if (id === 'v-fbeam') sender.stop();
      if (id === 'v-frecv') receiver.stop();
    },
  };
})();

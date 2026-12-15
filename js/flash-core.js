/*
 * Flashlight link: send a short message by blinking a light, receive it by
 * watching brightness with a camera. No DOM code here, so Node can test it.
 *
 * Time is cut into equal slots of T milliseconds; in each slot the light is
 * ON (1) or OFF (0). A message on the air looks like:
 *
 *   ████████████ ___ [A5] [len] [data ...] [crc8]
 *   preamble: ON 12T, OFF 3T. The receiver measures it to learn T, so the
 *   two phones never need to agree on a speed in advance.
 *
 * Each byte is sent like an old serial port (UART): a start bit (ON), the
 * eight data bits lowest first, and a stop bit (OFF). Every start bit is a
 * fresh OFF→ON edge, so small timing errors never pile up.
 *
 * The receiver does not sample at fixed times. It measures how long each ON
 * and OFF stretch lasts and divides by T ("run-length decoding"), which
 * copes with a jittery 30 fps camera and a flashlight that is slow to react.
 */
(function (root) {
  'use strict';

  const MAGIC = 0xa5;
  const PRE_ON = 12;
  const PRE_OFF = 3;

  function crc8(bytes) {
    let c = 0;
    for (const b of bytes) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
    }
    return c;
  }

  function frameBits(b, out) {
    out.push(1);
    for (let k = 0; k < 8; k++) out.push((b >> k) & 1);
    out.push(0);
  }

  /** Message bytes (1..255) → array of 0/1 slots, including the preamble. */
  function encode(bytes) {
    if (!bytes.length || bytes.length > 255) throw new Error('Message must be 1 to 255 bytes');
    const bits = [];
    for (let i = 0; i < PRE_ON; i++) bits.push(1);
    for (let i = 0; i < PRE_OFF; i++) bits.push(0);
    const body = [bytes.length, ...bytes];
    for (const b of [MAGIC, ...body, crc8(body)]) frameBits(b, bits);
    return bits;
  }

  /** Slots needed for a message of n bytes (without the repeat gap). */
  function slotsFor(n) {
    return PRE_ON + PRE_OFF + (n + 3) * 10;
  }

  /**
   * Turns brightness samples (time in ms, value 0..255) into messages.
   * Read its fields to draw the UI: level, mid, hi, lo, state, T, bytes, len.
   */
  class FlashDecoder {
    constructor({ onMessage, onError, onByte } = {}) {
      this.onMessage = onMessage || (() => {});
      this.onError = onError || (() => {});
      this.onByte = onByte || (() => {});
      this.win = []; // recent samples, for the adaptive threshold
      this.level = 0;
      this.prev = null;
      this.edgeT = null;
      this.state = 'nolight';
      this.T = 0;
      this.skew = 0;
      this.cand = 0;
      this.candOn = 0;
      this.errors = 0;
      this._resetMessage();
    }

    _resetMessage() {
      this.bits = [];
      this.pos = 0;
      this.bytes = [];
      this.len = 0;
      this.startT = 0;
    }

    push(t, v) {
      // Threshold halfway between the brightest and darkest of the last 3 s.
      this.win.push([t, v]);
      while (this.win.length && t - this.win[0][0] > 3000) this.win.shift();
      let hi = -1, lo = 256;
      for (const [, x] of this.win) { if (x > hi) hi = x; if (x < lo) lo = x; }
      this.hi = hi; this.lo = lo;
      const contrast = hi - lo;
      const mid = (hi + lo) / 2;
      this.mid = mid;
      if (contrast < 12) {
        if (this.state !== 'nolight') { this.state = 'nolight'; this._resetMessage(); }
        this.level = 0;
        this.prev = [t, v];
        this.edgeT = null;
        return;
      }
      if (this.state === 'nolight') this.state = 'hunt';

      // Hysteresis: a sample must clearly cross the middle to flip the level.
      const h = contrast * 0.12;
      let level = this.level;
      if (v > mid + h) level = 1; else if (v < mid - h) level = 0;

      if (level !== this.level && this.prev) {
        // When exactly did it cross the middle? A half-lit frame may already
        // sit past the middle, so step back to the last pair that straddles
        // it, then interpolate between those two samples.
        let [t0, v0] = this.prev;
        let [t1, v1] = [t, v];
        const past = (x) => (level ? x > mid : x < mid);
        if (past(v0) && this.prev2) { [t1, v1] = [t0, v0]; [t0, v0] = this.prev2; }
        const frac = v1 === v0 ? 0.5 : Math.min(1, Math.max(0, (mid - v0) / (v1 - v0)));
        const te = t0 + frac * (t1 - t0);
        if (this.edgeT !== null) this._run(this.level, te - this.edgeT);
        this.edgeT = te;
        this.level = level;
      } else if (this.state === 'data' && this.level === 0 && this.edgeT !== null && t - this.edgeT > 11 * this.T) {
        // Long darkness after the last byte: close the run so it can finish.
        this._run(0, 11 * this.T);
        this.edgeT = null;
      }
      this.prev2 = this.prev;
      this.prev = [t, v];
    }

    _run(level, dur) {
      if (this.state === 'hunt') {
        if (level === 1) {
          const T = dur / PRE_ON;
          this.cand = T >= 30 && T <= 600 ? T : 0;
          this.candOn = dur;
        } else if (this.cand) {
          const r = dur / this.cand;
          if (r >= 2 && r <= 4.6) {
            // ON+OFF together is exact even if the light is slower to turn
            // on than off; the leftover tells us that skew, which we then
            // remove from every later run.
            this.T = (this.candOn + dur) / (PRE_ON + PRE_OFF);
            this.skew = PRE_ON * this.T - this.candOn;
            this.state = 'data';
            this._resetMessage();
            this.startT = this.prev ? this.prev[0] : 0;
          }
          this.cand = 0;
        }
        return;
      }
      if (this.state !== 'data') return;
      const fixed = level ? dur + this.skew : dur - this.skew;
      const n = Math.max(1, Math.round(fixed / this.T));
      for (let i = 0; i < n; i++) this.bits.push(level);
      while (this.state === 'data' && this.bits.length - this.pos >= 10) {
        const f = this.bits.slice(this.pos, this.pos + 10);
        this.pos += 10;
        if (f[0] !== 1 || f[9] !== 0) return this._fail('timing (framing) error');
        let b = 0;
        for (let k = 0; k < 8; k++) b |= f[1 + k] << k;
        this._byte(b);
      }
    }

    _byte(b) {
      const i = this.bytes.length;
      if (i === 0 && b !== MAGIC) return this._fail('lost the start');
      if (i === 1 && b === 0) return this._fail('bad length');
      this.bytes.push(b);
      if (i >= 2) this.onByte(b, this);
      this.len = this.bytes.length > 1 ? this.bytes[1] : 0;
      if (this.len && this.bytes.length === this.len + 3) {
        const body = this.bytes.slice(1, -1);
        const ok = crc8(body) === this.bytes[this.bytes.length - 1];
        const data = Uint8Array.from(body.slice(1));
        const T = this.T;
        this.state = 'hunt';
        if (ok) this.onMessage({ data, T, bitsPerSecond: 1000 / T, startT: this.startT });
        else { this.errors++; this.onError('checksum failed: message damaged'); }
        this._resetMessage();
      }
    }

    _fail(reason) {
      this.errors++;
      this.state = 'hunt';
      this._resetMessage();
      this.onError(reason);
    }
  }

  const LBFlash = { encode, slotsFor, crc8, FlashDecoder, MAGIC, PRE_ON, PRE_OFF };
  if (typeof module !== 'undefined' && module.exports) module.exports = LBFlash;
  root.LBFlash = LBFlash;
})(typeof self !== 'undefined' ? self : globalThis);

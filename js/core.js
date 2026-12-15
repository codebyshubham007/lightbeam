/*
 * LightBeam core: everything needed to turn a file into an endless stream of
 * QR-sized packets and back again. No DOM code lives here, so it also runs in
 * Node for the tests.
 *
 *   file ──pack──▶ payload bytes ──Encoder──▶ packets ──Base45──▶ QR text
 *   QR text ──Base45──▶ packet ──Decoder──▶ payload bytes ──unpack──▶ file
 *
 * The Encoder is a Luby Transform (LT) fountain code: each packet is the XOR
 * of a random handful of file blocks. The receiver can rebuild the file from
 * ANY set of packets slightly larger than the file, so missed frames never
 * matter and nobody waits for "frame 37" to come round again.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- CRC32
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // ---------------------------------------------------------------- Base45
  // RFC 9285. Its 45 characters are exactly the QR "alphanumeric" set, which
  // packs 5.5 bits per character, so binary data costs only ~3% extra and
  // every scanner returns it as plain ASCII (no byte-mode charset surprises).
  const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  const B45_LOOKUP = (() => {
    const m = new Int16Array(128).fill(-1);
    for (let i = 0; i < B45.length; i++) m[B45.charCodeAt(i)] = i;
    return m;
  })();

  function base45Encode(bytes) {
    let out = '';
    let i = 0;
    for (; i + 1 < bytes.length; i += 2) {
      let n = bytes[i] * 256 + bytes[i + 1];
      const c = n % 45; n = (n - c) / 45;
      const d = n % 45; const e = (n - d) / 45;
      out += B45[c] + B45[d] + B45[e];
    }
    if (i < bytes.length) {
      const n = bytes[i];
      out += B45[n % 45] + B45[(n - (n % 45)) / 45];
    }
    return out;
  }

  /** Returns a Uint8Array, or null if the text is not valid Base45. */
  function base45Decode(str) {
    const len = str.length;
    if (len % 3 === 1) return null;
    const out = new Uint8Array(Math.floor(len / 3) * 2 + (len % 3 === 2 ? 1 : 0));
    const val = (k) => {
      const code = str.charCodeAt(k);
      return code < 128 ? B45_LOOKUP[code] : -1;
    };
    let o = 0;
    let i = 0;
    for (; i + 2 < len; i += 3) {
      const c = val(i), d = val(i + 1), e = val(i + 2);
      if (c < 0 || d < 0 || e < 0) return null;
      const n = c + d * 45 + e * 2025;
      if (n > 0xffff) return null;
      out[o++] = n >> 8;
      out[o++] = n & 0xff;
    }
    if (i < len) {
      const c = val(i), d = val(i + 1);
      if (c < 0 || d < 0) return null;
      const n = c + d * 45;
      if (n > 0xff) return null;
      out[o++] = n;
    }
    return out;
  }

  // ---------------------------------------------------------------- PRNG
  // Sender and receiver must pick the SAME blocks for a packet, on different
  // browsers and CPUs. mulberry32 is pure 32-bit integer maths, so it is
  // bit-identical everywhere.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0; // uint32
    };
  }

  // ln(x) from the integer bit length only. Math.log is allowed to differ by
  // one bit between browsers, which could make two devices disagree about a
  // packet; this approximation is exact and deterministic, and the degree
  // distribution does not need more precision than this.
  function ilog(x) {
    const n = Math.max(1, Math.floor(x));
    return Math.LN2 * (32 - Math.clz32(n));
  }

  /**
   * Robust soliton degree distribution, as integer cumulative weights out of
   * 2^31 so that sampling uses integer comparisons only.
   */
  function degreeTable(K) {
    if (K <= 1) return Uint32Array.of(0, 0x80000000);
    const c = 0.1, delta = 0.5;
    const R = Math.max(1, c * ilog(K / delta) * Math.sqrt(K));
    const w = new Float64Array(K + 1);
    w[1] = 1 / K;
    for (let d = 2; d <= K; d++) w[d] = 1 / (d * (d - 1));
    const pivot = Math.max(1, Math.min(K, Math.floor(K / R)));
    for (let d = 1; d < pivot; d++) w[d] += R / (d * K);
    w[pivot] += Math.max(0, (R * ilog(R / delta)) / K);
    let sum = 0;
    for (let d = 1; d <= K; d++) sum += w[d];
    const cdf = new Uint32Array(K + 1);
    let acc = 0;
    for (let d = 1; d <= K; d++) {
      acc += w[d];
      cdf[d] = Math.min(0x80000000, Math.round((acc / sum) * 0x80000000));
    }
    cdf[K] = 0x80000000;
    return cdf;
  }

  /**
   * Which source blocks packet `seed` is made of: a random LT mix. (There is
   * deliberately no "send each block once first" pass: visitors join mid-loop
   * and miss frames, and after such a pass most cheap packets only repeat
   * blocks they already have.)
   */
  function packetIndices(K, fileId, seed, cdf) {
    if (K === 1) return [0];
    const rng = mulberry32((fileId ^ Math.imul(seed, 0x9e3779b1)) >>> 0);
    const u = rng() >>> 1; // 0 .. 2^31-1
    let lo = 1, hi = K;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] > u) hi = mid; else lo = mid + 1;
    }
    const d = lo;
    if (d * 4 > K) {
      // Dense: partial Fisher-Yates.
      const arr = new Uint32Array(K);
      for (let i = 0; i < K; i++) arr[i] = i;
      for (let i = 0; i < d; i++) {
        const j = i + (rng() % (K - i));
        const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
      }
      return Array.from(arr.subarray(0, d));
    }
    const picked = new Set();
    while (picked.size < d) picked.add(rng() % K);
    return Array.from(picked);
  }

  function xorInto(dst, src) {
    for (let i = 0; i < dst.length; i++) dst[i] ^= src[i];
  }

  // ---------------------------------------------------------------- Packets
  // Packet layout (big-endian), then Base45 for the QR code:
  //   0  'L'   magic
  //   1  1     format version
  //   2  u32   fileId     random per transfer
  //   6  u32   totalLen   payload length in bytes
  //  10  u16   blockSize
  //  12  u32   seed       packet number
  //  16  u32   crc32      of the whole payload, checked at the end
  //  20  ...   blockSize bytes of XORed block data
  const MAGIC = 0x4c;
  const VERSION = 1;
  const HEADER = 20;

  function parsePacket(bytes) {
    if (!bytes || bytes.length < HEADER + 1) return null;
    if (bytes[0] !== MAGIC || bytes[1] !== VERSION) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const blockSize = v.getUint16(10);
    if (blockSize === 0 || bytes.length !== HEADER + blockSize) return null;
    const totalLen = v.getUint32(6);
    if (totalLen === 0) return null;
    return {
      fileId: v.getUint32(2),
      totalLen,
      blockSize,
      seed: v.getUint32(12),
      crc: v.getUint32(16),
      data: bytes.subarray(HEADER),
    };
  }

  class Encoder {
    constructor(payload, blockSize, fileId) {
      if (!payload.length) throw new Error('Nothing to send');
      this.payload = payload;
      this.blockSize = blockSize;
      this.fileId = fileId >>> 0;
      this.K = Math.ceil(payload.length / blockSize);
      this.crc = crc32(payload);
      this.cdf = degreeTable(this.K);
      this.blocks = [];
      for (let i = 0; i < this.K; i++) {
        const b = new Uint8Array(blockSize); // last block zero-padded
        b.set(payload.subarray(i * blockSize, (i + 1) * blockSize));
        this.blocks.push(b);
      }
    }

    packet(seed) {
      const out = new Uint8Array(HEADER + this.blockSize);
      const v = new DataView(out.buffer);
      out[0] = MAGIC;
      out[1] = VERSION;
      v.setUint32(2, this.fileId);
      v.setUint32(6, this.payload.length);
      v.setUint16(10, this.blockSize);
      v.setUint32(12, seed >>> 0);
      v.setUint32(16, this.crc);
      const data = out.subarray(HEADER);
      for (const i of packetIndices(this.K, this.fileId, seed, this.cdf)) xorInto(data, this.blocks[i]);
      return out;
    }

    /** The QR text for packet `seed`. */
    frame(seed) {
      return base45Encode(this.packet(seed));
    }
  }

  /**
   * Peeling decoder. A packet with one unknown block reveals that block; the
   * revealed block is XORed out of every waiting packet, which may leave them
   * with one unknown each, and so on, like peeling an onion.
   */
  class Decoder {
    constructor(first) {
      this.fileId = first.fileId;
      this.totalLen = first.totalLen;
      this.blockSize = first.blockSize;
      this.crc = first.crc;
      this.K = Math.ceil(this.totalLen / this.blockSize);
      this.cdf = degreeTable(this.K);
      this.blocks = new Array(this.K).fill(null);
      this.waiting = new Array(this.K).fill(null);
      this.solved = 0;
      this.seen = new Set();
      this.received = 0; // unique packets
    }

    matches(p) {
      return p.fileId === this.fileId && p.totalLen === this.totalLen &&
        p.blockSize === this.blockSize && p.crc === this.crc;
    }

    get done() {
      return this.solved === this.K;
    }

    /** Feed one parsed packet. Returns true if it was new. */
    add(p) {
      if (this.done || this.seen.has(p.seed)) return false;
      this.seen.add(p.seed);
      this.received++;
      const data = new Uint8Array(p.data); // copy: we XOR in place
      const rem = new Set();
      for (const i of packetIndices(this.K, this.fileId, p.seed, this.cdf)) {
        if (this.blocks[i]) xorInto(data, this.blocks[i]); else rem.add(i);
      }
      if (rem.size === 0) return true;
      if (rem.size === 1) {
        this._reveal(rem.values().next().value, data);
        return true;
      }
      const pkt = { rem, data };
      for (const i of rem) (this.waiting[i] || (this.waiting[i] = [])).push(pkt);
      this._maybeEliminate();
      return true;
    }

    /**
     * Peeling can stall with plenty of packets in hand, because none has a
     * single unknown left. Then we solve the leftover XOR equations directly
     * (Gaussian elimination over GF(2)). This cuts the extra frames needed
     * from ~35% to a few percent. Capped so a phone never freezes.
     */
    _maybeEliminate() {
      const unknown = this.K - this.solved;
      if (unknown < 2 || unknown > 1500) return;
      if (this._lastElim !== undefined && this.received - this._lastElim < Math.max(2, unknown * 0.03)) return;
      const rows = new Set();
      for (const list of this.waiting) if (list) for (const p of list) if (p.rem.size >= 2) rows.add(p);
      if (rows.size < unknown) return;
      this._lastElim = this.received;
      this._eliminate([...rows]);
    }

    _eliminate(pkts) {
      const cols = [];
      const colOf = new Map();
      for (let i = 0; i < this.K; i++) if (!this.blocks[i]) { colOf.set(i, cols.length); cols.push(i); }
      const U = cols.length;
      const W = (U + 31) >>> 5;
      const padded = (this.blockSize + 3) & ~3;
      const bits = [];
      const data = [];
      for (const p of pkts) {
        const b = new Uint32Array(W);
        for (const i of p.rem) { const c = colOf.get(i); b[c >>> 5] |= 1 << (c & 31); }
        const d = new Uint8Array(padded);
        d.set(p.data);
        bits.push(b);
        data.push(new Uint32Array(d.buffer));
      }
      const n = bits.length;
      const pivotRow = new Int32Array(U).fill(-1);
      let rank = 0;
      for (let c = 0; c < U; c++) {
        const w = c >>> 5, m = 1 << (c & 31);
        let r = rank;
        while (r < n && !(bits[r][w] & m)) r++;
        if (r === n) continue;
        [bits[r], bits[rank]] = [bits[rank], bits[r]];
        [data[r], data[rank]] = [data[rank], data[r]];
        const pb = bits[rank], pd = data[rank];
        for (let k = 0; k < n; k++) {
          if (k === rank || !(bits[k][w] & m)) continue;
          const kb = bits[k], kd = data[k];
          for (let x = w; x < W; x++) kb[x] ^= pb[x];
          for (let x = 0; x < kd.length; x++) kd[x] ^= pd[x];
        }
        pivotRow[c] = rank++;
      }
      // Gauss-Jordan leaves each pivot row with its own column plus only
      // free (non-pivot) columns. Rows with no free columns are solved.
      const isPivot = (c) => pivotRow[c] >= 0;
      for (let c = 0; c < U; c++) {
        const r = pivotRow[c];
        if (r < 0) continue;
        let solo = true;
        const b = bits[r];
        for (let x = 0; x < W && solo; x++) {
          let word = b[x];
          while (word) {
            const bit = 31 - Math.clz32(word);
            word &= ~(1 << bit);
            const cc = (x << 5) + bit;
            if (cc !== c && !isPivot(cc)) { solo = false; break; }
          }
        }
        if (solo && !this.blocks[cols[c]]) {
          this._reveal(cols[c], new Uint8Array(data[r].buffer, 0, this.blockSize).slice());
        }
      }
    }

    _reveal(index, data) {
      const queue = [[index, data]];
      while (queue.length) {
        const [i, block] = queue.pop();
        if (this.blocks[i]) continue;
        this.blocks[i] = block;
        this.solved++;
        const list = this.waiting[i];
        this.waiting[i] = null;
        if (!list) continue;
        for (const pkt of list) {
          if (!pkt.rem.has(i)) continue;
          xorInto(pkt.data, block);
          pkt.rem.delete(i);
          if (pkt.rem.size === 1) {
            const j = pkt.rem.values().next().value;
            pkt.rem.clear(); // retire it so it is never XORed again
            queue.push([j, pkt.data]);
          }
        }
      }
    }

    /** The rebuilt payload. Throws if the checksum does not match. */
    result() {
      if (!this.done) throw new Error('Not finished');
      const out = new Uint8Array(this.totalLen);
      for (let i = 0; i < this.K; i++) {
        const start = i * this.blockSize;
        out.set(this.blocks[i].subarray(0, Math.min(this.blockSize, this.totalLen - start)), start);
      }
      if (crc32(out) !== this.crc) throw new Error('Checksum mismatch: file is corrupted');
      return out;
    }
  }

  // ---------------------------------------------------------------- Files
  // Payload layout: flags u8 (bit0 = deflate) | nameLen u16 | name UTF-8 |
  //                 mimeLen u8 | mime | file data (maybe compressed)
  const ALREADY_COMPRESSED = /^(image\/(jpeg|png|webp|gif|avif|heic|heif)|video\/|audio\/|application\/(zip|gzip|x-7z|x-rar|pdf|vnd\.rar))/;

  async function streamBytes(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function packFile({ name, mime, data }) {
    const enc = new TextEncoder();
    let nameBytes = enc.encode(name || 'file');
    if (nameBytes.length > 200) nameBytes = nameBytes.subarray(0, 200);
    const mimeBytes = enc.encode((mime || 'application/octet-stream').slice(0, 100));
    let flags = 0;
    let body = data;
    if (typeof CompressionStream !== 'undefined' && data.length > 64 && !ALREADY_COMPRESSED.test(mime || '')) {
      try {
        const c = await streamBytes(data, new CompressionStream('deflate-raw'));
        if (c.length < data.length * 0.95) { body = c; flags |= 1; }
      } catch (_) { /* send uncompressed */ }
    }
    const out = new Uint8Array(1 + 2 + nameBytes.length + 1 + mimeBytes.length + body.length);
    let o = 0;
    out[o++] = flags;
    out[o++] = nameBytes.length >> 8;
    out[o++] = nameBytes.length & 0xff;
    out.set(nameBytes, o); o += nameBytes.length;
    out[o++] = mimeBytes.length;
    out.set(mimeBytes, o); o += mimeBytes.length;
    out.set(body, o);
    return { payload: out, compressed: !!(flags & 1), originalSize: data.length };
  }

  async function unpackFile(payload) {
    const dec = new TextDecoder();
    let o = 0;
    const flags = payload[o++];
    const nameLen = (payload[o] << 8) | payload[o + 1]; o += 2;
    const name = dec.decode(payload.subarray(o, o + nameLen)); o += nameLen;
    const mimeLen = payload[o++];
    const mime = dec.decode(payload.subarray(o, o + mimeLen)); o += mimeLen;
    let data = payload.subarray(o);
    if (flags & 1) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unzip the file. Update it and try again.');
      data = await streamBytes(data, new DecompressionStream('deflate-raw'));
    }
    return { name, mime, data, compressed: !!(flags & 1) };
  }

  const LB = {
    crc32, base45Encode, base45Decode, mulberry32, degreeTable, packetIndices,
    parsePacket, Encoder, Decoder, packFile, unpackFile, HEADER,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = LB;
  root.LB = LB;
})(typeof self !== 'undefined' ? self : globalThis);

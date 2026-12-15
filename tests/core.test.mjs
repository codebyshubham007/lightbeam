// Run with: node --test lightbeam/tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const LB = require('../js/core.js');

const enc = new TextEncoder();

test('Base45 matches RFC 9285 examples', () => {
  assert.equal(LB.base45Encode(enc.encode('AB')), 'BB8');
  assert.equal(LB.base45Encode(enc.encode('Hello!!')), '%69 VD92EX0');
  assert.equal(LB.base45Encode(enc.encode('base-45')), 'UJCLQE7W581');
  assert.equal(new TextDecoder().decode(LB.base45Decode('QED8WEX0')), 'ietf!');
});

test('Base45 rejects invalid text', () => {
  assert.equal(LB.base45Decode('GGW'), null); // 65536+ overflow
  assert.equal(LB.base45Decode('abc'), null); // lowercase not in set
  assert.equal(LB.base45Decode('A'), null); // bad length
});

test('Base45 round-trips random bytes', () => {
  for (let n = 0; n < 50; n++) {
    const b = new Uint8Array(n * 7 + (n % 3));
    for (let i = 0; i < b.length; i++) b[i] = (i * 131 + n * 17) & 0xff;
    assert.deepEqual(LB.base45Decode(LB.base45Encode(b)), b);
  }
});

function randomBytes(n, seed) {
  const r = LB.mulberry32(seed);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = r() & 0xff;
  return b;
}

/** Simulate a camera that misses `loss` of frames and joins at `startSeed`. */
function transfer(payload, blockSize, { loss = 0, startSeed = 0, seed = 1 } = {}) {
  const encd = new LB.Encoder(payload, blockSize, 0xdecaf000 + seed);
  const drop = LB.mulberry32(seed * 7919);
  let decoder = null;
  let shown = 0;
  for (let s = startSeed; s < startSeed + encd.K * 20 + 200; s++) {
    shown++;
    if ((drop() / 2 ** 32) < loss) continue;
    // Go through the full text path, as the QR code does.
    const p = LB.parsePacket(LB.base45Decode(encd.frame(s)));
    assert.ok(p, 'packet parses');
    decoder ||= new LB.Decoder(p);
    decoder.add(p);
    if (decoder.done) return { out: decoder.result(), K: encd.K, received: decoder.received, shown };
  }
  throw new Error(`did not finish: ${decoder?.solved}/${encd.K}`);
}

test('fountain code rebuilds files of many sizes with 40% frame loss', () => {
  for (const [size, block] of [[1, 120], [119, 120], [120, 120], [121, 120], [5000, 300], [40000, 550], [200000, 900]]) {
    const payload = randomBytes(size, size);
    const { out } = transfer(payload, block, { loss: 0.4, seed: size });
    assert.deepEqual(out, payload, `size ${size}`);
  }
});

test('a receiver that joins late still finishes', () => {
  const payload = randomBytes(30000, 3);
  const K = Math.ceil(30000 / 300);
  const r = transfer(payload, 300, { startSeed: K * 3, loss: 0.2, seed: 3 });
  assert.deepEqual(r.out, payload);
  const overhead = r.received / r.K - 1;
  console.log(`  late join: K=${r.K}, needed ${r.received} packets (+${(overhead * 100).toFixed(1)}%)`);
  assert.ok(overhead < 0.6, `overhead ${overhead}`);
});

test('overhead stays small whether the receiver joins early or late', () => {
  for (const [K, limit] of [[100, 0.25], [1000, 0.1]]) {
    let sum = 0;
    for (let t = 0; t < 10; t++) {
      const payload = randomBytes(K * 50, 100 + t);
      const r = transfer(payload, 50, { seed: 100 + t, loss: 0.3, startSeed: t * 997 });
      sum += r.received / r.K - 1;
    }
    console.log(`  K=${K}: average extra packets +${(sum * 10).toFixed(1)}%`);
    assert.ok(sum / 10 < limit);
  }
});

test('decoder detects corruption via CRC', () => {
  const payload = randomBytes(1000, 4);
  const e = new LB.Encoder(payload, 200, 42);
  const d = new LB.Decoder(LB.parsePacket(e.packet(0)));
  for (let s = 0; !d.done; s++) {
    const pk = e.packet(s);
    if (s === 0) pk[LB.HEADER + 5] ^= 1;
    d.add(LB.parsePacket(pk));
  }
  assert.throws(() => d.result(), /Checksum/);
});

test('packFile / unpackFile keep name, type and data, compressing text', async () => {
  const story = 'Once upon a time, a beam of light carried a story across the room. '.repeat(200);
  const data = enc.encode(story);
  const packed = await LB.packFile({ name: 'story-कहानी.txt', mime: 'text/plain', data });
  assert.ok(packed.compressed);
  assert.ok(packed.payload.length < data.length / 5);
  const r = transfer(packed.payload, 300, { loss: 0.3, seed: 11 });
  const file = await LB.unpackFile(r.out);
  assert.equal(file.name, 'story-कहानी.txt');
  assert.equal(file.mime, 'text/plain');
  assert.equal(new TextDecoder().decode(file.data), story);
});

test('images are not recompressed', async () => {
  const data = randomBytes(5000, 5);
  const packed = await LB.packFile({ name: 'a.jpg', mime: 'image/jpeg', data });
  assert.equal(packed.compressed, false);
  const file = await LB.unpackFile(packed.payload);
  assert.deepEqual(file.data, data);
});

test('degree table is valid and deterministic', () => {
  for (const K of [1, 2, 3, 10, 100, 1000, 5000]) {
    const a = LB.degreeTable(K);
    assert.equal(a[K], 0x80000000);
    for (let d = 2; d <= K; d++) assert.ok(a[d] >= a[d - 1]);
    assert.deepEqual(LB.degreeTable(K), a);
    for (let s = K; s < K + 50; s++) {
      const idx = LB.packetIndices(K, 77, s, a);
      assert.equal(new Set(idx).size, idx.length);
      assert.ok(idx.every((i) => i >= 0 && i < K));
    }
  }
});

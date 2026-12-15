// Run with: node --test lightbeam/tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../js/flash-core.js');
const LB = require('../js/core.js');

/**
 * Simulate a flashlight seen by a phone camera. The torch turns on `onLag` ms
 * late and off `offLag` ms late; the camera takes a frame every 1000/fps ms
 * (with jitter), each frame averaging the light over its exposure time; plus
 * sensor noise, room light and slow auto-exposure drift.
 */
function simulate(bits, T, opts = {}) {
  const { fps = 30, jitter = 4, onLag = 45, offLag = 20, exposure = 12, noise = 4,
    ambient = 40, bright = 200, drift = 0.15, repeat = 1, gapSlots = 20, seed = 1 } = opts;
  const rng = LB.mulberry32(seed);
  const rand = () => rng() / 2 ** 32;
  // Light on/off intervals in ms.
  const edges = []; // [time, level]
  let t = 300;
  for (let r = 0; r < repeat; r++) {
    let prev = 0;
    bits.forEach((b, i) => {
      if (b !== prev) edges.push([t + i * T + (b ? onLag : offLag), b]);
      prev = b;
    });
    if (prev) edges.push([t + bits.length * T + offLag, 0]);
    t += (bits.length + gapSlots) * T;
  }
  const end = t + 1500;
  const lightAt = (x) => {
    let lv = 0;
    for (const [et, l] of edges) { if (et > x) break; lv = l; }
    return lv;
  };
  const samples = [];
  for (let f = 0; f * (1000 / fps) < end; f++) {
    const ts = f * (1000 / fps) + (rand() - 0.5) * 2 * jitter;
    let on = 0;
    const steps = 6;
    for (let s = 0; s < steps; s++) on += lightAt(ts - exposure + (s * exposure) / steps);
    on /= steps;
    const ae = 1 - drift * Math.sin(ts / 2500); // slow exposure wander
    const v = Math.max(0, Math.min(255, (ambient + on * (bright - ambient)) * ae + (rand() - 0.5) * 2 * noise));
    samples.push([ts, v]);
  }
  return samples;
}

function receive(samples) {
  const got = [];
  const errors = [];
  const d = new F.FlashDecoder({ onMessage: (m) => got.push(m), onError: (e) => errors.push(e) });
  for (const [t, v] of samples) d.push(t, v);
  return { got, errors };
}

const text = (s) => new TextEncoder().encode(s);
const untext = (b) => new TextDecoder().decode(b);

test('CRC-8 known value', () => {
  assert.equal(F.crc8(text('123456789')), 0xf4); // CRC-8/SMBUS check value
});

test('encoding layout: preamble, then UART frames', () => {
  const bits = F.encode(text('A'));
  assert.equal(bits.length, F.slotsFor(1));
  assert.deepEqual(bits.slice(0, 15), [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0]);
  assert.deepEqual(bits.slice(15, 25), [1, 1, 0, 1, 0, 0, 1, 0, 1, 0]); // 0xA5 LSB first
});

for (const [T, fps] of [[250, 30], [150, 30], [100, 30], [66, 60]]) {
  test(`decodes a message at ${T} ms per bit with a ${fps} fps camera`, () => {
    const msg = 'Hello from the flashlight! नमस्ते 123';
    const { got, errors } = receive(simulate(F.encode(text(msg)), T, { fps, seed: T }));
    assert.equal(got.length, 1, `errors: ${errors.join(', ')}`);
    assert.equal(untext(got[0].data), msg);
    assert.ok(Math.abs(got[0].T - T) / T < 0.05, `measured T ${got[0].T}`);
  });
}

test('works with every byte value (long ON and OFF runs)', () => {
  const all = Uint8Array.from({ length: 255 }, (_, i) => (i * 97 + 3) & 0xff);
  all[0] = 0xff; all[1] = 0x00; all[2] = 0xff; all[3] = 0x80; all[4] = 0x01;
  const { got, errors } = receive(simulate(F.encode(all), 150, { seed: 7 }));
  assert.equal(got.length, 1, errors.join(', '));
  assert.deepEqual(got[0].data, all);
});

test('a receiver that starts mid-message catches the next repeat', () => {
  const bits = F.encode(text('repeat me'));
  const samples = simulate(bits, 120, { repeat: 2, seed: 3 });
  const late = samples.filter(([t]) => t > 300 + bits.length * 60); // join halfway
  const { got } = receive(late);
  assert.equal(got.length, 1);
  assert.equal(untext(got[0].data), 'repeat me');
});

test('too fast for the camera gives errors, never a wrong message', () => {
  const { got } = receive(simulate(F.encode(text('way too fast')), 40, { fps: 30, seed: 5 }));
  for (const m of got) assert.equal(untext(m.data), 'way too fast');
});

test('no light: no messages, no crash', () => {
  const samples = Array.from({ length: 300 }, (_, i) => [i * 33, 50 + (i % 3)]);
  const { got, errors } = receive(samples);
  assert.equal(got.length, 0);
  assert.equal(errors.length, 0);
});

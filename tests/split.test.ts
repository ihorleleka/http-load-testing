import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mulberry32 } from '../src/engine/prng.ts';
import { chooseWorkers, splitRate, splitUsers } from '../src/engine/split.ts';

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

test('splitUsers: floor plus remainder to the first workers', () => {
  assert.deepEqual(splitUsers(50, 4), [13, 13, 12, 12]);
  assert.deepEqual(splitUsers(8, 4), [2, 2, 2, 2]);
  assert.deepEqual(splitUsers(7, 1), [7]);
  assert.deepEqual(splitUsers(0, 3), [0, 0, 0]);
});

test('splitUsers: fewer users than workers', () => {
  const parts = splitUsers(3, 8);
  assert.equal(parts.length, 8);
  assert.equal(sum(parts), 3);
  assert.deepEqual(parts, [1, 1, 1, 0, 0, 0, 0, 0]);
});

test('splitUsers: rounds the level; negative, NaN and infinite levels give 0', () => {
  assert.deepEqual(splitUsers(10.4, 3), [4, 3, 3]);
  assert.deepEqual(splitUsers(10.6, 3), [4, 4, 3]);
  assert.deepEqual(splitUsers(-5, 3), [0, 0, 0]);
  assert.deepEqual(splitUsers(Number.NaN, 2), [0, 0]);
  assert.deepEqual(splitUsers(Number.POSITIVE_INFINITY, 2), [0, 0]);
});

test('splitUsers: workers must be an integer >= 1', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => splitUsers(10, bad), RangeError, `workers=${bad}`);
  }
});

test('splitUsers: sum equals round(level) for random inputs (seeded)', () => {
  const rnd = mulberry32(12345);
  for (let i = 0; i < 5000; i++) {
    const level = rnd() * 10000;
    const workers = 1 + Math.floor(rnd() * 64);
    const parts = splitUsers(level, workers);
    assert.equal(parts.length, workers);
    assert.equal(sum(parts), Math.round(level), `level=${level} workers=${workers}`);
    assert.ok(parts.every((p) => Number.isInteger(p) && p >= 0));
    assert.ok(Math.max(...parts) - Math.min(...parts) <= 1, 'shares differ by at most 1');
    for (let k = 1; k < parts.length; k++) assert.ok(parts[k - 1]! >= parts[k]!, 'non-increasing');
  }
});

test('splitUsers: rising level by 1 raises exactly one share by exactly 1, none ever decreases', () => {
  for (let workers = 1; workers <= 9; workers++) {
    let prev = splitUsers(0, workers);
    for (let level = 1; level <= 200; level++) {
      const next = splitUsers(level, workers);
      let raised = 0;
      for (let i = 0; i < workers; i++) {
        const d = next[i]! - prev[i]!;
        assert.ok(d === 0 || d === 1, `level=${level} workers=${workers} worker=${i} delta=${d}`);
        if (d === 1) raised++;
      }
      assert.equal(raised, 1, `level=${level} workers=${workers}`);
      prev = next;
    }
  }
});

test('splitRate: equal fractional shares', () => {
  assert.deepEqual(splitRate(10, 4), [2.5, 2.5, 2.5, 2.5]);
  assert.deepEqual(splitRate(0, 3), [0, 0, 0]);
  assert.deepEqual(splitRate(-3, 2), [0, 0]);
  assert.deepEqual(splitRate(Number.NaN, 2), [0, 0]);
});

test('splitRate: workers must be an integer >= 1', () => {
  for (const bad of [0, -2, 2.5, Number.NaN]) {
    assert.throws(() => splitRate(10, bad), RangeError, `workers=${bad}`);
  }
});

test('splitRate: sums to the rate within 1e-9 relative (seeded)', () => {
  const rnd = mulberry32(777);
  for (let i = 0; i < 2000; i++) {
    const rate = rnd() * 100000;
    const workers = 1 + Math.floor(rnd() * 64);
    const parts = splitRate(rate, workers);
    assert.equal(parts.length, workers);
    assert.ok(Math.abs(sum(parts) - rate) <= 1e-9 * Math.max(rate, 1), `rate=${rate} workers=${workers}`);
  }
});

test('chooseWorkers: auto', () => {
  assert.equal(chooseWorkers('auto', 50, 16), 1);
  assert.equal(chooseWorkers('auto', 99, 16), 1);
  assert.equal(chooseWorkers('auto', 100, 16), 1);
  assert.equal(chooseWorkers('auto', 250, 16), 3);
  assert.equal(chooseWorkers('auto', 5000, 4), 3);
  assert.equal(chooseWorkers('auto', 150, 1), 1);
  assert.equal(chooseWorkers('auto', 1_000_000, 1000), 64);
  assert.equal(chooseWorkers('auto', 5000, 0), 1);
  assert.equal(chooseWorkers('auto', 5000, Number.NaN), 1);
  assert.equal(chooseWorkers('auto', Number.NaN, 8), 1);
});

test('chooseWorkers: explicit numbers clamp to 1..64', () => {
  assert.equal(chooseWorkers(4, 10, 2), 4);
  assert.equal(chooseWorkers(100, 10, 2), 64);
  assert.equal(chooseWorkers(0, 10, 2), 1);
  assert.equal(chooseWorkers(-3, 10, 2), 1);
  assert.equal(chooseWorkers(2.9, 10, 2), 2);
  assert.equal(chooseWorkers(Number.NaN, 10, 2), 1);
  assert.equal(chooseWorkers(64, 10, 2), 64);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createPicker, createSharedOrder, hotSetOf } from '../src/engine/picker.ts';
import { seededShuffle } from '../src/engine/prng.ts';

function draw(p: ReturnType<typeof createPicker>, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = p.next();
    assert.notEqual(v, undefined);
    out.push(v!);
  }
  return out;
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

test('createSharedOrder holds a cursor followed by a seeded shuffle', () => {
  const sab = createSharedOrder(10, 42);
  const view = new Int32Array(sab);
  assert.equal(view.length, 11);
  assert.equal(view[0], 0);
  assert.deepEqual([...view.subarray(1)], seededShuffle(range(10), 42));
  assert.deepEqual([...new Int32Array(createSharedOrder(10, 42)).subarray(1)], [...view.subarray(1)]);
});

test('createSharedOrder rejects a count below 1', () => {
  assert.throws(() => createSharedOrder(0, 1), RangeError);
  assert.throws(() => createSharedOrder(-3, 1), RangeError);
  assert.throws(() => createSharedOrder(1.5, 1), RangeError);
});

test('createPicker rejects a count below 1', () => {
  assert.throws(() => createPicker('random', 0, 1), RangeError);
  assert.throws(() => createPicker('hotspot', 0, 1), RangeError);
  assert.throws(() => createPicker('sequential', 0, 1, new SharedArrayBuffer(8)), RangeError);
});

test('sequential without a shared order throws', () => {
  assert.throws(() => createPicker('sequential', 5, 1), /sequential picker needs a shared order/);
});

test('sequential rejects a shared order of another size', () => {
  assert.throws(() => createPicker('sequential', 5, 1, createSharedOrder(4, 1)), RangeError);
});

test('sequential: four pickers drained round-robin issue every index exactly once', () => {
  const n = 103;
  const sab = createSharedOrder(n, 7);
  const pickers = [0, 1, 2, 3].map(() => createPicker('sequential', n, 7, sab));
  const seen: number[] = [];
  for (let i = 0; seen.length < n; i++) {
    assert.equal(pickers[0]!.exhausted, false);
    const v = pickers[i % 4]!.next();
    assert.notEqual(v, undefined);
    seen.push(v!);
  }
  // exhausted flips as soon as the last slot is claimed, before another next()
  for (const p of pickers) assert.equal(p.exhausted, true);
  for (const p of pickers) assert.equal(p.next(), undefined);
  assert.equal(new Set(seen).size, n);
  assert.deepEqual([...seen].sort((a, b) => a - b), range(n));
  assert.deepEqual(seen, seededShuffle(range(n), 7));
});

test('sequential: exhausted stays stable and the cursor does not run away', () => {
  const sab = createSharedOrder(2, 1);
  const p = createPicker('sequential', 2, 1, sab);
  p.next();
  p.next();
  for (let i = 0; i < 100; i++) assert.equal(p.next(), undefined);
  assert.equal(new Int32Array(sab)[0], 2);
});

test('sequential with a single url', () => {
  const p = createPicker('sequential', 1, 9, createSharedOrder(1, 9));
  assert.equal(p.exhausted, false);
  assert.equal(p.next(), 0);
  assert.equal(p.exhausted, true);
  assert.equal(p.next(), undefined);
});

test('sequential: worker threads released together split the work exactly once', async () => {
  const n = 20_000;
  const workers = 3;
  const sab = createSharedOrder(n, 99);
  const flag = new SharedArrayBuffer(4);
  const url = new URL('./helpers/picker-worker.ts', import.meta.url);
  let ready = 0;
  let release!: () => void;
  const allReady = new Promise<void>((r) => (release = r));
  const results = await Promise.all(
    Array.from({ length: workers }, () =>
      new Promise<number[]>((resolve, reject) => {
        const w = new Worker(url, { workerData: { shared: sab, flag, count: n } });
        let finished = false;
        w.on('message', (m: { ready?: true; done?: number[] }) => {
          if (m.ready && ++ready === workers) release();
          if (m.done) {
            finished = true;
            resolve(m.done);
          }
        });
        w.once('error', reject);
        w.once('exit', (code) => {
          if (!finished) reject(new Error(`worker exited (code ${code}) without reporting`));
        });
        // Release the barrier only once every worker is waiting on it.
        void allReady.then(() => {
          const gate = new Int32Array(flag);
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        });
      }),
    ),
  );
  const all = results.flat();
  assert.equal(all.length, n);
  assert.deepEqual(all.sort((a, b) => a - b), range(n));
  const active = results.filter((r) => r.length > 0).length;
  assert.ok(active >= 2, `only ${active} worker(s) got work: ${results.map((r) => r.length)}`);
});
test('random stays within [0,count) and covers the range', () => {
  const p = createPicker('random', 7, 5);
  const xs = draw(p, 2000);
  assert.ok(xs.every((x) => Number.isInteger(x) && x >= 0 && x < 7));
  assert.equal(new Set(xs).size, 7);
  assert.equal(p.exhausted, false);
});

test('random pickers with different workerIndex draw different sequences', () => {
  const a = draw(createPicker('random', 1000, 5, undefined, 0), 100);
  const b = draw(createPicker('random', 1000, 5, undefined, 1), 100);
  assert.notDeepEqual(a, b);
});

test('random with a single url always returns 0', () => {
  assert.ok(draw(createPicker('random', 1, 5), 50).every((x) => x === 0));
});

test('same seed and workerIndex reproduce the sequence; a different seed or worker differs', () => {
  for (const mode of ['random', 'hotspot'] as const) {
    const a = draw(createPicker(mode, 50, 11, undefined, 2), 200);
    const b = draw(createPicker(mode, 50, 11, undefined, 2), 200);
    const otherSeed = draw(createPicker(mode, 50, 12, undefined, 2), 200);
    const otherWorker = draw(createPicker(mode, 50, 11, undefined, 3), 200);
    assert.deepEqual(a, b, mode);
    assert.notDeepEqual(a, otherSeed, mode);
    assert.notDeepEqual(a, otherWorker, mode);
  }
});

test('workerIndex defaults to 0', () => {
  assert.deepEqual(
    draw(createPicker('random', 50, 11), 100),
    draw(createPicker('random', 50, 11, undefined, 0), 100),
  );
});

test('hotSetOf is the first max(1, floor(count/5)) entries of the seeded shuffle', () => {
  assert.deepEqual(hotSetOf(100, 3), seededShuffle(range(100), 3).slice(0, 20));
  assert.equal(hotSetOf(1, 3).length, 1);
  assert.equal(hotSetOf(4, 3).length, 1);
  assert.equal(hotSetOf(12, 3).length, 2);
  assert.deepEqual(hotSetOf(100, 3), hotSetOf(100, 3));
  assert.throws(() => hotSetOf(0, 3), RangeError);
});

test('hotspot sends 75-85% of 20 000 draws to the hot 20%', () => {
  const count = 100;
  const seed = 3;
  const hot = new Set(hotSetOf(count, seed));
  const p = createPicker('hotspot', count, seed);
  const xs = draw(p, 20_000);
  assert.ok(xs.every((x) => x >= 0 && x < count));
  const share = xs.filter((x) => hot.has(x)).length / xs.length;
  assert.ok(share > 0.75 && share < 0.85, `hot share ${share}`);
  assert.ok(new Set(xs.filter((x) => !hot.has(x))).size > 0);
  assert.equal(p.exhausted, false);
});

test('hotspot workers share one global hot set but draw different sequences', () => {
  const count = 100;
  const seed = 3;
  const hot = new Set(hotSetOf(count, seed));
  const runs = [0, 1, 2, 3].map((w) => draw(createPicker('hotspot', count, seed, undefined, w), 20_000));
  for (const [w, xs] of runs.entries()) {
    const share = xs.filter((x) => hot.has(x)).length / xs.length;
    assert.ok(share > 0.75 && share < 0.85, `worker ${w} hot share ${share}`);
  }
  for (let a = 0; a < runs.length; a++) {
    for (let b = a + 1; b < runs.length; b++) assert.notDeepEqual(runs[a], runs[b]);
  }
  // Pooled across workers the hot ids are still the global hot set (no drift towards uniform).
  const counts = new Map<number, number>();
  for (const x of runs.flat()) counts.set(x, (counts.get(x) ?? 0) + 1);
  const top = [...counts.entries()].sort((x, y) => y[1] - x[1]).slice(0, hot.size).map(([id]) => id);
  assert.deepEqual(new Set(top), hot);
});
test('hotspot works for tiny counts', () => {
  assert.ok(draw(createPicker('hotspot', 1, 4), 50).every((x) => x === 0));
  // count 2: hot = 1 entry, the other is the cold remainder
  const xs = draw(createPicker('hotspot', 2, 4), 2000);
  assert.deepEqual([...new Set(xs)].sort(), [0, 1]);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorKind } from '../src/engine/result-store.ts';
import type { RequestRecord } from '../src/engine/result-store.ts';
import { computeStats, EMPTY_LATENCY, latencyStats, percentile } from '../src/engine/stats.ts';
import type { GroupStats, LatencyStats } from '../src/engine/stats.ts';

function rec(latencyMs: number, over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    urlIndex: 0,
    phaseIndex: 0,
    startMs: 0,
    latencyMs,
    ttfbMs: latencyMs / 2,
    bytes: 1000,
    status: 200,
    hops: 0,
    kind: ErrorKind.None,
    ...over,
  };
}

function assertAllFinite(o: object, path = ''): void {
  for (const [key, value] of Object.entries(o)) {
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path}${key} is not finite: ${value}`);
    else if (value !== null && typeof value === 'object') assertAllFinite(value, `${path}${key}.`);
  }
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i + 1);
}

test('percentile: nearest rank over 1..100', () => {
  const sorted = range(100);
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 95);
  assert.equal(percentile(sorted, 99), 99);
  assert.equal(percentile(sorted, 100), 100);
  assert.equal(percentile(sorted, 0), 1);
  assert.equal(percentile(sorted, 1), 1);
});

test('percentile: empty input is 0', () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile(new Float64Array(0), 99.9), 0);
});

test('percentile: clamps p outside 0..100', () => {
  const sorted = range(10);
  assert.equal(percentile(sorted, -5), 1);
  assert.equal(percentile(sorted, 250), 10);
});

test('percentile: p99.9 of 1000 samples is the 999th element (floating point safe)', () => {
  const sorted = new Float64Array(1000);
  for (let i = 0; i < sorted.length; i++) sorted[i] = i + 1;
  // 99.9 * 1000 / 100 is 999.0000000000001 in doubles; a naive ceil would pick the 1000th element.
  assert.equal(percentile(sorted, 99.9), 999);
  assert.equal(latencyStats(sorted).p999, 999);
});

test('percentile: exact boundaries do not round up', () => {
  const sorted = range(1000);
  assert.equal(percentile(sorted, 99), 990);
  assert.equal(percentile(sorted, 95), 950);
  assert.equal(percentile(sorted, 90), 900);
  assert.equal(percentile(sorted, 75), 750);
  assert.equal(percentile(sorted, 50), 500);
  assert.equal(percentile(sorted, 99.9), 999);
  assert.equal(percentile(sorted, 100), 1000);
});

test('latencyStats: empty input returns the frozen EMPTY_LATENCY', () => {
  assert.equal(latencyStats([]), EMPTY_LATENCY);
  assert.equal(latencyStats(new Float64Array(0)), EMPTY_LATENCY);
  assert.ok(Object.isFrozen(EMPTY_LATENCY));
  assert.deepEqual(EMPTY_LATENCY, { count: 0, min: 0, mean: 0, p50: 0, p75: 0, p90: 0, p95: 0, p99: 0, p999: 0, max: 0, stdDev: 0 });
});

test('latencyStats: values for 1..100', () => {
  const s = latencyStats(range(100));
  assert.equal(s.count, 100);
  assert.equal(s.min, 1);
  assert.equal(s.max, 100);
  assert.equal(s.mean, 50.5);
  assert.equal(s.p50, 50);
  assert.equal(s.p75, 75);
  assert.equal(s.p90, 90);
  assert.equal(s.p95, 95);
  assert.equal(s.p99, 99);
  assert.equal(s.p999, 100);
  // population standard deviation of 1..n is sqrt((n^2 - 1) / 12)
  assert.ok(Math.abs(s.stdDev - Math.sqrt((100 * 100 - 1) / 12)) < 1e-9);
});

test('latencyStats: a single sample is finite with stdDev 0', () => {
  const s = latencyStats([42]);
  assert.deepEqual(s, { count: 1, min: 42, mean: 42, p50: 42, p75: 42, p90: 42, p95: 42, p99: 42, p999: 42, max: 42, stdDev: 0 });
});

test('latencyStats: all-equal samples have stdDev exactly 0', () => {
  const s = latencyStats(new Float64Array(1000).fill(0.1));
  assert.equal(s.stdDev, 0);
  assert.equal(s.min, 0.1);
  assert.equal(s.max, 0.1);
  assertAllFinite(s);
});

test('latencyStats: stdDev is the population deviation (divide by n)', () => {
  const s = latencyStats([100, 300]);
  assert.equal(s.mean, 200);
  assert.equal(s.stdDev, 100);
});

test('latencyStats: does not mutate its input', () => {
  const input = [1, 2, 3, 4];
  latencyStats(input);
  assert.deepEqual(input, [1, 2, 3, 4]);
});

test('computeStats: two ok requests and one 500', () => {
  const g = computeStats(
    'all',
    [rec(100), rec(300), rec(50, { status: 500, kind: ErrorKind.Http5xx, bytes: 77 })],
    10,
  );
  assert.equal(g.name, 'all');
  assert.equal(g.requests, 3);
  assert.equal(g.ok, 2);
  assert.equal(g.failed, 1);
  assert.ok(Math.abs(g.errorPct - 100 / 3) < 1e-9);
  assert.ok(Math.abs(g.successPct - 200 / 3) < 1e-9);
  assert.equal(g.latency.count, 2);
  assert.equal(g.latency.min, 100);
  assert.equal(g.latency.max, 300);
  assert.equal(g.latency.mean, 200);
  assert.equal(g.ttfb.count, 2);
  assert.equal(g.ttfb.max, 150);
  assert.equal(g.bytes, 2000); // only ok requests feed bytes
  assert.equal(g.seconds, 10);
  assert.equal(g.rps, 0.3);
  assert.equal(g.okRps, 0.2);
  assert.ok(Math.abs(g.mbPerSec - 2000 / 1048576 / 10) < 1e-12);
});

test('computeStats: unsorted input is sorted internally', () => {
  const g = computeStats('x', [rec(300), rec(100), rec(200)], 1);
  assert.equal(g.latency.min, 100);
  assert.equal(g.latency.p50, 200);
  assert.equal(g.latency.max, 300);
});

test('computeStats: accepts any iterable (generator)', () => {
  function* gen(): Generator<RequestRecord> {
    yield rec(10);
    yield rec(20);
  }
  const g = computeStats('gen', gen(), 2);
  assert.equal(g.requests, 2);
  assert.equal(g.latency.max, 20);
});

test('computeStats: all-failed input gives EMPTY_LATENCY and no NaN', () => {
  const g = computeStats(
    'bad',
    [rec(5, { kind: ErrorKind.Timeout, status: 0 }), rec(6, { kind: ErrorKind.Connection, status: 0 })],
    5,
  );
  assert.equal(g.requests, 2);
  assert.equal(g.ok, 0);
  assert.equal(g.failed, 2);
  assert.equal(g.errorPct, 100);
  assert.equal(g.successPct, 0);
  assert.equal(g.latency, EMPTY_LATENCY);
  assert.equal(g.ttfb, EMPTY_LATENCY);
  assert.equal(g.bytes, 0);
  assert.equal(g.okRps, 0);
  assert.equal(g.mbPerSec, 0);
  assertAllFinite(g);
});

test('computeStats: zero requests is all zeros', () => {
  const g = computeStats('none', [], 10);
  assert.deepEqual(g, {
    name: 'none',
    requests: 0,
    ok: 0,
    failed: 0,
    errorPct: 0,
    successPct: 0,
    latency: EMPTY_LATENCY,
    ttfb: EMPTY_LATENCY,
    bytes: 0,
    seconds: 10,
    rps: 0,
    okRps: 0,
    mbPerSec: 0,
  } satisfies GroupStats);
  assertAllFinite(g);
});

test('computeStats: seconds <= 0 never yields Infinity or NaN', () => {
  for (const seconds of [0, -1, Number.NaN]) {
    const g = computeStats('s', [rec(10), rec(20)], seconds);
    assert.equal(g.rps, 0);
    assert.equal(g.okRps, 0);
    assert.equal(g.mbPerSec, 0);
    assert.equal(g.requests, 2);
    assertAllFinite({ rps: g.rps, okRps: g.okRps, mbPerSec: g.mbPerSec, latency: g.latency });
  }
});

test('computeStats: a single ok request is finite', () => {
  const g = computeStats('one', [rec(7)], 1);
  assert.equal(g.latency.count, 1);
  assert.equal(g.latency.stdDev, 0);
  assert.equal(g.latency.p999, 7);
  assertAllFinite(g);
});

test('computeStats: does not mutate EMPTY_LATENCY', () => {
  const before = { ...EMPTY_LATENCY };
  computeStats('a', [], 1);
  computeStats('b', [rec(1, { kind: ErrorKind.Http5xx })], 1);
  latencyStats([]);
  assert.deepEqual({ ...EMPTY_LATENCY }, before);
  assert.throws(() => {
    (EMPTY_LATENCY as { count: number }).count = 5;
  }, TypeError);
});

test('computeStats: cancelled and other non-None kinds count as failed', () => {
  const g = computeStats('k', [rec(10), rec(10, { kind: ErrorKind.Cancelled }), rec(10, { kind: ErrorKind.BadContent })], 1);
  assert.equal(g.ok, 1);
  assert.equal(g.failed, 2);
});

test('computeStats: one million records within 3 seconds, correct percentiles', () => {
  const N = 1_000_000;
  function* gen(): Generator<RequestRecord> {
    for (let i = 0; i < N; i++) {
      // latency is a permutation-ish spread of 1..1000 ms, every 10th request fails
      yield rec((i * 7919) % 1000 + 1, i % 10 === 0 ? { kind: ErrorKind.Http5xx, status: 500 } : {});
    }
  }
  const started = performance.now();
  const g: GroupStats = computeStats('big', gen(), 100);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `took ${elapsed.toFixed(0)} ms`);
  assert.equal(g.requests, N);
  assert.equal(g.ok, 900_000);
  assert.equal(g.failed, 100_000);
  assert.equal(g.latency.count, 900_000);
  assert.equal(g.latency.min, 2); // latency 1 would need i % 1000 === 0, and those requests all fail
  assert.equal(g.latency.max, 1000);
  assert.equal(g.rps, 10_000);
  assert.equal(g.okRps, 9_000);
  assert.equal(g.bytes, 900_000 * 1000);
  assertAllFinite(g);
  // percentiles must be consistent with the ordering
  const l: LatencyStats = g.latency;
  assert.ok(l.min <= l.p50 && l.p50 <= l.p75 && l.p75 <= l.p90 && l.p90 <= l.p95 && l.p95 <= l.p99 && l.p99 <= l.p999 && l.p999 <= l.max);
});

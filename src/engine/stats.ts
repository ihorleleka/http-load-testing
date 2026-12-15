/**
 * Aggregate numbers for any slice of requests (overall, phase, URL, section, time bucket). Port of the .NET tool's
 * Stats.cs, built to run over millions of records: latencies live in growable `Float64Array`s, never in JS arrays.
 */

import { ErrorKind } from './result-store.ts';
import type { RequestRecord } from './result-store.ts';

export interface LatencyStats {
  count: number;
  min: number;
  mean: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
  /** Population standard deviation (divides by `count`). */
  stdDev: number;
}

export interface GroupStats {
  name: string;
  requests: number;
  ok: number;
  failed: number;
  errorPct: number;
  successPct: number;
  /** Total response time (request sent to last body byte) of successful requests. */
  latency: LatencyStats;
  /** Time to first byte (final redirect hop) of successful requests. */
  ttfb: LatencyStats;
  /** Body bytes of successful requests. */
  bytes: number;
  /** Wall-clock span the group covers; 0 when unknown (then every rate is 0). */
  seconds: number;
  rps: number;
  okRps: number;
  mbPerSec: number;
}

/** Shared, frozen "no samples" value: never mutate it, never copy-and-mutate through it. */
export const EMPTY_LATENCY: LatencyStats = Object.freeze({
  count: 0,
  min: 0,
  mean: 0,
  p50: 0,
  p75: 0,
  p90: 0,
  p95: 0,
  p99: 0,
  p999: 0,
  max: 0,
  stdDev: 0,
});

/** Guards against `p / 100 * n` landing a hair above an exact integer (99.9 * 1000 / 100 = 999.0000000000001). */
const RANK_EPSILON = 1e-9;

/** Nearest-rank percentile of an ascending-sorted sequence: `sorted[clamp(ceil(p/100 * n) - 1, 0, n - 1)]`; empty gives 0. */
export function percentile(sortedAsc: ArrayLike<number>, p: number): number {
  const n = sortedAsc.length;
  if (n === 0) return 0;
  if (Number.isNaN(p)) throw new RangeError('Percentile must be a number');
  const rank = Math.ceil((p * n) / 100 - RANK_EPSILON);
  return sortedAsc[Math.min(Math.max(rank - 1, 0), n - 1)]!;
}

/**
 * Summary of latency samples. `sortedAsc` MUST already be sorted ascending: this function does not sort and does
 * not modify its input. An empty input yields the shared {@link EMPTY_LATENCY}.
 */
export function latencyStats(sortedAsc: Float64Array | number[]): LatencyStats {
  const n = sortedAsc.length;
  if (n === 0) return EMPTY_LATENCY;

  // Welford's single pass: numerically stable, and exactly 0 variance for all-equal samples.
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < n; i++) {
    const x = sortedAsc[i]!;
    const delta = x - mean;
    mean += delta / (i + 1);
    m2 += delta * (x - mean);
  }
  const min = sortedAsc[0]!;
  const max = sortedAsc[n - 1]!;
  mean = Math.min(Math.max(mean, min), max);

  return {
    count: n,
    min,
    mean,
    p50: percentile(sortedAsc, 50),
    p75: percentile(sortedAsc, 75),
    p90: percentile(sortedAsc, 90),
    p95: percentile(sortedAsc, 95),
    p99: percentile(sortedAsc, 99),
    p999: percentile(sortedAsc, 99.9),
    max,
    stdDev: Math.sqrt(Math.max(m2, 0) / n),
  };
}

/** Float64 buffer that grows by doubling. */
class Samples {
  private data = new Float64Array(1024);
  length = 0;

  push(v: number): void {
    if (this.length === this.data.length) {
      const bigger = new Float64Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = v;
  }

  /** Sorted ascending view over the filled part (sorts in place; call once, at the end). */
  sorted(): Float64Array {
    return this.data.subarray(0, this.length).sort();
  }
}

/** Aggregates `items`; only successful requests (`kind === None`) feed latency, ttfb and bytes. */
export function computeStats(name: string, items: Iterable<RequestRecord>, seconds: number): GroupStats {
  let requests = 0;
  let ok = 0;
  let bytes = 0;
  const lat = new Samples();
  const ttfb = new Samples();

  for (const r of items) {
    requests++;
    if (r.kind !== ErrorKind.None) continue;
    ok++;
    bytes += r.bytes;
    lat.push(r.latencyMs);
    ttfb.push(r.ttfbMs);
  }

  const span = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return {
    name,
    requests,
    ok,
    failed: requests - ok,
    errorPct: requests === 0 ? 0 : ((requests - ok) * 100) / requests,
    successPct: requests === 0 ? 0 : (ok * 100) / requests,
    latency: latencyStats(lat.sorted()),
    ttfb: latencyStats(ttfb.sorted()),
    bytes,
    seconds: span,
    rps: span === 0 ? 0 : requests / span,
    okRps: span === 0 ? 0 : ok / span,
    mbPerSec: span === 0 ? 0 : bytes / 1048576 / span,
  };
}

/**
 * Hand-made runs and live snapshots for the console renderer tests, the snapshots and `scripts/preview-console.ts`.
 * Everything is deterministic: latencies come from a quasi-random sequence mapped onto a chosen median and p95.
 */

import { parseArgs } from '../../src/core/parse.ts';
import { buildPlan, levelAt } from '../../src/core/plan.ts';
import type { RunSummary } from '../../src/engine/analyze.ts';
import { ErrorKind } from '../../src/engine/result-store.ts';
import type { PhaseRun, Sample } from '../../src/engine/run-data.ts';
import { errorExampleKey } from '../../src/engine/run-data.ts';
import type { LiveSnapshot } from '../../src/engine/runner.ts';
import type { LiveContext } from '../../src/report/console/live.ts';
import { makeSummary, phaseRunsFor } from './run-data.ts';
import type { ResultSpec } from './run-data.ts';

const PHI = 0.6180339887498949;

/** i-th value of a low-discrepancy sequence in (0, 1). */
function uni(i: number, seed = 0): number {
  return ((i + 1) * PHI + seed * 0.2718281828) % 1;
}

/** A latency for uniform `u`: `median` at 0.5, `p95` at 0.95, a heavier tail above 0.99. */
function latency(u: number, median: number, p95: number): number {
  let x = median * Math.pow(p95 / median, (u - 0.5) / 0.45);
  if (u > 0.99) x *= 1.6;
  return Math.round(x * 10) / 10;
}

/** One generator sample per second per worker following the plan's level. */
function samplesFor(runs: PhaseRun[], totalMs: number, workers = 1, extra: (t: number, w: number) => Partial<Sample> = () => ({})): Sample[] {
  const out: Sample[] = [];
  for (let t = 0; t <= totalMs; t += 1000) {
    const pr = runs.find((r) => !r.skipped && t >= r.startMs && t < r.endMs) ?? runs.filter((r) => !r.skipped).at(-1);
    const level = pr === undefined ? 0 : levelAt(pr.phase, t - pr.startMs);
    for (let w = 0; w < workers; w++) {
      out.push({ offsetMs: t, users: level / workers, inFlight: Math.round(level / 3 / workers), cpuPct: 25, eventLoopLagMs: 3, worker: w, ...extra(t, w) });
    }
  }
  return out;
}

interface Block {
  phase: number;
  fromMs: number;
  toMs: number;
  count: number;
  median: number;
  p95: number;
  seed?: number;
  /** URL index of request `i`. */
  url: (i: number) => number;
  /** Latency multiplier per URL. */
  slow?: (url: number) => number;
  /** Overrides for request `i` (errors, redirects). */
  tweak?: (i: number, url: number) => Partial<ResultSpec> | undefined;
}

function block(b: Block): ResultSpec[] {
  const out: ResultSpec[] = [];
  for (let i = 0; i < b.count; i++) {
    const url = b.url(i);
    const lat = latency(uni(i, b.seed ?? 0), b.median, b.p95) * (b.slow?.(url) ?? 1);
    const spec: ResultSpec = {
      url,
      phase: b.phase,
      startMs: b.fromMs + Math.floor((i * (b.toMs - b.fromMs)) / b.count),
      latencyMs: lat,
      ttfbMs: Math.round(lat * 0.38 * 10) / 10,
      bytes: 18_000 + ((i * 7919) % 64_000),
      ...b.tweak?.(i, url),
    };
    out.push(spec);
  }
  return out;
}

const SHOP = 'https://shop.example.com';
export const SHOP_URLS: string[] = [
  `${SHOP}/`,
  `${SHOP}/products`,
  `${SHOP}/products/blue-widget`,
  `${SHOP}/products/red-widget`,
  `${SHOP}/blog/2026/12/how-we-scaled-the-checkout`,
  `${SHOP}/about`,
  `${SHOP}/old-offer`,
  `${SHOP}/search?q=widgets&sort=price`,
];

function pickUrl(n: number, seed: number): (i: number) => number {
  return (i) => {
    let h = Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(seed + 13, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h ^= h >>> 13;
    return (h >>> 0) % n;
  };
}

// ---- final-report fixtures ---------------------------------------------------------------------------------------

export function passLoad(): RunSummary {
  const args = ['load', '--urls', SHOP_URLS.slice(0, 6).concat(SHOP_URLS[7]!).join(';'), '--users', '50', '--duration', '60s', '--ramp', '20s'];
  const plan = buildPlan(parseArgs(args));
  const runs = phaseRunsFor(plan);
  const urls = SHOP_URLS.slice(0, 6).concat(SHOP_URLS[7]!);
  const slow = (u: number): number => (u === 6 ? 2.1 : u === 4 ? 1.4 : 1);
  const redirect = (_: number, u: number): Partial<ResultSpec> | undefined => (u === 1 ? { hops: 1 } : undefined);
  const results = [
    ...block({ phase: 0, fromMs: 0, toMs: 20_000, count: 400, median: 150, p95: 480, url: pickUrl(7, 1), slow, tweak: redirect }),
    ...block({ phase: 1, fromMs: 20_000, toMs: 80_000, count: 3000, median: 170, p95: 560, seed: 2, url: pickUrl(7, 2), slow, tweak: redirect }),
    ...block({ phase: 2, fromMs: 80_000, toMs: 95_000, count: 300, median: 140, p95: 420, seed: 3, url: pickUrl(7, 3), slow, tweak: redirect }),
  ];
  return makeSummary({
    args,
    urls,
    phaseRuns: runs,
    samples: samplesFor(runs, 95_000),
    redirectChains: new Map([[1, `${SHOP}/products -> [301] ${SHOP}/products/ -> [200]`]]),
    workers: 1,
    results,
  });
}

export function warnLoad(): RunSummary {
  const urls = SHOP_URLS;
  const args = ['load', '--urls', urls.join(';'), '--users', '50', '--duration', '60s', '--ramp', '20s'];
  const plan = buildPlan(parseArgs(args));
  const runs = phaseRunsFor(plan);
  const slow = (u: number): number => (u === 7 ? 1.5 : u === 4 ? 1.2 : 1);
  const tweak = (i: number, u: number): Partial<ResultSpec> | undefined => {
    if (u === 7 && i % 23 === 0) return { kind: 'Http5xx', status: 500, latencyMs: 950 };
    // The retired offer page is linked rarely (most of its share goes to the home page) and always answers 404.
    if (u === 6) return i % 12 === 0 ? { kind: 'Http4xx', status: 404, latencyMs: 60 } : { url: 0 };
    return undefined;
  };
  const results = [
    ...block({ phase: 0, fromMs: 0, toMs: 20_000, count: 300, median: 600, p95: 2200, url: pickUrl(8, 4), slow }),
    ...block({ phase: 1, fromMs: 20_000, toMs: 80_000, count: 2400, median: 950, p95: 2950, seed: 5, url: pickUrl(8, 5), slow, tweak }),
    ...block({ phase: 2, fromMs: 80_000, toMs: 95_000, count: 200, median: 500, p95: 1600, seed: 6, url: pickUrl(8, 6), slow }),
  ];
  return makeSummary({
    args,
    urls,
    phaseRuns: runs,
    samples: samplesFor(runs, 95_000),
    workers: 1,
    errorExamples: new Map([[errorExampleKey(7, ErrorKind.Http5xx), 'HTTP 500 Internal Server Error']]),
    results,
  });
}

const ORG = 'https://www.example.org';

export function failLoopsAnd500s(): RunSummary {
  const urls = [
    `${ORG}/`,
    ...Array.from({ length: 20 }, (_, i) => `${ORG}/news/2026/12/${String(i + 1).padStart(2, '0')}/city-council-approves-new-budget-for-${i + 1}`),
    ...Array.from({ length: 40 }, (_, i) => `${ORG}/products/item-${i + 1}`),
    `${ORG}/help/contact`,
    `${ORG}/old/a`,
    `${ORG}/old/b`,
  ];
  const LOOP_A = 62;
  const LOOP_B = 63;
  const args = ['load', '--sitemap', `${ORG}/sitemap.xml`, '--users', '20', '--duration', '60s', '--ramp', '10s'];
  const plan = buildPlan(parseArgs(args));
  const runs = phaseRunsFor(plan);
  const tweak = (i: number, u: number): Partial<ResultSpec> | undefined => {
    if (u === LOOP_A || u === LOOP_B) return { kind: 'RedirectLoop', status: 301, hops: 2, latencyMs: 90 };
    if (u >= 21 && u <= 60 && i % 3 === 0) return { kind: 'Http5xx', status: 500, latencyMs: 2400 };
    if (u >= 18 && u <= 20) return { kind: 'Http4xx', status: 404, latencyMs: 70 };
    if (u === 2 && i % 4 === 0) return { kind: 'Timeout', status: 0, latencyMs: 30_000 };
    if (u === 3) return { kind: 'BadContent', status: 200, latencyMs: 300 };
    return undefined;
  };
  const results = [
    ...block({ phase: 0, fromMs: 0, toMs: 10_000, count: 200, median: 400, p95: 1800, url: pickUrl(64, 7), tweak }),
    ...block({ phase: 1, fromMs: 10_000, toMs: 70_000, count: 2000, median: 520, p95: 2600, seed: 8, url: pickUrl(64, 8), tweak }),
    ...block({ phase: 2, fromMs: 70_000, toMs: 85_000, count: 150, median: 300, p95: 1200, seed: 9, url: pickUrl(64, 9), tweak }),
  ];
  const examples = new Map<string, string>([
    [errorExampleKey(21, ErrorKind.Http5xx), "Server Error in '/' Application. Object reference not set to an instance of an object."],
    [errorExampleKey(2, ErrorKind.Timeout), 'No complete response within 30 seconds'],
    [errorExampleKey(3, ErrorKind.BadContent), "Body contains the error marker 'Unhandled Exception'"],
    [errorExampleKey(LOOP_A, ErrorKind.RedirectLoop), `Redirect loop: ${ORG}/old/a -> [301] ${ORG}/old/b -> [301] ${ORG}/old/a`],
  ]);
  for (let u = 22; u <= 60; u++) examples.set(errorExampleKey(u, ErrorKind.Http5xx), 'HTTP 500');
  return makeSummary({
    args,
    urls,
    mode: 'sitemap',
    roots: [`${ORG}/sitemap.xml`],
    sources: [{ source: `${ORG}/sitemap.xml`, urlCount: 64 }],
    sourceCount: 70,
    phaseRuns: runs,
    samples: samplesFor(runs, 85_000, 2),
    workers: 2,
    redirectChains: new Map([
      [LOOP_A, `${ORG}/old/a -> [301] ${ORG}/old/b -> [301] ${ORG}/old/a`],
      [LOOP_B, `${ORG}/old/b -> [301] ${ORG}/old/a -> [301] ${ORG}/old/b`],
    ]),
    errorExamples: examples,
    results,
  });
}

const API = 'https://api.example.net';

export function stressLimitFound(): RunSummary {
  const urls = [`${API}/`, `${API}/catalog`, `${API}/catalog/shoes?page=2`, `${API}/account/login`];
  const args = ['stress', '--urls', urls.join(';'), '--step-users', '10', '--max-users', '50', '--step-duration', '30s'];
  const plan = buildPlan(parseArgs(args));
  const runs = phaseRunsFor(plan).map((r) => ({ ...r }));
  // Steps 1-4 ran back to back; step 4 broke the targets; step 5 was skipped; recovery followed.
  runs[3]!.breached = true;
  Object.assign(runs[4]!, { startMs: 0, endMs: 0, peakUsers: 0, skipped: true });
  Object.assign(runs[5]!, { startMs: 120_000, endMs: 150_000 });
  const steps = [
    { median: 180, p95: 420 },
    { median: 260, p95: 700 },
    { median: 520, p95: 1500 },
    { median: 2600, p95: 5600 },
  ];
  const results = steps.flatMap((st, k) =>
    block({
      phase: k,
      fromMs: k * 30_000,
      toMs: (k + 1) * 30_000,
      count: 150 * (k + 1),
      ...st,
      seed: 10 + k,
      url: pickUrl(4, 10 + k),
      tweak: k === 3 ? (i) => (i % 10 === 0 ? { kind: 'Http5xx', status: 503, latencyMs: 8000 } : i % 25 === 0 ? { kind: 'Timeout', status: 0, latencyMs: 30_000 } : undefined) : undefined,
    }),
  );
  results.push(...block({ phase: 5, fromMs: 120_000, toMs: 150_000, count: 60, median: 200, p95: 480, seed: 20, url: pickUrl(4, 20) }));
  return makeSummary({
    args,
    urls,
    phaseRuns: runs,
    totalMs: 150_000,
    samples: samplesFor(runs, 150_000),
    workers: 1,
    errorExamples: new Map([[errorExampleKey(1, ErrorKind.Http5xx), 'HTTP 503 Service Unavailable']]),
    results,
  });
}

const DOCS = 'https://docs.example.io';

export function urlListCrawl(): RunSummary {
  const urls = [
    `${DOCS}/`,
    `${DOCS}/getting-started`,
    `${DOCS}/getting-started/install`,
    `${DOCS}/getting-started/first-test`,
    `${DOCS}/guides/old-config`,
    `${DOCS}/guides/profiles`,
    `${DOCS}/guides/reports`,
    `${DOCS}/reference/cli`,
    `${DOCS}/reference/options`,
    `${DOCS}/reference/exit-codes`,
    `${DOCS}/faq`,
    `${DOCS}/changelog`,
    `${DOCS}/blog/removed-post`,
    `${DOCS}/search`,
  ];
  const args = ['crawl', '--urls', urls.join(';')];
  const plan = buildPlan(parseArgs(args));
  const runs: PhaseRun[] = [{ index: 0, phase: plan.phases[0]!, startMs: 0, endMs: 9000, peakUsers: 10, skipped: false, breached: false }];
  const lat = [420, 310, 280, 350, 260, 390, 450, 700, 980, 330, 240, 3800, 80, 1500];
  const results: ResultSpec[] = urls.map((_, u) => ({
    url: u,
    phase: 0,
    startMs: u * 600,
    latencyMs: lat[u]!,
    ...(u === 12 ? { kind: 'Http4xx' as const, status: 404 } : {}),
    ...(u === 4 ? { hops: 1 } : {}),
  }));
  return makeSummary({
    args,
    urls,
    phaseRuns: runs,
    totalMs: 9000,
    samples: samplesFor(runs, 9000),
    redirectChains: new Map([[4, `${DOCS}/guides/old-config -> [308] ${DOCS}/guides/configuration -> [200]`]]),
    results,
  });
}

export function zeroResult(): RunSummary {
  return makeSummary({ results: [], interrupted: true, totalMs: 3200 });
}

export function oneResult(): RunSummary {
  // 1234.1 is not exact in Float32: the store keeps 1234.0999755859375.
  return makeSummary({ results: [{ phase: 1, startMs: 12_000, latencyMs: 1234.1, ttfbMs: 0.1 }] });
}

export function saturatedGenerator(): RunSummary {
  const urls = SHOP_URLS.slice(0, 3);
  const args = ['load', '--urls', urls.join(';'), '--users', '400', '--duration', '60s', '--ramp', '10s'];
  const plan = buildPlan(parseArgs(args));
  const runs = phaseRunsFor(plan);
  const results = [
    ...block({ phase: 0, fromMs: 0, toMs: 10_000, count: 300, median: 500, p95: 1600, url: pickUrl(3, 30) }),
    ...block({ phase: 1, fromMs: 10_000, toMs: 70_000, count: 2500, median: 700, p95: 2400, seed: 31, url: pickUrl(3, 31) }),
    ...block({ phase: 2, fromMs: 70_000, toMs: 85_000, count: 200, median: 400, p95: 1300, seed: 32, url: pickUrl(3, 32) }),
  ];
  return makeSummary({
    args,
    urls,
    phaseRuns: runs,
    samples: samplesFor(runs, 85_000, 4, (t, w) => ({ cpuPct: 90 + ((t / 1000 + w) % 9), eventLoopLagMs: 140 + ((t / 100 + w * 37) % 280) })),
    workers: 4,
    results,
  });
}

export const FINAL_FIXTURES: Record<string, () => RunSummary> = {
  'pass-load': passLoad,
  'warn-load': warnLoad,
  'fail-loops-500': failLoopsAnd500s,
  'stress-limit-found': stressLimitFound,
  'url-list-crawl': urlListCrawl,
  'zero-result': zeroResult,
  'one-result': oneResult,
  'saturated-generator': saturatedGenerator,
};

// ---- live fixtures -----------------------------------------------------------------------------------------------

export function liveContext(): LiveContext {
  const options = parseArgs(['load', '--urls', SHOP_URLS.join(';'), '--start-users', '30', '--users', '50', '--duration', '8m', '--ramp', '2m']);
  return { options, plan: buildPlan(options), host: 'shop.example.com', urlCount: SHOP_URLS.length };
}

function history(n: number, base: number, swing: number): number[] {
  return Array.from({ length: n }, (_, i) => Math.round(base + swing * (i / Math.max(1, n)) + 90 * Math.sin(i / 4)));
}

export function midRampSnapshot(): LiveSnapshot {
  return {
    elapsedMs: 134_200,
    plannedMs: 615_000,
    phaseIndex: 1,
    phaseCount: 4,
    phaseName: 'Increase 30→50 users',
    phaseProgress: 0.48,
    users: 41,
    targetUsers: 40,
    unit: 'users',
    rps: 18.24,
    total: 2431,
    failed: 7,
    errorPct: (7 * 100) / 2431,
    p50: 412.30000305175781,
    p95: 1420.5,
    p99: 2104,
    ttfbP95: 380.1,
    p95History: history(120, 900, 500),
    tally: { '200': 2401, '301': 11, '404': 12, '500': 4, timeout: 3, connection: 1, '503': 1 },
    slowest: [
      { url: `${SHOP}/blog/2026/12/how-we-scaled-the-checkout/comments/page/3?sort=newest&utm_source=newsletter`, ms: 2310.4 },
      { url: `${SHOP}/search?q=widgets&sort=price`, ms: 1980 },
      { url: `${SHOP}/products/blue-widget`, ms: 1760.2 },
    ],
    generator: { workers: 2, maxLagMs: 12.4, cpuPct: 34.2, inFlight: 38 },
    aborted: false,
  };
}

/** A short scripted run: start, ramp, steady with growing latency, then a protective stop. */
export function liveSequence(frames = 40): LiveSnapshot[] {
  const out: LiveSnapshot[] = [];
  for (let f = 0; f < frames; f++) {
    const x = f / (frames - 1);
    const total = Math.round(3000 * x * x);
    const failed = Math.round(total * (x > 0.8 ? 0.06 : 0.003));
    const p95 = f === 0 ? 0 : 600 + 2600 * x * x;
    out.push({
      elapsedMs: 500 * f * 15,
      plannedMs: 615_000,
      phaseIndex: x < 0.3 ? 0 : x < 0.6 ? 1 : 2,
      phaseCount: 4,
      phaseName: x < 0.3 ? 'Initial load (30 users)' : x < 0.6 ? 'Increase 30→50 users' : 'Steady load (50 users)',
      phaseProgress: x < 0.3 ? x / 0.3 : x < 0.6 ? (x - 0.3) / 0.3 : (x - 0.6) / 0.4,
      users: Math.round(x < 0.3 ? 30 * Math.min(1, x * 10) : x < 0.6 ? 30 + 20 * ((x - 0.3) / 0.3) : 50),
      targetUsers: x < 0.3 ? 30 : x < 0.6 ? Math.round(30 + 20 * ((x - 0.3) / 0.3)) : 50,
      unit: 'users',
      rps: f === 0 ? 0 : 6 + 14 * x,
      total,
      failed,
      errorPct: total === 0 ? 0 : (failed * 100) / total,
      p50: f === 0 ? 0 : p95 / 3,
      p95,
      p99: f === 0 ? 0 : p95 * 1.4,
      ttfbP95: f === 0 ? 0 : p95 / 4,
      p95History: history(Math.min(120, f * 3), 600, 2600 * x * x),
      tally: total === 0 ? {} : { '200': total - failed, ...(failed > 0 ? { '500': Math.ceil(failed * 0.7), timeout: Math.floor(failed * 0.3) } : {}) },
      slowest: f < 2 ? [] : [{ url: `${SHOP}/search?q=widgets&sort=price`, ms: p95 * 1.6 }, { url: `${SHOP}/products/blue-widget`, ms: p95 * 1.2 }].slice(0, f < 4 ? 1 : 2),
      generator: { workers: 2, maxLagMs: x > 0.85 ? 140 : 8, cpuPct: 20 + 70 * x, inFlight: Math.round(10 + 30 * x) },
      aborted: f === frames - 1,
    });
  }
  return out;
}

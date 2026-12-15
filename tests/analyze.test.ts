import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, hostOf, MAX_LOOP_URLS, MAX_OK_REDIRECTS, MAX_SECTIONS, passesSlo, phaseStats, sectionOf, verdictLabel } from '../src/engine/analyze.ts';
import type { Finding, RunSummary } from '../src/engine/analyze.ts';
import { ErrorKind } from '../src/engine/result-store.ts';
import { computeStats } from '../src/engine/stats.ts';
import type { Sample } from '../src/engine/run-data.ts';
import { addResults, makeRunData, makeSummary, repeat } from './helpers/run-data.ts';
import type { ResultSpec } from './helpers/run-data.ts';

const URLS = ['--urls', 'https://example.com/;https://example.com/blog/first;https://example.com/about'];
const STRESS = ['stress', ...URLS, '--step-users', '10', '--max-users', '30', '--step-duration', '60s'];

/** Throws when any number anywhere below `value` is NaN/Infinity (the `run` input itself is not part of the summary data). */
function assertAllFinite(value: unknown, path = 'summary'): void {
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path} is not finite: ${value}`);
  else if (Array.isArray(value)) value.forEach((v, i) => assertAllFinite(v, `${path}[${i}]`));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) if (!(path === 'summary' && k === 'run')) assertAllFinite(v, `${path}.${k}`);
  } else assert.notEqual(value, null, `${path} is null`);
}

function assertCleanSummary(s: RunSummary): void {
  assertAllFinite(s);
  const { run: _run, ...data } = s;
  const json = JSON.stringify(data);
  assert.doesNotMatch(json, /[:,[]null\b|NaN|Infinity|undefined/, 'JSON must not hide a NaN as null');
  for (const f of s.findings) assert.doesNotMatch(`${f.title} ${f.detail}`, /NaN|Infinity|undefined|null/);
  assert.doesNotMatch(s.verdictReason, /NaN|Infinity|undefined|null/);
}

const titles = (s: RunSummary): string[] => s.findings.map((f) => f.title);
const find = (s: RunSummary, title: RegExp): Finding => {
  const f = s.findings.find((x) => title.test(x.title));
  assert.ok(f, `no finding matching ${title}; have: ${titles(s).join(' | ')}`);
  return f;
};

// ---- verdict ---------------------------------------------------------------------------------------

test('verdict: healthy run passes', () => {
  const s = makeSummary({ results: repeat(30, { phase: 1, latencyMs: 100 }, 60_000) });
  assert.equal(s.verdict, 'pass');
  assert.match(s.verdictReason, /^Steady-state p95 100 ms \(target 3\.00 s\), errors 0% \(target 1%\)\.$/);
});

test('verdict: p95 between 1x and 1.5x of the target warns, above 1.5x fails', () => {
  const slow = (latencyMs: number): RunSummary => makeSummary({ results: repeat(20, { phase: 1, latencyMs }, 60_000) });
  assert.equal(slow(3000).verdict, 'pass'); // exactly at the target
  assert.equal(slow(3001).verdict, 'warn');
  assert.equal(slow(4500).verdict, 'warn'); // exactly 1.5x
  assert.equal(slow(4501).verdict, 'fail');
  assert.match(slow(4000).verdictReason, /^Marginally outside targets: p95 4\.00 s \(target 3\.00 s\)/);
  assert.match(slow(6000).verdictReason, /^Steady-state p95 6\.00 s \(target 3\.00 s\)/);
});

test('verdict: error rate has the same 1x / 2x bands', () => {
  const withErrors = (failed: number): RunSummary =>
    makeSummary({ results: [...repeat(100 - failed, { phase: 1 }), ...repeat(failed, { phase: 1, kind: 'Http5xx' })] });
  assert.equal(withErrors(1).verdict, 'pass'); // 1 % = target
  assert.equal(withErrors(2).verdict, 'warn');
  assert.equal(withErrors(3).verdict, 'fail');
});

test('verdict: a steady phase outside the targets warns even when the pooled numbers are fine', () => {
  const s = makeSummary({
    args: ['--stage', '10@30s', '--stage', '20@30s', ...URLS],
    results: [
      ...repeat(95, { phase: 0, latencyMs: 100 }),
      { phase: 1, latencyMs: 100 },
      ...repeat(5, { phase: 1, latencyMs: 3500 }),
    ],
  });
  assert.equal(s.steady.latency.p95, 100);
  assert.equal(s.phases[1]!.sloPass, false);
  assert.equal(s.verdict, 'warn');
  assert.match(s.verdictReason, /^Phase '.+' was outside the targets\.$/);
});

test('verdict: a redirect loop fails regardless of speed', () => {
  const s = makeSummary({
    results: [...repeat(50, { phase: 1, latencyMs: 50 }), { url: 1, phase: 1, kind: 'RedirectLoop', hops: 10 }],
  });
  assert.equal(s.verdict, 'fail');
  assert.equal(s.verdictReason, '1 URL redirects in a loop or exceeds the redirect limit.');
  const two = makeSummary({
    results: [...repeat(50, { phase: 1 }), { url: 1, phase: 1, kind: 'RedirectLoop' }, { url: 2, phase: 1, kind: 'TooManyRedirects' }],
  });
  assert.equal(two.verdictReason, '2 URLs redirect in a loop or exceed the redirect limit.');
});

test('verdict: aborted fails with the abort reason; zero requests fails', () => {
  const aborted = makeSummary({
    aborted: true,
    abortReason: 'Error rate 60% over the last 20 s.',
    results: repeat(30, { phase: 1 }),
  });
  assert.equal(aborted.verdict, 'fail');
  assert.equal(aborted.verdictReason, 'Error rate 60% over the last 20 s.');
  assert.equal(makeSummary({ aborted: true, results: repeat(30, { phase: 1 }) }).verdictReason, 'Test aborted by the protective stop.');

  const none = makeSummary({ results: [] });
  assert.equal(none.verdict, 'fail');
  assert.equal(none.verdictReason, 'No requests completed.');
});

test('verdict: stress finds the limit, fails when even the lowest step breaches, passes when nothing breaks', () => {
  const step = (phase: number, latencyMs: number): ResultSpec[] => repeat(30, { phase, latencyMs, startMs: phase * 60_000 }, 60_000);

  const limit = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100), ...step(2, 5000), ...step(3, 100)] });
  assert.equal(limit.verdict, 'limit-found');
  assert.equal(limit.verdictReason, 'Targets were met up to 20 users; they were exceeded at 30 users.');

  const lowest = makeSummary({ args: STRESS, results: [...step(0, 5000), ...step(1, 5000)] });
  assert.equal(lowest.verdict, 'fail');
  assert.equal(lowest.verdictReason, 'The site did not meet the targets even at the lowest load step.');

  const clean = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100), ...step(2, 100)] });
  assert.equal(clean.verdict, 'pass');
  assert.equal(clean.verdictReason, 'No limit found: targets were met at every step up to 30 users.');

  const stopped = makeSummary({ args: STRESS, aborted: true, abortReason: 'stop', results: [...step(0, 100), ...step(1, 100)] });
  assert.equal(stopped.verdict, 'limit-found');
  assert.equal(stopped.verdictReason, 'Targets were met up to 20 users; the protective stop then triggered.');
});

test('verdictLabel', () => {
  assert.deepEqual((['pass', 'warn', 'fail', 'limit-found'] as const).map(verdictLabel), ['PASS', 'WARN', 'FAIL', 'LIMIT FOUND']);
});

test('passesSlo needs requests, and p95 and errors within the targets', () => {
  const o = makeRunData().options;
  const stats = (specs: ResultSpec[]) => {
    const run = makeRunData({ results: specs });
    return computeStats('x', run.results, 60);
  };
  assert.equal(passesSlo(stats([]), o), false);
  assert.equal(passesSlo(stats(repeat(10, { latencyMs: 3000 })), o), true);
  assert.equal(passesSlo(stats(repeat(10, { latencyMs: 3001 })), o), false);
  assert.equal(passesSlo(stats([...repeat(99, {}), { kind: 'Timeout' }]), o), true);
  assert.equal(passesSlo(stats([...repeat(9, {}), { kind: 'Timeout' }]), o), false);
});

// ---- capacity --------------------------------------------------------------------------------------

test('capacity: sustained, limit and recovery', () => {
  const step = (phase: number, latencyMs: number, count = 30): ResultSpec[] => repeat(count, { phase, latencyMs }, 1000);
  const recovered = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100), ...step(2, 5000), ...step(3, 100)] }).capacity;
  assert.equal(recovered.unit, 'users');
  assert.equal(recovered.customerUnit, 'simultaneous visitors');
  assert.equal(recovered.sustainedLevel, 20);
  assert.equal(recovered.limitLevel, 30);
  assert.equal(recovered.sustainedPhase?.run.index, 1);
  assert.equal(recovered.limitPhase?.run.index, 2);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.recoveryPhase?.run.index, 3);

  const notRecovered = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 5000), ...step(3, 5000)] }).capacity;
  assert.equal(notRecovered.sustainedLevel, 10);
  assert.equal(notRecovered.limitLevel, 20);
  assert.equal(notRecovered.recovered, false);

  // Steps with fewer than 20 requests say nothing about capacity.
  const thin = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100, 19)] }).capacity;
  assert.equal(thin.sustainedLevel, 10);
  assert.equal(thin.limitLevel, undefined);
  assert.equal(thin.recovered, undefined);
});

test('capacity: open model reports requests per second', () => {
  const s = makeSummary({
    args: ['stress', ...URLS, '--model', 'open', '--step-rps', '10', '--max-rps', '20', '--step-duration', '60s'],
    results: repeat(30, { phase: 0 }, 1000),
  });
  assert.equal(s.capacity.unit, 'req/s');
  assert.equal(s.capacity.customerUnit, 'page requests per second');
});

test('phases: skipped phases have no verdict, average users come from the samples inside the phase', () => {
  const run = makeRunData({
    args: STRESS,
    results: repeat(30, { phase: 0 }, 1000),
    samples: [
      { offsetMs: 0, users: 4, inFlight: 0, cpuPct: 0, eventLoopLagMs: 0, worker: 0 },
      { offsetMs: 30_000, users: 8, inFlight: 0, cpuPct: 0, eventLoopLagMs: 0, worker: 0 },
      { offsetMs: 90_000, users: 99, inFlight: 0, cpuPct: 0, eventLoopLagMs: 0, worker: 0 },
    ],
  });
  run.phaseRuns[1]!.skipped = true;
  const s = analyze(run);
  assert.equal(s.phases[0]!.avgUsers, 6);
  assert.equal(s.phases[0]!.sloPass, true);
  assert.equal(s.phases[1]!.sloPass, undefined);
  assert.equal(s.phases[1]!.avgUsers, 0);
  assert.equal(s.phases[2]!.stats.requests, 0);
  assert.equal(s.phases[2]!.sloPass, undefined);
});

test('phaseStats: one phase, rates over the phase span (open phase uses its start)', () => {
  const run = makeRunData({ results: [] });
  addResults(run, [
    ...repeat(10, { phase: 1, latencyMs: 200 }),
    ...repeat(5, { phase: 0, latencyMs: 900 }),
    { phase: 1, kind: 'Timeout', latencyMs: 30_000 },
  ]);
  const st = phaseStats(run, 1);
  assert.equal(st.requests, 11);
  assert.equal(st.failed, 1);
  assert.equal(st.latency.p95, 200);
  assert.equal(st.seconds, 60); // phase 1 runs 10 s .. 70 s
  run.phaseRuns[1]!.endMs = 0;
  assert.equal(phaseStats(run, 1).seconds, 0.001);
  assert.equal(phaseStats(run, 7).requests, 0);
});

// ---- histogram -------------------------------------------------------------------------------------

test('histogram: edges are inclusive on the upper side, only successful requests count, shares add up to 100', () => {
  const latencies = [1, 50, 51, 100, 101, 750, 3000, 3001, 30_000, 30_001, 90_000];
  const s = makeSummary({
    results: [...latencies.map((latencyMs) => ({ phase: 1, latencyMs })), { phase: 1, kind: 'Timeout' as const, latencyMs: 1 }],
  });
  const counts = s.histogram.map((b) => b.count);
  assert.equal(s.histogram.length, 14);
  assert.deepEqual(counts, [2, 2, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 2]);
  assert.equal(s.histogram[0]!.label, '≤ 50 ms');
  assert.equal(s.histogram[1]!.label, '50 ms – 100 ms');
  assert.equal(s.histogram[9]!.label, '2.00 s – 3.00 s');
  assert.equal(s.histogram[13]!.label, '> 30.00 s');
  assert.ok(Math.abs(s.histogram.reduce((sum, b) => sum + b.pct, 0) - 100) < 1e-9);
  assert.ok(Math.abs(s.histogram[0]!.pct - (2 * 100) / 11) < 1e-9);
});

test('histogram: no successful request means zero shares', () => {
  const s = makeSummary({ results: [{ kind: 'Timeout' }] });
  assert.ok(s.histogram.every((b) => b.count === 0 && b.pct === 0));
});

// ---- timeline --------------------------------------------------------------------------------------

test('timeline: bucket size is the first of 5,10,15,30,60,120,300,600 s that gives at most 60 buckets, else 900', () => {
  const bucket = (totalMs: number): number => makeSummary({ totalMs }).timelineBucketSec;
  assert.equal(bucket(60_000), 5);
  assert.equal(bucket(300_000), 5);
  assert.equal(bucket(300_001), 10);
  assert.equal(bucket(600_000), 10);
  assert.equal(bucket(900_000), 15);
  assert.equal(bucket(1_800_000), 30);
  assert.equal(bucket(3_600_000), 60);
  assert.equal(bucket(7_200_000), 120);
  assert.equal(bucket(18_000_000), 300);
  assert.equal(bucket(36_000_000), 600);
  assert.equal(bucket(36_000_001), 900);
  assert.equal(bucket(0), 5);
});

test('timeline: buckets with their requests, generator averages and busiest phase', () => {
  const samples: Sample[] = [
    { offsetMs: 0, users: 4, inFlight: 1, cpuPct: 10, eventLoopLagMs: 1, worker: 0 },
    { offsetMs: 2000, users: 6, inFlight: 1, cpuPct: 40, eventLoopLagMs: 9, worker: 0 },
    { offsetMs: 5000, users: 20, inFlight: 1, cpuPct: 50, eventLoopLagMs: 5, worker: 0 },
  ];
  const s = makeSummary({
    totalMs: 85_000,
    samples,
    results: [
      { phase: 0, startMs: 1000, latencyMs: 100 },
      { phase: 0, startMs: 4999, latencyMs: 300 },
      { phase: 1, startMs: 5000, latencyMs: 200 },
      { phase: 1, startMs: 6000, latencyMs: 400 },
      { phase: 0, startMs: 7000, latencyMs: 400, kind: 'Timeout' },
      { phase: 1, startMs: 20_000, latencyMs: 100 },
    ],
  });
  assert.equal(s.timelineBucketSec, 5);
  assert.deepEqual(
    s.timeline.map((b) => [b.startSec, b.endSec, b.stats.requests]),
    [
      [0, 5, 2],
      [5, 10, 3],
      [20, 25, 1],
    ],
  );
  const [first, second, third] = s.timeline;
  assert.equal(first!.avgUsers, 5);
  assert.equal(first!.avgCpuPct, 25);
  assert.equal(first!.avgLagMs, 5);
  assert.equal(first!.phaseName, s.phases[0]!.run.phase.name);
  assert.equal(first!.stats.seconds, 5);
  assert.equal(second!.avgUsers, 20);
  assert.equal(second!.phaseName, s.phases[1]!.run.phase.name);
  assert.equal(second!.stats.failed, 1);
  assert.equal(third!.avgUsers, 0); // no sample in 20-25 s
});

// ---- sections and URLs -----------------------------------------------------------------------------

test('sectionOf', () => {
  assert.equal(sectionOf('https://x.test'), '(home page)');
  assert.equal(sectionOf('https://x.test/'), '(home page)');
  assert.equal(sectionOf('https://x.test/?a=1'), '(home page)');
  assert.equal(sectionOf('https://x.test/blog'), '/blog');
  assert.equal(sectionOf('https://x.test/blog/'), '/blog');
  assert.equal(sectionOf('https://x.test/blog/2024/post?x=1#top'), '/blog');
  assert.equal(sectionOf('https://x.test/blog?x=/other'), '/blog');
  assert.equal(sectionOf('http://x.test:8080//shop/a'), '/shop');
  assert.equal(sectionOf('not a url'), '(other)');
  assert.equal(sectionOf('/relative/path'), '(other)');
  assert.equal(sectionOf(''), '(other)');
});

test('sections: busiest first, pages tested vs pages in the list, no entry without requests', () => {
  const urls = ['https://x.test/', 'https://x.test/blog/a', 'https://x.test/blog/b', 'https://x.test/blog/c', 'https://x.test/shop/c', 'not a url'];
  const s = makeSummary({
    urls,
    results: [{ url: 0 }, { url: 1 }, { url: 1 }, { url: 1 }, { url: 2 }, { url: 4 }, { url: 4, kind: 'Http5xx' }],
  });
  assert.deepEqual(
    s.sections.map((x) => [x.section, x.stats.requests, x.pagesTested, x.pagesInSitemap]),
    [
      ['/blog', 4, 2, 3],
      ['/shop', 2, 1, 1],
      ['(home page)', 1, 1, 1],
    ],
  );
  assert.equal(s.sections[1]!.stats.failed, 1);
});

test('slowest URLs: top 15 by p95 then max, successful requests only; worst requests: top 10', () => {
  const urls = Array.from({ length: 20 }, (_, i) => `https://x.test/p/${i}`);
  const results: ResultSpec[] = urls.map((_, i) => ({ url: i, latencyMs: (i + 1) * 100 }));
  results.push({ url: 3, latencyMs: 99_999, kind: 'Timeout' }); // failed requests do not make a URL slow
  results.push({ url: 19, latencyMs: 50 });
  const s = makeSummary({ urls, results });

  assert.equal(s.slowestUrls.length, 15);
  assert.equal(s.slowestUrls[0]!.url, 'https://x.test/p/19');
  assert.equal(s.slowestUrls[0]!.stats.latency.p95, 2000);
  assert.equal(s.slowestUrls[0]!.stats.requests, 2);
  assert.equal(s.slowestUrls[14]!.url, 'https://x.test/p/5');
  assert.ok(!s.slowestUrls.some((u) => u.url === 'https://x.test/p/3' && u.stats.latency.p95 > 400));

  assert.equal(s.worstRequests.length, 10);
  assert.deepEqual(
    s.worstRequests.map((r) => r.latencyMs),
    [2000, 1900, 1800, 1700, 1600, 1500, 1400, 1300, 1200, 1100],
  );
});

test('slowest URLs: a URL that never succeeded is not listed; ties keep the first URL seen', () => {
  const s = makeSummary({
    urls: ['https://x.test/a', 'https://x.test/b', 'https://x.test/c'],
    results: [{ url: 0, kind: 'Timeout' }, { url: 1, latencyMs: 500 }, { url: 2, latencyMs: 500 }],
  });
  assert.deepEqual(
    s.slowestUrls.map((u) => u.url),
    ['https://x.test/b', 'https://x.test/c'],
  );
});

// ---- errors and redirects --------------------------------------------------------------------------

test('errors: grouped by kind and status, at most five sample URLs (most affected first), example by url:kind', () => {
  const urls = Array.from({ length: 8 }, (_, i) => `https://x.test/e/${i}`);
  const results: ResultSpec[] = [
    ...repeat(5, { url: 0, kind: 'Http5xx' }),
    ...repeat(4, { url: 1, kind: 'Http5xx' }),
    ...repeat(3, { url: 2, kind: 'Http5xx' }),
    ...repeat(2, { url: 3, kind: 'Http5xx' }),
    ...[4, 5, 6].map((url) => ({ url, kind: 'Http5xx' as const })),
    { url: 1, kind: 'Http5xx', status: 503 },
    ...repeat(2, { url: 7, kind: 'Timeout', latencyMs: 30_000 }),
    { url: 7 },
  ];
  const run = makeRunData({ urls, results });
  run.errorExamples.set(`1:${ErrorKind.Http5xx}`, 'boom');
  run.errorExamples.set(`7:${ErrorKind.Timeout}`, 'timed out');
  const s = analyze(run);

  assert.deepEqual(
    s.errors.map((e) => [e.kindName, e.kind, e.status, e.count, e.distinctUrls]),
    [
      ['Http5xx', ErrorKind.Http5xx, 500, 17, 7],
      ['Timeout', ErrorKind.Timeout, 0, 2, 1],
      ['Http5xx', ErrorKind.Http5xx, 503, 1, 1],
    ],
  );
  assert.deepEqual(s.errors[0]!.sampleUrls, urls.slice(0, 3).concat(urls.slice(3, 5)));
  assert.equal(s.errors[0]!.sampleUrls.length, 5);
  assert.equal(s.errors[0]!.example, 'boom');
  assert.equal(s.errors[1]!.example, 'timed out');
  assert.equal(s.distinctUrlsFailed, 8);
  assert.equal(s.urlsNeverSucceeded, 7);
  assert.equal(s.distinctUrlsRequested, 8);
});

test('redirects: loops and excessive chains are errors, working redirects are listed after them', () => {
  const run = makeRunData({
    results: [
      { url: 0, hops: 2, phase: 1 },
      { url: 0, hops: 2, phase: 1 },
      { url: 1, kind: 'RedirectLoop', hops: 10, phase: 1 },
      { url: 2, kind: 'TooManyRedirects', hops: 10, phase: 1 },
      { url: 2, kind: 'TooManyRedirects', hops: 10, phase: 1 },
    ],
  });
  run.redirectChains.set(0, 'https://example.com/ → https://example.com/home');
  run.redirectChains.set(1, 'a → b → a');
  const s = analyze(run);
  assert.equal(s.loopUrls, 2);
  assert.equal(s.redirectedOkUrls, 1);
  assert.deepEqual(
    s.redirects.map((r) => [r.url, r.chain, r.isError]),
    [
      ['https://example.com/blog/first', 'a → b → a', true],
      ['https://example.com/about', '', true],
      ['https://example.com/', 'https://example.com/ → https://example.com/home', false],
    ],
  );
  assert.equal(s.statusCodes['200'], 2);
  assert.equal(s.statusCodes['0'], undefined);
});

test('status codes: only requests that got a status, keys ascending', () => {
  const s = makeSummary({
    results: [{ status: 500, kind: 'Http5xx' }, { status: 200 }, { status: 404, kind: 'Http4xx' }, { status: 200 }, { kind: 'Connection' }],
  });
  assert.deepEqual(s.statusCodes, { '200': 2, '404': 1, '500': 1 });
  assert.deepEqual(Object.keys(s.statusCodes), ['200', '404', '500']);
});

// ---- generator health ------------------------------------------------------------------------------

const sample = (over: Partial<Sample> = {}): Sample => ({ offsetMs: 0, users: 10, inFlight: 5, cpuPct: 20, eventLoopLagMs: 2, worker: 0, ...over });

test('generator: calm run is not saturated', () => {
  const g = makeSummary().generator;
  assert.equal(g.saturated, false);
  assert.equal(g.note, undefined);
  assert.equal(g.avgCpuPct, 20);
  assert.equal(g.maxEventLoopLagMs, 2);
  assert.equal(g.maxInFlight, 5);
  assert.deepEqual(g.perWorkerLagMs, [2]);
  assert.equal(g.workers, 1);
});

test('multi-worker: users and in-flight are totals over the workers, from unaligned sample times', () => {
  // 2 workers, 10 users each, sampled at different offsets; worker 1 samples twice as often.
  const two: Sample[] = [
    sample({ worker: 0, offsetMs: 20_000, users: 10, inFlight: 3 }),
    sample({ worker: 1, offsetMs: 20_400, users: 9, inFlight: 4 }),
    sample({ worker: 1, offsetMs: 20_900, users: 11, inFlight: 6 }),
    sample({ worker: 0, offsetMs: 21_300, users: 10, inFlight: 7 }),
    sample({ worker: 1, offsetMs: 21_800, users: 10, inFlight: 1 }),
  ];
  const s2 = makeSummary({ samples: two, results: [{ phase: 1, startMs: 20_000 }] });
  assert.equal(s2.phases[1]!.avgUsers, 20);
  assert.equal(s2.timeline[0]!.avgUsers, 20);
  // second 20: max(3) + max(4, 6) = 9; second 21: 7 + 1 = 8
  assert.equal(s2.generator.maxInFlight, 9);
  assert.equal(s2.generator.avgCpuPct, 20, 'CPU stays an average');

  // 4 workers sharing 400 users (100 each), each sampled once per second at its own offset.
  const four: Sample[] = [];
  for (let sec = 10; sec < 70; sec++) {
    for (let w = 0; w < 4; w++) four.push(sample({ worker: w, offsetMs: sec * 1000 + w * 170, users: 100, inFlight: 25 + w, eventLoopLagMs: w }));
  }
  const s4 = makeSummary({ samples: four });
  assert.equal(s4.phases[1]!.avgUsers, 400);
  assert.ok(s4.timeline.every((b) => b.avgUsers === 400));
  assert.equal(s4.generator.maxInFlight, 25 + 26 + 27 + 28);
  assert.equal(s4.generator.maxEventLoopLagMs, 3);
  assert.equal(s4.generator.workers, 4);
});

test('generator: more than 10 % of samples with high event-loop lag saturates it; exactly 10 % does not', () => {
  const samples = (high: number): Sample[] =>
    Array.from({ length: 10 }, (_, i) => sample({ offsetMs: i * 1000, eventLoopLagMs: i < high ? 150 : 5 }));
  assert.equal(makeSummary({ samples: samples(1) }).generator.saturated, false);
  const hot = makeSummary({ samples: samples(3) }).generator;
  assert.equal(hot.saturated, true);
  assert.match(hot.note ?? '', /event loop was delayed by more than 100 ms for 30% of the run/);
  assert.equal(hot.maxEventLoopLagMs, 150);
});

test('generator: hot CPU and dropped arrivals saturate it with their own notes', () => {
  const cpu = makeSummary({ samples: [sample({ cpuPct: 95 }), sample({ cpuPct: 90 }), sample(), sample(), sample()] }).generator;
  assert.equal(cpu.saturated, true);
  assert.match(cpu.note ?? '', /CPU was above 85% for 40% of the run/);
  assert.equal(cpu.maxCpuPct, 95);

  const dropped = makeSummary({ droppedArrivals: 1 }).generator;
  assert.equal(dropped.saturated, true);
  assert.equal(dropped.droppedArrivals, 1);
  assert.match(dropped.note ?? '', /^1 scheduled request was not sent because the in-flight cap \(5,000\) was reached\.$/);
  assert.match(makeSummary({ droppedArrivals: 1234 }).generator.note ?? '', /^1,234 scheduled requests were not sent/);
});

test('generator: highest lag per worker', () => {
  const g = makeSummary({
    workers: 3,
    samples: [sample({ worker: 0, eventLoopLagMs: 4 }), sample({ worker: 0, eventLoopLagMs: 9 }), sample({ worker: 2, eventLoopLagMs: 30 })],
  }).generator;
  assert.deepEqual(g.perWorkerLagMs, [9, 0, 30]);
  assert.equal(g.workers, 3);
  assert.equal(g.saturated, false); // 30 ms is below the 100 ms line
});

// ---- findings --------------------------------------------------------------------------------------

test('findings: healthy run', () => {
  const s = makeSummary({ results: repeat(30, { phase: 1, latencyMs: 120 }, 60_000).map((r, i) => ({ ...r, url: i % 3 })) });
  assert.deepEqual(
    s.findings.map((f) => [f.severity, f.title]),
    [
      ['good', 'No redirect loops detected'],
      ['good', 'No failed requests'],
      ['good', '95% of page views loaded within 0.12 seconds'],
      ['good', `Handled ${s.capacity.sustainedLevel} simultaneous visitors within targets`],
    ],
  );
  assert.match(find(s, /No redirect loops/).detail, /^Across 3 different pages, no page redirected in a circle or through an excessive chain \(more than 10 redirects\)\.$/);
  assert.equal(find(s, /No failed requests/).detail, 'All 30 page views completed successfully.');
  assert.ok(s.findings.every((f) => !f.technicalOnly));
});

test('findings: singular and plural wording', () => {
  const one = makeSummary({ results: [{ url: 1, kind: 'RedirectLoop', phase: 1 }, { phase: 1 }] });
  assert.equal(find(one, /circle/).title, '1 page redirects in a circle and never loads');
  assert.match(find(one, /circle/).detail, /^Visitors would see a browser error for this page\. Example:\n- https:\/\/example\.com\/blog\/first$/);

  const two = makeSummary({
    results: [{ url: 1, kind: 'RedirectLoop', phase: 1 }, { url: 2, kind: 'TooManyRedirects', phase: 1 }, { phase: 1 }],
  });
  assert.equal(find(two, /circle/).title, '2 pages redirect in a circle and never load');
  assert.match(find(two, /circle/).detail, /these pages\. Examples:\n- .*\n- /);
  assert.ok(!titles(two).includes('No redirect loops detected'));

  assert.equal(find(makeSummary({ results: [{ phase: 1 }] }), /No failed/).detail, 'The only page view completed successfully.');
});

test('findings: failures by type', () => {
  const s = makeSummary({
    results: [
      ...repeat(3, { url: 0, phase: 1, kind: 'Http5xx' }),
      { url: 1, phase: 1, kind: 'Http4xx', status: 404 },
      { url: 2, phase: 1, kind: 'Http4xx', status: 429 },
      { url: 2, phase: 1, kind: 'Timeout', latencyMs: 30_000 },
      { url: 1, phase: 1, kind: 'Connection' },
      { url: 0, phase: 1, kind: 'BadContent' },
      ...repeat(100, { phase: 1 }),
    ],
  });
  const run = s.run;
  run.errorExamples.set(`0:${ErrorKind.BadContent}`, 'Server Error in /');
  const again = analyze(run);

  const server = find(again, /^Server errors \(HTTP 500\)$/);
  assert.equal(server.detail, '1 page (3 requests) returned a server error. Example:\n- https://example.com/');
  assert.equal(server.severity, 'bad'); // 7 of 107 requests failed (6.5 %), above the 1 % target
  assert.equal(find(again, /not exist/).title, 'Pages that do not exist (HTTP 404)');
  assert.match(find(again, /not exist/).detail, /^1 page \(1 request\) returned "not found"\. These should be fixed or removed from the URL list\. Example:/);
  assert.match(find(again, /HTTP 429/).detail, /rate-limiting the test traffic/);
  assert.match(find(again, /did not respond in time/).detail, /^1 page \(1 request\) did not complete within 30 seconds\./);
  assert.match(find(again, /Connection problems/).detail, /connection reset or refused/);
  assert.match(find(again, /looked broken/).detail, /\(first example: "Server Error in \/"\)/);
});

test('findings: 404 wording follows the mode; failure severity follows the error target', () => {
  const sitemap = makeSummary({
    args: ['load', '--sitemap', 'https://example.com/sitemap.xml'],
    results: [{ url: 1, phase: 1, kind: 'Http4xx', status: 404 }, ...repeat(500, { phase: 1 })],
  });
  assert.equal(sitemap.run.mode, 'sitemap');
  assert.equal(find(sitemap, /not exist/).title, 'Pages listed in the sitemap that do not exist (HTTP 404)');
  assert.match(find(sitemap, /not exist/).detail, /removed from the sitemap or fixed/);

  const low = makeSummary({ results: [{ phase: 1, kind: 'Http5xx' }, ...repeat(500, { phase: 1 })] });
  assert.equal(find(low, /Server errors/).severity, 'warn');
  const high = makeSummary({ results: [{ phase: 1, kind: 'Http5xx' }, ...repeat(10, { phase: 1 })] });
  assert.equal(find(high, /Server errors/).severity, 'bad');
});

test('findings: more examples than listed end with a count', () => {
  const urls = Array.from({ length: 9 }, (_, i) => `https://x.test/e/${i}`);
  const s = makeSummary({ urls, results: urls.map((_, url) => ({ url, phase: 1, kind: 'Http5xx' as const })) });
  assert.match(find(s, /Server errors/).detail, /9 pages \(9 requests\) returned a server error\. Examples:\n(- .*\n){5}- \+4 more$/);
});

test('findings: redirecting addresses, slow pages, recovery, coverage, interruption, safety stop', () => {
  const run = makeRunData({
    args: ['load', '--sitemap', 'https://example.com/sitemap.xml'],
    sourceCount: 10,
    results: [
      { url: 0, phase: 1, hops: 1 },
      ...repeat(5, { url: 1, phase: 1, latencyMs: 4000 }),
      ...repeat(5, { url: 2, phase: 1, latencyMs: 100 }),
    ],
  });
  run.redirectChains.set(0, 'https://example.com/en/');
  run.interrupted = true;
  const s = analyze(run);

  const redirected = find(s, /redirects to a different address/);
  assert.equal(redirected.title, '1 sitemap URL redirects to a different address');
  assert.equal(redirected.severity, 'info');
  assert.match(redirected.detail, /^It works, but the sitemap should ideally list the final address to avoid an extra round-trip\. Example:\n- https:\/\/example\.com\/ -> https:\/\/example\.com\/en\/$/);
  // A probe chain starts with the URL itself: it is listed once, not twice.
  run.redirectChains.set(0, 'https://example.com/ -> [301] https://example.com/en/ -> [200]');
  assert.match(find(analyze(run), /redirects to a different address/).detail, /\n- https:\/\/example\.com\/ -> \[301\] https:\/\/example\.com\/en\/ -> \[200\]$/);
  assert.equal(find(s, /slower than/).title, '1 page slower than the 3-second target');
  assert.equal(find(s, /slower than/).detail, 'Slowest page:\n- https://example.com/blog/first (4.00 seconds)');
  const coverage = find(s, /Sample of/);
  assert.equal(coverage.title, 'Sample of the sitemap tested');
  assert.equal(coverage.detail, '3 of 10 sitemap pages were included in this test.');
  assert.equal(find(s, /stopped before completion/).severity, 'info');

  const aborted = makeSummary({ aborted: true, abortReason: 'Too many errors.', results: repeat(5, { phase: 1 }) });
  assert.equal(find(aborted, /stopped early/).severity, 'bad');
  assert.equal(find(aborted, /stopped early/).detail, 'Too many errors. The site was failing most requests, so the test was ended to avoid further impact.');
  assert.ok(!titles(aborted).includes('Test was stopped before completion'));
});

test('findings: coverage depends on the mode and ignores duplicates', () => {
  const urlsMode = makeSummary({ sourceCount: 10, results: repeat(3, { phase: 1 }) });
  assert.equal(find(urlsMode, /Sample of/).title, 'Sample of the URL list tested');
  assert.equal(find(urlsMode, /Sample of/).detail, '3 of 10 URLs were included in this test.');
  assert.ok(!titles(makeSummary({ results: repeat(3, { phase: 1 }) })).some((t) => /Sample of/.test(t)));
  assert.ok(!titles(makeSummary({ sourceCount: 5, duplicates: 2, results: repeat(3, { phase: 1 }) })).some((t) => /Sample of/.test(t)));
});

test('findings: stress capacity and recovery', () => {
  const step = (phase: number, latencyMs: number): ResultSpec[] => repeat(30, { phase, latencyMs }, 1000);
  const limit = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100), ...step(2, 5000), ...step(3, 100)] });
  const cap = find(limit, /^Capacity limit/);
  assert.equal(cap.title, 'Capacity limit: between 20 and 30 simultaneous visitors');
  assert.match(cap.detail, /^Up to 20 simultaneous visitors the site met both targets\. At 30 simultaneous visitors: 95% of page views took up to 5\.00 seconds and 0% of requests failed\.$/);
  assert.equal(find(limit, /recovered after the peak/).severity, 'good');

  const clean = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 100), ...step(2, 100)] });
  assert.equal(find(clean, /No capacity limit reached/).title, 'No capacity limit reached up to 30 simultaneous visitors');

  const slowRecovery = makeSummary({ args: STRESS, results: [...step(0, 100), ...step(1, 5000), ...step(3, 5000)] });
  assert.equal(find(slowRecovery, /not fully recovered/).severity, 'warn');
  assert.match(find(slowRecovery, /not fully recovered/).detail, /still took 5\.00 seconds with 0% errors\./);
});

test('findings: generator note is technical only', () => {
  const s = makeSummary({ droppedArrivals: 5, results: repeat(30, { phase: 1 }) });
  const f = find(s, /Test machine may be a bottleneck/);
  assert.equal(f.technicalOnly, true);
  assert.equal(f.severity, 'warn');
  assert.match(f.detail, /^5 scheduled requests were not sent/);
});

test('hostOf: host of the first URL, unknown when there is none', () => {
  assert.equal(hostOf(makeSummary()), 'example.com');
  assert.equal(hostOf({ run: { urls: ['http://api.example.com:8080/x'] } as never }), 'api.example.com');
  assert.equal(hostOf({ run: { urls: [] } as never }), 'unknown');
  assert.equal(hostOf({ run: { urls: ['nonsense'] } as never }), 'unknown');
});

// ---- tiny runs -------------------------------------------------------------------------------------

test('zero results: a complete summary without NaN or Infinity', () => {
  const s = makeSummary({ results: [] });
  assertCleanSummary(s);
  assert.equal(s.overall.requests, 0);
  assert.equal(s.verdict, 'fail');
  assert.deepEqual(s.timeline, []);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.sections, []);
  assert.deepEqual(s.slowestUrls, []);
  assert.deepEqual(s.worstRequests, []);
  assert.equal(s.histogram.length, 14);
  assert.equal(s.distinctUrlsRequested, 0);
  assert.ok(!titles(s).includes('No failed requests'));
  assert.ok(!titles(s).includes('No redirect loops detected'));
});

test('zero results in every kind of degenerate run', () => {
  for (const over of [
    { totalMs: 0 },
    { phaseRuns: [] },
    { samples: [] },
    { urls: [] },
    { workers: 0 },
    { args: STRESS },
    { args: ['smoke', ...URLS] },
  ]) {
    assertCleanSummary(makeSummary({ ...over, results: [] }));
  }
});

test('one result: ok, failed, and slow', () => {
  for (const spec of [{ phase: 1 }, { phase: 1, kind: 'Timeout' as const, latencyMs: 30_000 }, { phase: 1, latencyMs: 90_000 }, {}]) {
    const s = makeSummary({ results: [spec] });
    assertCleanSummary(s);
    assert.equal(s.overall.requests, 1);
    assert.equal(s.distinctUrlsRequested, 1);
    assert.equal(s.timeline.length, 1);
  }
  const ok = makeSummary({ results: [{ phase: 1 }] });
  assert.equal(ok.overall.latency.p95, 100);
  assert.equal(ok.verdict, 'pass');
  assert.equal(ok.slowestUrls.length, 1);
  assert.equal(ok.worstRequests.length, 1);
});

test('one result with no phase runs and with a stray phase index', () => {
  assertCleanSummary(makeSummary({ phaseRuns: [], results: [{ phase: 0 }] }));
  assertCleanSummary(makeSummary({ results: [{ phase: 9, url: 7 }] })); // phase and URL the run never declared
});

// ---- breaches flagged by the runner ----------------------------------------------------------------

const full = (phase: number, latencyMs = 100): ResultSpec[] => repeat(30, { phase, latencyMs }, 1000);

function stressSummary(specs: ResultSpec[], breached: number[], skipped: number[] = []): RunSummary {
  const run = makeRunData({ args: STRESS, results: specs });
  for (const i of breached) run.phaseRuns[i]!.breached = true;
  for (const i of skipped) run.phaseRuns[i]!.skipped = true;
  return analyze(run);
}

test('breached step with too few requests is still the limit (not "no limit found")', () => {
  const s = stressSummary([...full(0), ...repeat(3, { phase: 1, kind: 'Timeout', latencyMs: 30_000 })], [1], [2, 3]);
  assert.equal(s.verdict, 'limit-found');
  assert.equal(s.verdictReason, 'Targets were met up to 10 users; they were exceeded at 20 users.');
  assert.equal(s.capacity.limitPhase?.run.index, 1);
  assert.equal(s.capacity.limitLevel, 20);
  assert.equal(s.capacity.sustainedLevel, 10);
  assert.ok(!titles(s).some((t) => /No capacity limit reached/.test(t)), titles(s).join(' | '));
  const limit = find(s, /^Capacity limit/);
  assert.equal(limit.title, 'Capacity limit: between 10 and 20 simultaneous visitors');
  assert.equal(
    limit.detail,
    'Up to 10 simultaneous visitors the site met both targets. ' +
      'Above that, the site already failed the targets at 20 simultaneous visitors (only 3 requests completed in that step).',
  );
  assertCleanSummary(s);
});

test('breached step: singular and empty wording; a well-measured breach keeps the precise numbers', () => {
  const one = stressSummary([...full(0), { phase: 1, kind: 'Timeout', latencyMs: 30_000 }], [1], [2, 3]);
  assert.match(find(one, /^Capacity limit/).detail, /\(only 1 request completed in that step\)\.$/);

  const none = stressSummary(full(0), [1], [2, 3]);
  assert.equal(none.verdict, 'limit-found');
  assert.equal(none.capacity.limitPhase?.stats.requests, 0);
  assert.equal(none.capacity.limitPhase?.sloPass, undefined);
  assert.match(find(none, /^Capacity limit/).detail, /\(no requests completed in that step\)\.$/);

  const measured = stressSummary([...full(0), ...full(1, 5000)], [1], [2, 3]);
  assert.match(find(measured, /^Capacity limit/).detail, /At 20 simultaneous visitors: 95% of page views took up to 5\.00 seconds/);
});

test('breached lowest step with few requests fails; a breached step is never the sustained level', () => {
  const lowest = stressSummary(repeat(3, { phase: 0, kind: 'Timeout', latencyMs: 30_000 }), [0], [1, 2, 3]);
  assert.equal(lowest.verdict, 'fail');
  assert.equal(lowest.verdictReason, 'The site did not meet the targets even at the lowest load step.');
  assert.equal(lowest.capacity.limitPhase?.run.index, 0);

  // The runner flagged step 1 although its (healthy-looking) numbers pass: the flag wins.
  const flagged = stressSummary([...full(0), ...full(1)], [1], [2, 3]);
  assert.equal(flagged.capacity.sustainedLevel, 10);
  assert.equal(flagged.capacity.limitLevel, 20);
  assert.equal(flagged.verdict, 'limit-found');
});

test('a thin step the runner did NOT flag is still ignored', () => {
  const s = stressSummary([...full(0), ...repeat(3, { phase: 1, kind: 'Timeout', latencyMs: 30_000 })], []);
  assert.equal(s.capacity.limitPhase, undefined);
  assert.equal(s.capacity.sustainedLevel, 10);
  assert.equal(s.verdict, 'pass');
  assert.ok(titles(s).some((t) => /No capacity limit reached/.test(t)));
});

test('protective stop without a limit phase: no "no capacity limit" claim', () => {
  const run = makeRunData({ args: STRESS, results: [...full(0), ...full(1)], aborted: true, abortReason: 'stop' });
  const s = analyze(run);
  assert.equal(s.verdict, 'limit-found');
  assert.ok(!titles(s).some((t) => /No capacity limit reached/.test(t)));
});

// ---- steady state ----------------------------------------------------------------------------------

test('steady: ramps are excluded, only the steady phase counts', () => {
  const s = makeSummary({
    results: [...repeat(20, { phase: 0, latencyMs: 9000 }, 1000), ...repeat(20, { phase: 1, latencyMs: 100 }, 1000), ...repeat(5, { phase: 2, latencyMs: 8000 })],
  });
  assert.equal(s.overall.requests, 45);
  assert.equal(s.steady.requests, 20);
  assert.equal(s.steady.latency.p95, 100);
  assert.equal(s.steady.seconds, 60);
  assert.equal(s.steady.name, 'Steady-state');
  assert.equal(s.verdict, 'pass');
});

test('steady: skipped steady phases are excluded', () => {
  const run = makeRunData({
    args: ['--stage', '10@30s', '--stage', '20@30s', ...URLS],
    results: [...repeat(10, { phase: 0, latencyMs: 100 }), ...repeat(10, { phase: 1, latencyMs: 9000 })],
  });
  run.phaseRuns[1]!.skipped = true;
  const s = analyze(run);
  assert.equal(s.steady.requests, 10);
  assert.equal(s.steady.latency.p95, 100);
  assert.equal(s.steady.seconds, 30);
});

test('steady: without a steady phase it is the whole run', () => {
  const s = makeSummary({
    args: ['--stage', '10-20@30s', ...URLS],
    results: [...repeat(10, { phase: 0, latencyMs: 100 }), ...repeat(5, { phase: 0, latencyMs: 700 })],
  });
  assert.equal(s.phases.every((p) => p.run.phase.from !== p.run.phase.to), true);
  assert.equal(s.steady.requests, s.overall.requests);
  assert.equal(s.steady.latency.p95, s.overall.latency.p95);
  assert.equal(s.steady.name, 'Steady-state');
});

test('steady phase without requests (interrupted in the ramp): the verdict uses the whole run and says so', () => {
  const ramp = repeat(30, { phase: 0, latencyMs: 150 }, 10_000);
  const interrupted = makeSummary({ interrupted: true, results: ramp });
  assert.equal(interrupted.steady.requests, 0);
  assert.equal(interrupted.verdict, 'pass');
  assert.equal(
    interrupted.verdictReason,
    'Whole-run p95 150 ms (target 3.00 s), errors 0% (target 1%). The run was interrupted before the steady phase; these numbers cover the whole run.',
  );
  assert.ok(titles(interrupted).includes('95% of page views loaded within 0.15 seconds'));

  const slow = makeSummary({ interrupted: true, results: repeat(30, { phase: 0, latencyMs: 9000 }, 10_000) });
  assert.equal(slow.verdict, 'fail');
  assert.match(slow.verdictReason, /cover the whole run\.$/);

  const notInterrupted = makeSummary({ results: ramp });
  assert.doesNotMatch(notInterrupted.verdictReason, /interrupted/);
});

test('a skipped phase with start = end = 0 gives finite stats', () => {
  const run = makeRunData({ results: [{ phase: 2, latencyMs: 80 }] });
  Object.assign(run.phaseRuns[2]!, { skipped: true, startMs: 0, endMs: 0 });
  const s = analyze(run);
  assertCleanSummary(s);
  assert.equal(s.phases[2]!.stats.seconds, 0.001);
  assert.equal(s.phases[2]!.sloPass, undefined);
  assert.equal(s.phases[2]!.avgUsers, 0);
});

// ---- caps ------------------------------------------------------------------------------------------

test('lists are capped while the counts stay true', () => {
  const total = MAX_LOOP_URLS + 1 + MAX_OK_REDIRECTS + 100; // 1001 loops, 300 working redirects
  const urls = Array.from({ length: total }, (_, i) => `https://x.test/s${i}/p`);
  const results: ResultSpec[] = urls.map((_, url) =>
    url <= MAX_LOOP_URLS ? { url, phase: 1, kind: 'RedirectLoop', hops: 10 } : { url, phase: 1, hops: 1 },
  );
  const s = makeSummary({ urls, results });

  assert.equal(s.loopUrls, MAX_LOOP_URLS + 1);
  assert.equal(s.redirectedOkUrls, MAX_OK_REDIRECTS + 100);
  assert.equal(s.redirects.filter((r) => r.isError).length, MAX_LOOP_URLS);
  assert.equal(s.redirects.filter((r) => !r.isError).length, MAX_OK_REDIRECTS);
  assert.equal(s.redirects.length, MAX_LOOP_URLS + MAX_OK_REDIRECTS);
  assert.equal(s.sections.length, MAX_SECTIONS);
  assert.equal(s.omittedSections, total - MAX_SECTIONS);
  assert.equal(find(s, /circle/).title, '1,001 pages redirect in a circle and never load');
  assert.match(find(s, /circle/).detail, /- \+991 more$/);
  assert.match(find(s, /redirect to a different address/).title, /^300 URLs redirect/);
  assert.equal(s.verdictReason, '1,001 URLs redirect in a loop or exceed the redirect limit.');
});

test('omittedSections is 0 when every section fits', () => {
  assert.equal(makeSummary().omittedSections, 0);
  assert.equal(makeSummary({ results: [] }).omittedSections, 0);
});

// ---- wording ---------------------------------------------------------------------------------------

test('wording: the speed target reads "3-second", a redirect without a recorded chain has no dangling arrow', () => {
  const run = makeRunData({
    args: ['load', ...URLS, '--slo-p95', '2500ms'],
    results: [{ url: 0, phase: 1, hops: 1 }, ...repeat(5, { url: 1, phase: 1, latencyMs: 4000 })],
  });
  const s = analyze(run);
  assert.equal(find(s, /slower than/).title, '1 page slower than the 2.5-second target');
  const redirected = find(s, /redirects to a different address/);
  assert.equal(redirected.detail.endsWith('Example:\n- https://example.com/  (redirects to another address)'), true, redirected.detail);
  assert.doesNotMatch(redirected.detail, /→\s*$/);
});

test('wording: fractional timeouts keep their decimals', () => {
  const s = makeSummary({ args: ['load', ...URLS, '--timeout', '1500ms'], results: [{ phase: 1, kind: 'Timeout', latencyMs: 1500 }, ...repeat(3, { phase: 1 })] });
  assert.match(find(s, /did not respond in time/).detail, /did not complete within 1\.5 seconds\./);
  const one = makeSummary({ args: ['load', ...URLS, '--timeout', '1s'], results: [{ phase: 1, kind: 'Timeout', latencyMs: 1000 }] });
  assert.match(find(one, /did not respond in time/).detail, /within 1 second\./);
});

test('wording: the coverage finding says whether filters or the URL cap reduced the list', () => {
  const urls = Array.from({ length: 50 }, (_, i) => `https://example.com/p/${i}`);
  const capped = makeSummary({ args: ['smoke', '--sitemap', 'https://example.com/sitemap.xml'], urls, sourceCount: 200, results: repeat(3, { phase: 0 }) });
  assert.equal(find(capped, /Sample of/).detail, '50 of 200 sitemap pages were included in this test (random sample capped at 50 URLs).');

  const filtered = makeSummary({ args: ['load', ...URLS, '--include', 'blog'], sourceCount: 10, results: repeat(3, { phase: 1 }) });
  assert.equal(find(filtered, /Sample of/).detail, '3 of 10 URLs were included in this test (narrowed by --include/--exclude).');

  const both = makeSummary({ args: ['load', ...URLS, '--exclude', 'about', '--max-urls', '3'], sourceCount: 10, results: repeat(3, { phase: 1 }) });
  assert.equal(
    find(both, /Sample of/).detail,
    '3 of 10 URLs were included in this test (narrowed by --include/--exclude, random sample capped at 3 URLs).',
  );
});
// ---- size ------------------------------------------------------------------------------------------

test('one million records are analysed in under 5 seconds', (t) => {
  const urlCount = 20_000;
  const urls = Array.from({ length: urlCount }, (_, i) => `https://example.com/s${i % 50}/page-${i}`);
  const run = makeRunData({ urls, results: [] });
  const kinds = [ErrorKind.None, ErrorKind.None, ErrorKind.None, ErrorKind.None, ErrorKind.Http5xx, ErrorKind.Timeout] as const;
  const total = 1_000_000;
  for (let i = 0; i < total; i++) {
    const kind = kinds[i % kinds.length]!;
    run.results.push({
      urlIndex: (i * 7919) % urlCount,
      phaseIndex: i % 3,
      startMs: i % 85_000,
      latencyMs: 20 + ((i * 31) % 2000),
      ttfbMs: 10 + ((i * 17) % 500),
      bytes: 5000,
      status: kind === ErrorKind.None ? 200 : kind === ErrorKind.Http5xx ? 500 : 0,
      hops: 0,
      kind,
    });
  }

  const t0 = performance.now();
  const s = analyze(run);
  const elapsed = performance.now() - t0;

  assert.equal(s.overall.requests, total);
  assert.equal(s.distinctUrlsRequested, urlCount);
  assert.equal(s.sections.length, 50);
  assert.equal(s.slowestUrls.length, 15);
  assert.equal(s.worstRequests.length, 10);
  assert.ok(s.timeline.length > 0);
  assert.ok(elapsed < 5000, `analyze took ${Math.round(elapsed)} ms`);
  t.diagnostic(`analyze(1,000,000 records) took ${Math.round(elapsed)} ms`);
});

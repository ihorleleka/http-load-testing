import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { parseArgs } from '../src/core/parse.ts';
import { totalDurationMs } from '../src/core/plan.ts';
import { analyze, prepare, runLoad, runTest } from '../src/engine/index.ts';
import type { LiveSnapshot, RunData, RunSummary } from '../src/engine/index.ts';
import { ErrorKind } from '../src/engine/result-store.ts';
import { FakeSite } from './helpers/fake-site.ts';

const quiet = { log: () => {} };

async function withSite<T>(fn: (site: FakeSite) => Promise<T>): Promise<T> {
  const site = await FakeSite.start();
  try {
    return await fn(site);
  } finally {
    await site.close();
  }
}

function urlCounts(s: RunSummary): Map<number, number> {
  const counts = new Map<number, number>();
  for (const r of s.run.results) counts.set(r.urlIndex, (counts.get(r.urlIndex) ?? 0) + 1);
  return counts;
}

function crawl(site: FakeSite, sitemap: string, workers: number): Promise<RunSummary> {
  return runTest(parseArgs(['crawl', '--sitemap', `${site.baseUrl}${sitemap}`, '--workers', String(workers)]), quiet);
}

const okUrls = (site: FakeSite): string => ['/ok/1', '/ok/2', '/ok/3', '/ok/4', '/ok/5'].map((p) => site.baseUrl + p).join(';');

test('(a)(b)(k) crawl requests every URL exactly once with 1 and with 3 workers', async () => {
  await withSite(async (site) => {
    const one = await crawl(site, '/sitemap.xml', 1);
    assert.equal(one.overall.requests, 7);
    assert.equal(one.overall.failed, 0);
    assert.equal(one.verdict, 'pass', one.verdictReason);
    assert.equal(one.redirectedOkUrls, 1);
    assert.equal(one.run.workers, 1);
    assert.equal(one.run.redirectChains.size, 1);

    const three = await crawl(site, '/sitemap.xml', 3);
    assert.equal(three.run.workers, 3);
    assert.equal(three.overall.requests, 7);
    const counts = urlCounts(three);
    assert.equal(counts.size, 7);
    for (const [url, n] of counts) assert.equal(n, 1, `URL ${three.run.urls[url]} requested ${n} times`);
    assert.equal(three.overall.ok, one.overall.ok);
    assert.equal(three.phases[0]!.run.skipped, false);
    assert.ok(three.run.totalMs < 10_000, `crawl took ${three.run.totalMs} ms`);
  });
});

test('(c) crawl of the bad sitemap reports loops, 500, 404 and bad content', async () => {
  await withSite(async (site) => {
    const s = await crawl(site, '/sitemap-bad.xml', 2);
    assert.equal(s.overall.requests, 6);
    assert.equal(s.verdict, 'fail');
    assert.equal(s.loopUrls, 2);
    const statuses = s.errors.map((e) => e.status);
    assert.ok(statuses.includes(500), JSON.stringify(s.errors));
    assert.ok(statuses.includes(404), JSON.stringify(s.errors));
    const bad = s.errors.find((e) => e.kind === ErrorKind.BadContent);
    assert.equal(bad?.distinctUrls, 2);
    assert.ok(bad?.example !== undefined, 'error example carried over from the worker');
    assert.ok(s.redirects.filter((r) => r.isError).every((r) => r.chain.length > 0), 'loop chains carried over');
  });
});

test('(d) closed model with 2 workers ramps to the full user count', async () => {
  await withSite(async (site) => {
    // Shape of `load --users 10 --ramp 1s --duration 3s` without its fixed 15 s ramp-down.
    const s = await runTest(
      parseArgs(['custom', '--urls', okUrls(site), '--stage', '0-10@1s', '--stage', '10@3s', '--think', '50', '--workers', '2']),
      quiet,
    );
    assert.equal(s.run.workers, 2);
    assert.ok(s.overall.requests > 50, `only ${s.overall.requests} requests`);
    assert.equal(s.run.phaseRuns[1]!.peakUsers, 10);
    assert.ok(s.run.phaseRuns[0]!.peakUsers <= 10);
    assert.ok(s.run.samples.some((x) => x.worker === 0) && s.run.samples.some((x) => x.worker === 1));
    for (const x of s.run.samples) assert.ok(x.cpuPct >= 0 && x.cpuPct <= 100 && x.eventLoopLagMs >= 0);
    assert.ok(s.run.phaseRuns[1]!.startMs >= s.run.phaseRuns[0]!.endMs - 1);
  });
});

test('(e) open model holds the arrival rate', async () => {
  await withSite(async (site) => {
    const s = await runTest(
      // /slow (about 300 ms) keeps requests in flight long enough to be sampled: against instant pages a fast machine
      // (a CI runner) can find none in flight at every sampling instant, and peak concurrency would honestly read 0
      parseArgs(['custom', '--model', 'open', '--urls', `${site.baseUrl}/slow`, '--stage', '40@4s', '--workers', '2']),
      quiet,
    );
    const steady = s.phases[0]!.stats;
    assert.ok(steady.rps >= 30 && steady.rps <= 50, `rps ${steady.rps}`);
    assert.equal(s.run.droppedArrivals, 0);
    assert.ok(s.run.phaseRuns[0]!.peakUsers >= 1);
  });
});

test('(f) stress skips to recovery after a breached step', async () => {
  await withSite(async (site) => {
    const s = await runTest(
      parseArgs([
        'stress', '--urls', `${site.baseUrl}/slow`, '--slo-p95', '100ms', '--step-users', '2', '--max-users', '8',
        '--step-duration', '3s', '--think', '0', '--yes',
      ]),
      quiet,
    );
    const runs = s.run.phaseRuns;
    assert.equal(runs[0]!.breached, true);
    for (const pr of runs.slice(1, -1)) assert.equal(pr.skipped, true, pr.phase.name);
    const recovery = runs.at(-1)!;
    assert.equal(recovery.phase.isRecovery, true);
    assert.equal(recovery.skipped, false);
    assert.ok(s.phases.at(-1)!.stats.requests > 0);
    assert.equal(s.verdict, 'fail');
    assert.equal(s.phases[0]!.sloPass, false, 'the report agrees with the breach');
    // 3 s step + at most 1 s settling + 3 s recovery, plus teardown
    assert.ok(s.run.totalMs < 10_000, `ran ${s.run.totalMs} ms`);
  });
});

test('(g) protective stop ends a failing run early', async () => {
  await withSite(async (site) => {
    const started = Date.now();
    const s = await runTest(
      parseArgs(['load', '--urls', `${site.baseUrl}/boom`, '--users', '5', '--ramp', '0s', '--duration', '60s', '--think', '0', '--abort-errors', '50']),
      quiet,
    );
    assert.equal(s.run.aborted, true);
    assert.equal(s.run.interrupted, false);
    assert.match(s.run.abortReason ?? '', /^Stopped early: \d+% of the last [\d,]+ requests failed \(limit 50%\)\.$/);
    assert.ok(Date.now() - started < 30_000);
    assert.ok(s.overall.requests >= 50);
    assert.equal(s.verdict, 'fail');
  });
});

test('(h) aborting a multi-worker run resolves with what was collected', async () => {
  await withSite(async (site) => {
    const ac = new AbortController();
    let abortedAt = 0;
    setTimeout(() => {
      abortedAt = Date.now();
      ac.abort();
    }, 1500);
    const s = await runTest(
      parseArgs(['load', '--urls', okUrls(site), '--users', '4', '--ramp', '0s', '--duration', '60s', '--think', '50', '--workers', '2']),
      quiet,
      ac.signal,
    );
    assert.ok(abortedAt > 0 && Date.now() - abortedAt < 10_000, `resolved ${Date.now() - abortedAt} ms after the abort`);
    assert.equal(s.run.interrupted, true);
    assert.equal(s.run.aborted, false);
    assert.ok(s.overall.requests > 0);
    assert.ok(s.run.totalMs < 11_500, `ran ${s.run.totalMs} ms`);
    assert.ok(s.run.phaseRuns.slice(1).every((pr) => pr.skipped), 'phases after the abort never started');
  });
});

test('(i) abort before the first request resolves at once with no results', async () => {
  await withSite(async (site) => {
    const started = Date.now();
    const s = await runTest(parseArgs(['load', '--urls', okUrls(site), '--workers', '2']), quiet, AbortSignal.abort());
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.equal(s.run.results.length, 0);
    assert.equal(s.run.workers, 0, 'no worker was started');
    assert.equal(s.run.interrupted, true);
    assert.equal(s.verdict, 'fail');
    assert.equal(s.verdictReason, 'No requests completed.');
    assert.equal(site.requests, 0);
  });
});

test('(j) a stalling target still ends within timeout + 5 s of the planned end', async () => {
  await withSite(async (site) => {
    const o = parseArgs(['custom', '--urls', `${site.baseUrl}/stall`, '--stage', '2@2s', '--timeout', '1s', '--think', '0', '--workers', '1']);
    const started = Date.now();
    const s = await runTest(o, quiet);
    const planned = totalDurationMs(s.run.plan);
    assert.ok(s.run.totalMs <= planned + 6000, `run took ${s.run.totalMs} ms`);
    assert.ok(Date.now() - started <= planned + 6000 + 3000, 'including worker start-up');
    assert.ok(s.errors.some((e) => e.kind === ErrorKind.Timeout));
  });
});

test('(l) live snapshots arrive twice a second and end with the final totals', async () => {
  await withSite(async (site) => {
    const snaps: LiveSnapshot[] = [];
    const s = await runTest(
      parseArgs(['custom', '--urls', okUrls(site) + `;${site.baseUrl}/boom`, '--stage', '3@3s', '--think', '50', '--workers', '2']),
      { log: () => {}, onSnapshot: (x) => snaps.push(x) },
    );
    assert.ok(snaps.length >= 4, `${snaps.length} snapshots`);
    for (let i = 1; i < snaps.length; i++) assert.ok(snaps[i]!.total >= snaps[i - 1]!.total, 'total never decreases');
    for (const x of snaps) {
      assert.ok(x.phaseProgress >= 0 && x.phaseProgress <= 1, `progress ${x.phaseProgress}`);
      assert.ok(x.p95History.length <= 120);
      assert.ok(x.slowest.length <= 3);
      assert.equal(x.phaseCount, 1);
      assert.equal(x.unit, 'users');
      for (const n of [x.rps, x.errorPct, x.p50, x.p95, x.p99, x.ttfbP95, x.elapsedMs, x.plannedMs]) assert.ok(Number.isFinite(n));
    }
    const last = snaps.at(-1)!;
    assert.equal(last.total, s.run.results.length);
    assert.ok(last.tally['200']! > 0 && last.tally['500']! > 0, JSON.stringify(last.tally));
    assert.equal(Object.values(last.tally).reduce((a, b) => a + b, 0), last.total);
    assert.ok(last.failed > 0 && last.errorPct > 0);
    const mid = snaps.find((x) => x.users > 0);
    assert.equal(mid?.targetUsers, 3);
    assert.ok(snaps.some((x) => x.p95History.length >= 2));
    assert.ok(snaps.some((x) => x.slowest.length > 0 && x.slowest[0]!.url.startsWith(site.baseUrl)));
  });
});

test('a crashing worker surfaces as an aborted run, not a hang', async () => {
  await withSite(async (site) => {
    const o = parseArgs(['custom', '--urls', okUrls(site), '--stage', '2@30s', '--workers', '1']);
    const run = await prepare(o, '(test)', undefined, new AbortController().signal);
    run.urls = []; // the worker's picker refuses an empty pool
    const logs: string[] = [];
    const started = Date.now();
    await runLoad(run, { log: (m) => logs.push(m) }, new AbortController().signal);
    assert.ok(Date.now() - started < 10_000);
    assert.equal(run.aborted, true);
    assert.match(run.abortReason ?? '', /^A load-generator worker crashed: /);
    assert.equal(run.workers, 1);
    assert.ok(logs.some((m) => m.includes('worker crashed')));
    assert.equal(analyze(run).verdict, 'fail');
  });
});

// ---- review round 1: exception safety, teardown paths, accuracy ------------------------------------------

/** Wraps worker creation so a test can check that every thread is gone afterwards (`threadId` is -1 once exited). */
function trackWorkers(failAt?: number): { workers: Worker[]; createWorker: (url: URL, index: number) => Worker } {
  const workers: Worker[] = [];
  return {
    workers,
    createWorker: (url, index) => {
      if (index === failAt) throw new Error('no threads left');
      const w = new Worker(url);
      workers.push(w);
      return w;
    },
  };
}

function assertAllGone(workers: Worker[]): void {
  assert.ok(workers.length > 0);
  for (const w of workers) assert.equal(w.threadId, -1, 'worker thread still running');
}

async function prepared(args: string[]): Promise<RunData> {
  return prepare(parseArgs(args), '(test)', undefined, new AbortController().signal);
}

const throwing = (): never => {
  throw new Error('EPIPE: broken pipe, write');
};

test('a log hook that always throws neither fails nor hangs the run', async () => {
  await withSite(async (site) => {
    const t = trackWorkers();
    const run = await prepared([
      'stress', '--urls', `${site.baseUrl}/slow`, '--slo-p95', '100ms', '--step-users', '2', '--max-users', '2',
      '--step-duration', '1s', '--think', '0', '--yes', '--workers', '2',
    ]);
    await runLoad(run, { log: throwing }, new AbortController().signal, { createWorker: t.createWorker });
    assert.equal(run.aborted, false, run.abortReason);
    assert.equal(run.phaseRuns[0]!.breached, true);
    assert.ok(run.results.length > 0);
    assertAllGone(t.workers);
    const again = await crawl(site, '/sitemap.xml', 2);
    assert.equal(again.overall.requests, 7, 'a follow-up run works');
  });
});

test('throwing log and onSnapshot hooks do not break the protective stop', async () => {
  await withSite(async (site) => {
    const t = trackWorkers();
    const run = await prepared(['load', '--urls', `${site.baseUrl}/boom`, '--users', '5', '--ramp', '0s', '--duration', '60s', '--think', '0']);
    const started = Date.now();
    await runLoad(run, { log: throwing, onSnapshot: throwing }, new AbortController().signal, { createWorker: t.createWorker });
    assert.ok(Date.now() - started < 30_000);
    assert.equal(run.aborted, true);
    assert.match(run.abortReason ?? '', /^Stopped early: /);
    assertAllGone(t.workers);
  });
});

test('a worker that cannot be constructed aborts the run without leaking the others', async () => {
  await withSite(async (site) => {
    const t = trackWorkers(1);
    const run = await prepared(['custom', '--urls', okUrls(site), '--stage', '3@30s', '--workers', '3']);
    const started = Date.now();
    await runLoad(run, quiet, new AbortController().signal, { createWorker: t.createWorker });
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    assert.equal(run.aborted, true);
    assert.equal(run.abortReason, 'A load-generator worker could not be started: no threads left');
    assert.equal(run.workers, 1, 'only the worker that started counts');
    assertAllGone(t.workers);
  });
});

test('an internal error during the phases aborts the run and still resolves', async () => {
  await withSite(async (site) => {
    const t = trackWorkers();
    const run = await prepared([
      'stress', '--urls', okUrls(site), '--step-users', '2', '--max-users', '4', '--step-duration', '1s', '--think', '0', '--yes',
    ]);
    run.results.takeColumns = () => {
      throw new Error('store broke');
    };
    await runLoad(run, quiet, new AbortController().signal, { createWorker: t.createWorker });
    assert.equal(run.aborted, true);
    assert.equal(run.abortReason, 'The runner failed: store broke');
    assert.ok(run.results.length > 0);
    assert.ok(run.phaseRuns[0]!.endMs > 0);
    assertAllGone(t.workers);
  });
});

test('open model: workers take turns, so the total matches rate x seconds', async () => {
  await withSite(async (site) => {
    const s = await runTest(parseArgs(['custom', '--model', 'open', '--urls', okUrls(site), '--stage', '30@3s', '--workers', '3']), quiet);
    assert.equal(s.run.workers, 3);
    assert.equal(s.run.droppedArrivals, 0);
    assert.ok(Math.abs(s.run.results.length - 90) <= 1, `${s.run.results.length} requests, expected 90 ± 1`);
  });
});

test('open model: arrivals over --max-inflight are dropped and counted', async () => {
  await withSite(async (site) => {
    const s = await runTest(
      parseArgs(['custom', '--model', 'open', '--urls', `${site.baseUrl}/slow`, '--stage', '40@2s', '--max-inflight', '2', '--workers', '1']),
      quiet,
    );
    assert.ok(s.run.droppedArrivals > 0);
    const issued = s.run.results.length + s.run.droppedArrivals;
    assert.ok(Math.abs(issued - 80) <= 1, `${issued} arrivals, expected 80 ± 1`);
    assert.ok(s.generator.saturated);
  });
});

test('a worker that ignores the soft stop is hard-stopped and terminated without losing its batches', async () => {
  await withSite(async (site) => {
    const t = trackWorkers();
    const run = await prepared(['custom', '--urls', okUrls(site), '--stage', '2@1s', '--think', '50', '--timeout', '1s', '--workers', '2']);
    const started = Date.now();
    await runLoad(run, quiet, new AbortController().signal, { createWorker: t.createWorker, ignoreSoftStop: true });
    assert.ok(Date.now() - started < 1000 + 1000 + 8000, `took ${Date.now() - started} ms`);
    assertAllGone(t.workers);
    // Requests cut by the hard stop (at most one per user) are the only ones missing.
    assert.ok(run.results.length >= site.requests - 2, `${run.results.length} recorded of ${site.requests} sent`);
    assert.ok(run.results.length > 50, 'the worker kept working until the hard stop and its batches arrived');
  });
});

test('a request keeps the phase it started in', async () => {
  await withSite(async (site) => {
    const s = await runTest(
      parseArgs(['custom', '--urls', `${site.baseUrl}/slow`, '--stage', '2@1s', '--stage', '2@1s', '--think', '0', '--workers', '1']),
      quiet,
    );
    const boundary = s.run.phaseRuns[1]!.startMs;
    let crossing = 0;
    for (const r of s.run.results) {
      if (r.phaseIndex === 0) {
        assert.ok(r.startMs <= boundary + 50, `phase-0 request started at ${r.startMs}, phase 1 at ${boundary}`);
        if (r.startMs + r.latencyMs > boundary) crossing++;
      } else {
        assert.equal(r.phaseIndex, 1);
        assert.ok(r.startMs >= boundary - 5, `phase-1 request started at ${r.startMs}, phase 1 at ${boundary}`);
      }
    }
    assert.ok(crossing > 0, 'some phase-0 requests ended in phase 1');
  });
});

test('an abort right after start (3 workers, before init) resolves quickly', async () => {
  await withSite(async (site) => {
    const t = trackWorkers();
    const run = await prepared(['custom', '--urls', okUrls(site), '--stage', '3@30s', '--workers', '3']);
    const ac = new AbortController();
    const started = Date.now();
    const p = runLoad(run, quiet, ac.signal, { createWorker: t.createWorker });
    ac.abort();
    await p;
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(run.workers, 3);
    assert.equal(run.interrupted, true);
    assert.equal(run.results.length, 0);
    assertAllGone(t.workers);
  });
});

test('ramp-down: a retired user finishes its request in flight', async () => {
  await withSite(async (site) => {
    const s = await runTest(
      parseArgs(['custom', '--urls', `${site.baseUrl}/slow`, '--stage', '4@1s', '--stage', '4-0@1s', '--stage', '0@1s', '--think', '0', '--workers', '1']),
      quiet,
    );
    const sent = site.log.filter((r) => r.path === '/slow').length;
    assert.equal(s.run.results.length, sent, 'every request sent was recorded');
    assert.equal(s.overall.failed, 0);
    for (const r of s.run.results) assert.ok(r.phaseIndex <= 1, 'nothing is sent at level 0');
  });
});

test('a user abort cuts in-flight requests after 5 s instead of waiting for the timeout', async () => {
  await withSite(async (site) => {
    const ac = new AbortController();
    let abortedAt = 0;
    setTimeout(() => {
      abortedAt = Date.now();
      ac.abort();
    }, 1000);
    const s = await runTest(
      parseArgs(['custom', '--urls', `${site.baseUrl}/stall`, '--stage', '2@60s', '--timeout', '30s', '--think', '0', '--workers', '1']),
      quiet,
      ac.signal,
    );
    assert.ok(Date.now() - abortedAt < 8000, `resolved ${Date.now() - abortedAt} ms after the abort`);
    assert.equal(s.run.interrupted, true);
    assert.equal(s.run.results.length, 0, 'cut requests are not counted');
  });
});

test('a sequential load run ends when every URL was requested, and the snapshot says so', async () => {
  await withSite(async (site) => {
    const snaps: LiveSnapshot[] = [];
    const s = await runTest(
      parseArgs(['load', '--mode', 'sequential', '--urls', okUrls(site), '--users', '2', '--ramp', '0s', '--duration', '30s', '--think', '0', '--workers', '2']),
      { log: () => {}, onSnapshot: (x) => snaps.push(x) },
    );
    assert.equal(s.run.results.length, 5);
    assert.ok(s.run.totalMs < 5000, `ran ${s.run.totalMs} ms`);
    assert.equal(snaps.at(-1)!.phaseProgress, 1);
    assert.equal(s.run.phaseRuns.at(-1)!.skipped, true, 'the ramp-down never started');
  });
});
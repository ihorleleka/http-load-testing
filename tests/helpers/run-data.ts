/**
 * Builders for hand-made runs, shared by the analyzer, console-renderer and report tests (no network, no engine).
 *
 *   const run = makeRunData({ args: ['stress', '--urls', 'https://a.test/', '--step-users', '10', '--max-users', '30'] });
 *   addResults(run, [{ phase: 0, latencyMs: 120 }, { phase: 1, latencyMs: 4000, kind: 'Timeout' }]);
 *   const summary = makeSummary({ results: [...] });   // = analyze(makeRunData(...))
 *
 * `makeRunData` defaults: a `load` plan (10 s ramp, 60 s steady, 15 s down) over three example.com URLs, phase runs
 * laid out back to back to match the plan, six successful requests in the steady phase and one generator sample
 * every 10 s. Everything can be replaced through `overrides`.
 */

import { buildPlan } from '../../src/core/plan.ts';
import { parseArgs } from '../../src/core/parse.ts';
import { analyze } from '../../src/engine/analyze.ts';
import type { RunSummary } from '../../src/engine/analyze.ts';
import { ErrorKind, ResultStore } from '../../src/engine/result-store.ts';
import type { ErrorKindCode } from '../../src/engine/result-store.ts';
import type { PhaseRun, RunData, Sample } from '../../src/engine/run-data.ts';

export const DEFAULT_URLS: readonly string[] = ['https://example.com/', 'https://example.com/blog/first', 'https://example.com/about'];

const DEFAULT_ARGS: readonly string[] = ['load', '--urls', DEFAULT_URLS.join(';'), '--duration', '60s', '--ramp', '10s'];

/** `'ok'` or an `ErrorKind` name such as `'Timeout'`, `'Http5xx'`, `'RedirectLoop'`. */
export type KindName = 'ok' | Exclude<keyof typeof ErrorKind, 'None'>;

/** A request in short form; every field is optional. */
export interface ResultSpec {
  /** Index into `run.urls`. Default 0. */
  url?: number;
  /** Index into `plan.phases`. Default 0. */
  phase?: number;
  startMs?: number;
  /** Default 100. */
  latencyMs?: number;
  /** Default `latencyMs / 2`. */
  ttfbMs?: number;
  bytes?: number;
  /** Default 200 for `ok`, 404 / 500 for `Http4xx` / `Http5xx`, otherwise 0. */
  status?: number;
  hops?: number;
  /** Default `'ok'`. */
  kind?: KindName;
}

export type RunOverrides = Partial<Omit<RunData, 'results'>> & {
  /** Command-line words for `parseArgs` (target included); the plan is built from them unless `plan` is given. */
  args?: string[];
  results?: ResultSpec[];
};

export function kindCode(kind: KindName | undefined): ErrorKindCode {
  return kind === undefined || kind === 'ok' ? ErrorKind.None : ErrorKind[kind];
}

export function addResults(run: Pick<RunData, 'results'>, specs: readonly ResultSpec[]): void {
  for (const spec of specs) {
    const kind = kindCode(spec.kind);
    const latencyMs = spec.latencyMs ?? 100;
    run.results.push({
      urlIndex: spec.url ?? 0,
      phaseIndex: spec.phase ?? 0,
      startMs: spec.startMs ?? 0,
      latencyMs,
      ttfbMs: spec.ttfbMs ?? latencyMs / 2,
      bytes: spec.bytes ?? (kind === ErrorKind.None ? 5000 : 0),
      status: spec.status ?? (kind === ErrorKind.None ? 200 : kind === ErrorKind.Http4xx ? 404 : kind === ErrorKind.Http5xx ? 500 : 0),
      hops: spec.hops ?? 0,
      kind,
    });
  }
}

/** `n` copies of `spec`, `startMs` spread over `spreadMs` starting at `spec.startMs`. */
export function repeat(n: number, spec: ResultSpec, spreadMs = 0): ResultSpec[] {
  return Array.from({ length: n }, (_, i) => ({ ...spec, startMs: (spec.startMs ?? 0) + Math.floor((i * spreadMs) / Math.max(n, 1)) }));
}

/** Phase runs laid out back to back, matching the plan. */
export function phaseRunsFor(plan: RunData['plan']): PhaseRun[] {
  let at = 0;
  return plan.phases.map((phase, index) => {
    const run: PhaseRun = {
      index,
      phase,
      startMs: at,
      endMs: at + phase.durationMs,
      peakUsers: Math.max(phase.from, phase.to),
      skipped: false,
      breached: false,
    };
    at += phase.durationMs;
    return run;
  });
}

export function makeRunData(overrides: RunOverrides = {}): RunData {
  const { args, results, ...rest } = overrides;
  const options = rest.options ?? parseArgs(args ?? DEFAULT_ARGS);
  const plan = rest.plan ?? buildPlan(options);
  const phaseRuns = rest.phaseRuns ?? phaseRunsFor(plan);
  const totalMs = rest.totalMs ?? (phaseRuns.at(-1)?.endMs ?? 0);
  const startedAt = rest.startedAt ?? new Date('2026-12-14T10:00:00Z');

  const samples: Sample[] =
    rest.samples ??
    Array.from({ length: Math.floor(totalMs / 10_000) + 1 }, (_, i) => ({
      offsetMs: i * 10_000,
      users: 10,
      inFlight: 5,
      cpuPct: 20,
      eventLoopLagMs: 2,
      worker: 0,
    }));

  const urls = rest.urls ?? [...DEFAULT_URLS];
  const run: RunData = {
    urls,
    mode: options.sitemaps.length > 0 ? 'sitemap' : 'urls',
    sourceCount: urls.length,
    duplicates: 0,
    roots: [],
    sources: [],
    commandLine: 'http-load-testing load --urls https://example.com/',
    redirectChains: new Map(),
    errorExamples: new Map(),
    droppedArrivals: 0,
    aborted: false,
    interrupted: false,
    workers: 1,
    ...rest,
    options,
    plan,
    results: new ResultStore(),
    samples,
    phaseRuns,
    totalMs,
    startedAt,
    endedAt: rest.endedAt ?? new Date(startedAt.getTime() + totalMs),
  };

  addResults(run, results ?? repeat(6, { phase: 1, startMs: 10_000, latencyMs: 120 }, 60_000).map((s, i) => ({ ...s, url: i % DEFAULT_URLS.length })));
  return run;
}

export function makeSummary(overrides: RunOverrides = {}): RunSummary {
  return analyze(makeRunData(overrides));
}

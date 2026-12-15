/**
 * `results.json`: the machine-readable report. Built from explicit plain objects (never from `RunSummary.run`, which
 * holds Maps and the result store) with stable camelCase names. Numbers are rounded (latency to 0.1 ms, percentages
 * and rates to 2 decimals) so Float32 noise does not leak; no value is NaN or Infinity. Every string is sanitised.
 */

import { VERSION } from '../core/types.ts';
import type { CapacityResult, ErrorGroup, PhaseSummary, RunSummary } from '../engine/analyze.ts';
import { hostOf, verdictLabel } from '../engine/analyze.ts';
import { errorKindName } from '../engine/result-store.ts';
import type { ErrorKindCode } from '../engine/result-store.ts';
import type { GroupStats, LatencyStats } from '../engine/stats.ts';
import { sanitize, sanitizeLines } from './shared.ts';

const ABOUT =
  'http-load-testing results, schema version 1. Durations are milliseconds unless the name says otherwise; ' +
  'percentages are 0-100. null means the value is absent: a latency statistic of a group without successful ' +
  'requests, a phase without a verdict (skipped or no requests), a capacity level that was not reached, or a ' +
  'timestamp that could not be determined. `requests` (only written with --raw) holds one entry per request in ' +
  'parallel columns; `urlIndex` indexes `requests.urls`, `phase` indexes `phases`, `kind` is the error kind name ("None" = success).';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A finite number rounded to `digits` decimals; null for NaN/Infinity. */
function round(v: number, digits: number): number | null {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

const r1 = (v: number): number | null => round(v, 1);
const r2 = (v: number): number | null => round(v, 2);

function iso(d: Date): string | null {
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function latency(l: LatencyStats): Json {
  const some = l.count > 0;
  const v = (x: number): number | null => (some ? r1(x) : null);
  return { count: l.count, min: v(l.min), mean: v(l.mean), p50: v(l.p50), p75: v(l.p75), p90: v(l.p90), p95: v(l.p95), p99: v(l.p99), p999: v(l.p999), max: v(l.max), stdDev: v(l.stdDev) };
}

function stats(st: GroupStats): { [key: string]: Json } {
  return {
    requests: st.requests,
    ok: st.ok,
    failed: st.failed,
    errorPct: r2(st.errorPct),
    successPct: r2(st.successPct),
    bytes: st.bytes,
    seconds: round(st.seconds, 3),
    rps: r2(st.rps),
    okRps: r2(st.okRps),
    mbPerSec: round(st.mbPerSec, 3),
    latencyMs: latency(st.latency),
    ttfbMs: latency(st.ttfb),
  };
}

function phase(p: PhaseSummary): Json {
  const pr = p.run;
  return {
    index: pr.index,
    name: pr.phase.name,
    kind: pr.phase.kind,
    from: pr.phase.from,
    to: pr.phase.to,
    plannedDurationMs: pr.phase.durationMs,
    isRecovery: pr.phase.isRecovery,
    stopOnBreach: pr.phase.stopOnBreach,
    startMs: pr.startMs,
    endMs: pr.endMs,
    skipped: pr.skipped,
    breached: pr.breached,
    peakUsers: pr.peakUsers,
    avgUsers: r2(p.avgUsers),
    sloPass: p.sloPass ?? null,
    stats: stats(p.stats),
  };
}

function capacity(c: CapacityResult): Json {
  return {
    unit: c.unit,
    customerUnit: c.customerUnit,
    sustainedLevel: c.sustainedLevel ?? null,
    sustainedPhase: c.sustainedPhase?.run.phase.name ?? null,
    limitLevel: c.limitLevel ?? null,
    limitPhase: c.limitPhase?.run.phase.name ?? null,
    recoveryPhase: c.recoveryPhase?.run.phase.name ?? null,
    recovered: c.recovered ?? null,
  };
}

function errorGroup(e: ErrorGroup): Json {
  return { kind: e.kindName, status: e.status, count: e.count, distinctUrls: e.distinctUrls, sampleUrls: e.sampleUrls, example: e.example ?? null };
}

/** The whole document without `requests`. */
function document(s: RunSummary): { [key: string]: Json } {
  const run = s.run;
  const o = run.options;
  const plan = run.plan;
  return {
    $comment: ABOUT,
    schemaVersion: 1,
    tool: { name: 'http-load-testing', version: VERSION },
    meta: {
      profile: plan.profile,
      title: plan.title,
      name: o.name ?? null,
      site: o.siteLabel ?? null,
      host: hostOf(s),
      targets: {
        mode: run.mode,
        urlsInPool: run.urls.length,
        urlsInSources: run.sourceCount,
        duplicates: run.duplicates,
        sources: run.sources.map((src) => ({ source: src.source, urlCount: src.urlCount, error: src.error ?? null, note: src.note ?? null })),
        roots: run.roots,
      },
      startedAt: iso(run.startedAt),
      endedAt: iso(run.endedAt),
      durationMs: Math.round(run.totalMs),
      workers: run.workers,
      commandLine: run.commandLine,
      aborted: run.aborted,
      abortReason: run.abortReason ?? null,
      interrupted: run.interrupted,
      options: {
        sloP95Ms: o.sloP95Ms,
        sloErrorPct: o.sloErrorPct,
        abortErrorPct: o.abortErrorPct,
        timeoutMs: o.timeoutMs,
        maxRedirects: o.maxRedirects,
        thinkMinMs: plan.thinkMinMs,
        thinkMaxMs: plan.thinkMaxMs,
        model: plan.model,
        mode: plan.pick,
      },
    },
    verdict: { value: s.verdict, label: verdictLabel(s.verdict), reason: s.verdictReason },
    overall: stats(s.overall),
    steady: stats(s.steady),
    coverage: {
      distinctUrlsRequested: s.distinctUrlsRequested,
      distinctUrlsFailed: s.distinctUrlsFailed,
      urlsNeverSucceeded: s.urlsNeverSucceeded,
      redirectedOkUrls: s.redirectedOkUrls,
      loopUrls: s.loopUrls,
    },
    phases: s.phases.map(phase),
    capacity: capacity(s.capacity),
    errors: s.errors.map(errorGroup),
    redirects: s.redirects.map((r) => ({ url: r.url, chain: r.chain, isError: r.isError })),
    slowestUrls: s.slowestUrls.map((u) => ({ url: u.url, ...stats(u.stats) })),
    worstRequests: s.worstRequests.map((r) => ({
      url: run.urls[r.urlIndex] ?? null,
      phase: r.phaseIndex,
      startMs: r.startMs,
      latencyMs: r1(r.latencyMs),
      ttfbMs: r1(r.ttfbMs),
      bytes: r.bytes,
      status: r.status,
      hops: r.hops,
    })),
    sections: s.sections.map((x) => ({ section: x.section, pagesTested: x.pagesTested, pagesInSource: x.pagesInSitemap, ...stats(x.stats) })),
    omittedSections: s.omittedSections,
    timeline: s.timeline.map((b) => ({
      startSec: b.startSec,
      endSec: b.endSec,
      phase: b.phaseName,
      avgUsers: r2(b.avgUsers),
      avgCpuPct: r2(b.avgCpuPct),
      avgLagMs: r1(b.avgLagMs),
      ...stats(b.stats),
    })),
    timelineBucketSec: s.timelineBucketSec,
    histogram: s.histogram.map((h) => ({ label: h.label, count: h.count, pct: r2(h.pct) })),
    statusCodes: { ...s.statusCodes },
    generator: {
      workers: s.generator.workers,
      avgCpuPct: r2(s.generator.avgCpuPct),
      maxCpuPct: r2(s.generator.maxCpuPct),
      maxInFlight: s.generator.maxInFlight,
      droppedArrivals: s.generator.droppedArrivals,
      maxEventLoopLagMs: r1(s.generator.maxEventLoopLagMs),
      perWorkerLagMs: s.generator.perWorkerLagMs.map(r1),
      saturated: s.generator.saturated,
      note: s.generator.note ?? null,
    },
    findings: s.findings.map((f) => ({ severity: f.severity, title: f.title, detail: f.detail, technicalOnly: f.technicalOnly })),
  };
}

/**
 * Every string is sanitised on its way out (control characters, escape sequences and bidi overrides removed). The
 * `detail` of a finding keeps its own line breaks (JSON escapes them safely); every other string is flattened to one line.
 */
function replacer(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return key === 'detail' ? sanitizeLines(value) : sanitize(value);
}

/** The request columns as text: one line per column so a million requests stay readable and cheap. */
function requestsJson(s: RunSummary): string {
  const c = s.run.results.takeColumns(0);
  const n = c.length;
  const numbers = (a: ArrayLike<number>, map?: (v: number) => number | null): string => {
    const parts = new Array<number | null>(n);
    for (let i = 0; i < n; i++) parts[i] = map === undefined ? a[i]! : map(a[i]!);
    return JSON.stringify(parts);
  };
  const kindNames = new Map<number, string>();
  const kinds = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const code = c.kind[i]!;
    let name = kindNames.get(code);
    if (name === undefined) {
      name = errorKindName(code as ErrorKindCode);
      kindNames.set(code, name);
    }
    kinds[i] = name;
  }
  const lines = [
    `    "count": ${n}`,
    `    "urls": ${JSON.stringify(s.run.urls, replacer)}`,
    `    "urlIndex": ${numbers(c.urlIndex)}`,
    `    "phase": ${numbers(c.phaseIndex)}`,
    `    "startMs": ${numbers(c.startMs)}`,
    `    "latencyMs": ${numbers(c.latencyMs, r1)}`,
    `    "ttfbMs": ${numbers(c.ttfbMs, r1)}`,
    `    "bytes": ${numbers(c.bytes)}`,
    `    "status": ${numbers(c.status)}`,
    `    "hops": ${numbers(c.hops)}`,
    `    "kind": ${JSON.stringify(kinds)}`, // our own constants: nothing to sanitise
  ];
  return `{\n${lines.join(',\n')}\n  }`;
}
/** Pretty-printed `results.json`; with `includeRequests` (the `--raw` option) the request columns are added. */
export function buildJson(s: RunSummary, includeRequests: boolean): string {
  const body = JSON.stringify(document(s), replacer, 2);
  if (!includeRequests) return `${body}\n`;
  // Splice the columns in before the closing brace: the rest of the document stays normally indented.
  return `${body.slice(0, body.lastIndexOf('\n}'))},\n  "requests": ${requestsJson(s)}\n}\n`;
}

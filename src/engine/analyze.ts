/**
 * Turns the raw observations of a run (`RunData`) into the `RunSummary` every report renders. Port of the .NET
 * tool's Analyzer.cs / RunSummary.cs, built for millions of records: results are read straight from the store's
 * typed columns, grouped with counting sorts (no per-group JS arrays) and every statistic is computed once.
 *
 * The summary is plain data (no class instances, no Maps) except `run`, which is the input kept for reference.
 */

import { ms, num, pct } from '../core/fmt.ts';
import type { TestOptions } from '../core/types.ts';
import { buildFindings, MIN_CAPACITY_REQUESTS, pluralize, SLOWEST_URLS } from './findings.ts';
import { ErrorKind, errorKindName } from './result-store.ts';
import type { ErrorKindCode, RequestRecord, ResultColumns } from './result-store.ts';
import { errorExampleKey } from './run-data.ts';
import type { PhaseRun, RunData, Sample } from './run-data.ts';
import { computeStats, percentile } from './stats.ts';
import type { GroupStats } from './stats.ts';

export type Verdict = 'pass' | 'warn' | 'fail' | 'limit-found';
export type Severity = 'good' | 'info' | 'warn' | 'bad';

/** One plain-language observation for the report. */
export interface Finding {
  severity: Severity;
  title: string;
  /** May contain `\n`; list lines start with `- `. */
  detail: string;
  /** Hidden from the customer-facing report. */
  technicalOnly: boolean;
}

export interface PhaseSummary {
  run: PhaseRun;
  stats: GroupStats;
  /** Whether the phase met both targets; absent for a skipped phase or one without requests. */
  sloPass?: boolean;
  /** Users (or target rate) during the phase, all workers together: each worker's samples averaged, then summed. */
  avgUsers: number;
}

export interface UrlSummary {
  url: string;
  stats: GroupStats;
}

export interface SectionSummary {
  /** `(home page)`, `/first-segment` or `(other)`. */
  section: string;
  /** Distinct URLs of the section that received at least one request. */
  pagesTested: number;
  /** URLs of the section in the loaded URL list / sitemap. */
  pagesInSitemap: number;
  stats: GroupStats;
}

/** Failed requests with the same error kind and HTTP status. */
export interface ErrorGroup {
  kind: ErrorKindCode;
  /** `errorKindName(kind)`, for renderers. */
  kindName: string;
  /** HTTP status, 0 when none was received. */
  status: number;
  count: number;
  distinctUrls: number;
  /** Up to five URLs, most affected first. */
  sampleUrls: string[];
  example?: string;
}

export interface RedirectFinding {
  url: string;
  chain: string;
  /** A loop or too many hops (otherwise the URL just redirects and loads). */
  isError: boolean;
}

export interface TimelineBucket {
  startSec: number;
  endSec: number;
  stats: GroupStats;
  /** All workers together: each worker's samples in the bucket averaged, then summed. */
  avgUsers: number;
  avgCpuPct: number;
  /** Average event-loop lag of the generator's samples in the bucket. */
  avgLagMs: number;
  /** Phase that received most requests in the bucket. */
  phaseName: string;
}

export interface HistogramBucket {
  label: string;
  count: number;
  /** Share of successful requests, 0-100. */
  pct: number;
}

export interface CapacityResult {
  unit: 'users' | 'req/s';
  /** Plain-language unit for customer-facing text. */
  customerUnit: string;
  /** Highest steady phase that met both targets. */
  sustainedPhase?: PhaseSummary;
  /** Lowest steady phase that missed a target. */
  limitPhase?: PhaseSummary;
  sustainedLevel?: number;
  limitLevel?: number;
  recoveryPhase?: PhaseSummary;
  recovered?: boolean;
}

export interface GeneratorHealth {
  avgCpuPct: number;
  maxCpuPct: number;
  /** Busiest second: the requests in flight of all workers together. */
  maxInFlight: number;
  droppedArrivals: number;
  maxEventLoopLagMs: number;
  workers: number;
  /** Highest event-loop lag seen per worker index. */
  perWorkerLagMs: number[];
  /** The test machine itself may have distorted the measurements. */
  saturated: boolean;
  note?: string;
}

export interface RunSummary {
  run: RunData;
  overall: GroupStats;
  /** Steady phases only (the whole run when the plan has none). */
  steady: GroupStats;
  phases: PhaseSummary[];
  /** Busiest sections first, at most {@link MAX_SECTIONS}. */
  sections: SectionSummary[];
  /** Sections with requests that are not in sections (0 when the list is complete). */
  omittedSections: number;
  /** At most 15 URLs with the highest p95, slowest first. */
  slowestUrls: UrlSummary[];
  /** The 10 slowest successful requests. */
  worstRequests: RequestRecord[];
  errors: ErrorGroup[];
  /** Loops first (at most {@link MAX_LOOP_URLS}), then up to {@link MAX_OK_REDIRECTS} working redirects. */
  redirects: RedirectFinding[];
  timeline: TimelineBucket[];
  histogram: HistogramBucket[];
  /** HTTP status -> number of requests (only requests that received a status). */
  statusCodes: Record<string, number>;
  capacity: CapacityResult;
  generator: GeneratorHealth;
  findings: Finding[];
  verdict: Verdict;
  verdictReason: string;
  distinctUrlsRequested: number;
  distinctUrlsFailed: number;
  /** URLs that failed on every request. */
  urlsNeverSucceeded: number;
  timelineBucketSec: number;
  redirectedOkUrls: number;
  loopUrls: number;
}

const HISTOGRAM_EDGES_MS = [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, 30000];
const BUCKET_SIZES_SEC = [5, 10, 15, 30, 60, 120, 300, 600];
const FALLBACK_BUCKET_SEC = 900;
const WORST_REQUESTS = 10;
const SAMPLE_URLS_PER_ERROR = 5;
export const MAX_SECTIONS = 200;
export const MAX_LOOP_URLS = 1000;
export const MAX_OK_REDIRECTS = 200;

const HOT_CPU_PCT = 85;
const HIGH_LAG_MS = 100;
/** Share of samples above the CPU / lag line that makes the generator "saturated". */
const SATURATED_SHARE = 0.1;

export function passesSlo(s: GroupStats, o: TestOptions): boolean {
  return s.requests > 0 && s.errorPct <= o.sloErrorPct && s.latency.p95 <= o.sloP95Ms;
}

export function verdictLabel(v: Verdict): 'PASS' | 'WARN' | 'FAIL' | 'LIMIT FOUND' {
  switch (v) {
    case 'pass':
      return 'PASS';
    case 'warn':
      return 'WARN';
    case 'fail':
      return 'FAIL';
    case 'limit-found':
      return 'LIMIT FOUND';
  }
}

/** Host name of the first URL, `unknown` when there is none or it cannot be parsed. */
export function hostOf(summary: Pick<RunSummary, 'run'>): string {
  const first = summary.run.urls[0];
  if (first === undefined) return 'unknown';
  try {
    return new URL(first).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+([^?#]*)/i;

/** `(home page)` for the root, `/first-segment` for a page below it, `(other)` for anything that is not an absolute URL. */
export function sectionOf(url: string): string {
  const m = ABSOLUTE_URL.exec(url);
  if (m === null) return '(other)';
  const path = m[1]!.replace(/^\/+|\/+$/g, '');
  const segment = path.split('/', 1)[0]!;
  return segment.length === 0 ? '(home page)' : `/${segment}`;
}

// ---- reading the columns -------------------------------------------------------------------------

function recordAt(c: ResultColumns, i: number): RequestRecord {
  return {
    urlIndex: c.urlIndex[i]!,
    phaseIndex: c.phaseIndex[i]!,
    startMs: c.startMs[i]!,
    latencyMs: c.latencyMs[i]!,
    ttfbMs: c.ttfbMs[i]!,
    bytes: c.bytes[i]!,
    status: c.status[i]!,
    hops: c.hops[i]!,
    kind: c.kind[i]! as ErrorKindCode,
  };
}

function* allRecords(c: ResultColumns): Generator<RequestRecord> {
  for (let i = 0; i < c.length; i++) yield recordAt(c, i);
}

function* recordsOf(c: ResultColumns, rows: ArrayLike<number>): Generator<RequestRecord> {
  for (let i = 0; i < rows.length; i++) yield recordAt(c, rows[i]!);
}

/** Row numbers grouped by key: group `k` is `order[offsets[k] .. offsets[k + 1])`, rows in ascending order. */
interface Groups {
  offsets: Int32Array;
  order: Int32Array;
}

/** Counting sort of rows `0..n-1` by `keys[row]`; keys outside `0..groupCount-1` are left out. */
function groupBy(keys: ArrayLike<number>, n: number, groupCount: number): Groups {
  const offsets = new Int32Array(groupCount + 1);
  for (let i = 0; i < n; i++) {
    const k = keys[i]!;
    if (k >= 0 && k < groupCount) offsets[k + 1]!++;
  }
  for (let k = 0; k < groupCount; k++) offsets[k + 1]! += offsets[k]!;
  const order = new Int32Array(offsets[groupCount]!);
  const cursor = offsets.slice(0, groupCount);
  for (let i = 0; i < n; i++) {
    const k = keys[i]!;
    if (k >= 0 && k < groupCount) order[cursor[k]!++] = i;
  }
  return { offsets, order };
}

function rowsOf(g: Groups, k: number): Int32Array {
  if (k < 0 || k >= g.offsets.length - 1) return new Int32Array(0);
  return g.order.subarray(g.offsets[k]!, g.offsets[k + 1]!);
}

function sizeOf(g: Groups, k: number): number {
  return g.offsets[k + 1]! - g.offsets[k]!;
}

function statsOf(name: string, c: ResultColumns, rows: ArrayLike<number>, seconds: number): GroupStats {
  return computeStats(name, recordsOf(c, rows), seconds);
}

function* chain(c: ResultColumns, parts: Int32Array[]): Generator<RequestRecord> {
  for (const rows of parts) yield* recordsOf(c, rows);
}

function secondsOf(startMs: number, endMs: number): number {
  return Math.max(0.001, (endMs - startMs) / 1000);
}

function average(sum: number, count: number): number {
  return count === 0 ? 0 : sum / count;
}

/**
 * Generator load across all workers: each worker's samples carry only its own share, and the workers' sample times
 * are not aligned, so every worker's samples are averaged on their own and the per-worker means are summed.
 */
function workerTotal(samples: Iterable<Sample>, pick: (s: Sample) => number): number {
  const perWorker = new Map<number, { sum: number; count: number }>();
  for (const s of samples) {
    let acc = perWorker.get(s.worker);
    if (acc === undefined) {
      acc = { sum: 0, count: 0 };
      perWorker.set(s.worker, acc);
    }
    acc.sum += pick(s);
    acc.count++;
  }
  let total = 0;
  for (const acc of perWorker.values()) total += acc.sum / acc.count;
  return total;
}

// ---- live phase statistics -----------------------------------------------------------------------

/** Used live by the runner to decide whether a stress step breached the targets. */
export function phaseStats(run: RunData, phaseIndex: number): GroupStats {
  const c = run.results.takeColumns(0);
  const rows: number[] = [];
  for (let i = 0; i < c.length; i++) if (c.phaseIndex[i] === phaseIndex) rows.push(i);
  const pr = run.phaseRuns[phaseIndex];
  const name = pr?.phase.name ?? `Phase ${phaseIndex + 1}`;
  const end = pr !== undefined && pr.endMs > 0 ? pr.endMs : (pr?.startMs ?? 0);
  return statsOf(name, c, rows, secondsOf(pr?.startMs ?? 0, end));
}

// ---- the analysis --------------------------------------------------------------------------------

interface ErrorAcc {
  kind: ErrorKindCode;
  status: number;
  count: number;
  /** URL index -> failed requests; insertion order = first appearance. */
  urls: Map<number, number>;
}

interface SampleSums {
  cpu: number;
  lag: number;
  count: number;
}

export function analyze(run: RunData): RunSummary {
  const o = run.options;
  const c = run.results.takeColumns(0);
  const n = c.length;
  const totalSec = Math.max(0.001, run.totalMs / 1000);
  const urlName = (i: number): string => run.urls[i] ?? `(unknown URL #${i})`;

  let urlSlots = run.urls.length;
  for (let i = 0; i < n; i++) if (c.urlIndex[i]! >= urlSlots) urlSlots = c.urlIndex[i]! + 1;

  // ---- one pass over the rows: everything that needs no sorting ---------------------------------
  const URL_REQUESTED = 1;
  const URL_FAILED = 2;
  const URL_SUCCEEDED = 4;
  const urlFlags = new Uint8Array(urlSlots);
  const statusCounts = new Map<number, number>();
  const errorAccs = new Map<number, ErrorAcc>();
  const loopUrls = new Set<number>();
  const redirectedOkUrls = new Set<number>();
  const histogramCounts = new Array<number>(HISTOGRAM_EDGES_MS.length + 1).fill(0);
  let okCount = 0;
  const worst: number[] = []; // row numbers, slowest first

  for (let i = 0; i < n; i++) {
    const url = c.urlIndex[i]!;
    const kind = c.kind[i]!;
    const status = c.status[i]!;
    urlFlags[url]! |= URL_REQUESTED;
    if (status !== 0) statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);

    if (kind === ErrorKind.None) {
      urlFlags[url]! |= URL_SUCCEEDED;
      okCount++;
      if (c.hops[i]! > 0) redirectedOkUrls.add(url);
      const latency = c.latencyMs[i]!;
      let bin = HISTOGRAM_EDGES_MS.length;
      for (let e = 0; e < HISTOGRAM_EDGES_MS.length; e++) {
        if (latency <= HISTOGRAM_EDGES_MS[e]!) {
          bin = e;
          break;
        }
      }
      histogramCounts[bin]!++;
      if (worst.length < WORST_REQUESTS || latency > c.latencyMs[worst[worst.length - 1]!]!) {
        let at = worst.length;
        while (at > 0 && c.latencyMs[worst[at - 1]!]! < latency) at--;
        worst.splice(at, 0, i);
        if (worst.length > WORST_REQUESTS) worst.pop();
      }
    } else {
      urlFlags[url]! |= URL_FAILED;
      const key = kind * 65536 + (status & 0xffff);
      let acc = errorAccs.get(key);
      if (acc === undefined) {
        acc = { kind: kind as ErrorKindCode, status, count: 0, urls: new Map() };
        errorAccs.set(key, acc);
      }
      acc.count++;
      acc.urls.set(url, (acc.urls.get(url) ?? 0) + 1);
      if (kind === ErrorKind.RedirectLoop || kind === ErrorKind.TooManyRedirects) loopUrls.add(url);
    }
  }

  let distinctRequested = 0;
  let distinctFailed = 0;
  let neverSucceeded = 0;
  for (let u = 0; u < urlSlots; u++) {
    const f = urlFlags[u]!;
    if (f & URL_REQUESTED) distinctRequested++;
    if (f & URL_FAILED) distinctFailed++;
    if ((f & URL_FAILED) && !(f & URL_SUCCEEDED)) neverSucceeded++;
  }

  // ---- overall and per phase ----------------------------------------------------------------------
  const overall = computeStats('All requests', allRecords(c), totalSec);

  let phaseSlots = 0;
  for (const pr of run.phaseRuns) phaseSlots = Math.max(phaseSlots, pr.index + 1);
  const byPhase = groupBy(c.phaseIndex, n, phaseSlots);

  const phases: PhaseSummary[] = run.phaseRuns.map((pr) => {
    const stats = statsOf(pr.phase.name, c, rowsOf(byPhase, pr.index), secondsOf(pr.startMs, pr.endMs));
    const inPhase = pr.skipped ? [] : run.samples.filter((s) => s.offsetMs >= pr.startMs && s.offsetMs <= pr.endMs);
    const summary: PhaseSummary = { run: pr, stats, avgUsers: workerTotal(inPhase, (s) => s.users) };
    if (!pr.skipped && stats.requests > 0) summary.sloPass = passesSlo(stats, o);
    return summary;
  });

  const steadyPhases = phases.filter((p) => !p.run.skipped && isSteady(p.run));
  let steady: GroupStats;
  if (steadyPhases.length === 0) {
    steady = { ...overall, name: 'Steady-state' };
  } else {
    const seconds = Math.max(0.001, steadyPhases.reduce((sum, p) => sum + Math.max(0, p.run.endMs - p.run.startMs) / 1000, 0));
    steady = computeStats('Steady-state', chain(c, steadyPhases.map((p) => rowsOf(byPhase, p.run.index))), seconds);
  }

  // ---- per URL: the slowest ones ------------------------------------------------------------------
  const byUrl = groupBy(c.urlIndex, n, urlSlots);
  const slowest = slowestUrls(c, byUrl, urlSlots, urlName, totalSec);

  // ---- sections -----------------------------------------------------------------------------------
  const sectionIds = new Map<string, number>();
  const sectionNames: string[] = [];
  const sectionOfUrl = new Int32Array(urlSlots);
  const pagesInSource: number[] = [];
  for (let u = 0; u < urlSlots; u++) {
    const name = u < run.urls.length ? sectionOf(run.urls[u]!) : '(other)';
    let id = sectionIds.get(name);
    if (id === undefined) {
      id = sectionNames.length;
      sectionIds.set(name, id);
      sectionNames.push(name);
      pagesInSource.push(0);
    }
    sectionOfUrl[u] = id;
    if (u < run.urls.length) pagesInSource[id]!++;
  }
  const sectionKeys = new Int32Array(n);
  for (let i = 0; i < n; i++) sectionKeys[i] = sectionOfUrl[c.urlIndex[i]!]!;
  const bySection = groupBy(sectionKeys, n, sectionNames.length);
  const pagesTested = new Int32Array(sectionNames.length);
  for (let u = 0; u < urlSlots; u++) if (urlFlags[u]! & URL_REQUESTED) pagesTested[sectionOfUrl[u]!]!++;

  const sectionsWithRequests = sectionNames
    .map((_, id) => id)
    .filter((id) => sizeOf(bySection, id) > 0)
    .sort((a, b) => sizeOf(bySection, b) - sizeOf(bySection, a) || a - b);
  const sections: SectionSummary[] = sectionsWithRequests
    .slice(0, MAX_SECTIONS)
    .map((id) => ({
      section: sectionNames[id]!,
      pagesTested: pagesTested[id]!,
      pagesInSitemap: pagesInSource[id]!,
      stats: statsOf(sectionNames[id]!, c, rowsOf(bySection, id), totalSec),
    }));

  // ---- errors and redirects -----------------------------------------------------------------------
  const errors: ErrorGroup[] = [...errorAccs.values()]
    .map((acc) => {
      const ranked = [...acc.urls.entries()].sort((a, b) => b[1] - a[1]); // stable: ties keep first appearance
      let example: string | undefined;
      for (const url of acc.urls.keys()) {
        example = run.errorExamples.get(errorExampleKey(url, acc.kind));
        if (example !== undefined) break;
      }
      const group: ErrorGroup = {
        kind: acc.kind,
        kindName: errorKindName(acc.kind),
        status: acc.status,
        count: acc.count,
        distinctUrls: acc.urls.size,
        sampleUrls: ranked.slice(0, SAMPLE_URLS_PER_ERROR).map(([url]) => urlName(url)),
      };
      if (example !== undefined) group.example = example;
      return group;
    })
    .sort((a, b) => b.count - a.count);

  const redirects: RedirectFinding[] = [
    ...[...loopUrls].slice(0, MAX_LOOP_URLS).map((u) => ({ url: urlName(u), chain: run.redirectChains.get(u) ?? '', isError: true })),
    ...[...redirectedOkUrls]
      .slice(0, MAX_OK_REDIRECTS)
      .map((u) => ({ url: urlName(u), chain: run.redirectChains.get(u) ?? '', isError: false })),
  ];

  // ---- timeline, histogram, status codes ----------------------------------------------------------
  const bucketSec = BUCKET_SIZES_SEC.find((b) => totalSec / b <= 60) ?? FALLBACK_BUCKET_SEC;
  const timeline = n === 0 ? [] : buildTimeline(run, c, bucketSec);
  const histogram = buildHistogram(histogramCounts, okCount);

  const statusCodes: Record<string, number> = {};
  for (const code of [...statusCounts.keys()].sort((a, b) => a - b)) statusCodes[String(code)] = statusCounts.get(code)!;

  const capacity = buildCapacity(run, phases);
  const generator = buildGeneratorHealth(run);
  const { verdict, reason } = decideVerdict(run, overall, steady, phases, capacity, loopUrls.size);

  const summary: RunSummary = {
    run,
    overall,
    steady,
    phases,
    sections,
    omittedSections: sectionsWithRequests.length - sections.length,
    slowestUrls: slowest,
    worstRequests: worst.map((i) => recordAt(c, i)),
    errors,
    redirects,
    timeline,
    histogram,
    statusCodes,
    capacity,
    generator,
    findings: [],
    verdict,
    verdictReason: reason,
    distinctUrlsRequested: distinctRequested,
    distinctUrlsFailed: distinctFailed,
    urlsNeverSucceeded: neverSucceeded,
    timelineBucketSec: bucketSec,
    redirectedOkUrls: redirectedOkUrls.size,
    loopUrls: loopUrls.size,
  };
  summary.findings = buildFindings(summary);
  return summary;
}

function isSteady(p: PhaseRun): boolean {
  return p.phase.from === p.phase.to;
}

function peakOf(p: PhaseRun): number {
  return Math.max(p.phase.from, p.phase.to);
}

/** Ranks URLs by p95 (then max) of their successful latencies without building stats for every URL. */
function slowestUrls(
  c: ResultColumns,
  byUrl: Groups,
  urlSlots: number,
  urlName: (i: number) => string,
  totalSec: number,
): UrlSummary[] {
  interface Candidate {
    url: number;
    p95: number;
    max: number;
  }
  const best: Candidate[] = [];
  let scratch = new Float64Array(1024);

  for (let u = 0; u < urlSlots; u++) {
    const rows = rowsOf(byUrl, u);
    if (rows.length === 0) continue;
    if (scratch.length < rows.length) scratch = new Float64Array(Math.max(rows.length, scratch.length * 2));
    let k = 0;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      if (c.kind[row] === ErrorKind.None) scratch[k++] = c.latencyMs[row]!;
    }
    if (k === 0) continue;
    const sorted = scratch.subarray(0, k).sort();
    const cand: Candidate = { url: u, p95: percentile(sorted, 95), max: sorted[k - 1]! };

    // Strictly better than the current last entry (ties keep the URL that appeared first).
    const last = best[best.length - 1];
    if (best.length >= SLOWEST_URLS && last !== undefined && !(cand.p95 > last.p95 || (cand.p95 === last.p95 && cand.max > last.max))) {
      continue;
    }
    let at = best.length;
    while (at > 0 && (best[at - 1]!.p95 < cand.p95 || (best[at - 1]!.p95 === cand.p95 && best[at - 1]!.max < cand.max))) at--;
    best.splice(at, 0, cand);
    if (best.length > SLOWEST_URLS) best.pop();
  }

  return best.map((b) => ({ url: urlName(b.url), stats: statsOf(urlName(b.url), c, rowsOf(byUrl, b.url), totalSec) }));
}

function buildTimeline(run: RunData, c: ResultColumns, bucketSec: number): TimelineBucket[] {
  const bucketMs = bucketSec * 1000;
  const keys = new Int32Array(c.length);
  let slots = 0;
  for (let i = 0; i < c.length; i++) {
    const k = Math.floor(Math.max(0, c.startMs[i]!) / bucketMs);
    keys[i] = k;
    if (k >= slots) slots = k + 1;
  }
  const groups = groupBy(keys, c.length, slots);

  const sums = new Map<number, SampleSums>();
  const bucketSamples = new Map<number, Sample[]>();
  for (const s of run.samples) {
    const k = Math.floor(s.offsetMs / bucketMs);
    let acc = sums.get(k);
    if (acc === undefined) {
      acc = { cpu: 0, lag: 0, count: 0 };
      sums.set(k, acc);
      bucketSamples.set(k, []);
    }
    bucketSamples.get(k)!.push(s);
    acc.cpu += s.cpuPct;
    acc.lag += s.eventLoopLagMs;
    acc.count++;
  }

  const list: TimelineBucket[] = [];
  for (let k = 0; k < slots; k++) {
    const rows = rowsOf(groups, k);
    if (rows.length === 0) continue;

    const perPhase = new Map<number, number>();
    for (let r = 0; r < rows.length; r++) {
      const p = c.phaseIndex[rows[r]!]!;
      perPhase.set(p, (perPhase.get(p) ?? 0) + 1);
    }
    let phase = -1;
    let most = 0;
    for (const [p, count] of perPhase) {
      if (count > most) {
        most = count;
        phase = p;
      }
    }

    const s = sums.get(k);
    list.push({
      startSec: k * bucketSec,
      endSec: (k + 1) * bucketSec,
      stats: statsOf('bucket', c, rows, bucketSec),
      avgUsers: workerTotal(bucketSamples.get(k) ?? [], (x) => x.users),
      avgCpuPct: s === undefined ? 0 : average(s.cpu, s.count),
      avgLagMs: s === undefined ? 0 : average(s.lag, s.count),
      phaseName: run.phaseRuns[phase]?.phase.name ?? run.plan.phases[phase]?.name ?? '',
    });
  }
  return list;
}

function buildHistogram(counts: number[], okCount: number): HistogramBucket[] {
  const edges = HISTOGRAM_EDGES_MS;
  return counts.map((count, i) => {
    const label =
      i === 0
        ? `≤ ${ms(edges[0]!)}`
        : i < edges.length
          ? `${ms(edges[i - 1]!)} – ${ms(edges[i]!)}`
          : `> ${ms(edges[edges.length - 1]!)}`;
    return { label, count, pct: okCount === 0 ? 0 : (count * 100) / okCount };
  });
}

function buildCapacity(run: RunData, phases: PhaseSummary[]): CapacityResult {
  const live = phases.filter((p) => !p.run.skipped && !p.run.phase.isRecovery);
  // A steady phase counts only with enough requests, unless the runner itself stopped on it because it broke the targets.
  const measured = live.filter((p) => isSteady(p.run) && p.stats.requests >= MIN_CAPACITY_REQUESTS);
  // Stable sorts: among equal levels the earlier phase wins, as in the .NET tool.
  const sustained = measured.filter((p) => p.sloPass === true && !p.run.breached).sort((a, b) => peakOf(b.run) - peakOf(a.run))[0];
  const limit = live
    .filter((p) => p.run.breached || (measured.includes(p) && p.sloPass === false))
    .sort((a, b) => peakOf(a.run) - peakOf(b.run))[0];
  const recovery = [...phases].reverse().find((p) => !p.run.skipped && p.run.phase.isRecovery && p.stats.requests > 0);

  const unit = run.plan.model === 'closed' ? 'users' : 'req/s';
  const result: CapacityResult = {
    unit,
    customerUnit: unit === 'users' ? 'simultaneous visitors' : 'page requests per second',
  };
  if (sustained !== undefined) {
    result.sustainedPhase = sustained;
    result.sustainedLevel = peakOf(sustained.run);
  }
  if (limit !== undefined) {
    result.limitPhase = limit;
    result.limitLevel = peakOf(limit.run);
  }
  if (recovery !== undefined) {
    result.recoveryPhase = recovery;
    if (recovery.sloPass !== undefined) result.recovered = recovery.sloPass;
  }
  return result;
}

function buildGeneratorHealth(run: RunData): GeneratorHealth {
  const samples = run.samples;
  let cpuSum = 0;
  let maxCpu = 0;
  let maxInFlight = 0;
  let maxLag = 0;
  let hotCpu = 0;
  let highLag = 0;
  let workers = Math.max(0, run.workers);
  // In flight across all workers: per whole second, each worker's highest value, summed; then the busiest second.
  const inFlightBySecond = new Map<number, Map<number, number>>();
  for (const s of samples) {
    cpuSum += s.cpuPct;
    maxCpu = Math.max(maxCpu, s.cpuPct);
    const sec = Math.floor(s.offsetMs / 1000);
    let perWorker = inFlightBySecond.get(sec);
    if (perWorker === undefined) {
      perWorker = new Map();
      inFlightBySecond.set(sec, perWorker);
    }
    perWorker.set(s.worker, Math.max(perWorker.get(s.worker) ?? 0, s.inFlight));
    maxLag = Math.max(maxLag, s.eventLoopLagMs);
    if (s.cpuPct > HOT_CPU_PCT) hotCpu++;
    if (s.eventLoopLagMs > HIGH_LAG_MS) highLag++;
    workers = Math.max(workers, s.worker + 1);
  }
  for (const perWorker of inFlightBySecond.values()) {
    let sum = 0;
    for (const v of perWorker.values()) sum += v;
    maxInFlight = Math.max(maxInFlight, sum);
  }
  const perWorkerLagMs = new Array<number>(workers).fill(0);
  for (const s of samples) perWorkerLagMs[s.worker] = Math.max(perWorkerLagMs[s.worker] ?? 0, s.eventLoopLagMs);

  const total = samples.length;
  const hotShare = total === 0 ? 0 : hotCpu / total;
  const lagShare = total === 0 ? 0 : highLag / total;
  const dropped = run.droppedArrivals;
  const saturated = hotShare > SATURATED_SHARE || dropped > 0 || lagShare > SATURATED_SHARE;

  const notes: string[] = [];
  if (dropped > 0) {
    notes.push(
      `${num(dropped)} scheduled ${dropped === 1 ? 'request was' : 'requests were'} not sent because the in-flight cap ` +
        `(${num(run.options.maxInFlight)}) was reached.`,
    );
  }
  if (hotShare > SATURATED_SHARE) {
    notes.push(
      `Load generator CPU was above ${HOT_CPU_PCT}% for ${Math.round(hotShare * 100)}% of the run; ` +
        'latencies may be inflated by the test machine itself.',
    );
  }
  if (lagShare > SATURATED_SHARE) {
    notes.push(
      `The load generator's event loop was delayed by more than ${HIGH_LAG_MS} ms for ${Math.round(lagShare * 100)}% of the run; ` +
        'client-side queuing may have inflated latencies.',
    );
  }

  const health: GeneratorHealth = {
    avgCpuPct: total === 0 ? 0 : cpuSum / total,
    maxCpuPct: maxCpu,
    maxInFlight,
    droppedArrivals: dropped,
    maxEventLoopLagMs: maxLag,
    workers,
    perWorkerLagMs,
    saturated,
  };
  if (notes.length > 0) health.note = notes.join(' ');
  return health;
}

function levelText(level: number, unit: 'users' | 'req/s'): string {
  return unit === 'users' ? `${num(level)} ${level === 1 ? 'user' : 'users'}` : `${num(level)} req/s`;
}

function decideVerdict(
  run: RunData,
  overall: GroupStats,
  steady: GroupStats,
  phases: PhaseSummary[],
  capacity: CapacityResult,
  loopUrls: number,
): { verdict: Verdict; reason: string } {
  const o = run.options;
  const plan = run.plan;
  const targets = (p95: number, err: number): string =>
    `p95 ${ms(p95)} (target ${ms(o.sloP95Ms)}), errors ${pct(err)} (target ${pct(o.sloErrorPct)})`;

  if (overall.requests === 0) return { verdict: 'fail', reason: 'No requests completed.' };

  if (loopUrls > 0) {
    return { verdict: 'fail', reason: `${pluralize(loopUrls, 'URL')} ${loopUrls === 1 ? 'redirects' : 'redirect'} in a loop or ${loopUrls === 1 ? 'exceeds' : 'exceed'} the redirect limit.` };
  }

  if (run.aborted && !plan.seeksLimit) {
    return { verdict: 'fail', reason: run.abortReason ?? 'Test aborted by the protective stop.' };
  }

  if (plan.seeksLimit) {
    const { sustainedPhase, limitPhase, sustainedLevel, limitLevel, unit } = capacity;
    if (sustainedPhase === undefined || sustainedLevel === undefined) {
      return { verdict: 'fail', reason: 'The site did not meet the targets even at the lowest load step.' };
    }
    if (limitPhase !== undefined || run.aborted) {
      return {
        verdict: 'limit-found',
        reason:
          `Targets were met up to ${levelText(sustainedLevel, unit)}; ` +
          (limitPhase === undefined || limitLevel === undefined
            ? 'the protective stop then triggered.'
            : `they were exceeded at ${levelText(limitLevel, unit)}.`),
      };
    }
    return {
      verdict: 'pass',
      reason: `No limit found: targets were met at every step up to ${levelText(sustainedLevel, unit)}.`,
    };
  }

  // Interrupted before any steady request: judge the whole run instead, and say so.
  const wholeRun = steady.requests === 0;
  const basis = wholeRun ? overall : steady;
  const label = wholeRun ? 'Whole-run' : 'Steady-state';
  const note = wholeRun && run.interrupted ? ' The run was interrupted before the steady phase; these numbers cover the whole run.' : '';
  const p95 = basis.latency.p95;
  const err = basis.errorPct;

  if (p95 > o.sloP95Ms * 1.5 || err > o.sloErrorPct * 2) {
    return { verdict: 'fail', reason: `${label} ${targets(p95, err)}.${note}` };
  }
  if (p95 > o.sloP95Ms || err > o.sloErrorPct) {
    return { verdict: 'warn', reason: `Marginally outside targets: ${targets(p95, err)}.${note}` };
  }
  const failedPhase = phases.find((p) => p.sloPass === false && isSteady(p.run));
  if (failedPhase !== undefined) {
    return { verdict: 'warn', reason: `Phase '${failedPhase.run.phase.name}' was outside the targets.${note}` };
  }
  return { verdict: 'pass', reason: `${label} ${targets(p95, err)}.${note}` };
}

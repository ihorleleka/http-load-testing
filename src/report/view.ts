/**
 * The facts of a `RunSummary` as plain tables and lists, decided once for the Markdown and the HTML report so both
 * tell exactly the same story (same sections, wording, numbers and caps; the console report applies the same rules
 * with its own, tighter caps). Pure data: no markup, no escaping; renderers escape.
 */

import { ABORT_WINDOW_SEC } from '../core/types.ts';
import { bytes, duration, ms, num, num1, num2, pct } from '../core/fmt.ts';
import type { ErrorGroup, RunSummary } from '../engine/analyze.ts';
import { hostOf } from '../engine/analyze.ts';
import { pluralize } from '../engine/findings.ts';
import { ErrorKind } from '../engine/result-store.ts';
import type { GroupStats, LatencyStats } from '../engine/stats.ts';
import { arrows, clean, kindTitle, levelText, orderedErrors, peakLoad, requestsText, whenText } from './shared.ts';
import { mmss } from './view-extra.ts';

export type Tone = 'good' | 'warn' | 'bad' | 'dim';
export type Align = 'l' | 'r' | 'c';

export interface Cell {
  text: string;
  tone?: Tone;
  /** Text that came from the target (a URL, a path): rendered as code. */
  code?: boolean;
}

export interface TableView {
  headers: string[];
  align: Align[];
  rows: Cell[][];
}

/** Caps for the files: roomier than the console's, with a `+N more` note when something is left out. */
export const CAPS = { errorGroups: 12, urlsPerGroup: 5, loops: 10, okRedirects: 10, slowest: 15, sections: 20, statusCodes: 20, sources: 20, timelineRows: 60 };

const DASH = '–';
const c = (text: string, tone?: Tone, code?: boolean): Cell => ({ text, ...(tone !== undefined ? { tone } : {}), ...(code === true ? { code: true } : {}) });

export function siteName(s: RunSummary): string {
  return clean(s.run.options.siteLabel ?? hostOf(s));
}

function p95Cell(st: GroupStats, slo: number): Cell {
  if (st.latency.count === 0) return c(DASH, 'dim');
  return c(ms(st.latency.p95), st.latency.p95 > slo ? 'bad' : undefined);
}

function errorCell(st: GroupStats, slo: number): Cell {
  if (st.requests === 0) return c(DASH, 'dim');
  if (st.failed === 0) return c(pct(st.errorPct));
  return c(pct(st.errorPct), st.errorPct > slo ? 'bad' : 'warn');
}

// ---- summary facts ---------------------------------------------------------------------------------------------

export interface Fact {
  label: string;
  text: string;
  tone?: Tone;
}

export function factsView(s: RunSummary): Fact[] {
  const run = s.run;
  const out: Fact[] = [{ label: 'Site', text: siteName(s) }];
  if (run.mode === 'sitemap') {
    const roots = Math.max(run.roots.length, run.sources.length);
    out.push({ label: 'Source', text: `${pluralize(roots, 'sitemap')}, ${pluralize(run.urls.length, 'URL')} in the test` });
  } else {
    out.push({ label: 'Source', text: `URL list, ${pluralize(run.urls.length, 'URL')}` });
  }
  out.push({ label: 'Run', text: `${whenText(s)} · ${duration(run.totalMs)} · ${pluralize(Math.max(1, run.workers), 'worker')}` });
  out.push({ label: 'Load', text: `${peakLoad(s)} · ${run.plan.model === 'closed' ? 'closed model (simulated visitors)' : 'open model (fixed request rate)'}` });
  out.push({ label: 'Requests', text: s.overall.requests === 0 ? requestsText(s) : `${requestsText(s)} · ${num1(s.overall.rps)} req/s on average` });
  const available = run.sourceCount - run.duplicates;
  out.push({ label: 'URLs tested', text: `${num(s.distinctUrlsRequested)} of ${pluralize(Math.max(available, run.urls.length), 'URL')} requested` });
  if (run.aborted) out.push({ label: 'Stopped', text: `Early, by the protective stop${run.abortReason ? `: ${clean(run.abortReason)}` : '.'}`, tone: 'bad' });
  else if (run.interrupted) out.push({ label: 'Stopped', text: 'Early, with Ctrl+C: the results cover only the part that ran.', tone: 'warn' });
  return out;
}

/** Plain-words description of the test, from the plan. */
export function whatWasTested(s: RunSummary): string {
  return clean(s.run.plan.customerDescription);
}

// ---- targets and latency ---------------------------------------------------------------------------------------

export interface TargetsView {
  table: TableView;
  note: string;
}

export function targetsView(s: RunSummary): TargetsView | undefined {
  if (s.overall.requests === 0) return undefined;
  const o = s.run.options;
  const wholeRun = s.steady.requests === 0 || s.run.plan.phases.every((ph) => ph.from === ph.to);
  const basis = s.steady.requests > 0 ? s.steady : s.overall;
  const hasLatency = basis.latency.count > 0;
  const p95ok = hasLatency && basis.latency.p95 <= o.sloP95Ms;
  const errOk = basis.errorPct <= o.sloErrorPct;
  const table: TableView = {
    headers: ['Measure', 'Result', 'Target', 'Met'],
    align: ['l', 'r', 'r', 'c'],
    rows: [
      [c('95% of page views within'), c(hasLatency ? ms(basis.latency.p95) : DASH, p95ok ? 'good' : 'bad'), c(ms(o.sloP95Ms)), c(p95ok ? '✔' : '✖', p95ok ? 'good' : 'bad')],
      [
        c(`Failed requests (${num(basis.failed)} of ${num(basis.requests)})`),
        c(pct(basis.errorPct), errOk ? 'good' : 'bad'),
        c(pct(o.sloErrorPct)),
        c(errOk ? '✔' : '✖', errOk ? 'good' : 'bad'),
      ],
    ],
  };
  const note = s.run.plan.seeksLimit
    ? 'Measured over all load steps together; the capacity result judges each step.'
    : wholeRun
      ? 'Measured over the whole run.'
      : 'Measured over the steady phases (ramps excluded).';
  return { table, note };
}

function latencyRow(label: string, l: LatencyStats, slo: number | undefined): Cell[] {
  const cell = (v: number): Cell => c(ms(v), slo !== undefined && v > slo ? 'warn' : undefined);
  return [c(label), cell(l.mean), ...[l.p50, l.p75, l.p90, l.p95, l.p99, l.p999, l.max].map(cell)];
}

export interface LatencyView {
  table: TableView;
  note: string;
}

export function latencyView(s: RunSummary): LatencyView | undefined {
  if (s.overall.latency.count === 0) return undefined;
  const o = s.run.options;
  return {
    table: {
      headers: ['Measure', 'mean', 'p50', 'p75', 'p90', 'p95', 'p99', 'p99.9', 'max'],
      align: ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
      rows: [latencyRow('Response', s.overall.latency, o.sloP95Ms), latencyRow('TTFB', s.overall.ttfb, undefined)],
    },
    note: `Whole run, ${pluralize(s.overall.ok, 'successful request')}. Response = until the last byte; TTFB = until the first byte.`,
  };
}

/** Requests, data volume and page coverage as `label: a · b · c` lines. */
export function throughputView(s: RunSummary): Fact[] {
  const st = s.overall;
  if (st.requests === 0) return [];
  const peak = s.timeline.length >= 2 ? Math.max(...s.timeline.map((b) => b.stats.requests / s.timelineBucketSec)) : 0;
  const out: Fact[] = [
    {
      label: 'Requests',
      text: [`${num(st.requests)} in ${duration(s.run.totalMs)}`, `${num1(st.rps)} req/s on average`, ...(peak > 0 ? [`peak ${num1(peak)} req/s (${s.timelineBucketSec} s window)`] : [])].join(' · '),
    },
  ];
  if (st.ok > 0) out.push({ label: 'Data', text: [`${bytes(st.bytes)} received`, `${num2(st.mbPerSec)} MB/s`, `${bytes(st.bytes / st.ok)} per page on average`].join(' · ') });
  out.push({
    label: 'Pages',
    text: [
      `${pluralize(s.distinctUrlsRequested, 'different URL')} requested`,
      s.distinctUrlsFailed === 0 ? 'none failed' : `${num(s.distinctUrlsFailed)} failed at least once`,
      ...(s.urlsNeverSucceeded > 0 ? [`${num(s.urlsNeverSucceeded)} never worked`] : []),
    ].join(' · '),
  });
  return out;
}

// ---- phases and capacity ---------------------------------------------------------------------------------------

export function phasesView(s: RunSummary): TableView | undefined {
  if (s.overall.requests === 0 || s.phases.filter((ph) => !ph.run.skipped).length < 2) return undefined;
  const o = s.run.options;
  const unit = s.run.plan.model === 'closed' ? 'users' : 'req/s';
  const rows = s.phases.map((ph) => {
    const pr = ph.run;
    const note = pr.skipped ? c('skipped', 'dim') : pr.breached ? c('limit reached', 'bad') : pr.phase.isRecovery ? c('recovery', 'dim') : pr.phase.from === pr.phase.to ? c('') : c('ramp', 'dim');
    const load = pr.phase.from === pr.phase.to ? levelText(pr.phase.to, unit) : `${num(pr.phase.from)} → ${levelText(pr.phase.to, unit)}`;
    const slo = ph.sloPass === undefined ? c(DASH, 'dim') : c(ph.sloPass ? '✔' : '✖', ph.sloPass ? 'good' : 'bad');
    return pr.skipped
      ? [c(pr.phase.name), c(load), c(DASH, 'dim'), c(DASH, 'dim'), c(DASH, 'dim'), c(DASH, 'dim'), slo, note]
      : [c(pr.phase.name), c(load), c(duration(Math.max(0, pr.endMs - pr.startMs))), c(num(ph.stats.requests)), p95Cell(ph.stats, o.sloP95Ms), errorCell(ph.stats, o.sloErrorPct), slo, note];
  });
  return { headers: ['Phase', 'Load', 'Time', 'Requests', 'p95', 'Errors', 'Target', 'Note'], align: ['l', 'l', 'r', 'r', 'r', 'r', 'c', 'l'], rows };
}

export interface CapacityLine {
  tone: Tone;
  text: string;
}

export function capacityView(s: RunSummary): CapacityLine[] {
  const cap = s.capacity;
  if (!s.run.plan.seeksLimit || s.overall.requests === 0) return [];
  const stats = (st: GroupStats): string => `p95 ${st.latency.count === 0 ? DASH : ms(st.latency.p95)} · errors ${pct(st.errorPct)}`;
  const out: CapacityLine[] = [];
  if (cap.sustainedPhase !== undefined && cap.sustainedLevel !== undefined) {
    out.push({ tone: 'good', text: `Within targets up to ${levelText(cap.sustainedLevel, cap.unit)} (${stats(cap.sustainedPhase.stats)})` });
  } else {
    out.push({ tone: 'bad', text: 'Not even the first load step met the targets.' });
  }
  if (cap.limitPhase !== undefined && cap.limitLevel !== undefined) {
    out.push({ tone: 'bad', text: `Targets broken at ${levelText(cap.limitLevel, cap.unit)} (${stats(cap.limitPhase.stats)})` });
  } else if (cap.sustainedLevel !== undefined) {
    out.push({ tone: 'dim', text: `No limit found up to ${levelText(cap.sustainedLevel, cap.unit)}` });
  }
  if (cap.recoveryPhase !== undefined) {
    const r = cap.recoveryPhase;
    const verdict = cap.recovered === undefined ? 'not judged' : cap.recovered ? 'recovered' : 'not recovered';
    out.push({ tone: cap.recovered === false ? 'bad' : cap.recovered === true ? 'good' : 'dim', text: `Recovery at ${levelText(r.run.phase.to, cap.unit)}: ${verdict} (${stats(r.stats)})` });
  }
  if (cap.sustainedLevel !== undefined && cap.limitLevel !== undefined) {
    out.push({
      tone: 'dim',
      text: `In plain words: the site stays within the targets up to about ${num(cap.sustainedLevel)} ${cap.customerUnit}; at ${num(cap.limitLevel)} it no longer does.`,
    });
  }
  return out;
}

// ---- slowest pages and sections --------------------------------------------------------------------------------

export interface ListedTable {
  table: TableView;
  /** Plain note below the table (a cap, or what the ranking means). */
  note?: string;
}

export function slowestView(s: RunSummary): ListedTable | undefined {
  const o = s.run.options;
  const list = s.slowestUrls.filter((u) => u.stats.latency.count > 0).slice(0, CAPS.slowest);
  if (list.length === 0) return undefined;
  const table: TableView = {
    headers: ['p95', 'p50', 'Requests', 'Page'],
    align: ['r', 'r', 'r', 'l'],
    rows: list.map((u) => [p95Cell(u.stats, o.sloP95Ms), c(ms(u.stats.latency.p50)), c(num(u.stats.requests)), c(u.url, undefined, true)]),
  };
  const total = s.distinctUrlsRequested;
  return total > list.length
    ? { table, note: `The ${list.length} slowest of ${pluralize(total, 'page')}, ranked by p95: 95% of the views of a page were at least that fast.` }
    : { table };
}

export function sectionsView(s: RunSummary): ListedTable | undefined {
  if (s.sections.length + s.omittedSections <= 1) return undefined;
  const o = s.run.options;
  const shown = s.sections.slice(0, CAPS.sections);
  const table: TableView = {
    headers: ['Section', 'Pages', 'Requests', 'p50', 'p95', 'Errors'],
    align: ['l', 'r', 'r', 'r', 'r', 'r'],
    rows: shown.map((x) => [
      c(x.section, undefined, true),
      c(x.pagesInSitemap > x.pagesTested ? `${num(x.pagesTested)} of ${num(x.pagesInSitemap)}` : num(x.pagesTested)),
      c(num(x.stats.requests)),
      c(x.stats.latency.count === 0 ? DASH : ms(x.stats.latency.p50)),
      p95Cell(x.stats, o.sloP95Ms),
      errorCell(x.stats, o.sloErrorPct),
    ]),
  };
  const rest = s.sections.length + s.omittedSections - shown.length;
  return rest > 0 ? { table, note: `+${num(rest)} more sections` } : { table };
}

// ---- problems and redirects ------------------------------------------------------------------------------------

export interface ErrorView {
  title: string;
  tone: Tone;
  summary: string;
  example?: string;
  urls: string[];
  moreUrls: number;
}

export function errorsView(s: RunSummary): { groups: ErrorView[]; moreGroups: number } {
  const all = orderedErrors(s);
  const groups = all.slice(0, CAPS.errorGroups).map((e: ErrorGroup): ErrorView => {
    const urls = e.sampleUrls.slice(0, CAPS.urlsPerGroup);
    return {
      title: kindTitle(e, s.run.options),
      tone: e.kind === ErrorKind.Cancelled ? 'dim' : e.kind === ErrorKind.Http4xx && e.status === 404 ? 'warn' : 'bad',
      summary: `${pluralize(e.count, 'request')} · ${pluralize(e.distinctUrls, 'page')}`,
      ...(e.example !== undefined && e.example !== '' ? { example: arrows(clean(e.example)) } : {}),
      urls,
      moreUrls: Math.max(0, e.distinctUrls - urls.length),
    };
  });
  return { groups, moreGroups: Math.max(0, all.length - groups.length) };
}

export interface RedirectsView {
  loopTotal: number;
  loops: Array<{ url: string; hops: string }>;
  okTotal: number;
  ok: Array<{ url: string; target?: string }>;
}

/** `A -> [301] B -> [200]` → the hops after A: `[301] B → [200]`. */
function hopsOf(chain: string, from: string): string {
  const parts = clean(chain).split(' -> ');
  if (parts[0] === clean(from)) parts.shift();
  return parts.join(' → ');
}

/** The address a working redirect ends at: the URL of the last `[3xx] URL` hop. */
function finalAddress(chain: string): string | undefined {
  const parts = clean(chain).split(' -> ');
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = /^\[\d+\]\s+(\S.*)$/.exec(parts[i]!.trim());
    if (m !== null) return m[1]!;
  }
  return undefined;
}

export function redirectsView(s: RunSummary): RedirectsView {
  const loops = s.redirects.filter((r) => r.isError).slice(0, CAPS.loops);
  const ok = s.redirects.filter((r) => !r.isError).slice(0, CAPS.okRedirects);
  return {
    loopTotal: s.loopUrls,
    loops: loops.map((r) => ({ url: r.url, hops: hopsOf(r.chain, r.url) })),
    okTotal: s.redirectedOkUrls,
    ok: ok.map((r) => {
      const target = finalAddress(r.chain);
      return target === undefined ? { url: r.url } : { url: r.url, target };
    }),
  };
}

// ---- distribution, status codes --------------------------------------------------------------------------------

const MIN_HISTOGRAM_REQUESTS = 10;

/** Bounds of an analyzer histogram label (`≤ 50 ms`, `50 ms – 100 ms`, `> 30.00 s`) in ms. */
function bucketBounds(label: string): { lo: number; hi: number } {
  const values = [...label.matchAll(/([\d,]+(?:\.\d+)?)\s*(ms|s)\b/g)].map((m) => Number(m[1]!.replace(/,/g, '')) * (m[2] === 's' ? 1000 : 1));
  if (label.trim().startsWith('>')) return { lo: values[0] ?? 0, hi: Infinity };
  if (values.length === 1) return { lo: 0, hi: values[0]! };
  return { lo: values[0] ?? 0, hi: values[1] ?? Infinity };
}

export interface HistogramRow {
  label: string;
  count: number;
  /** `12.3%`, `<0.1%`. */
  share: string;
  /** Bar length 0-1 relative to the fullest bucket. */
  ratio: number;
  tone: 'good' | 'warn' | 'bad';
  /** The p95 target falls into this bucket. */
  holdsTarget: boolean;
}

export function histogramView(s: RunSummary): HistogramRow[] {
  if (s.overall.ok < MIN_HISTOGRAM_REQUESTS) return [];
  const first = s.histogram.findIndex((b) => b.count > 0);
  if (first < 0) return [];
  const last = s.histogram.length - 1 - [...s.histogram].reverse().findIndex((b) => b.count > 0);
  const shown = s.histogram.slice(first, last + 1);
  const peak = Math.max(...shown.map((b) => b.count));
  const target = s.run.options.sloP95Ms;
  return shown.map((b) => {
    const { lo, hi } = bucketBounds(b.label);
    return {
      label: b.label,
      count: b.count,
      share: b.pct > 0 && b.pct < 0.1 ? '<0.1%' : `${num1(b.pct)}%`,
      ratio: peak === 0 ? 0 : b.count / peak,
      tone: hi <= target ? 'good' : lo >= target ? 'bad' : 'warn',
      holdsTarget: lo < target && target <= hi,
    };
  });
}

export interface StatusRow {
  code: string;
  count: number;
  share: string;
  tone: Tone | undefined;
}

export function statusView(s: RunSummary): { rows: StatusRow[]; more: number } {
  const entries = Object.entries(s.statusCodes).map(([k, n]) => [Number(k), n] as const);
  const total = s.overall.requests;
  if (entries.length === 0 || total === 0) return { rows: [], more: 0 };
  const share = (n: number): string => pct((n * 100) / total);
  const rows: StatusRow[] = entries.slice(0, CAPS.statusCodes).map(([code, n]) => ({
    code: String(code),
    count: n,
    share: share(n),
    tone: code < 300 ? 'good' : code < 400 ? undefined : code < 500 ? 'warn' : 'bad',
  }));
  const none = total - entries.reduce((sum, [, n]) => sum + n, 0);
  if (none > 0) rows.push({ code: 'no response', count: none, share: share(none), tone: 'bad' });
  return { rows, more: Math.max(0, entries.length - CAPS.statusCodes) };
}

// ---- timeline, generator, sources ------------------------------------------------------------------------------

export function timelineView(s: RunSummary): ListedTable | undefined {
  const tl = s.timeline;
  if (tl.length < 2) return undefined;
  const o = s.run.options;
  const step = Math.ceil(tl.length / CAPS.timelineRows);
  const shown = tl.filter((_, i) => i % step === 0);
  const table: TableView = {
    headers: ['Time', 'Phase', s.run.plan.model === 'closed' ? 'Users' : 'Target rate', 'req/s', 'p50', 'p95', 'Errors', 'CPU'],
    align: ['l', 'l', 'r', 'r', 'r', 'r', 'r', 'r'],
    rows: shown.map((b) => [
      c(`${mmss(b.startSec)} – ${mmss(b.endSec)}`),
      c(clean(b.phaseName)),
      c(num(b.avgUsers)),
      c(num1(b.stats.rps)),
      c(b.stats.latency.count === 0 ? DASH : ms(b.stats.latency.p50)),
      p95Cell(b.stats, o.sloP95Ms),
      errorCell(b.stats, o.sloErrorPct),
      c(`${Math.round(b.avgCpuPct)}%`),
    ]),
  };
  const note = `One row = ${duration(s.timelineBucketSec * 1000)}${step > 1 ? `; every ${step === 2 ? 'second' : `${step}th`} row of ${num(tl.length)} is shown` : ''}.`;
  return { table, note };
}

export interface GeneratorView {
  saturated: boolean;
  headline: string;
  rows: Fact[];
  note?: string;
}

export function generatorView(s: RunSummary): GeneratorView {
  const g = s.generator;
  const rows: Fact[] = [
    { label: 'Workers', text: num(g.workers) },
    { label: 'Generator load', text: `average ${Math.round(g.avgCpuPct)}%, maximum ${Math.round(g.maxCpuPct)}% (event-loop utilisation)` },
    { label: 'Event-loop lag', text: `maximum ${ms(g.maxEventLoopLagMs)}` },
    { label: 'Requests in flight', text: `peak ${num(g.maxInFlight)}` },
    { label: 'Dropped arrivals', text: num(g.droppedArrivals) },
  ];
  return {
    saturated: g.saturated,
    headline: g.saturated ? 'The test machine itself was overloaded, so some numbers may be inflated.' : 'No sign that the test machine limited the results.',
    rows,
    ...(g.note !== undefined && g.note !== '' ? { note: clean(g.note) } : {}),
  };
}

export function sourcesView(s: RunSummary): ListedTable | undefined {
  if (s.run.mode !== 'sitemap') return undefined;
  const sources = s.run.sources.length > 0 ? s.run.sources : s.run.roots.map((r) => ({ source: r, urlCount: 0 }));
  if (sources.length === 0) return undefined;
  const shown = sources.slice(0, CAPS.sources);
  const table: TableView = {
    headers: ['Sitemap', 'URLs', 'Remark'],
    align: ['l', 'r', 'l'],
    rows: shown.map((src) => {
      const error = 'error' in src && typeof src.error === 'string' ? src.error : undefined;
      const note = 'note' in src && typeof src.note === 'string' ? src.note : undefined;
      return [c(src.source, undefined, true), c(num(src.urlCount)), error !== undefined ? c(`failed: ${clean(error)}`, 'bad') : c(clean(note ?? ''))];
    }),
  };
  const rest = sources.length - shown.length;
  return rest > 0 ? { table, note: `+${num(rest)} more sitemaps` } : { table };
}

// ---- method ----------------------------------------------------------------------------------------------------

/** What is measured, what response time means and the limits of a single load generator. Neutral wording per mode. */
export function methodText(s: RunSummary): string[] {
  const o = s.run.options;
  const source = s.run.mode === 'sitemap' ? 'the sitemap' : 'the URL list';
  return [
    `Every request fetches one page from ${source} with an HTTP GET and follows redirects. Response time runs from sending the request until the last byte of the body arrived (all redirect hops included); TTFB is the time until the first byte of the final response. Only the page's HTML is requested, not its images, scripts or style sheets, and nothing is rendered, so a real browser needs longer than the numbers here.`,
    `Percentiles are nearest-rank over the response times of all successful requests (failed requests count in the error rate, not in the latency). A request fails on a timeout (${duration(o.timeoutMs)}), a connection error, an HTTP 4xx/5xx status, a redirect loop or more than ${num(o.maxRedirects)} redirects, or a page that looks broken (too short, wrong type or containing an error message).`,
    'All traffic comes from one machine. Its network path, its CPU and the distance to the site influence the results; if the generator health above reports an overloaded test machine, trust the trend more than the exact numbers.',
  ];
}

/** The service level targets with the value they are judged on and the whole-run value next to it. */
export function sloView(s: RunSummary): TargetsView | undefined {
  const t = targetsView(s);
  if (t === undefined) return undefined;
  const o = s.run.options;
  const all = s.overall;
  const whole = [all.latency.count > 0 ? ms(all.latency.p95) : DASH, pct(all.errorPct)];
  return {
    table: {
      headers: ['Target', 'Limit', 'Judged on', 'Whole run', 'Met'],
      align: ['l', 'r', 'r', 'r', 'c'],
      rows: t.table.rows.map((r, i) => [i === 0 ? c('95% of page views within') : c('Failed requests'), c(i === 0 ? ms(o.sloP95Ms) : pct(o.sloErrorPct)), r[1]!, c(whole[i]!), r[3]!]),
    },
    note: `${t.note} Abort threshold: ${pct(o.abortErrorPct)} errors in the last ${ABORT_WINDOW_SEC} seconds.`,
  };
}
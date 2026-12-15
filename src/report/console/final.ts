/**
 * The final console report: the verdict first, then the numbers a non-expert needs, then the details, then what to
 * do next. Sections with nothing to say are left out; lists are capped. Pure: returns lines, each at most `t.width`
 * columns, colour reset at the end of every line. The second half of the sections lives in `final-sections.ts`.
 */

import { bytes, duration, ms, num, num1, num2, pct } from '../../core/fmt.ts';
import type { RunSummary } from '../../engine/analyze.ts';
import { hostOf } from '../../engine/analyze.ts';
import { pluralize } from '../../engine/findings.ts';
import { visibleLength } from './ansi.ts';
import type { Theme } from './ansi.ts';
import {
  dash,
  distribution,
  errorText,
  files,
  findings,
  generator,
  INDENT,
  kv,
  kvParts,
  LABEL_W,
  levelText,
  makeCtx,
  more,
  nextSteps,
  p95Text,
  problems,
  redirects,
  section,
  sections,
  statusCodes,
  timeline,
  url,
  wrapped,
} from './final-sections.ts';
import type { Ctx } from './final-sections.ts';
import { clip, pad, table, tick, txt, verdictBanner, wrap } from './widgets.ts';

export function renderFinalReport(t: Theme, s: RunSummary, written: string[] = []): string[] {
  const c = makeCtx(t, s);
  const lines = [
    ...banner(c),
    ...context(c),
    ...targets(c),
    ...latency(c),
    ...throughput(c),
    ...phases(c),
    ...capacity(c),
    ...slowest(c),
    ...problems(c),
    ...redirects(c),
    ...distribution(c),
    ...sections(c),
    ...statusCodes(c),
    ...timeline(c),
    ...findings(c),
    ...generator(c),
    ...nextSteps(c),
    ...files(c, written),
  ];
  // Safety net: nothing wider than the theme, and nothing outside printable ASCII in ASCII mode.
  return lines.map((l) => {
    const line = trimEnd(clip(t, l, t.width));
    return t.ascii ? line.replace(/[^\u0020-\u007e\u001b]/gu, '?') : line;
  });
}

/** Drops trailing spaces (also those before closing ANSI sequences). */
export function trimEnd(line: string): string {
  return line.replace(/ +((?:\u001b\[[0-9;]*m)*)$/, '$1');
}

// ---- banner and run context ------------------------------------------------------------------------------------

function peakLoad(c: Ctx): string {
  const { s } = c;
  const live = s.run.phaseRuns.filter((p) => !p.skipped);
  if (s.run.plan.model === 'closed') {
    const peak = Math.max(0, ...live.map((p) => p.peakUsers));
    return `peak ${levelText(peak, 'users')}`;
  }
  const peak = Math.max(0, ...live.map((p) => Math.max(p.phase.from, p.phase.to)));
  return `peak ${levelText(peak, 'req/s')}`;
}

function banner(c: Ctx): string[] {
  const { s, g } = c;
  const requests = s.overall.requests === 0 ? 'no requests completed' : pluralize(s.overall.requests, 'request');
  const facts = [txt(c.t, s.run.plan.title), duration(s.run.totalMs), peakLoad(c), requests].join(` ${g.dot} `);
  return verdictBanner(c.t, s.verdict, txt(c.t, s.verdictReason), facts);
}

const MAX_SOURCES = 5;

function utc(d: Date): string {
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
}

function context(c: Ctx): string[] {
  const { s, p, g } = c;
  const run = s.run;
  const out: string[] = [''];
  const valueW = c.W - INDENT.length - LABEL_W;
  const site = run.options.siteLabel !== undefined ? txt(c.t, run.options.siteLabel) : txt(c.t, hostOf(s));

  if (run.mode === 'sitemap') {
    const sources = run.sources.length > 0 ? run.sources : run.roots.map((r) => ({ source: r, urlCount: 0 }));
    out.push(kv(c, 'Site', `${p.bold(site)}`));
    sources.slice(0, MAX_SOURCES).forEach((src, i) => {
      const err = 'error' in src && typeof src.error === 'string' ? ` failed: ${txt(c.t, src.error)}` : '';
      const count = ` (${pluralize(src.urlCount, 'URL')})`;
      const address = url(c, src.source, valueW - count.length);
      out.push(kv(c, i === 0 ? 'Sitemap' : '', `${address}${p.dim(count)}`));
      if (err !== '') out.push(...wrap(err.trim(), valueW).map((l) => kv(c, '', p.bad(l))));
    });
    out.push(...more(c, sources.length, MAX_SOURCES, `${INDENT}${' '.repeat(LABEL_W)}`, 'sitemaps'));
  } else {
    out.push(kv(c, 'Site', `${p.bold(site)} ${p.dim(`${g.dot} URL list (${pluralize(run.urls.length, 'URL')})`)}`));
  }

  const available = run.sourceCount - run.duplicates;
  const tested = `${num(s.distinctUrlsRequested)} of ${pluralize(Math.max(available, run.urls.length), 'URL')} requested`;
  const start = utc(run.startedAt);
  const end = utc(run.endedAt);
  // The end time alone when the run ends on the day it started, the full date otherwise.
  const when = `${start} ${c.g.to} ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end} UTC`;
  out.push(...kvParts(c, 'Run', [when, tested, pluralize(Math.max(1, run.workers), 'worker')].map((x) => p.dim(x))));
  const stopped = run.aborted
    ? { text: `Early, by the protective stop${run.abortReason ? `: ${txt(c.t, run.abortReason)}` : '.'}`, tone: p.bad }
    : run.interrupted
      ? { text: 'Early, with Ctrl+C: the results cover only the part that ran.', tone: p.warn }
      : undefined;
  if (stopped !== undefined) out.push(...wrap(stopped.text, valueW).map((l, i) => kv(c, i === 0 ? 'Stopped' : '', stopped.tone(l))));
  return out.map((l) => clip(c.t, l, c.W));
}

// ---- targets, latency, throughput ------------------------------------------------------------------------------

function targets(c: Ctx): string[] {
  const { s, o, p } = c;
  if (s.overall.requests === 0) return [];
  const wholeRun = s.steady.requests === 0 || s.run.plan.phases.every((ph) => ph.from === ph.to);
  const basis = s.steady.requests > 0 ? s.steady : s.overall;
  const hasLatency = basis.latency.count > 0;
  const p95ok = hasLatency && basis.latency.p95 <= o.sloP95Ms;
  const errOk = basis.errorPct <= o.sloErrorPct;
  const labelW = c.W >= 80 ? 30 : 26;
  const valueW = 10;
  const count = `${c.g.dot}  ${num(basis.failed)} of ${num(basis.requests)}`;
  const value = (ok: boolean, text: string): string => p.bold(ok ? p.good(pad(text, valueW, 'r')) : p.bad(pad(text, valueW, 'r')));
  const errLine = (withCount: boolean): string =>
    `${INDENT}${tick(c.t, errOk)}  ${pad('Failed requests', labelW)}${value(errOk, pct(basis.errorPct))}` +
    `   ${p.dim(`target ${pct(o.sloErrorPct)}${withCount ? `  ${count}` : ''}`)}`;
  const rows = [
    `${INDENT}${tick(c.t, p95ok)}  ${pad('95% of page views within', labelW)}${value(p95ok, hasLatency ? ms(basis.latency.p95) : dash(c))}` +
      `   ${p.dim(`target ${ms(o.sloP95Ms)}`)}`,
    visibleLength(errLine(true)) <= c.W ? errLine(true) : errLine(false),
  ];
  const basisNote = s.run.plan.seeksLimit
    ? 'Measured over all load steps together; CAPACITY below judges each step.'
    : wholeRun
      ? 'Measured over the whole run.'
      : 'Measured over the steady phases (ramps excluded).';
  return section(c, 'TARGETS vs ACTUAL', [...rows, ...wrapped(c, basisNote, INDENT).map((l) => p.dim(l))]);
}

function latency(c: Ctx): string[] {
  const { s, o, p } = c;
  if (s.overall.latency.count === 0) return [];
  const cells = (l: RunSummary['overall']['latency'], mark: boolean): string[] =>
    [l.p50, l.p75, l.p90, l.p95, l.p99, l.p999, l.max].map((v) => (mark && v > o.sloP95Ms ? p.warn(ms(v)) : ms(v)));
  const rows = [
    ['Response', ...cells(s.overall.latency, true)],
    ['TTFB', ...cells(s.overall.ttfb, false)],
  ];
  const body = table(c.t, ['', 'p50', 'p75', 'p90', 'p95', 'p99', 'p99.9', 'max'], rows, 'lrrrrrrr', { drop: [2, 6, 3] });
  const note = `Whole run, ${pluralize(s.overall.ok, 'successful request')}. Response = until the last byte; TTFB = until the first byte.`;
  body.push(...wrapped(c, note, INDENT).map((l) => p.dim(l)));
  return section(c, 'LATENCY', body);
}

function throughput(c: Ctx): string[] {
  const { s, p } = c;
  const st = s.overall;
  if (st.requests === 0) return [];
  const bucketSec = s.timelineBucketSec;
  const peak = s.timeline.length >= 2 ? Math.max(...s.timeline.map((b) => b.stats.requests / bucketSec)) : 0;
  const body = kvParts(c, 'Requests', [
    `${p.bold(num(st.requests))} in ${duration(s.run.totalMs)}`,
    `${num1(st.rps)} req/s on average`,
    ...(peak > 0 ? [`peak ${num1(peak)} req/s ${p.dim(`(${bucketSec} s window)`)}`] : []),
  ]);
  if (st.ok > 0) {
    body.push(...kvParts(c, 'Data', [`${p.bold(bytes(st.bytes))} received`, `${num2(st.mbPerSec)} MB/s`, `${bytes(st.bytes / st.ok)} per page on average`]));
  }
  body.push(
    ...kvParts(c, 'Pages', [
      `${pluralize(s.distinctUrlsRequested, 'different URL')} requested`,
      s.distinctUrlsFailed === 0 ? 'none failed' : `${num(s.distinctUrlsFailed)} failed at least once`,
      ...(s.urlsNeverSucceeded > 0 ? [p.bad(`${num(s.urlsNeverSucceeded)} never worked`)] : []),
    ]),
  );
  return section(c, 'THROUGHPUT', body);
}

// ---- phases and capacity ---------------------------------------------------------------------------------------

function phaseLoadText(c: Ctx, from: number, to: number, unit: 'users' | 'req/s'): string {
  return from === to ? levelText(to, unit) : `${num(from)}${c.g.to}${levelText(to, unit)}`;
}

function phases(c: Ctx): string[] {
  const { s, p } = c;
  if (s.overall.requests === 0 || s.phases.filter((ph) => !ph.run.skipped).length < 2) return [];
  const unit = s.run.plan.model === 'closed' ? 'users' : 'req/s';
  const rows = s.phases.map((ph) => {
    const pr = ph.run;
    const note = pr.skipped
      ? p.dim('skipped')
      : pr.breached
        ? p.bad('limit reached')
        : pr.phase.isRecovery
          ? p.dim('recovery')
          : pr.phase.from === pr.phase.to
            ? ''
            : p.dim('ramp');
    return [
      txt(c.t, pr.phase.name),
      phaseLoadText(c, pr.phase.from, pr.phase.to, unit),
      pr.skipped ? dash(c) : duration(Math.max(0, pr.endMs - pr.startMs)),
      pr.skipped ? dash(c) : num(ph.stats.requests),
      pr.skipped ? dash(c) : p95Text(c, ph.stats),
      pr.skipped ? dash(c) : errorText(c, ph.stats),
      ph.sloPass === undefined ? p.dim(dash(c)) : tick(c.t, ph.sloPass),
      note,
    ];
  });
  return section(c, 'PHASES', table(c.t, ['Phase', 'Load', 'Time', 'Requests', 'p95', 'Errors', 'Target', ''], rows, 'llrrrrcl', { drop: [2, 1, 3] }));
}

function capacity(c: Ctx): string[] {
  const { s, p, g } = c;
  const cap = s.capacity;
  if (!s.run.plan.seeksLimit) return [];
  if (s.overall.requests === 0) return [];
  const labelW = c.W >= 80 ? 26 : 21;
  const levelW = c.W >= 80 ? 12 : 10;
  const stats = (st: RunSummary['overall']): string => p.dim(`p95 ${st.latency.count === 0 ? dash(c) : ms(st.latency.p95)} ${g.dot} errors ${pct(st.errorPct)}`);
  const body: string[] = [];
  /** `head  stats` on one line, or stats on the next line (under the level) when narrow. */
  const row = (head: string, st: RunSummary['overall']): void => {
    const one = `${head}  ${stats(st)}`;
    if (visibleLength(one) <= c.W) body.push(one);
    else body.push(head, `${INDENT}  ${' '.repeat(labelW)}${stats(st)}`);
  };
  if (cap.sustainedPhase !== undefined && cap.sustainedLevel !== undefined) {
    row(`${INDENT}${p.good(g.ok)} ${pad('Within targets up to', labelW)}${p.bold(pad(levelText(cap.sustainedLevel, cap.unit), levelW))}`, cap.sustainedPhase.stats);
  } else {
    body.push(`${INDENT}${p.bad(g.bad)} ${p.bold('Not even the first load step met the targets.')}`);
  }
  if (cap.limitPhase !== undefined && cap.limitLevel !== undefined) {
    row(`${INDENT}${p.bad(g.bad)} ${pad('Targets broken at', labelW)}${p.bold(pad(levelText(cap.limitLevel, cap.unit), levelW))}`, cap.limitPhase.stats);
  } else if (cap.sustainedLevel !== undefined) {
    body.push(`${INDENT}${p.accent(g.info)} ${pad('No limit found up to', labelW)}${p.bold(levelText(cap.sustainedLevel, cap.unit))}`);
  }
  if (cap.recoveryPhase !== undefined) {
    const r = cap.recoveryPhase;
    const level = levelText(r.run.phase.to, cap.unit);
    const verdict = cap.recovered === undefined ? p.dim('not judged') : cap.recovered ? p.good('recovered') : p.bad('not recovered');
    const glyph = cap.recovered === false ? p.bad(g.bad) : cap.recovered === true ? p.good(g.ok) : p.dim(g.info);
    row(`${INDENT}${glyph} ${pad(`Recovery at ${level}`, labelW)}${pad(verdict, levelW)}`, r.stats);
  }
  if (cap.sustainedLevel !== undefined && cap.limitLevel !== undefined) {
    const plain = `In plain words: the site stays within the targets up to about ${num(cap.sustainedLevel)} ${cap.customerUnit}; at ${num(cap.limitLevel)} it no longer does.`;
    body.push(...wrapped(c, plain, INDENT).map((l) => p.dim(l)));
  }
  return section(c, 'CAPACITY', body.map((l) => clip(c.t, l, c.W)));
}

// ---- slowest pages ---------------------------------------------------------------------------------------------

function slowest(c: Ctx): string[] {
  const { s, p } = c;
  const count = c.W >= 80 ? 10 : 5;
  const list = s.slowestUrls.filter((u) => u.stats.latency.count > 0).slice(0, count);
  if (list.length === 0) return [];
  const headers = ['p95', 'p50', 'Requests', 'Page'];
  const numbers = list.map((u) => [p95Text(c, u.stats), ms(u.stats.latency.p50), num(u.stats.requests)]);
  const widths = [0, 1, 2].map((i) => Math.max(headers[i]!.length, ...numbers.map((r) => visibleLength(r[i]!))));
  const urlW = c.W - INDENT.length - widths.reduce((a, b) => a + b, 0) - 2 * 3;
  const rows = list.map((u, i) => [...numbers[i]!, url(c, u.url, urlW)]);
  const body = table(c.t, headers, rows, 'rrrl');
  const total = s.distinctUrlsRequested;
  if (total > list.length) {
    const note = `The ${list.length} slowest of ${pluralize(total, 'page')}, ranked by p95: 95% of the views of a page were at least that fast.`;
    body.push(...wrapped(c, note, INDENT).map((l) => p.dim(l)));
  }
  return section(c, 'SLOWEST PAGES', body);
}

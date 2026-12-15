/**
 * The final console report, second half: problems, redirects, speed distribution, sections, status codes,
 * timeline, findings, generator health, next steps and files, plus the helpers both halves share. See `final.ts`.
 */

import { duration, ms, num, num1, pct } from '../../core/fmt.ts';
import type { TestOptions } from '../../core/types.ts';
import type { ErrorGroup, Finding, RunSummary, Severity } from '../../engine/analyze.ts';
import { pluralize } from '../../engine/findings.ts';
import { ErrorKind } from '../../engine/result-store.ts';
import type { GroupStats } from '../../engine/stats.ts';
import { paint, visibleLength } from './ansi.ts';
import type { Paint, Theme } from './ansi.ts';
import { bar, clip, fold, glyphs, heading, pad, paintTone, resample, sparkline, table, truncUrl, txt, wrap } from './widgets.ts';
import type { Glyphs, Style } from './widgets.ts';
import { kindTitle, nextSteps as sharedNextSteps, orderedErrors } from '../shared.ts';

// ---- shared ----------------------------------------------------------------------------------------------------

export interface Ctx {
  t: Theme;
  p: Paint;
  g: Glyphs;
  s: RunSummary;
  o: TestOptions;
  /** Line width. */
  W: number;
}

export function makeCtx(t: Theme, s: RunSummary): Ctx {
  return { t, p: paint(t), g: glyphs(t), s, o: s.run.options, W: t.width };
}

export const INDENT = '  ';
/** Width of the label column in key/value blocks. */
export const LABEL_W = 12;

/** A section: blank line, heading, body; nothing at all when the body is empty. */
export function section(c: Ctx, title: string, body: string[]): string[] {
  return body.length === 0 ? [] : ['', heading(c.t, title), ...body];
}

/** `  Label       value`. */
export function kv(c: Ctx, label: string, value: string, labelW = LABEL_W): string {
  return `${INDENT}${c.p.dim(pad(label, labelW))}${value}`;
}

/** `  Label       a · b · c`, continuing on the next line (under the values) when the parts do not fit. */
export function kvParts(c: Ctx, label: string, parts: string[]): string[] {
  const room = c.W - INDENT.length - LABEL_W;
  const sep = ` ${c.p.dim(c.g.dot)} `;
  const lines: string[] = [];
  let line = '';
  for (const part of parts) {
    const candidate = line === '' ? part : line + sep + part;
    if (line !== '' && visibleLength(candidate) > room) {
      lines.push(line);
      line = part;
    } else {
      line = candidate;
    }
  }
  lines.push(line);
  return lines.map((l, i) => clip(c.t, kv(c, i === 0 ? label : '', l), c.W));
}

/** Wraps plain `text` with `indent` before every line (`first` replaces it on the first line, same width). */
export function wrapped(c: Ctx, text: string, indent: string, first: string = indent): string[] {
  return wrap(glue(text), c.W - visibleLength(indent)).map((l, i) => (i === 0 ? first : indent) + unglue(l));
}

/** A number stays on the line of its unit (`3.00 s`, `120 ms`, `4.89 seconds`, `5 MB`): joined by a no-break space while wrapping. */
function glue(text: string): string {
  return text.replace(/(\d) (?=(?:ms|s|seconds?|minutes?|KB|MB|GB|B)\b)/g, '$1\u00a0');
}

function unglue(line: string): string {
  return line.replace(/\u00a0/g, ' ');
}

/** URLs longer than `room` are shortened (host and path end kept) instead of being broken across lines. */
function shortenUrls(c: Ctx, text: string, room: number): string {
  return text
    .split(' ')
    .map((word) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(word) && visibleLength(word) > room ? truncUrl(c.t, word, room) : word))
    .join(' ');
}

/** `  +N more` (dim) when `total` exceeds `shown`. */
export function more(c: Ctx, total: number, shown: number, indent: string, noun = ''): string[] {
  const rest = total - shown;
  return rest > 0 ? [`${indent}${c.p.dim(`+${num(rest)} more${noun === '' ? '' : ` ${noun}`}`)}`] : [];
}

export function dash(c: Ctx): string {
  return fold(c.t, '–');
}

/** p95 of the successful requests, or a dash when there were none. */
export function p95Text(c: Ctx, st: GroupStats): string {
  if (st.latency.count === 0) return dash(c);
  const v = st.latency.p95;
  return v > c.o.sloP95Ms ? c.p.bad(ms(v)) : ms(v);
}

export function errorText(c: Ctx, st: GroupStats): string {
  if (st.requests === 0) return dash(c);
  const text = pct(st.errorPct);
  if (st.failed === 0) return text;
  return st.errorPct > c.o.sloErrorPct ? c.p.bad(text) : c.p.warn(text);
}

export function levelText(n: number, unit: 'users' | 'req/s'): string {
  return unit === 'users' ? `${num(n)} ${n === 1 ? 'user' : 'users'}` : `${num1(n)} req/s`;
}

function severityGlyph(c: Ctx, sev: Severity): string {
  switch (sev) {
    case 'good':
      return c.p.good(c.g.ok);
    case 'info':
      return c.p.accent(c.g.info);
    case 'warn':
      return c.p.warn(c.g.warn);
    case 'bad':
      return c.p.bad(c.g.bad);
  }
}

/** A URL from the target, sanitised and shortened to `max` columns (host and path end kept). */
export function url(c: Ctx, u: string, max: number): string {
  return truncUrl(c.t, txt(c.t, u), Math.max(12, max));
}

/** The engine writes redirect hops as ` -> `; the console shows them as `→` (`->` in ASCII mode). */
export function arrows(c: Ctx, s: string): string {
  return s.replaceAll(' -> ', ` ${c.g.to} `);
}

/**
 * Plain `text` wrapped to the width with `first` before the first line and `indent` before the others, at most
 * `maxLines` lines; the last kept line ends with an ellipsis when text was left over.
 */
export function wrapCapped(c: Ctx, text: string, indent: string, first: string, maxLines: number): string[] {
  const room = c.W - Math.max(visibleLength(indent), visibleLength(first));
  const lines = wrap(glue(shortenUrls(c, text, room)), room).map(unglue);
  if (lines.length > maxLines) lines.splice(maxLines - 1, lines.length, clip(c.t, `${lines[maxLines - 1]} ${lines[maxLines]}`, room));
  return lines.map((l, i) => (i === 0 ? first : indent) + l);
}

// ---- problems --------------------------------------------------------------------------------------------------

const MAX_ERROR_GROUPS = 8;
const URLS_PER_GROUP = 5;

export function problems(c: Ctx): string[] {
  const { s, p, g } = c;
  const groups = orderedErrors(s);
  const body: string[] = [];
  const sub = `${INDENT}    `;
  for (const e of groups.slice(0, MAX_ERROR_GROUPS)) {
    const tone: Style = e.kind === ErrorKind.Cancelled ? 'dim' : e.kind === ErrorKind.Http4xx && e.status === 404 ? 'warn' : 'bad';
    const glyph = paintTone(c.t, tone, tone === 'warn' ? g.warn : g.bad);
    const right = `${pluralize(e.count, 'request')} ${g.dot} ${pluralize(e.distinctUrls, 'page')}`;
    const room = c.W - visibleLength(INDENT) - visibleLength(right) - 2;
    const left = clip(c.t, `${glyph} ${p.bold(kindTitle(e, c.o))}`, room);
    body.push(`${INDENT}${pad(left, room)}  ${p.dim(right)}`);
    if (e.example !== undefined && e.example !== '') {
      body.push(...wrapCapped(c, `"${arrows(c, txt(c.t, e.example))}"`, `${sub} `, sub, 2).map((l) => p.dim(l)));
    }
    const urls = e.sampleUrls.slice(0, URLS_PER_GROUP);
    for (const u of urls) body.push(`${sub}${url(c, u, c.W - visibleLength(sub))}`);
    body.push(...more(c, e.distinctUrls, urls.length, sub));
  }
  body.push(...more(c, groups.length, MAX_ERROR_GROUPS, INDENT, groups.length - MAX_ERROR_GROUPS === 1 ? 'kind of problem' : 'kinds of problem'));
  return section(c, 'PROBLEMS', body);
}

// ---- redirects -------------------------------------------------------------------------------------------------

const MAX_LOOPS = 10;
const MAX_OK_REDIRECTS = 5;

/** `A -> [301] B -> [200]` → the hops after A, arrows as glyphs: `[301] B → [200]`. */
function hops(c: Ctx, chain: string, from: string): string {
  const parts = txt(c.t, chain).split(' -> ');
  if (parts[0] === txt(c.t, from)) parts.shift();
  return parts.join(` ${c.g.to} `);
}

/** The address a working redirect ends at: the URL of the last `[3xx] URL` hop. */
function finalAddress(chain: string): string | undefined {
  const parts = chain.split(' -> ');
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = /^\[\d+\]\s+(\S.*)$/.exec(parts[i]!.trim());
    if (m !== null) return m[1]!;
  }
  return undefined;
}

export function redirects(c: Ctx): string[] {
  const { s, p, g } = c;
  const loops = s.redirects.filter((r) => r.isError);
  const ok = s.redirects.filter((r) => !r.isError);
  const body: string[] = [];
  const sub = `${INDENT}    `;
  const deeper = `${INDENT}      `;

  if (s.loopUrls > 0) {
    const one = s.loopUrls === 1;
    body.push(`${INDENT}${p.bad(g.bad)} ${p.bold(`${pluralize(s.loopUrls, 'page')} ${one ? 'redirects' : 'redirect'} in a loop and never ${one ? 'loads' : 'load'}`)}`);
    const shown = loops.slice(0, MAX_LOOPS);
    for (const r of shown) {
      body.push(`${sub}${url(c, r.url, c.W - visibleLength(sub))}`);
      if (r.chain !== '') body.push(...wrap(hops(c, r.chain, r.url), c.W - visibleLength(deeper)).slice(0, 3).map((l) => `${deeper}${p.dim(l)}`));
    }
    body.push(...more(c, s.loopUrls, shown.length, sub));
  }

  if (s.redirectedOkUrls > 0) {
    const one = s.redirectedOkUrls === 1;
    body.push(
      `${INDENT}${p.accent(g.info)} ${p.bold(`${pluralize(s.redirectedOkUrls, 'URL')} ${one ? 'redirects' : 'redirect'} to another address`)}` +
        p.dim(` ${g.dot} ${one ? 'it works' : 'they work'}; using the final address saves a round-trip`),
    );
    const shown = ok.slice(0, MAX_OK_REDIRECTS);
    const half = Math.floor((c.W - visibleLength(sub) - 4) / 2);
    for (const r of shown) {
      const target = finalAddress(r.chain);
      body.push(
        target === undefined
          ? `${sub}${url(c, r.url, c.W - visibleLength(sub))}`
          : `${sub}${url(c, r.url, half)} ${p.dim(g.to)} ${url(c, target, half)}`,
      );
    }
    body.push(...more(c, s.redirectedOkUrls, shown.length, sub));
  }
  return section(c, 'REDIRECTS', body);
}

// ---- speed distribution ----------------------------------------------------------------------------------------

const MIN_HISTOGRAM_REQUESTS = 10;

/** Bounds of an analyzer histogram label (`≤ 50 ms`, `50 ms – 100 ms`, `> 30.00 s`) in ms. */
function bucketBounds(label: string): { lo: number; hi: number } {
  const values = [...label.matchAll(/([\d,]+(?:\.\d+)?)\s*(ms|s)\b/g)].map((m) => Number(m[1]!.replace(/,/g, '')) * (m[2] === 's' ? 1000 : 1));
  if (label.trim().startsWith('>')) return { lo: values[0] ?? 0, hi: Infinity };
  if (values.length === 1) return { lo: 0, hi: values[0]! };
  return { lo: values[0] ?? 0, hi: values[1] ?? Infinity };
}

export function distribution(c: Ctx): string[] {
  const { s, p, t } = c;
  if (s.overall.ok < MIN_HISTOGRAM_REQUESTS) return [];
  const buckets = s.histogram;
  let first = buckets.findIndex((b) => b.count > 0);
  let last = buckets.length - 1 - [...buckets].reverse().findIndex((b) => b.count > 0);
  if (first < 0) return [];
  first = Math.max(0, first);
  last = Math.min(buckets.length - 1, last);
  const shown = buckets.slice(first, last + 1);
  const peak = Math.max(...shown.map((b) => b.count));
  const labelW = Math.max(...shown.map((b) => visibleLength(fold(t, b.label))));
  const countW = Math.max(...shown.map((b) => num(b.count).length));
  const targetNote = `${c.g.arrow} target ${ms(c.o.sloP95Ms)}`;
  const barW = Math.max(8, Math.min(48, c.W - 2 - labelW - 2 - 2 - 6 - 2 - countW - 2 - visibleLength(targetNote)));
  const target = c.o.sloP95Ms;

  const body = shown.map((b) => {
    const { lo, hi } = bucketBounds(b.label);
    const tone: Style = hi <= target ? 'good' : lo >= target ? 'bad' : 'warn';
    const share = b.pct > 0 && b.pct < 0.1 ? '<0.1%' : `${num1(b.pct)}%`;
    const holdsTarget = lo < target && target <= hi;
    return (
      `${INDENT}${pad(fold(t, b.label), labelW)}  ${bar(t, peak === 0 ? 0 : b.count / peak, barW, tone)}  ${pad(share, 6, 'r')}  ` +
      `${p.dim(pad(num(b.count), countW, 'r'))}${holdsTarget ? `  ${p.dim(targetNote)}` : ''}`
    );
  });
  body.push(`${INDENT}${p.dim(`Response times of the ${pluralize(s.overall.ok, 'successful request')}.`)}`);
  return section(c, 'SPEED DISTRIBUTION', body);
}

// ---- sections --------------------------------------------------------------------------------------------------

const MAX_SECTION_ROWS = 10;

export function sections(c: Ctx): string[] {
  const { s } = c;
  if (s.sections.length + s.omittedSections <= 1) return [];
  const shown = s.sections.slice(0, MAX_SECTION_ROWS);
  const rows = shown.map((x) => [
    txt(c.t, x.section),
    x.pagesInSitemap > x.pagesTested ? `${num(x.pagesTested)} of ${num(x.pagesInSitemap)}` : num(x.pagesTested),
    num(x.stats.requests),
    x.stats.latency.count === 0 ? dash(c) : ms(x.stats.latency.p50),
    p95Text(c, x.stats),
    errorText(c, x.stats),
  ]);
  const body = table(c.t, ['Section', 'Pages', 'Requests', 'p50', 'p95', 'Errors'], rows, 'lrrrrr', { drop: [3] });
  body.push(...more(c, s.sections.length + s.omittedSections, shown.length, INDENT, 'sections'));
  return section(c, 'SECTIONS', body);
}

// ---- status codes ----------------------------------------------------------------------------------------------

const MAX_STATUS_CODES = 15;

function statusStyle(code: number): Style {
  if (code < 300) return 'good';
  if (code < 400) return 'accent';
  if (code < 500) return 'warn';
  return 'bad';
}

export function statusCodes(c: Ctx): string[] {
  const { s, p } = c;
  const entries = Object.entries(s.statusCodes).map(([k, n]) => [Number(k), n] as const);
  const total = s.overall.requests;
  if (entries.length === 0 || total === 0) return [];
  const withStatus = entries.reduce((sum, [, n]) => sum + n, 0);
  const times = fold(c.t, '×');
  const share = (n: number): string => p.dim(`(${pct((n * 100) / total)})`);
  const items = entries
    .slice(0, MAX_STATUS_CODES)
    .map(([code, n]) => `${paintTone(c.t, statusStyle(code), String(code))} ${p.dim(times)}${num(n)} ${share(n)}`);
  if (entries.length > MAX_STATUS_CODES) items.push(p.dim(`+${num(entries.length - MAX_STATUS_CODES)} more`));
  const none = total - withStatus;
  if (none > 0) items.push(`${p.bad('no response')} ${p.dim(times)}${num(none)} ${share(none)}`);

  const lines: string[] = [];
  let line = '';
  for (const item of items) {
    const candidate = line === '' ? `${INDENT}${item}` : `${line}    ${item}`;
    if (line !== '' && visibleLength(candidate) > c.W) {
      lines.push(line);
      line = `${INDENT}${item}`;
    } else {
      line = candidate;
    }
  }
  lines.push(line);
  return section(c, 'STATUS CODES', lines);
}

// ---- timeline --------------------------------------------------------------------------------------------------

const MIN_TIMELINE_BUCKETS = 6;

function mmss(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function timeline(c: Ctx): string[] {
  const { s, p, t } = c;
  const tl = s.timeline;
  if (tl.length < MIN_TIMELINE_BUCKETS) return [];
  const labelW = 12;
  const rangeW = 24;
  const sparkW = Math.max(10, Math.min(tl.length, c.W - 2 - labelW - 2 - rangeW));
  const span = (lo: string, hi: string): string => p.dim(`${lo} ${fold(t, '–')} ${hi}`);
  const row = (label: string, values: number[], fmt: (v: number) => string, style: Style): string => {
    const v = resample(values, sparkW);
    const fin = values.filter((x) => Number.isFinite(x));
    return `${INDENT}${p.dim(pad(label, labelW))}${paintTone(t, style, pad(sparkline(t, v, sparkW), sparkW))}  ${span(fmt(Math.min(...fin)), fmt(Math.max(...fin)))}`;
  };
  const p95s = tl.map((b) => b.stats.latency.p95);
  const body = [
    row('p95', p95s, ms, Math.max(...p95s) > c.o.sloP95Ms ? 'warn' : 'accent'),
    row('req/s', tl.map((b) => b.stats.rps), (v) => num1(v), 'accent'),
    row(s.run.plan.model === 'closed' ? 'users' : 'target rate', tl.map((b) => b.avgUsers), (v) => num(v), 'accent'),
  ];
  if (s.overall.failed > 0) body.push(row('errors', tl.map((b) => b.stats.errorPct), pct, 'bad'));
  const start = mmss(tl[0]!.startSec);
  const end = mmss(tl[tl.length - 1]!.endSec);
  body.push(`${INDENT}${' '.repeat(labelW)}${p.dim(start + pad(end, Math.max(0, sparkW - start.length), 'r'))}`);
  const per = tl.length > sparkW ? `about ${duration((s.run.totalMs || tl.length * s.timelineBucketSec * 1000) / sparkW)}` : duration(s.timelineBucketSec * 1000);
  body.push(`${INDENT}${p.dim(`One mark = ${per}.`)}`);
  return section(c, 'TIMELINE', body);
}

// ---- findings --------------------------------------------------------------------------------------------------

const SEVERITY_ORDER: Record<Severity, number> = { bad: 0, warn: 1, info: 2, good: 3 };
const MAX_DETAIL_LINES = 12;
/** A listed item (a URL, a redirect chain) wraps onto at most this many lines. */
const MAX_ITEM_LINES = 3;

export function findings(c: Ctx): string[] {
  const { s, p } = c;
  const list: Finding[] = [...s.findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const body: string[] = [];
  for (const f of list) {
    const glyph = severityGlyph(c, f.severity);
    const sub = ' '.repeat(INDENT.length + visibleLength(glyph) + 1);
    wrap(txt(c.t, f.title), c.W - sub.length).forEach((l, i) => body.push(`${i === 0 ? `${INDENT}${glyph} ` : sub}${p.bold(l)}`));
    const detail: string[] = [];
    for (const raw of f.detail.split('\n')) {
      const line = arrows(c, txt(c.t, raw));
      if (line.trim() === '') continue;
      if (/^- \+[\d,]+ more$/.test(line)) detail.push(`${sub}${p.dim(line.slice(2))}`);
      else if (line.startsWith('- ')) detail.push(...wrapCapped(c, line.slice(2), `${sub}  `, `${sub}${p.dim('-')} `, MAX_ITEM_LINES));
      else detail.push(...wrapped(c, line, sub).map((l) => p.dim(l)));
    }
    body.push(...detail.slice(0, MAX_DETAIL_LINES));
    if (detail.length > MAX_DETAIL_LINES) body.push(`${sub}${p.dim(`+${num(detail.length - MAX_DETAIL_LINES)} more lines`)}`);
  }
  return section(c, 'FINDINGS', body);
}

// ---- generator ------------------------------------------------------------------------------------------------

export function generator(c: Ctx): string[] {
  const { s, p, g } = c;
  const gen = s.generator;
  if (!gen.saturated) return [];
  const sub = `${INDENT}  `;
  const body = [
    `${INDENT}${p.warn(`${g.warn} ${p.bold('The test machine itself was overloaded, so some numbers may be inflated.')}`)}`,
    `${sub}${p.dim(
      [
        `${pluralize(gen.workers, 'worker')}`,
        `max event-loop lag ${ms(gen.maxEventLoopLagMs)}`,
        `load avg ${Math.round(gen.avgCpuPct)}% (max ${Math.round(gen.maxCpuPct)}%)`,
        `peak ${num(gen.maxInFlight)} in flight`,
        ...(gen.droppedArrivals > 0 ? [`${num(gen.droppedArrivals)} dropped`] : []),
      ].join(` ${g.dot} `),
    )}`,
    ...wrapped(c, 'Trust the trend more than the exact numbers; for exact numbers run fewer users per machine, add --workers, or use a bigger machine.', sub).map((l) =>
      p.dim(l),
    ),
  ].map((l) => clip(c.t, l, c.W));
  return section(c, 'GENERATOR', body);
}

// ---- what to do next -------------------------------------------------------------------------------------------

/** A URL in a step may take a whole wrapped line (step indent, plus room for the punctuation after it). */
function stepUrlWidth(c: Ctx): number {
  return c.W - INDENT.length - 3 - 1;
}

/** The steps (their content and order are decided in `report/shared.ts`) as text, URLs shortened to the line width. */
export function nextSteps(c: Ctx): string[] {
  const { p } = c;
  const steps = sharedNextSteps(c.s).map((parts) => parts.map((part) => (typeof part === 'string' ? part : url(c, part.url, part.max ?? stepUrlWidth(c)))).join(''));
  const body: string[] = [];
  steps.forEach((step, i) => {
    const n = `${i + 1}.`;
    body.push(...wrapped(c, step, `${INDENT}   `, `${INDENT}${p.bold(p.accent(n))} `));
  });
  return section(c, 'WHAT TO DO NEXT', body);
}

// ---- files -----------------------------------------------------------------------------------------------------

export function files(c: Ctx, written: string[]): string[] {
  const body = written.map((f) => `${INDENT}${c.p.accent(c.g.arrow)} ${clip(c.t, txt(c.t, f), c.W - 4)}`);
  return section(c, 'FILES', body);
}

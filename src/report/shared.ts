/**
 * Helpers the Markdown, HTML and JSON reports share: escaping of text that came from the target, verdict wording,
 * error-kind titles, the "what to do next" steps and the name of the report folder. No colour and no terminal
 * widgets here (the console renderer has its own layer); the only console import is the pure `sanitize`.
 */

import { duration, ms, num } from '../core/fmt.ts';
import type { TestOptions } from '../core/types.ts';
import type { ErrorGroup, RunSummary, Verdict } from '../engine/analyze.ts';
import { pluralize } from '../engine/findings.ts';
import { ErrorKind } from '../engine/result-store.ts';
import { sanitize, sanitizeLines } from './sanitize.ts';

export { sanitize, sanitizeLines };

// ---- text that came from the target ----------------------------------------------------------------------------

/** Control and invisible characters removed, line breaks flattened: every target string goes through this first. */
export function clean(s: string | undefined | null): string {
  return sanitize(s ?? '');
}

/** HTML-escaped text (after {@link clean}); safe in element content and in quoted attribute values. */
export function esc(s: string | undefined | null): string {
  return clean(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The engine writes redirect hops as ` -> `; files show them as an arrow. */
export function arrows(s: string): string {
  return s.replaceAll(' -> ', ' → ');
}

/**
 * Markdown-escaped prose (after {@link clean}). Backslash-escapes every character that could start markup or raw
 * HTML; `|` is left to `cell()` of `core/fmt`, which table cells use.
 */
export function escMd(s: string | undefined | null): string {
  return clean(s).replace(/[\\`*_[\]<>&~]/g, (ch) => `\\${ch}`);
}

/** An inline code span: the backtick fence is longer than any backtick run inside, so the text cannot break out. */
export function codeSpan(s: string | undefined | null): string {
  const text = clean(s);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') || text.endsWith(' ') ? ' ' : '';
  return `${fence}${pad}${text === '' ? ' ' : text}${pad}${fence}`;
}

/** A fenced code block (several lines allowed); the fence is longer than any backtick run inside. */
export function fencedBlock(body: string): string[] {
  const text = sanitizeLines(body);
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return [fence, text, fence];
}

export interface Segment {
  text: string;
  /** An address (URL, `www.` host or e-mail): rendered as code, never as a link. */
  url: boolean;
}

/** Absolute URLs, `www.` addresses and e-mail addresses: everything a Markdown viewer would turn into a link on its own. */
const URL_TOKEN = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
const TRAILING = /[.,;:!?)"'\]]+$/;

/** Splits `text` into plain text and URLs (trailing punctuation stays with the text). */
export function segments(text: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_TOKEN)) {
    const start = m.index ?? 0;
    const trail = TRAILING.exec(m[0])?.[0] ?? '';
    const url = m[0].slice(0, m[0].length - trail.length);
    if (start > last) out.push({ text: text.slice(last, start), url: false });
    out.push({ text: url, url: true });
    if (trail !== '') out.push({ text: trail, url: false });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), url: false });
  return out;
}

// ---- verdict ---------------------------------------------------------------------------------------------------

export function verdictGlyph(v: Verdict): string {
  switch (v) {
    case 'pass':
      return '✔';
    case 'warn':
      return '⚠';
    case 'fail':
      return '✖';
    case 'limit-found':
      return '◆';
  }
}

/** CSS class / colour family of a verdict. */
export function verdictTone(v: Verdict): 'pass' | 'warn' | 'fail' | 'limit' {
  return v === 'limit-found' ? 'limit' : v;
}

export function severityGlyph(sev: 'good' | 'info' | 'warn' | 'bad'): string {
  return sev === 'good' ? '✔' : sev === 'info' ? 'ℹ' : sev === 'warn' ? '⚠' : '✖';
}

export const SEVERITY_ORDER: Record<'good' | 'info' | 'warn' | 'bad', number> = { bad: 0, warn: 1, info: 2, good: 3 };

// ---- small run facts --------------------------------------------------------------------------------------------

export function levelText(n: number, unit: 'users' | 'req/s'): string {
  return unit === 'users' ? `${num(n)} ${n === 1 ? 'user' : 'users'}` : `${num(n)} req/s`;
}

export function peakLoad(s: RunSummary): string {
  const live = s.run.phaseRuns.filter((p) => !p.skipped);
  if (s.run.plan.model === 'closed') return `peak ${levelText(Math.max(0, ...live.map((p) => p.peakUsers)), 'users')}`;
  return `peak ${levelText(Math.max(0, ...live.map((p) => Math.max(p.phase.from, p.phase.to))), 'req/s')}`;
}

export function utc(d: Date): string {
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
}

/** `2026-12-14 10:00:00 → 10:01:35 UTC` (the end time alone when the run ends on the day it started). */
export function whenText(s: RunSummary): string {
  const start = utc(s.run.startedAt);
  const end = utc(s.run.endedAt);
  if (start === '' || end === '') return start === '' ? end : start;
  return `${start} → ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end} UTC`;
}

export function requestsText(s: RunSummary): string {
  return s.overall.requests === 0 ? 'no requests completed' : pluralize(s.overall.requests, 'request');
}

/** `yyyyMMdd-HHmmss` in UTC (the current time when `d` is not a valid date). */
export function stamp(d: Date): string {
  const date = Number.isNaN(d.getTime()) ? new Date() : d;
  return date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

/** `<name ?? profile>-<stamp>` with everything unsafe in a folder name replaced; never empty, never a path. */
export function reportFolderName(s: RunSummary): string {
  const safe = (text: string): string =>
    clean(text)
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/\.{2,}/g, '.')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .slice(0, 60)
      .replace(/[.\s-]+$/g, '');
  // A name that is blank after cleaning falls back to the profile.
  const base = [s.run.options.name ?? '', s.run.plan.profile, 'report'].map(safe).find((x) => x !== '') ?? 'report';
  return `${base}-${stamp(s.run.startedAt)}`;
}

// ---- errors ----------------------------------------------------------------------------------------------------

export const isLoopKind = (e: ErrorGroup): boolean => e.kind === ErrorKind.RedirectLoop || e.kind === ErrorKind.TooManyRedirects;

export function kindTitle(e: ErrorGroup, o: TestOptions): string {
  switch (e.kind) {
    case ErrorKind.Http5xx:
      return `Server error (HTTP ${e.status})`;
    case ErrorKind.Http4xx:
      if (e.status === 404) return 'Page not found (HTTP 404)';
      if (e.status === 429) return 'Rate limited by the site (HTTP 429)';
      return `Request refused (HTTP ${e.status})`;
    case ErrorKind.Timeout:
      return `No complete response within ${duration(o.timeoutMs)}`;
    case ErrorKind.Connection:
      return 'Connection failed';
    case ErrorKind.RedirectLoop:
      return 'Redirect loop';
    case ErrorKind.TooManyRedirects:
      return `More than ${num(o.maxRedirects)} redirects`;
    case ErrorKind.BadContent:
      return 'Page loaded but looked broken';
    case ErrorKind.Cancelled:
      return 'Cancelled by the test (not counted against the site)';
    default:
      return e.status > 0 ? `${e.kindName} (HTTP ${e.status})` : e.kindName;
  }
}

/** Loops first, then the rest by count (as the analyzer sorted them). */
export function orderedErrors(s: RunSummary): ErrorGroup[] {
  return [...s.errors.filter(isLoopKind), ...s.errors.filter((e) => !isLoopKind(e))];
}

// ---- what to do next -------------------------------------------------------------------------------------------

/**
 * A step is text with URLs in between, so every renderer can format the URLs its own way (code spans, or shortened to the
 * line width in the console). `max` is a width hint for renderers that shorten URLs; the default is a whole line.
 */
export type Step = Array<string | { url: string; max?: number }>;

const MAX_STEPS = 5;

function theN(n: number, noun: string): string {
  return n === 1 ? `the ${noun}` : `the ${pluralize(n, noun)}`;
}

/** The same advice, in the same words, as the console's WHAT TO DO NEXT. */
export function nextSteps(s: RunSummary): Step[] {
  const o = s.run.options;
  const steps: Step[] = [];
  const first = (e: ErrorGroup | undefined): Step => (e?.sampleUrls[0] === undefined ? [] : [', for example ', { url: e.sampleUrls[0] }]);
  const host = s.run.urls[0];

  if (s.overall.requests === 0) {
    steps.push(
      host === undefined
        ? ['Check the URL list or sitemap: no page was available to test.']
        : ['Check that the site is reachable from this machine (open ', { url: host, max: 60 }, ' in a browser), then run the test again.'],
    );
  }

  const loops = s.redirects.filter((r) => r.isError);
  if (s.loopUrls > 0) {
    const start: Step = loops[0] === undefined ? [] : [', starting with ', { url: loops[0].url }];
    steps.push([`Fix the redirect rules of ${theN(s.loopUrls, 'page')} that ${s.loopUrls === 1 ? 'redirects' : 'redirect'} in a loop`, ...start, '.']);
  }

  const server = s.errors.filter((e) => e.kind === ErrorKind.Http5xx || e.kind === ErrorKind.Timeout || e.kind === ErrorKind.Connection);
  if (server.length > 0) {
    const top = server[0]!;
    const what = top.kind === ErrorKind.Http5xx ? `HTTP ${top.status} errors` : top.kind === ErrorKind.Timeout ? 'timeouts' : 'connection failures';
    const others = server.length > 1 ? ` (and ${pluralize(server.length - 1, 'other kind')} of server-side failure)` : '';
    steps.push([
      `Look in the server logs for the ${what} on ${pluralize(top.distinctUrls, 'page')} (${pluralize(top.count, 'request')})`,
      ...first(top),
      `${others}.`,
    ]);
  }

  const broken = s.errors.find((e) => e.kind === ErrorKind.BadContent);
  if (broken !== undefined) {
    steps.push([`Check ${theN(broken.distinctUrls, 'page')} that loaded but looked broken (empty, cut off or showing an error)`, ...first(broken), '.']);
  }

  const missing = s.errors.find((e) => e.kind === ErrorKind.Http4xx && e.status === 404);
  if (missing !== undefined) {
    const where = s.run.mode === 'sitemap' ? 'from the sitemap' : 'from the URL list';
    steps.push([
      `Fix or remove ${where} ${theN(missing.distinctUrls, 'URL')} that ${missing.distinctUrls === 1 ? 'returns' : 'return'} "not found" (404)`,
      ...first(missing),
      '.',
    ]);
  }

  const slow = s.slowestUrls.filter((u) => u.stats.latency.p95 > o.sloP95Ms);
  if (slow.length > 0) {
    const top = slow[0]!;
    const rest = slow.length > 1 ? ` and the ${pluralize(slow.length - 1, 'other page')} slower than the target` : '';
    steps.push(['Speed up ', { url: top.url }, ` (95% of views took up to ${ms(top.stats.latency.p95)}; target ${ms(o.sloP95Ms)})${rest}.`]);
  }

  const cap = s.capacity;
  if (s.verdict === 'limit-found' && cap.sustainedLevel !== undefined) {
    steps.push([
      `Plan capacity so that peak traffic stays below about ${num(cap.sustainedLevel)} ${cap.customerUnit}` +
        `${cap.limitLevel !== undefined ? ` (the targets broke at ${num(cap.limitLevel)})` : ''}, or scale the site out before busy periods.`,
    ]);
  }
  if (cap.recovered === false) {
    steps.push(['Find out why the site stayed slow after the load dropped (queues, caches, connection pools): it should recover by itself.']);
  }
  const fixes = steps.length;
  if (s.generator.saturated) {
    steps.push(['Re-run with more --workers or from a stronger machine: the test machine was overloaded, so the numbers may be inflated.']);
  }

  if (steps.length === 0) {
    steps.push(['Nothing needs fixing. Re-run this test after major releases or infrastructure changes to catch regressions early.']);
  } else if (fixes > 0 && steps.length < MAX_STEPS && s.overall.requests > 0) {
    steps.push(['Re-run the same test after the fixes to confirm them.']);
  }
  return steps.slice(0, MAX_STEPS);
}

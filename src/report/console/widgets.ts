/**
 * Building blocks of the console reports: glyphs (Unicode or ASCII), width-aware padding and truncation, bars,
 * sparklines, tables, boxes and the verdict banner. Pure string builders; every result fits in `t.width`.
 */

import type { Verdict } from '../../engine/analyze.ts';
import { charWidth, paint, sanitize, stripAnsi, visibleLength } from './ansi.ts';
import type { Theme } from './ansi.ts';

export type Tone = 'good' | 'warn' | 'bad' | 'plain';

export interface Glyphs {
  ok: string;
  bad: string;
  warn: string;
  info: string;
  arrow: string;
  full: string;
  empty: string;
  h: string;
  v: string;
  tl: string;
  tr: string;
  bl: string;
  br: string;
  ell: string;
  dot: string;
  to: string;
  spark: string[];
}

const UNICODE: Glyphs = {
  ok: '✔',
  bad: '✖',
  warn: '⚠',
  info: '◆',
  arrow: '▸',
  full: '█',
  empty: '░',
  h: '─',
  v: '│',
  tl: '┌',
  tr: '┐',
  bl: '└',
  br: '┘',
  ell: '…',
  dot: '·',
  to: '→',
  spark: [...'▁▂▃▄▅▆▇█'],
};

const ASCII: Glyphs = {
  ok: 'OK',
  bad: 'X',
  warn: '!',
  info: '*',
  arrow: '>',
  full: '#',
  empty: '-',
  h: '-',
  v: '|',
  tl: '+',
  tr: '+',
  bl: '+',
  br: '+',
  ell: '...',
  dot: '-',
  to: '->',
  spark: [...'.:-=+*#%@'],
};

export function glyphs(t: Theme): Glyphs {
  return t.ascii ? ASCII : UNICODE;
}

const ASCII_FOLD: Record<string, string> = {
  '→': '->',
  '←': '<-',
  '…': '...',
  '≤': '<=',
  '≥': '>=',
  '–': '-',
  '—': '-',
  '·': '-',
  '×': 'x',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '\u00a0': ' ',
  '✔': 'OK',
  '✖': 'X',
  '⚠': '!',
  '◆': '*',
  '▸': '>',
};

/** In ASCII mode: common typography to ASCII, anything else outside printable ASCII to `?`. */
export function fold(t: Theme, s: string): string {
  if (!t.ascii) return s;
  return s.replace(/[^\u0020-\u007e\u001b]/gu, (ch) => ASCII_FOLD[ch] ?? '?');
}

/** Text that came from the target (or the engine, which quotes the target): sanitised, then folded for ASCII mode. */
export function txt(t: Theme, s: string): string {
  return fold(t, sanitize(s));
}

// ---- width-aware text helpers --------------------------------------------------------------------------------

/** The longest prefix of plain `s` (no ANSI) that fits in `max` columns; never splits a surrogate pair. */
function takeStart(s: string, max: number): string {
  let w = 0;
  let out = '';
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > max) break;
    w += cw;
    out += ch;
  }
  return out;
}

/** The longest suffix of plain `s` that fits in `max` columns. */
function takeEnd(s: string, max: number): string {
  const chars = Array.from(s);
  let w = 0;
  let i = chars.length;
  while (i > 0) {
    const cw = charWidth(chars[i - 1]!);
    if (w + cw > max) break;
    w += cw;
    i--;
  }
  return chars.slice(i).join('');
}

function ellipsis(t: Theme, max: number): string {
  const e = glyphs(t).ell;
  return e.length <= max ? e : '.'.repeat(Math.max(0, max));
}

const SGR_TOKEN = /\u001b\[[0-?]*[ -/]*[@-~]/y;

/**
 * Truncates `s` (which may contain our ANSI sequences) to `max` visible columns, ending with an ellipsis. The
 * sequences after the cut are kept (their text dropped), so every opened style is still closed.
 */
export function clip(t: Theme, s: string, max: number): string {
  if (max <= 0) return '';
  if (visibleLength(s) <= max) return s;
  const e = ellipsis(t, max);
  const room = max - e.length;
  let out = '';
  let tail = '';
  let w = 0;
  let cut = false;
  let i = 0;
  while (i < s.length) {
    SGR_TOKEN.lastIndex = i;
    const m = SGR_TOKEN.exec(s);
    if (m !== null) {
      if (cut) tail += m[0];
      else out += m[0];
      i += m[0].length;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (cut) continue;
    const cw = charWidth(ch);
    if (w + cw > room) {
      cut = true;
      out += e;
      continue;
    }
    w += cw;
    out += ch;
  }
  if (!cut) out += e;
  return out + tail;
}

/** Pads to `width` visible columns (never truncates). `align`: `l`eft, `r`ight or `c`entre. */
export function pad(s: string, width: number, align: string = 'l'): string {
  const gap = Math.max(0, width - visibleLength(s));
  if (gap === 0) return s;
  if (align === 'r') return ' '.repeat(gap) + s;
  if (align === 'c') return ' '.repeat(Math.floor(gap / 2)) + s + ' '.repeat(gap - Math.floor(gap / 2));
  return s + ' '.repeat(gap);
}

/** `clip` then `pad`: exactly `width` columns. */
export function cellText(t: Theme, s: string, width: number, align: string = 'l'): string {
  return pad(clip(t, s, width), width, align);
}

/** Word-wraps plain text to `width` columns; words longer than a line are broken. Always at least one line. */
export function wrap(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const lines: string[] = [];
  let line = '';
  for (const word of s.split(' ').filter((x) => x !== '')) {
    let rest = word;
    for (;;) {
      const candidate = line === '' ? rest : `${line} ${rest}`;
      if (visibleLength(candidate) <= w) {
        line = candidate;
        break;
      }
      if (line !== '') {
        lines.push(line);
        line = '';
        continue;
      }
      const head = takeStart(rest, w) || Array.from(rest)[0]!;
      lines.push(head);
      rest = rest.slice(head.length);
      if (rest === '') break;
    }
  }
  if (line !== '' || lines.length === 0) lines.push(line);
  return lines;
}

const URL_HEAD = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/i;

/**
 * Shortens a (sanitised, plain) URL to `max` columns keeping the scheme, the host and the END of the path:
 * `https://example.com/…/very/long/tail`. Falls back to keeping the start and the end when the host alone is too long.
 */
export function truncUrl(t: Theme, url: string, max: number): string {
  if (max <= 0) return '';
  if (visibleLength(url) <= max) return url;
  const e = glyphs(t).ell;
  const m = URL_HEAD.exec(url);
  if (m !== null) {
    const head = m[1]!;
    const marker = `/${e}`;
    const room = max - visibleLength(head) - marker.length;
    if (room >= 4) {
      let tail = takeEnd(m[2]!, room);
      const slash = tail.indexOf('/');
      if (slash > 0 && slash <= tail.length / 2) tail = tail.slice(slash);
      return head + marker + tail;
    }
  }
  // The host alone does not fit: the end of the address says most about which page it is.
  if (max <= e.length) return clip(t, url, max);
  return e + takeEnd(url, max - e.length);
}

// ---- small widgets -------------------------------------------------------------------------------------------

export type Style = Tone | 'accent' | 'dim';

/** Colours `s` by tone (`plain` leaves it as it is). */
export function paintTone(t: Theme, tone: Style, s: string): string {
  const p = paint(t);
  switch (tone) {
    case 'good':
      return p.good(s);
    case 'warn':
      return p.warn(s);
    case 'bad':
      return p.bad(s);
    case 'accent':
      return p.accent(s);
    case 'dim':
      return p.dim(s);
    case 'plain':
      return s;
  }
}

/** A horizontal bar `width` cells wide, `fraction` (0..1) of them filled: `█████░░░░░` or `#####-----`. */
export function bar(t: Theme, fraction: number, width: number, tone: Tone = 'plain'): string {
  const w = Math.max(0, Math.floor(width));
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  let filled = Math.round(f * w);
  if (filled === 0 && f > 0 && w > 0) filled = 1;
  const g = glyphs(t);
  const on = g.full.repeat(filled);
  const off = g.empty.repeat(w - filled);
  return (filled > 0 ? paintTone(t, tone, on) : '') + (off === '' ? '' : paint(t).dim(off));
}

/**
 * One character per value (the last `width` values when there are more): min → lowest glyph, max → highest; a
 * constant series is drawn at the lowest level. Empty input gives ''.
 */
export function sparkline(t: Theme, values: number[], width: number): string {
  const w = Math.max(0, Math.floor(width));
  if (values.length === 0 || w === 0) return '';
  const v = values.slice(-w).map((x) => (Number.isFinite(x) ? x : 0));
  const ramp = glyphs(t).spark;
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  const span = hi - lo;
  return v.map((x) => ramp[span <= 0 ? 0 : Math.round(((x - lo) / span) * (ramp.length - 1))]!).join('');
}

/** Averages `values` into at most `width` buckets (keeps everything when it already fits). */
export function resample(values: number[], width: number): number[] {
  const w = Math.max(1, Math.floor(width));
  if (values.length <= w) return values.slice();
  const out: number[] = [];
  for (let b = 0; b < w; b++) {
    const from = Math.floor((b * values.length) / w);
    const to = Math.max(from + 1, Math.floor(((b + 1) * values.length) / w));
    let sum = 0;
    for (let i = from; i < to; i++) sum += values[i]!;
    out.push(sum / (to - from));
  }
  return out;
}

/** `✔` / `✖` (or `OK` / `X`), green / red. */
export function tick(t: Theme, ok: boolean): string {
  const g = glyphs(t);
  return ok ? paint(t).good(g.ok) : paint(t).bad(g.bad);
}

export interface TableOptions {
  /** Spaces before every line. Default 2. */
  indent?: number;
  /** Columns that may be dropped when the table is too wide, least important first. */
  drop?: number[];
  /** Overrides `t.width`. */
  width?: number;
}

/**
 * A table as lines: dim headers, columns sized to their content and fitted into the width (low-priority columns
 * dropped first, then the widest text columns truncated with an ellipsis). `align` has one letter per column
 * (`l`/`r`, default `l`). Cells may carry ANSI colour; widths are measured visibly.
 */
export function table(t: Theme, headers: string[], rows: string[][], align: string = '', opts: TableOptions = {}): string[] {
  const indent = opts.indent ?? 2;
  const total = opts.width ?? t.width;
  const GAP = 2;
  const n = headers.length;
  const natural = headers.map((h, c) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[c] ?? ''))));
  const isText = (c: number): boolean => (align[c] ?? 'l') !== 'r';
  const minWidth = (c: number): number => (isText(c) ? Math.min(natural[c]!, Math.max(visibleLength(headers[c]!), 12)) : natural[c]!);

  let cols = headers.map((_, c) => c);
  const avail = (): number => total - indent - GAP * Math.max(0, cols.length - 1);
  const sum = (f: (c: number) => number): number => cols.reduce((acc, c) => acc + f(c), 0);
  for (const d of opts.drop ?? []) {
    if (sum(minWidth) <= avail()) break;
    if (cols.length > 1) cols = cols.filter((c) => c !== d);
  }

  const width = new Array<number>(n).fill(0);
  for (const c of cols) width[c] = natural[c]!;
  while (sum((c) => width[c]!) > avail()) {
    let pick = -1;
    for (const c of cols) if (isText(c) && width[c]! > 3 && (pick < 0 || width[c]! > width[pick]!)) pick = c;
    if (pick < 0) for (const c of cols) if (width[c]! > 1 && (pick < 0 || width[c]! > width[pick]!)) pick = c;
    if (pick < 0) break;
    width[pick]!--;
  }

  const p = paint(t);
  const lastCol = cols[cols.length - 1];
  const render = (cells: string[], header: boolean): string => {
    const parts = cols.map((c) => {
      const a = align[c] ?? 'l';
      const text = clip(t, cells[c] ?? '', width[c]!);
      // The last left-aligned column is not padded: no trailing spaces.
      return c === lastCol && a !== 'r' ? text : pad(text, width[c]!, a);
    });
    const line = ' '.repeat(indent) + parts.join(' '.repeat(GAP));
    return header ? p.dim(line) : line;
  };
  return [render(headers, true), ...rows.map((r) => render(r, false))].map((l) => clip(t, l, total));
}

/** A frame around `lines`, `t.width` wide; lines are clipped to fit. */
export function box(t: Theme, title: string, lines: string[], tone: Style = 'dim'): string[] {
  const g = glyphs(t);
  const w = Math.max(8, t.width);
  const inner = w - 4;
  const edge = (s: string): string => paintTone(t, tone, s);
  const head = title === '' ? '' : ` ${clip(t, title, inner - 2)} `;
  const top = edge(g.tl + g.h) + paint(t).bold(head) + edge(g.h.repeat(Math.max(0, w - 3 - visibleLength(head))) + g.tr);
  const bottom = edge(g.bl + g.h.repeat(w - 2) + g.br);
  return [top, ...lines.map((l) => `${edge(g.v)} ${cellText(t, l, inner)} ${edge(g.v)}`), bottom];
}

const VERDICT_STYLE: Record<Verdict, { tone: Style; glyph: keyof Glyphs; label: string; headline: string }> = {
  pass: { tone: 'good', glyph: 'ok', label: 'PASS', headline: 'The site met its targets.' },
  warn: { tone: 'warn', glyph: 'warn', label: 'WARN', headline: 'The site coped, but some results were outside the targets.' },
  fail: { tone: 'bad', glyph: 'bad', label: 'FAIL', headline: 'Problems were found that need attention.' },
  'limit-found': { tone: 'accent', glyph: 'info', label: 'LIMIT FOUND', headline: 'The capacity limit of the site was found.' },
};

/** The big coloured verdict box: glyph + spaced label + headline, the reason (wrapped) and an optional dim facts line. */
export function verdictBanner(t: Theme, v: Verdict, reason: string, facts?: string): string[] {
  const s = VERDICT_STYLE[v];
  const p = paint(t);
  const g = glyphs(t);
  const inner = Math.max(8, t.width) - 4;
  const text = inner - 4;
  const glyph = g[s.glyph] as string;
  const label = [...s.label].join(' ');
  const head = `${glyph}  ${label}`;
  const headline = visibleLength(head) + 5 + visibleLength(s.headline) <= text ? `     ${s.headline}` : '';
  const lines = [
    '',
    `  ${p.bold(paintTone(t, s.tone, head))}${p.bold(headline)}`,
    '',
    ...wrap(fold(t, reason), text).map((l) => `  ${l}`),
    ...(facts === undefined || facts === '' ? [] : wrap(stripAnsi(facts), text).map((l) => `  ${p.dim(l)}`)),
    '',
  ];
  return box(t, '', lines, s.tone);
}

/** A section heading: bold title and a dim rule to the full width. */
export function heading(t: Theme, title: string): string {
  const g = glyphs(t);
  const p = paint(t);
  const rule = g.h.repeat(Math.max(0, t.width - visibleLength(title) - 1));
  return `${p.bold(p.accent(title))} ${p.dim(rule)}`;
}

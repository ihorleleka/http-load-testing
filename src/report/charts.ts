/**
 * Inline SVG charts for the HTML report: line charts over time and horizontal bar charts. No scripts, no external
 * resources; every chart carries a `<title>`, a `<desc>` and an `aria-label` as text alternative. Every dynamic string
 * is HTML-escaped and every number is finite (non-finite values are drawn as 0).
 */

import { esc } from './shared.ts';
import { mmss } from './view-extra.ts';

export interface Series {
  name: string;
  color: string;
  /** One value per x; `null` = no data (the line is interrupted). */
  values: Array<number | null>;
}

export const COLORS = { p50: '#2b6cb0', p95: '#dd6b20', users: '#2f855a', good: '#2f855a', warn: '#b7791f', bad: '#c53030', target: '#c53030', grid: '#dde3ea', text: '#4a5568' };

const fin = (v: number): number => (Number.isFinite(v) ? v : 0);
/** Coordinates and sizes with at most one decimal. */
const f = (v: number): string => String(Number(fin(v).toFixed(1)));

/** A round axis maximum at or above `v` (1, 2, 5 or 10 times a power of ten). */
export function niceMax(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  const n = v / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function figure(title: string, desc: string, w: number, h: number, body: string): string {
  const id = `c${Math.abs([...title].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7))}`;
  return (
    `<figure class="chart"><figcaption>${esc(title)}</figcaption>` +
    `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-labelledby="${id}t ${id}d" aria-label="${esc(title)}. ${esc(desc)}" preserveAspectRatio="xMidYMid meet">` +
    `<title id="${id}t">${esc(title)}</title><desc id="${id}d">${esc(desc)}</desc>${body}</svg></figure>`
  );
}

/** Index runs of consecutive non-null values. */
function runsOf(values: Array<number | null>): number[][] {
  const runs: number[][] = [];
  let cur: number[] = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (cur.length > 0) runs.push(cur);
      cur = [];
    } else cur.push(i);
  });
  if (cur.length > 0) runs.push(cur);
  return runs;
}

export interface LineChart {
  title: string;
  desc: string;
  /** Seconds since the start, one per point; at least two. */
  xs: number[];
  series: Series[];
  /** Horizontal target line. */
  threshold?: { value: number; label: string };
  yFormat?: (v: number) => string;
}

/** Line chart over time; returns an empty string when there are fewer than two points to connect. */
export function lineChart(o: LineChart): string {
  const n = o.xs.length;
  if (n < 2 || o.series.length === 0) return '';
  const W = 600;
  const H = 230;
  const L = 58;
  const R = 14;
  const T = 24;
  const B = 28;
  const yFormat = o.yFormat ?? ((v: number): string => String(Number(fin(v).toFixed(1))));
  let maxY = Math.max(...o.series.flatMap((s) => s.values.map((v) => fin(v ?? 0))));
  if (o.threshold !== undefined) maxY = Math.max(maxY, o.threshold.value * 1.05);
  maxY = niceMax(maxY);
  const minX = Math.min(...o.xs);
  const maxX = Math.max(Math.max(...o.xs), minX + 1);
  const X = (x: number): number => L + ((fin(x) - minX) / (maxX - minX)) * (W - L - R);
  const Y = (y: number): number => T + (1 - Math.min(Math.max(fin(y), 0), maxY) / maxY) * (H - T - B);

  let body = '';
  for (let i = 0; i <= 4; i++) {
    const v = (maxY * i) / 4;
    body += `<line x1="${L}" x2="${W - R}" y1="${f(Y(v))}" y2="${f(Y(v))}" stroke="${COLORS.grid}"/>`;
    body += `<text x="${L - 6}" y="${f(Y(v) + 4)}" font-size="11" fill="${COLORS.text}" text-anchor="end">${esc(yFormat(v))}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const x = minX + ((maxX - minX) * i) / 4;
    body += `<text x="${f(X(x))}" y="${H - 8}" font-size="11" fill="${COLORS.text}" text-anchor="middle">${mmss(x)}</text>`;
  }
  if (o.threshold !== undefined) {
    const y = f(Y(o.threshold.value));
    body += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="${COLORS.target}" stroke-dasharray="5 4"/>`;
    body += `<text x="${W - R}" y="${f(Y(o.threshold.value) - 4)}" font-size="11" fill="${COLORS.target}" text-anchor="end">${esc(o.threshold.label)}</text>`;
  }
  let lx = L + 4;
  for (const s of o.series) {
    for (const run of runsOf(s.values)) {
      const pts = run.map((i) => `${f(X(o.xs[i] ?? minX))},${f(Y(s.values[i] ?? 0))}`);
      body +=
        run.length === 1
          ? `<circle cx="${f(X(o.xs[run[0]!] ?? minX))}" cy="${f(Y(s.values[run[0]!] ?? 0))}" r="2.5" fill="${s.color}"/>`
          : `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${pts.join(' ')}"/>`;
    }
    body += `<rect x="${f(lx)}" y="8" width="12" height="4" fill="${s.color}"/><text x="${f(lx + 16)}" y="13" font-size="11" fill="${COLORS.text}">${esc(s.name)}</text>`;
    lx += 28 + s.name.length * 6.5;
  }
  return figure(o.title, o.desc, W, H, body);
}

export interface BarRow {
  label: string;
  value: number;
  /** Text at the end of the bar. */
  text: string;
  color: string;
}

export interface BarChart {
  title: string;
  desc: string;
  rows: BarRow[];
  /** Vertical target line in the unit of `value`. */
  threshold?: { value: number; label: string };
  /** Value that fills the whole width (default: the largest value or the target). */
  max?: number;
}

/** Horizontal bar chart: one labelled bar per row. */
export function barChart(o: BarChart): string {
  if (o.rows.length === 0) return '';
  const W = 600;
  const rowH = 24;
  const L = 190;
  const R = 90;
  const T = o.threshold !== undefined ? 22 : 8;
  const H = T + o.rows.length * rowH + 8;
  const peak = Math.max(...o.rows.map((r) => fin(r.value)), o.threshold?.value ?? 0, o.max ?? 0);
  const maxV = peak > 0 ? peak : 1;
  const X = (v: number): number => L + (Math.min(Math.max(fin(v), 0), maxV) / maxV) * (W - L - R);

  let body = '';
  o.rows.forEach((r, i) => {
    const y = T + i * rowH;
    const label = Array.from(r.label).length > 30 ? `${Array.from(r.label).slice(0, 29).join('')}…` : r.label;
    body += `<text x="${L - 8}" y="${f(y + 15)}" font-size="12" fill="${COLORS.text}" text-anchor="end">${esc(label)}</text>`;
    body += `<rect x="${L}" y="${f(y + 3)}" width="${f(X(r.value) - L)}" height="${rowH - 8}" rx="2" fill="${r.color}"/>`;
    body += `<text x="${f(X(r.value) + 6)}" y="${f(y + 15)}" font-size="12" fill="${COLORS.text}">${esc(r.text)}</text>`;
  });
  if (o.threshold !== undefined) {
    const x = f(X(o.threshold.value));
    body += `<line x1="${x}" x2="${x}" y1="${T - 4}" y2="${H - 4}" stroke="${COLORS.target}" stroke-dasharray="5 4"/>`;
    body += `<text x="${x}" y="12" font-size="11" fill="${COLORS.target}" text-anchor="middle">${esc(o.threshold.label)}</text>`;
  }
  return figure(o.title, o.desc, W, H, body);
}

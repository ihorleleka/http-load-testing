/**
 * More shared decisions of the Markdown and HTML reports (split from `view.ts`, which is at its size limit): the
 * customer findings and how their detail text breaks into lines, the redirect headings, the histogram and status-code
 * tables and the `m:ss` clock. Pure data, no markup.
 */

import { num } from '../core/fmt.ts';
import type { Finding, RunSummary } from '../engine/analyze.ts';
import { SEVERITY_ORDER } from './shared.ts';
import type { HistogramRow, RedirectsView, StatusRow, TableView } from './view.ts';

/** `m:ss`, or `h:mm:ss` from an hour on; never NaN. */
export function mmss(sec: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The findings of the customer part (technical-only ones left out), worst first. */
export function customerFindings(s: RunSummary): Finding[] {
  return s.findings.filter((f) => !f.technicalOnly).sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

export interface DetailLine {
  /** `item`: a `- ` list line (the marker is removed); `text`: a paragraph line. */
  kind: 'text' | 'item';
  text: string;
}

/** A finding's detail text as trimmed, non-empty lines. */
export function detailLines(f: Finding): DetailLine[] {
  const out: DetailLine[] = [];
  for (const raw of f.detail.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    out.push(line.startsWith('- ') ? { kind: 'item', text: line.slice(2) } : { kind: 'text', text: line });
  }
  return out;
}

export interface RedirectHeadings {
  /** Absent when no page redirects in a loop. */
  loops?: string;
  /** Absent when no working redirect was seen. */
  ok?: string;
  okNote?: string;
}

export function redirectHeadings(v: RedirectsView): RedirectHeadings {
  const out: RedirectHeadings = {};
  if (v.loopTotal > 0) {
    const one = v.loopTotal === 1;
    out.loops = `${num(v.loopTotal)} ${one ? 'page redirects' : 'pages redirect'} in a loop and never ${one ? 'loads' : 'load'}`;
  }
  if (v.okTotal > 0) {
    const one = v.okTotal === 1;
    out.ok = `${num(v.okTotal)} ${one ? 'URL redirects' : 'URLs redirect'} to another address`;
    out.okNote = `${one ? 'It works' : 'They work'}; using the final address saves a round-trip.`;
  }
  return out;
}

const BAR_WIDTH = 24;

/** The speed-distribution table; the last column is a text bar (`█`) and the marker of the bucket holding the p95 target. */
export function histogramTable(rows: HistogramRow[]): TableView {
  return {
    headers: ['Response time', 'Share', 'Requests', 'Distribution'],
    align: ['l', 'r', 'r', 'l'],
    rows: rows.map((h) => [
      { text: h.label },
      { text: h.share },
      { text: num(h.count) },
      { text: `${'█'.repeat(Math.round(Math.max(0, Math.min(1, h.ratio)) * BAR_WIDTH))}${h.holdsTarget ? ' ◂ p95 target' : ''}`, tone: h.tone },
    ]),
  };
}

export function statusTable(rows: StatusRow[]): TableView {
  return {
    headers: ['Status', 'Requests', 'Share'],
    align: ['l', 'r', 'r'],
    rows: rows.map((r) => [{ text: r.code, ...(r.tone !== undefined ? { tone: r.tone } : {}) }, { text: num(r.count) }, { text: r.share }]),
  };
}

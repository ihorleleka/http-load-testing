/**
 * The Markdown report: one document, the customer-friendly part first (verdict, what it means, targets, speed by
 * area, slowest pages, what to do next), then the technical detail. Built from the same view data as the HTML report.
 *
 * Text from the target never reaches the document raw: URLs and examples sit in code spans, other text is
 * backslash-escaped, table cells go through `cell()`, and no raw HTML is ever written.
 */

import { cell, num } from '../core/fmt.ts';
import type { Finding, RunSummary } from '../engine/analyze.ts';
import { VERSION } from '../core/types.ts';
import { arrows, clean, codeSpan, escMd, fencedBlock, nextSteps, segments, severityGlyph, verdictGlyph } from './shared.ts';
import type { Step } from './shared.ts';
import {
  capacityView,
  errorsView,
  factsView,
  generatorView,
  histogramView,
  latencyView,
  methodText,
  phasesView,
  redirectsView,
  sectionsView,
  siteName,
  sloView,
  slowestView,
  sourcesView,
  statusView,
  targetsView,
  throughputView,
  timelineView,
  whatWasTested,
} from './view.ts';
import type { ListedTable, TableView } from './view.ts';
import { customerFindings, detailLines, histogramTable, redirectHeadings, statusTable } from './view-extra.ts';

/**
 * A line of prose with URLs in code spans and everything else escaped. The start of the line is escaped too, so the
 * text cannot turn into a heading, quote, list item, ordered list or setext underline.
 */
export function inline(text: string): string {
  const out = segments(arrows(clean(text)))
    .map((seg) => (seg.url ? codeSpan(seg.text) : escMd(seg.text)))
    .join('');
  return out.replace(/^(#|=|\+(?=\s|$)|-(?=[\s-]|$))/, '\\$1').replace(/^(\d+)([.)])/, '$1\\$2');
}
function step(parts: Step): string {
  return parts.map((p) => (typeof p === 'string' ? escMd(p) : codeSpan(p.url))).join('');
}

function table(t: TableView): string[] {
  const row = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  const rule = t.align.map((a) => (a === 'r' ? '---:' : a === 'c' ? ':---:' : '---'));
  return [
    row(t.headers.map((h) => cell(escMd(h)))),
    row(rule),
    ...t.rows.map((r) => row(r.map((x) => cell(x.code === true ? codeSpan(x.text) : escMd(x.text))))),
  ];
}

function listed(l: ListedTable | undefined): string[] {
  return l === undefined ? [] : [...table(l.table), '', ...(l.note !== undefined ? [`_${escMd(l.note)}_`, ''] : [])];
}

function findingLines(f: Finding): string[] {
  const out = [`- ${severityGlyph(f.severity)} **${escMd(f.title)}**`];
  for (const line of detailLines(f)) out.push(line.kind === 'item' ? `  - ${inline(line.text)}` : `  ${inline(line.text)}`);
  return out;
}
export function buildMarkdownReport(s: RunSummary): string {
  const o = s.run.options;
  const out: string[] = [];
  const add = (...lines: string[]): void => {
    out.push(...lines);
  };

  // ---- customer part ----------------------------------------------------------------------------------------
  add(`# ${escMd(s.run.plan.title)}: ${escMd(siteName(s))}`, '');
  add(`**${verdictGlyph(s.verdict)} ${s.verdict === 'limit-found' ? 'LIMIT FOUND' : s.verdict.toUpperCase()}** — ${escMd(s.verdictReason)}`, '');

  add('## Summary', '', ...table({ headers: ['Fact', 'Value'], align: ['l', 'l'], rows: factsView(s).map((f) => [{ text: f.label }, { text: f.text }]) }), '');
  const described = whatWasTested(s);
  if (described !== '') add(escMd(described), '');

  const findings = customerFindings(s);
  if (findings.length > 0) add('## What this means', '', ...findings.flatMap(findingLines), '');

  const targets = targetsView(s);
  if (targets !== undefined) add('## Key numbers vs targets', '', ...table(targets.table), '', `_${escMd(targets.note)}_`, '');

  const capacity = capacityView(s);
  if (capacity.length > 0) add('## Capacity', '', ...capacity.map((l) => `- ${escMd(l.text)}`), '');

  const byArea = sectionsView(s);
  if (byArea !== undefined) add('## Speed by area', '', ...listed(byArea));

  const slowest = slowestView(s);
  if (slowest !== undefined) add('## Slowest pages', '', ...listed(slowest));

  add('## What to do next', '', ...nextSteps(s).map((st, i) => `${i + 1}. ${step(st)}`), '');

  // ---- technical part ---------------------------------------------------------------------------------------
  add('---', '', '## Technical detail', '');

  const latency = latencyView(s);
  if (latency !== undefined) add('### Latency', '', ...table(latency.table), '', `_${escMd(latency.note)}_`, '');

  const throughput = throughputView(s);
  if (throughput.length > 0) add('### Throughput', '', ...table({ headers: ['Measure', 'Value'], align: ['l', 'l'], rows: throughput.map((f) => [{ text: f.label }, { text: f.text }]) }), '');

  const slo = sloView(s);
  if (slo !== undefined) add('### Service level targets', '', ...table(slo.table), '', `_${escMd(slo.note)}_`, '');

  const phases = phasesView(s);
  if (phases !== undefined) add('### Phases', '', ...table(phases), '');

  const sources = sourcesView(s);
  if (sources !== undefined) add('### Sitemaps', '', ...listed(sources));

  const problems = errorsView(s);
  if (problems.groups.length > 0) {
    add('### Problems', '');
    for (const g of problems.groups) {
      add(`- **${escMd(g.title)}**: ${g.summary}`);
      if (g.example !== undefined) add(`  - Example message: ${codeSpan(g.example)}`);
      for (const u of g.urls) add(`  - ${codeSpan(u)}`);
      if (g.moreUrls > 0) add(`  - +${num(g.moreUrls)} more`);
    }
    if (problems.moreGroups > 0) add(`- +${num(problems.moreGroups)} more kinds of problem`);
    add('');
  }

  const redirects = redirectsView(s);
  const headings = redirectHeadings(redirects);
  if (headings.loops !== undefined || headings.ok !== undefined) {
    add('### Redirects', '');
    if (headings.loops !== undefined) {
      add(`- **${escMd(headings.loops)}**`);
      for (const r of redirects.loops) add(`  - ${codeSpan(r.url)}${r.hops !== '' ? ` — ${codeSpan(r.hops)}` : ''}`);
      if (redirects.loopTotal > redirects.loops.length) add(`  - +${num(redirects.loopTotal - redirects.loops.length)} more`);
    }
    if (headings.ok !== undefined) {
      add(`- **${escMd(headings.ok)}**: ${escMd(headings.okNote)}`);
      for (const r of redirects.ok) add(`  - ${codeSpan(r.url)}${r.target !== undefined ? ` → ${codeSpan(r.target)}` : ''}`);
      if (redirects.okTotal > redirects.ok.length) add(`  - +${num(redirects.okTotal - redirects.ok.length)} more`);
    }
    add('');
  }
  const histogram = histogramView(s);
  if (histogram.length > 0) {
    add(
      '### Speed distribution',
      '',
      ...table(histogramTable(histogram)),
      '',
      `_Response times of the ${num(s.overall.ok)} successful ${s.overall.ok === 1 ? 'request' : 'requests'}._`,
      '',
    );
  }

  const status = statusView(s);
  if (status.rows.length > 0) {
    add(
      '### Status codes',
      '',
      ...table(statusTable(status.rows)),
      '',
    );
    if (status.more > 0) add(`_+${num(status.more)} more status codes_`, '');
  }

  add(...(timelineSection(s)));

  const gen = generatorView(s);
  add('### Generator health', '', `${gen.saturated ? '⚠ ' : '✔ '}${escMd(gen.headline)}`, '');
  add(...table({ headers: ['Measure', 'Value'], align: ['l', 'l'], rows: gen.rows.map((f) => [{ text: f.label }, { text: f.text }]) }), '');
  if (gen.note !== undefined) add(escMd(gen.note), '');
  for (const f of s.findings.filter((x) => x.technicalOnly)) add(...findingLines(f), '');

  add('### Command', '', ...fencedBlock(s.run.commandLine), '');

  add('### Method and caveats', '', ...methodText(s).flatMap((t) => [escMd(t), '']));
  add(`_Generated by http-load-testing ${VERSION}._`, '');
  return out.join('\n');
}

function timelineSection(s: RunSummary): string[] {
  const t = timelineView(s);
  return t === undefined ? [] : ['### Timeline', '', ...listed(t)];
}

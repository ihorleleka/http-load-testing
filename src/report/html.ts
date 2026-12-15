/**
 * The HTML report: one self-contained file (inline CSS, inline SVG charts, no scripts and no external request of any
 * kind), built from the same view data as the Markdown report. Every string that is not a literal of this file goes
 * through `esc()`; URLs are shown as code, never as links.
 */

import { duration, ms, num } from '../core/fmt.ts';
import { VERSION } from '../core/types.ts';
import type { Finding, RunSummary } from '../engine/analyze.ts';
import { barChart, COLORS, lineChart } from './charts.ts';
import { CSS } from './html-style.ts';
import { arrows, clean, esc, nextSteps, segments, severityGlyph, verdictGlyph, verdictTone, whenText } from './shared.ts';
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
import type { Cell, ListedTable, TableView, Tone } from './view.ts';
import { customerFindings, detailLines, histogramTable, redirectHeadings, statusTable } from './view-extra.ts';

const code = (text: string): string => `<code>${esc(text)}</code>`;

/** Prose with URLs as code and everything else escaped. */
function inline(text: string): string {
  return segments(arrows(clean(text)))
    .map((seg) => (seg.url ? code(seg.text) : esc(seg.text)))
    .join('');
}

function step(parts: Step): string {
  return parts.map((p) => (typeof p === 'string' ? esc(p) : code(p.url))).join('');
}

function td(cell: Cell, align: string): string {
  const cls = [align === 'r' ? 'r' : align === 'c' ? 'c' : '', cell.tone ?? ''].filter((x) => x !== '').join(' ');
  return `<td${cls === '' ? '' : ` class="${cls}"`}>${cell.code === true ? code(cell.text) : esc(cell.text)}</td>`;
}

function table(t: TableView, caption?: string, extraClass = ''): string {
  const head = t.headers.map((h, i) => `<th scope="col"${t.align[i] === 'r' ? ' class="r"' : t.align[i] === 'c' ? ' class="c"' : ''}>${esc(h)}</th>`).join('');
  const rows = t.rows.map((r) => `<tr>${r.map((x, i) => td(x, t.align[i] ?? 'l')).join('')}</tr>`).join('');
  return (
    `<div class="table-wrap"><table${extraClass === '' ? '' : ` class="${extraClass}"`}>${caption === undefined ? '' : `<caption class="dim">${esc(caption)}</caption>`}` +
    `<thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`
  );
}

function facts(rows: Array<{ label: string; text: string; tone?: Tone }>): string {
  return `<div class="table-wrap"><table class="facts"><tbody>${rows
    .map((r) => `<tr><th scope="row">${esc(r.label)}</th><td${r.tone !== undefined ? ` class="${r.tone}"` : ''}>${esc(r.text)}</td></tr>`)
    .join('')}</tbody></table></div>`;
}

const note = (text: string | undefined): string => (text === undefined || text === '' ? '' : `<p class="note">${esc(text)}</p>`);

function listed(l: ListedTable | undefined): string {
  return l === undefined ? '' : `${table(l.table)}${note(l.note)}`;
}

function finding(f: Finding): string {
  const parts: string[] = [];
  let items: string[] = [];
  const flush = (): void => {
    if (items.length > 0) parts.push(`<ul>${items.join('')}</ul>`);
    items = [];
  };
  for (const line of detailLines(f)) {
    if (line.kind === 'item') items.push(`<li>${inline(line.text)}</li>`);
    else {
      flush();
      parts.push(`<p>${inline(line.text)}</p>`);
    }
  }
  flush();
  return (
    `<li class="sev-${f.severity}"><span class="glyph" aria-hidden="true">${severityGlyph(f.severity)}</span><strong>${esc(f.title)}</strong>` +
    `<div class="detail">${parts.join('')}</div></li>`
  );
}

function section(id: string, title: string, body: string, level: 'h2' | 'h3' = 'h2'): string {
  return body === '' ? '' : `<section id="${id}"><${level}>${esc(title)}</${level}>${body}</section>`;
}

// ---- charts ----------------------------------------------------------------------------------------------------

function charts(s: RunSummary): string {
  const o = s.run.options;
  const out: string[] = [];
  const tl = s.timeline;
  if (tl.length >= 2) {
    const xs = tl.map((b) => (b.startSec + b.endSec) / 2);
    out.push(
      lineChart({
        title: 'Response time over time (p50 and p95)',
        desc: `Median and 95th percentile response time per ${duration(s.timelineBucketSec * 1000)} of the run, against the ${ms(o.sloP95Ms)} target. Highest p95: ${ms(Math.max(...tl.map((b) => b.stats.latency.p95)))}.`,
        xs,
        series: [
          { name: 'p50', color: COLORS.p50, values: tl.map((b) => (b.stats.latency.count > 0 ? b.stats.latency.p50 : null)) },
          { name: 'p95', color: COLORS.p95, values: tl.map((b) => (b.stats.latency.count > 0 ? b.stats.latency.p95 : null)) },
        ],
        threshold: { value: o.sloP95Ms, label: `p95 target ${ms(o.sloP95Ms)}` },
        yFormat: (v) => ms(v),
      }),
      lineChart({
        title: s.run.plan.model === 'closed' ? 'Simultaneous users over time' : 'Target request rate over time',
        desc: `${s.run.plan.model === 'closed' ? 'Simulated users' : 'Requests per second aimed at the site'} per ${duration(s.timelineBucketSec * 1000)} of the run. Peak: ${num(Math.max(...tl.map((b) => b.avgUsers)))}.`,
        xs,
        series: [{ name: s.run.plan.model === 'closed' ? 'users' : 'req/s', color: COLORS.users, values: tl.map((b) => b.avgUsers) }],
      }),
    );
  }
  const hist = histogramView(s);
  if (hist.length > 0) {
    out.push(
      barChart({
        title: 'Speed distribution',
        desc: `Share of the ${num(s.overall.ok)} successful requests by response time. ${hist.map((h) => `${h.label}: ${h.share}`).join('; ')}.`,
        rows: hist.map((h) => ({ label: h.label, value: h.ratio, text: `${h.share} · ${num(h.count)}`, color: COLORS[h.tone] })),
        max: 1,
      }),
    );
  }
  const live = s.phases.filter((p) => !p.run.skipped && p.stats.latency.count > 0);
  if (live.length >= 2) {
    out.push(
      barChart({
        title: 'p95 response time per phase',
        desc: `95th percentile response time of each phase against the ${ms(o.sloP95Ms)} target. ${live.map((p) => `${clean(p.run.phase.name)}: ${ms(p.stats.latency.p95)}`).join('; ')}.`,
        rows: live.map((p) => ({ label: p.run.phase.name, value: p.stats.latency.p95, text: ms(p.stats.latency.p95), color: p.stats.latency.p95 > o.sloP95Ms ? COLORS.bad : COLORS.good })),
        threshold: { value: o.sloP95Ms, label: `target ${ms(o.sloP95Ms)}` },
      }),
    );
  }
  return out.length === 0 ? '' : `<div class="charts">${out.join('')}</div>`;
}

// ---- the page --------------------------------------------------------------------------------------------------

export function buildHtmlReport(s: RunSummary): string {
  const site = siteName(s);
  const title = clean(s.run.plan.title);
  const tone = verdictTone(s.verdict);
  const label = s.verdict === 'limit-found' ? 'LIMIT FOUND' : s.verdict.toUpperCase();
  const nav: Array<[string, string]> = [];
  const sec = (id: string, name: string, html: string, level: 'h2' | 'h3' = 'h2'): string => {
    const r = section(id, name, html, level);
    if (r !== '' && level === 'h2') nav.push([id, name]);
    return r;
  };

  // ---- customer part
  const parts: string[] = [];
  const described = whatWasTested(s);
  parts.push(sec('summary', 'Summary', `${facts(factsView(s))}${described === '' ? '' : `<p>${esc(described)}</p>`}`));

  const findings = customerFindings(s);
  parts.push(sec('what-this-means', 'What this means', findings.length === 0 ? '' : `<ul class="findings">${findings.map(finding).join('')}</ul>`));

  const targets = targetsView(s);
  parts.push(sec('targets', 'Key numbers vs targets', targets === undefined ? '' : `${table(targets.table)}${note(targets.note)}`));

  const capacity = capacityView(s);
  parts.push(sec('capacity', 'Capacity', capacity.length === 0 ? '' : `<ul>${capacity.map((l) => `<li class="${l.tone}">${esc(l.text)}</li>`).join('')}</ul>`));

  parts.push(sec('speed-by-area', 'Speed by area', listed(sectionsView(s))));
  parts.push(sec('slowest-pages', 'Slowest pages', listed(slowestView(s))));
  parts.push(sec('next-steps', 'What to do next', `<ol>${nextSteps(s).map((st) => `<li>${step(st)}</li>`).join('')}</ol>`));

  // ---- technical part
  const tech: string[] = [];
  const chartHtml = charts(s);
  tech.push(section('charts', 'Charts', chartHtml, 'h3'));

  const latency = latencyView(s);
  tech.push(section('latency', 'Latency', latency === undefined ? '' : `${table(latency.table)}${note(latency.note)}`, 'h3'));

  const throughput = throughputView(s);
  tech.push(section('throughput', 'Throughput', throughput.length === 0 ? '' : facts(throughput), 'h3'));

  const slo = sloView(s);
  tech.push(section('slo', 'Service level targets', slo === undefined ? '' : `${table(slo.table)}${note(slo.note)}`, 'h3'));

  const phases = phasesView(s);
  tech.push(section('phases', 'Phases', phases === undefined ? '' : table(phases), 'h3'));
  tech.push(section('sitemaps', 'Sitemaps', listed(sourcesView(s)), 'h3'));

  const problems = errorsView(s);
  tech.push(
    section(
      'problems',
      'Problems',
      problems.groups.length === 0
        ? ''
        : problems.groups
            .map(
              (g) =>
                `<div class="problem ${g.tone}"><h4>${esc(g.title)} <span class="count">${esc(g.summary)}</span></h4>` +
                (g.example === undefined ? '' : `<p>Example message: ${code(g.example)}</p>`) +
                (g.urls.length === 0 ? '' : `<ul>${g.urls.map((u) => `<li>${code(u)}</li>`).join('')}${g.moreUrls > 0 ? `<li class="dim">+${num(g.moreUrls)} more</li>` : ''}</ul>`) +
                '</div>',
            )
            .join('') + (problems.moreGroups > 0 ? `<p class="dim">+${num(problems.moreGroups)} more kinds of problem</p>` : ''),
      'h3',
    ),
  );

  const redirects = redirectsView(s);
  const headings = redirectHeadings(redirects);
  const redirectHtml: string[] = [];
  if (headings.loops !== undefined) {
    redirectHtml.push(
      `<h4 class="bad">${esc(headings.loops)}</h4><ul>` +
        redirects.loops.map((r) => `<li>${code(r.url)}${r.hops === '' ? '' : `<br><span class="dim">${code(r.hops)}</span>`}</li>`).join('') +
        (redirects.loopTotal > redirects.loops.length ? `<li class="dim">+${num(redirects.loopTotal - redirects.loops.length)} more</li>` : '') +
        '</ul>',
    );
  }
  if (headings.ok !== undefined) {
    redirectHtml.push(
      `<h4>${esc(headings.ok)}</h4><p class="note">${esc(headings.okNote)}</p><ul>` +
        redirects.ok.map((r) => `<li>${code(r.url)}${r.target === undefined ? '' : ` → ${code(r.target)}`}</li>`).join('') +
        (redirects.okTotal > redirects.ok.length ? `<li class="dim">+${num(redirects.okTotal - redirects.ok.length)} more</li>` : '') +
        '</ul>',
    );
  }  tech.push(section('redirects', 'Redirects', redirectHtml.join(''), 'h3'));

  const hist = histogramView(s);
  tech.push(
    section(
      'distribution',
      'Speed distribution',
      hist.length === 0
        ? ''
        : table(histogramTable(hist)) + note(`Response times of the ${num(s.overall.ok)} successful ${s.overall.ok === 1 ? 'request' : 'requests'}.`),
      'h3',
    ),
  );

  const status = statusView(s);
  tech.push(
    section(
      'status-codes',
      'Status codes',
      status.rows.length === 0
        ? ''
        : table(statusTable(status.rows)) +
            (status.more > 0 ? note(`+${num(status.more)} more status codes`) : ''),
      'h3',
    ),
  );
  tech.push(section('timeline', 'Timeline', listed(timelineView(s)), 'h3'));

  const gen = generatorView(s);
  tech.push(
    section(
      'generator',
      'Generator health',
      `<p class="${gen.saturated ? 'warn' : 'good'}"><strong>${gen.saturated ? '⚠' : '✔'} ${esc(gen.headline)}</strong></p>${facts(gen.rows)}${note(gen.note)}` +
        s.findings.filter((f) => f.technicalOnly).map((f) => `<ul class="findings">${finding(f)}</ul>`).join(''),
      'h3',
    ),
  );

  tech.push(section('command', 'Command', `<pre><code>${esc(s.run.commandLine)}</code></pre>`, 'h3'));
  tech.push(
    section(
      'method',
      'Method and caveats',
      methodText(s).map((t) => `<p>${esc(t)}</p>`).join(''),
      'h3',
    ),
  );

  const technical = `<section id="technical"><h2>Technical detail</h2>${tech.join('')}</section>`;
  nav.push(['technical', 'Technical detail']);
  if (chartHtml !== '') nav.push(['charts', 'Charts']);

  const navHtml = nav.map(([id, name]) => `<a href="#${id}">${esc(name)}</a>`).join('');
  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<meta name="generator" content="http-load-testing ${esc(VERSION)}">` +
    `<title>${esc(title)}: ${esc(site)}</title><style>${CSS}</style></head><body>\n` +
    `<header class="top"><h1>${esc(title)}: ${esc(site)}</h1><p>${esc(whenText(s))}</p></header>\n` +
    `<nav class="toc" aria-label="Contents">${navHtml}</nav>\n` +
    `<main><div class="verdict ${tone}" role="status"><span class="label"><span aria-hidden="true">${verdictGlyph(s.verdict)}</span> ${label}</span>` +
    `<span class="reason">${esc(s.verdictReason)}</span></div>\n${parts.join('\n')}\n${technical}</main>\n` +
    `<footer>Generated by http-load-testing ${esc(VERSION)}.</footer>\n</body></html>\n`
  );
}

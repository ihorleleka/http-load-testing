/**
 * The compact block printed before a run: tool and version, profile, target, planned phases, targets and the
 * protective stop. Coloured through the theme (identity functions when colour is off), every line fits the theme width.
 */
import { duration, ms, num, pct } from '../core/fmt.ts';
import { totalDurationMs } from '../core/plan.ts';
import { ABORT_MIN_REQUESTS, ABORT_WINDOW_SEC, VERSION } from '../core/types.ts';
import type { Phase } from '../core/types.ts';
import type { RunData } from '../engine/run-data.ts';
import { hostOf } from '../engine/analyze.ts';
import { paint } from '../report/console/ansi.ts';
import type { Theme } from '../report/console/ansi.ts';
import { clip, glyphs, pad, txt } from '../report/console/widgets.ts';

/** At most this many phases are listed one by one; a longer plan shows the first ones, `+N more steps`, and the last. */
const MAX_PHASE_LINES = 8;
const HEAD_PHASES = 6;
/** Sitemap problems listed before `+N more`. */
const MAX_SOURCE_WARNINGS = 3;
const LABEL_W = 10;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${num(n)} ${n === 1 ? one : many}`;
}

export function headerLines(t: Theme, run: RunData): string[] {
  const p = paint(t);
  const g = glyphs(t);
  const o = run.options;
  const label = (s: string): string => p.dim(pad(s, LABEL_W));
  const fit = (s: string): string => clip(t, s, t.width);
  const lines: string[] = [];

  lines.push(fit(`${p.bold(p.accent('http-load-testing'))} ${p.dim(VERSION)}  ${p.dim(g.dot)}  ${p.bold(txt(t, run.plan.title))}`));

  // target
  const pool = plural(run.urls.length, 'URL');
  const sampled = run.urls.length < run.sourceCount ? ` ${p.dim(`(a sample of ${num(run.sourceCount)})`)}` : '';
  const what =
    run.mode === 'urls'
      ? `URL list (${pool})`
      : run.roots.length === 1
        ? `sitemap ${txt(t, run.roots[0]!)} (${pool})`
        : `${num(run.roots.length)} sitemaps (${pool})`;
  lines.push(fit(`${label('Target')}${what}${sampled} ${p.dim(g.dot)} ${txt(t, hostOf({ run }))}`));

  const problems = run.sources.filter((s) => s.error !== undefined || s.note !== undefined);
  for (const s of problems.slice(0, MAX_SOURCE_WARNINGS)) {
    const message = s.error !== undefined ? `could not be used: ${s.error}` : (s.note ?? '');
    lines.push(fit(`${label('')}${p.warn(`${g.warn} ${txt(t, s.source)} ${message}`)}`));
  }
  if (problems.length > MAX_SOURCE_WARNINGS) {
    lines.push(`${label('')}${p.warn(`${g.warn} +${num(problems.length - MAX_SOURCE_WARNINGS)} more sitemap problems (see the report)`)}`);
  }

  // phases
  const phases = run.plan.phases;
  const shown: Array<Phase | number> =
    phases.length <= MAX_PHASE_LINES
      ? phases
      : [...phases.slice(0, HEAD_PHASES), phases.length - HEAD_PHASES - 1, phases[phases.length - 1]!];
  const rows = shown.filter((x): x is Phase => typeof x !== 'number');
  const nameW = Math.min(34, Math.max(...rows.map((ph) => txt(t, ph.name).length)));
  const levelOf = (ph: Phase): string => {
    const unit = ph.kind === 'users' ? 'users' : 'req/s';
    return ph.from === ph.to ? `${num(ph.to)} ${unit}` : `${num(ph.from)}${g.to}${num(ph.to)} ${unit}`;
  };
  const levelW = Math.max(...rows.map((ph) => levelOf(ph).length));
  let first = true;
  for (const item of shown) {
    const lead = label(first ? 'Plan' : '');
    first = false;
    if (typeof item === 'number') {
      lines.push(`${lead}${p.dim(`${g.ell} +${num(item)} more steps`)}`);
      continue;
    }
    const length = run.plan.endOnExhaustion
      ? `until all ${plural(run.urls.length, 'URL')} are done (at most ${duration(item.durationMs)})`
      : duration(item.durationMs);
    lines.push(fit(`${lead}${pad(clip(t, txt(t, item.name), nameW), nameW)}  ${pad(levelOf(item), levelW)}  ${p.dim(length)}`));
  }
  const time = run.plan.endOnExhaustion
    ? 'until every URL has been requested once'
    : `${t.ascii ? '~' : '≈'} ${duration(totalDurationMs(run.plan))} planned`;
  lines.push(fit(`${label('')}${p.dim(time)}`));

  // criteria
  lines.push(fit(`${label('Targets')}p95 ${txt(t, '≤')} ${ms(o.sloP95Ms)}, errors ${txt(t, '≤')} ${pct(o.sloErrorPct)}`));
  lines.push(
    fit(
      `${label('Safety')}protective stop when more than ${pct(o.abortErrorPct)} of requests fail over the last ${ABORT_WINDOW_SEC} s ` +
        `(from ${ABORT_MIN_REQUESTS} requests)`,
    ),
  );
  return lines;
}

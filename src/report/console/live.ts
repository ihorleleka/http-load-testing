/**
 * The live dashboard: `LiveView` turns a runner `LiveSnapshot` into a fixed-height frame (TTY) or one compact plain
 * line (CI logs); `LiveRenderer` draws frames in place on a TTY, or prints throttled plain lines otherwise.
 */

import { clock, ms, num, num1, pct } from '../../core/fmt.ts';
import type { TestOptions, TestPlan } from '../../core/types.ts';
import type { LiveSnapshot } from '../../engine/runner.ts';
import { CURSOR, paint, sanitize, visibleLength } from './ansi.ts';
import type { Theme } from './ansi.ts';
import { bar, clip, fold, glyphs, pad, paintTone, sparkline, truncUrl, txt } from './widgets.ts';
import type { Style } from './widgets.ts';

export interface LiveView {
  /** Dashboard lines: always {@link LIVE_FRAME_LINES} of them, none wider than the theme. */
  frame(s: LiveSnapshot): string[];
  /** One plain line for CI logs: no ANSI, no control characters. */
  plain(s: LiveSnapshot): string;
}

export interface LiveContext {
  options: TestOptions;
  plan: TestPlan;
  host: string;
  urlCount: number;
}

export const LIVE_FRAME_LINES = 12;
const SLOWEST_ROWS = 3;
const TALLY_ITEMS = 6;
const LAG_WARN_MS = 100;
const LAG_BAD_MS = 500;
const LOAD_WARN_PCT = 85;
const LOAD_BAD_PCT = 95;

/** Green within the target, yellow up to `factor` times it, red beyond. */
function toneFor(value: number, target: number, factor: number): Style {
  if (!(value > target)) return 'good';
  return value <= target * factor ? 'warn' : 'bad';
}

function statusTone(key: string): Style {
  const code = Number(key);
  if (!Number.isInteger(code)) return 'bad';
  if (code < 300) return 'good';
  if (code < 400) return 'accent';
  if (code < 500) return 'warn';
  return 'bad';
}

function level(n: number, unit: 'users' | 'req/s'): string {
  return unit === 'users' ? num(n) : num1(n);
}

export function createLiveView(t: Theme, ctx: LiveContext): LiveView {
  const p = paint(t);
  const g = glyphs(t);
  // One column short of the width: a line that fills the last column and then ends with `\n` takes two rows on
  // terminals without deferred wrap, which would break the in-place redraw.
  const W = t.width - 1;
  const o = ctx.options;
  /** Below 80 columns the lines use shorter separators and drop secondary numbers. */
  const narrow = t.width < 80;
  const lead = narrow ? '  ' : '   ';
  const labelW = narrow ? 11 : 13;
  const label = (s: string): string => `${lead}${p.dim(pad(s, labelW))}`;
  const sep = narrow ? ` ${p.dim(g.dot)} ` : `  ${p.dim(g.dot)}  `;
  const fit = (s: string): string => clip(t, s, W);
  /** `Load test (expected busy-day traffic)` → `Load test`. */
  const title = txt(t, ctx.plan.title.replace(/\s*\([^)]*\)\s*$/, ''));

  function header(s: LiveSnapshot): string {
    const right = `${s.aborted ? `${p.bold(p.bad('STOPPING'))}  ` : ''}${clock(s.elapsedMs)} ${p.dim('/')} ${clock(s.plannedMs)}`;
    const urls = `${num(ctx.urlCount)} ${ctx.urlCount === 1 ? 'URL' : 'URLs'}`;
    const left = ` ${p.bold(p.accent('http-load-testing'))}  ${p.bold(title)}${sep}${txt(t, ctx.host)}${sep}${urls}`;
    const room = W - visibleLength(right) - 2;
    const l = clip(t, left, room);
    return `${pad(l, room)}  ${right}`;
  }

  function phaseLine(s: LiveSnapshot): string {
    const nameW = narrow ? 24 : Math.min(36, Math.max(20, Math.floor(W * 0.34)));
    const name = clip(t, `${g.arrow} ${txt(t, s.phaseName || 'Starting')}`, nameW);
    const of = `${num(Math.min(s.phaseIndex + 1, Math.max(1, s.phaseCount)))}/${num(Math.max(1, s.phaseCount))}`;
    const count = narrow ? of : `phase ${of}`;
    const countW = narrow ? 5 : 11;
    const progress = Number.isFinite(s.phaseProgress) ? Math.min(1, Math.max(0, s.phaseProgress)) : 0;
    const percent = pad(`${Math.floor(progress * 100)}%`, 4, 'r');
    const barW = Math.max(6, W - 1 - nameW - 2 - countW - 2 - 1 - 4);
    return ` ${p.bold(pad(name, nameW))}  ${p.dim(pad(count, countW))}  ${bar(t, progress, barW, s.aborted ? 'bad' : 'plain')} ${percent}`;
  }

  function statsLine(s: LiveSnapshot): string {
    const unit = narrow ? '' : ' users';
    const load =
      s.unit === 'users'
        ? `${p.bold(num(s.users))} ${p.dim('/')} ${num(s.targetUsers)}${unit}`
        : `${p.bold(level(s.targetUsers, 'req/s'))} req/s ${p.dim(`(${num(s.users)} in flight)`)}`;
    const errTone = s.failed === 0 ? 'good' : toneFor(s.errorPct, o.sloErrorPct, 2);
    const errors = paintTone(t, errTone, narrow ? pct(s.errorPct) : `${pct(s.errorPct)} (${num(s.failed)})`);
    return (
      `${label(s.unit === 'users' ? 'Users' : 'Load')}${load}${sep}${p.bold(num1(s.rps))} req/s` +
      `${sep}${p.dim('total')} ${num(s.total)}${sep}${p.dim(narrow ? 'err' : 'errors')} ${errors}`
    );
  }

  function latencyLine(s: LiveSnapshot): string {
    if (s.p95 <= 0 && s.p50 <= 0) return `${label('Latency')}${p.dim('waiting for the first responses')}`;
    const tone = toneFor(s.p95, o.sloP95Ms, 1.5);
    const mark = paintTone(t, tone, s.p95 <= o.sloP95Ms ? g.ok : g.bad);
    const p95 = `${p.dim('p95')} ${p.bold(paintTone(t, tone, ms(s.p95)))} ${mark}`;
    if (narrow) return `${label('Latency')}${p.dim('p50')} ${ms(s.p50)}${sep}${p95}${sep}${p.dim('p99')} ${ms(s.p99)}`;
    return (
      `${label('Latency')}${p.dim('p50')} ${ms(s.p50)}${sep}${p95} ${p.dim(`target ${ms(o.sloP95Ms)}`)}` +
      `${sep}${p.dim('p99')} ${ms(s.p99)}${sep}${p.dim('TTFB p95')} ${ms(s.ttfbP95)}`
    );
  }

  function trendLine(s: LiveSnapshot): string {
    const values = s.p95History.filter((v) => Number.isFinite(v));
    if (values.length < 2) return `${label('p95 trend')}${p.dim('collecting')}`;
    const room = W - lead.length - labelW - 1;
    const range = `${ms(Math.min(...values))} ${fold(t, '–')} ${ms(Math.max(...values))}`;
    const sparkW = Math.max(4, Math.min(values.length, room - visibleLength(range) - 2));
    const tone = toneFor(values[values.length - 1]!, o.sloP95Ms, 1.5);
    return `${label('p95 trend')}${paintTone(t, tone === 'good' ? 'accent' : tone, sparkline(t, values, sparkW))}  ${p.dim(range)}`;
  }

  function tallyLine(s: LiveSnapshot): string {
    const items = Object.entries(s.tally)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, TALLY_ITEMS);
    if (items.length === 0) return `${label('Responses')}${p.dim('none yet')}`;
    const times = fold(t, '×');
    const gap = narrow ? '  ' : '   ';
    return `${label('Responses')}${items.map(([k, n]) => `${paintTone(t, statusTone(k), txt(t, k))} ${p.dim(times)}${num(n)}`).join(gap)}`;
  }

  function slowestLines(s: LiveSnapshot): string[] {
    const rows = s.slowest.slice(0, SLOWEST_ROWS);
    const lines: string[] = [];
    const timeW = 8;
    for (let i = 0; i < SLOWEST_ROWS; i++) {
      const head = i === 0 ? label(narrow ? 'Slowest' : 'Slowest now') : `${lead}${' '.repeat(labelW)}`;
      const r = rows[i];
      if (r === undefined) {
        lines.push(i === 0 ? `${head}${p.dim('none yet')}` : '');
        continue;
      }
      const time = pad(ms(r.ms), timeW, 'r');
      const room = W - lead.length - labelW - timeW - 2;
      lines.push(`${head}${paintTone(t, toneFor(r.ms, o.sloP95Ms, 1.5), time)}  ${truncUrl(t, txt(t, r.url), room)}`);
    }
    return lines;
  }

  function generatorLine(s: LiveSnapshot): string {
    const gen = s.generator;
    const lag = gen.maxLagMs;
    const load = gen.cpuPct;
    const tone: Style = lag > LAG_BAD_MS || load > LOAD_BAD_PCT ? 'bad' : lag > LAG_WARN_MS || load > LOAD_WARN_PCT ? 'warn' : 'plain';
    const text =
      `${num(gen.workers)} ${gen.workers === 1 ? 'worker' : 'workers'}${sep}lag ${ms(lag)}${sep}load ${Math.round(Number.isFinite(load) ? load : 0)}%` +
      (narrow ? '' : `${sep}${num(gen.inFlight)} in flight`);
    const warning = tone === 'plain' ? '' : `  ${paintTone(t, tone, `${g.warn} machine busy`)}`;
    return `${label('Generator')}${paintTone(t, tone, text)}${warning}`;
  }

  function hintLine(s: LiveSnapshot): string {
    if (s.aborted) return `${lead}${p.bad(narrow ? 'Stopping: finishing requests in flight' : 'Stopping: finishing the requests in flight, then the report follows.')}`;
    return `${lead}${p.dim('Ctrl+C = stop and report')}`;
  }

  return {
    frame(s: LiveSnapshot): string[] {
      const lines = [
        header(s),
        p.dim(g.h.repeat(W)),
        phaseLine(s),
        statsLine(s),
        latencyLine(s),
        trendLine(s),
        tallyLine(s),
        ...slowestLines(s),
        generatorLine(s),
        hintLine(s),
      ];
      return lines.map(fit);
    },
    plain(s: LiveSnapshot): string {
      const load =
        s.unit === 'users' ? `users ${num(s.users)}/${num(s.targetUsers)}` : `rate ${num1(s.targetUsers)} req/s, ${num(s.users)} in flight`;
      const parts = [
        `[${clock(s.elapsedMs)}/${clock(s.plannedMs)}]${s.aborted ? ' STOPPING' : ''} ${sanitize(s.phaseName || 'Starting')}`,
        load,
        `${num1(s.rps)} req/s`,
        `total ${num(s.total)}`,
        `err ${pct(s.errorPct)}`,
        `p95 ${ms(s.p95)}`,
      ];
      return fold(t, parts.join(' | '));
    },
  };
}

export interface LiveRendererOptions {
  /** Clock for the non-TTY throttle; default `Date.now`. */
  now?: () => number;
  /** Least time between two plain lines (non-TTY), usually `options.progressIntervalMs`. Default 5000. */
  intervalMs?: number;
  /**
   * Current terminal width, read at every draw (e.g. `() => process.stdout.columns`). When the terminal is narrower
   * than the frame (below the 60-column theme minimum, or after a resize) each line is clipped to `columns - 1`, so no
   * line wraps onto a second row and the cursor-up count stays right.
   */
  columns?: () => number | undefined;
}

/** Clipping in the renderer has no theme: the ASCII ellipsis is safe on every terminal. */
const CLIP_THEME: Theme = { color: true, ascii: true, width: 0 };

/**
 * Draws the live view. TTY: hides the cursor on the first frame and redraws in place (cursor up, clear each line,
 * the height never shrinks so no ghost lines remain). Non-TTY: one plain line at most every `intervalMs` (the first
 * immediately), never an escape sequence. `stop()` is idempotent: TTY shows the cursor once and leaves the last
 * frame; non-TTY prints the last snapshot if it was held back by the throttle.
 */
export class LiveRenderer {
  private readonly out: (s: string) => void;
  private readonly view: LiveView;
  private readonly tty: boolean;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly columns: () => number | undefined;
  private height = 0;
  private drawn = false;
  private stopped = false;
  private lastPrintAt = 0;
  private printed = false;
  private pending: LiveSnapshot | undefined;

  constructor(out: (s: string) => void, view: LiveView, tty: boolean, opts: LiveRendererOptions = {}) {
    this.out = out;
    this.view = view;
    this.tty = tty;
    this.now = opts.now ?? Date.now;
    this.intervalMs = Math.max(0, opts.intervalMs ?? 5000);
    this.columns = opts.columns ?? (() => undefined);
  }

  update(s: LiveSnapshot): void {
    if (this.stopped) return;
    if (this.tty) {
      this.draw(s);
      return;
    }
    const at = this.now();
    if (this.printed && at - this.lastPrintAt < this.intervalMs) {
      this.pending = s;
      return;
    }
    this.printPlain(s);
    this.lastPrintAt = at;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.tty) {
      this.out(CURSOR.show);
      return;
    }
    if (this.pending !== undefined) this.printPlain(this.pending);
  }

  private printPlain(s: LiveSnapshot): void {
    this.pending = undefined;
    this.printed = true;
    this.out(`${sanitize(this.view.plain(s))}\n`);
  }

  private draw(s: LiveSnapshot): void {
    let lines = this.view.frame(s);
    const cols = this.columns();
    if (cols !== undefined && Number.isFinite(cols) && cols > 1) {
      const widest = Math.max(0, ...lines.map((l) => visibleLength(l)));
      if (widest > cols - 1) lines = lines.map((l) => clip(CLIP_THEME, l, cols - 1));
    }
    const height = Math.max(this.height, lines.length);
    let buf = this.drawn ? CURSOR.up(this.height) : CURSOR.hide;
    for (let i = 0; i < height; i++) buf += `\r${CURSOR.clearLine}${lines[i] ?? ''}\n`;
    this.out(buf);
    this.height = height;
    this.drawn = true;
  }
}

/** Shows the cursor again; for exit and crash paths of the CLI. */
export function restoreCursor(out: (s: string) => void): void {
  out(CURSOR.show);
}

import { parseDuration, UsageError } from './duration.ts';
import { duration, num } from './fmt.ts';
import { MAX_COUNT, MAX_DURATION_MS, PROFILES, splitList } from './options.ts';
import type { LoadModel, Phase, PhaseKind, PickMode, TestOptions, TestPlan } from './types.ts';

/** More stress steps than this is almost certainly a typo (`--step-users 1 --max-users 1000000`). */
const MAX_STRESS_STEPS = 1000;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// ---- phase helpers ----------------------------------------------------------------------------

export function phaseUnit(p: Phase): 'users' | 'req/s' {
  return p.kind === 'users' ? 'users' : 'req/s';
}

/** Linear interpolation of the target level `tMs` into the phase (clamped to the phase). */
export function levelAt(p: Phase, tMs: number): number {
  if (!(p.durationMs > 0)) return p.to;
  const f = Math.min(1, Math.max(0, tMs / p.durationMs));
  return p.from + (p.to - p.from) * f;
}

/** Cumulative arrivals (open model, levels are requests per second) up to `tMs` into the phase. */
export function cumulativeArrivals(p: Phase, tMs: number): number {
  if (!(p.durationMs > 0)) return 0;
  const s = Math.min(Math.max(tMs, 0), p.durationMs) / SECOND;
  const d = p.durationMs / SECOND;
  return p.from * s + ((p.to - p.from) * s * s) / (2 * d);
}

export function totalDurationMs(plan: TestPlan): number {
  return plan.phases.reduce((sum, p) => sum + p.durationMs, 0);
}

export function peakLevel(plan: TestPlan): number {
  return plan.phases.reduce((peak, p) => Math.max(peak, p.from, p.to), 0);
}

function mk(
  name: string,
  kind: PhaseKind,
  from: number,
  to: number,
  durationMs: number,
  flags: { stopOnBreach?: boolean; isRecovery?: boolean } = {},
): Phase {
  return { name, kind, from, to, durationMs, stopOnBreach: flags.stopOnBreach ?? false, isRecovery: flags.isRecovery ?? false };
}

// ---- stages -----------------------------------------------------------------------------------

// "30@2m" = hold 30 for 2 minutes, "30-50@3m" = ramp 30 -> 50 over 3 minutes ("to" and ">" also work).
const STAGE = /^\s*(\d+(?:\.\d+)?)(?:\s*(?:-|to|>)\s*(\d+(?:\.\d+)?))?\s*@\s*(.+?)\s*$/i;

/** Parses `LEVEL@DURATION` / `FROM-TO@DURATION` stages (an entry may itself be a `a,b;c` list). */
export function parseStages(stages: string[], kind: PhaseKind): Phase[] {
  const unit = kind === 'users' ? 'users' : 'req/s';
  const phases: Phase[] = [];
  for (const s of stages.flatMap(splitList)) {
    const m = STAGE.exec(s);
    if (!m) {
      throw new UsageError(
        `Invalid stage '${s}'. Use LEVEL@DURATION (hold) or FROM-TO@DURATION (ramp), e.g. 30@2m or 30-50@3m.`,
      );
    }
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    const durationMs = parseDuration('stage', m[3]!);
    if (!(durationMs > 0)) throw new UsageError(`--stage: '${m[3]}' must be greater than 0 (in stage '${s}').`);
    if (!Number.isFinite(durationMs) || durationMs > MAX_DURATION_MS) {
      throw new UsageError(`--stage: stage '${s}' is longer than the maximum of 7 days.`);
    }
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > MAX_COUNT || to > MAX_COUNT) {
      throw new UsageError(`--stage: stage '${s}' has a level above the maximum of ${num(MAX_COUNT)}.`);
    }
    const n = phases.length + 1;
    const name =
      from === to
        ? `Stage ${n}: hold ${num(from)} ${unit}`
        : `Stage ${n}: ${to > from ? 'ramp up' : 'ramp down'} ${num(from)}→${num(to)} ${unit}`;
    phases.push(mk(name, kind, from, to, durationMs));
  }
  return phases;
}

// ---- validation helpers -----------------------------------------------------------------------

function atLeast1(option: string, v: number): number {
  if (!Number.isFinite(v) || v < 1) throw new UsageError(`--${option} must be at least 1 (got ${v}).`);
  return v;
}

function positiveMs(option: string, v: number): number {
  if (!Number.isFinite(v) || v <= 0) throw new UsageError(`--${option} must be greater than 0.`);
  return v;
}

function nonNegativeMs(option: string, v: number): number {
  if (!Number.isFinite(v) || v < 0) throw new UsageError(`--${option} must not be negative.`);
  return v;
}

/** Resolves think-time: unset means the profile default; max is never below min. */
function think(o: TestOptions, defMin: number, defMax: number): { thinkMinMs: number; thinkMaxMs: number } {
  const thinkMinMs = o.thinkMinMs ?? defMin;
  const thinkMaxMs = Math.max(o.thinkMaxMs ?? Math.max(defMax, thinkMinMs), thinkMinMs);
  return { thinkMinMs, thinkMaxMs };
}

interface Ctx {
  o: TestOptions;
  model: LoadModel;
  kind: PhaseKind;
  closed: boolean;
  /** `users` or `rps`: the option that sets the level, for messages. */
  levelOption: string;
  /** Short unit used in phase names. */
  u: string;
}

/** The target level of the profile: `--users` (closed) or `--rps` (open). */
function levelOf(c: Ctx, defUsers: number, defRps: number): number {
  const v = c.closed ? (c.o.users ?? defUsers) : (c.o.rps ?? defRps);
  return atLeast1(c.levelOption, v);
}

function pickOf(o: TestOptions, def: PickMode): PickMode {
  return o.mode ?? def;
}

// ---- profiles ---------------------------------------------------------------------------------

function smoke(c: Ctx): TestPlan {
  const users = atLeast1('users', c.o.users ?? 2);
  return {
    profile: 'smoke',
    title: 'Smoke test (quick health check)',
    customerDescription:
      `A quick health check. ${num(users)} test visitors opened a sample of pages one after another to confirm ` +
      'that pages load correctly and that nothing is broken, looping or returning errors.',
    phases: [mk('Health check', 'users', users, users, HOUR)],
    pick: pickOf(c.o, 'sequential'),
    model: 'closed',
    ...think(c.o, 0, 0),
    defaultMaxUrls: 50,
    endOnExhaustion: true,
    seeksLimit: false,
  };
}

function crawl(c: Ctx): TestPlan {
  const users = atLeast1('users', c.o.users ?? 10);
  // Sitemap wording for sitemaps, neutral wording for an explicit URL list.
  const list = c.o.urls.length > 0;
  return {
    profile: 'crawl',
    title: list ? 'Full URL list coverage test' : 'Full sitemap coverage test',
    customerDescription:
      `Every page ${list ? 'in the URL list' : 'listed in the sitemap'} was opened once by ${num(users)} test visitors working in parallel. ` +
      'This checks that every page loads correctly, that no page redirects in a circle, and that no page ' +
      'shows an error.',
    phases: [mk(list ? 'Full URL list sweep' : 'Full sitemap sweep', 'users', users, users, 6 * HOUR)],
    pick: 'sequential',
    model: 'closed',
    ...think(c.o, 0, 0),
    endOnExhaustion: true,
    seeksLimit: false,
  };
}

function load(c: Ctx): TestPlan {
  const { o, kind, u } = c;
  const unit = c.closed ? 'visitors at the same time' : 'page requests per second';
  const peak = levelOf(c, 50, 25);
  const start = c.closed ? o.startUsers : o.startRps;
  const ramp = nonNegativeMs('ramp', o.rampMs ?? MINUTE);
  const steady = positiveMs('duration', o.durationMs ?? 5 * MINUTE);
  const down = 15 * SECOND;
  // Sitemap wording for sitemaps, neutral wording for an explicit URL list.
  const list = o.urls.length > 0;

  const phases: Phase[] = [];
  let description: string;

  if (start !== undefined && start > 0) {
    // e.g. start with 30 users, then move to 50
    const hold = nonNegativeMs('start-duration', o.startDurationMs ?? MINUTE);
    if (hold > 0) phases.push(mk(`Initial load (${num(start)} ${u})`, kind, start, start, hold));
    if (ramp > 0) phases.push(mk(`Increase ${num(start)}→${num(peak)} ${u}`, kind, start, peak, ramp));
    const first = `${num(start)} ${unit}${hold > 0 ? ` for ${duration(hold)}` : ''}`;
    const then =
      ramp > 0
        ? `then increased gradually to ${num(peak)} ${unit} over ${duration(ramp)}`
        : `then raised straight to ${num(peak)} ${unit}`;
    description = `Realistic traffic was simulated: ${first}, ${then} and held there for ${duration(steady)}, then reduced. `;
  } else {
    if (ramp > 0) phases.push(mk('Ramp up', kind, 0, peak, ramp));
    description =
      `Realistic traffic was simulated: load was ${ramp > 0 ? 'increased gradually' : 'raised straight'} to ${num(peak)} ${unit}, ` +
      `held there for ${duration(steady)}, then reduced. `;
  }

  phases.push(mk(`Steady load (${num(peak)} ${u})`, kind, peak, peak, steady));
  phases.push(mk('Ramp down', kind, peak, 0, down));

  return {
    profile: 'load',
    title: 'Load test (expected busy-day traffic)',
    customerDescription:
      description +
      `Each simulated visitor opened random pages from ${list ? 'the URL list' : 'the sitemap'} with a short pause between page views, ` +
      'like a real person browsing.',
    phases,
    pick: pickOf(o, 'random'),
    model: c.model,
    ...think(o, 1000, 3000),
    endOnExhaustion: false,
    seeksLimit: false,
  };
}

function custom(c: Ctx): TestPlan {
  const { o } = c;
  const phases = parseStages(o.stages, c.kind);
  if (phases.length === 0) {
    throw new UsageError("Profile 'custom' needs at least one --stage (e.g. --stage 30@2m --stage 30-50@3m --stage 50@5m).");
  }
  const unit = c.closed ? 'visitors' : 'requests per second';
  const list = o.urls.length > 0;
  const steps = phases
    .map((p) =>
      p.from === p.to
        ? `${num(p.to)} ${unit} for ${duration(p.durationMs)}`
        : `${num(p.from)} → ${num(p.to)} ${unit} over ${duration(p.durationMs)}`,
    )
    .join('; ');
  return {
    profile: 'custom',
    title: 'Custom load scenario',
    customerDescription:
      `A custom traffic scenario was simulated: ${steps}. Each simulated visitor opened random pages from the ` +
      `${list ? 'URL list' : 'sitemap'} with a short pause between page views, like a real person browsing.`,
    phases,
    pick: pickOf(o, 'random'),
    model: c.model,
    ...think(o, 1000, 3000),
    endOnExhaustion: false,
    seeksLimit: false,
  };
}

function stress(c: Ctx): TestPlan {
  const { o, kind, closed, u } = c;
  const stepOption = closed ? 'step-users' : 'step-rps';
  const maxOption = closed ? 'max-users' : 'max-rps';
  const step = atLeast1(stepOption, closed ? (o.stepUsers ?? 25) : (o.stepRps ?? 10));
  const maxLevel = closed ? (o.maxUsers ?? 300) : (o.maxRps ?? 200);
  const stepMs = positiveMs('step-duration', o.stepDurationMs ?? 60 * SECOND);
  if (!Number.isFinite(maxLevel) || maxLevel < step) {
    throw new UsageError(`--${maxOption} must be at least --${stepOption} (${num(step)}); got ${maxLevel}.`);
  }
  const steps = Math.floor(maxLevel / step);
  if (steps > MAX_STRESS_STEPS) {
    throw new UsageError(
      `--${stepOption} ${num(step)} with --${maxOption} ${num(maxLevel)} makes ${num(steps)} steps, which is too many steps ` +
        `(the limit is ${num(MAX_STRESS_STEPS)}). Use a larger --${stepOption} or a smaller --${maxOption}.`,
    );
  }

  const phases: Phase[] = [];
  for (let n = 1; n <= steps; n++) {
    const level = n * step;
    phases.push(mk(`Step ${n} (${num(level)} ${u})`, kind, level, level, stepMs, { stopOnBreach: true }));
  }
  const recovery = Math.max(closed ? 2 : 1, Math.floor(step / (closed ? 5 : 2)));
  phases.push(
    mk(`Recovery (${num(recovery)} ${u})`, kind, recovery, recovery, Math.min(stepMs, 45 * SECOND), { isRecovery: true }),
  );

  const what = closed ? 'visitors' : 'requests per second';
  const { thinkMinMs, thinkMaxMs } = think(o, 500, 1500);
  return {
    profile: 'stress',
    title: 'Stress test (finding the capacity limit)',
    customerDescription:
      `Load was increased in steps of ${num(step)} ${what} every ${duration(stepMs)} until the website started to ` +
      `slow down or return errors, or until ${num(maxLevel)} ${what} was reached. ` +
      'The test then dropped to light traffic to check that the website recovers by itself.',
    phases,
    pick: pickOf(o, 'random'),
    model: c.model,
    thinkMinMs,
    thinkMaxMs,
    endOnExhaustion: false,
    seeksLimit: true,
  };
}

function spike(c: Ctx): TestPlan {
  const { o, kind, closed, u } = c;
  const peak = levelOf(c, 200, 100);
  const baseline = Math.max(closed ? 2 : 1, Math.floor(peak / 10));
  const hold = positiveMs('duration', o.durationMs ?? 60 * SECOND);
  return {
    profile: 'spike',
    title: 'Spike test (sudden surge of traffic)',
    customerDescription:
      `Traffic was held at a light level, then suddenly surged to ${num(peak)} ` +
      `${closed ? 'visitors' : 'requests per second'} ` +
      '(for example after a news item or marketing email) and then dropped back. ' +
      'This checks how the website copes with the surge and how quickly it recovers.',
    phases: [
      mk(`Baseline (${num(baseline)} ${u})`, kind, baseline, baseline, 60 * SECOND),
      mk('Surge begins', kind, baseline, peak, 10 * SECOND),
      mk(`Peak (${num(peak)} ${u})`, kind, peak, peak, hold),
      mk('Surge ends', kind, peak, baseline, 10 * SECOND),
      mk(`Recovery (${num(baseline)} ${u})`, kind, baseline, baseline, 90 * SECOND, { isRecovery: true }),
    ],
    pick: pickOf(o, 'random'),
    model: c.model,
    ...think(o, 500, 1500),
    endOnExhaustion: false,
    seeksLimit: false,
  };
}

function soak(c: Ctx): TestPlan {
  const { o, kind, u } = c;
  const unit = c.closed ? 'visitors at the same time' : 'page requests per second';
  const level = levelOf(c, 30, 15);
  const ramp = nonNegativeMs('ramp', o.rampMs ?? MINUTE);
  const steady = positiveMs('duration', o.durationMs ?? 30 * MINUTE);
  const phases: Phase[] = [];
  if (ramp > 0) phases.push(mk('Ramp up', kind, 0, level, ramp));
  phases.push(mk(`Sustained load (${num(level)} ${u})`, kind, level, level, steady));
  return {
    profile: 'soak',
    title: 'Endurance (soak) test',
    customerDescription:
      `A moderate, constant load of ${num(level)} ${unit} was kept up for ${duration(steady)} ` +
      'to check that performance stays steady over time and does not degrade (for example through ' +
      'memory leaks or resource exhaustion).',
    phases,
    pick: pickOf(o, 'hotspot'),
    model: c.model,
    ...think(o, 2000, 5000),
    endOnExhaustion: false,
    seeksLimit: false,
  };
}

/**
 * Turns a profile name and overrides into a concrete list of load phases.
 * `--stage` always means a custom shape, whatever profile was named.
 * @throws UsageError for an unknown profile, `custom` without stages, bad stages and degenerate numbers.
 */
export function buildPlan(o: TestOptions): TestPlan {
  if (!PROFILES.includes(o.profile)) {
    throw new UsageError(`Unknown profile '${o.profile}'. Choose one of: ${PROFILES.join(', ')}.`);
  }
  const model: LoadModel = o.model ?? 'closed';
  const closed = model === 'closed';
  const c: Ctx = {
    o,
    model,
    kind: closed ? 'users' : 'rate',
    closed,
    levelOption: closed ? 'users' : 'rps',
    u: closed ? 'users' : 'req/s',
  };

  if (o.stages.length > 0) return custom(c);

  switch (o.profile) {
    case 'smoke':
      return smoke(c);
    case 'crawl':
      return crawl(c);
    case 'load':
      return load(c);
    case 'stress':
      return stress(c);
    case 'spike':
      return spike(c);
    case 'soak':
      return soak(c);
    default:
      throw new UsageError("Profile 'custom' needs at least one --stage (e.g. --stage 30@2m --stage 30-50@3m --stage 50@5m).");
  }
}

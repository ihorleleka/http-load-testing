import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageError } from '../src/core/duration.ts';
import { PROFILES } from '../src/core/options.ts';
import { parseArgs } from '../src/core/parse.ts';
import {
  buildPlan,
  cumulativeArrivals,
  levelAt,
  parseStages,
  peakLevel,
  phaseUnit,
  totalDurationMs,
} from '../src/core/plan.ts';
import type { Phase, TestOptions } from '../src/core/types.ts';

const A = ['--urls', 'https://a/'];
const MIN = 60_000;

function plan(...argv: string[]) {
  return buildPlan(parseArgs([...argv, ...A]));
}

function phase(from: number, to: number, durationMs: number, extra: Partial<Phase> = {}): Phase {
  return { name: 'p', kind: 'users', from, to, durationMs, stopOnBreach: false, isRecovery: false, ...extra };
}

function throwsUsage(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof UsageError, `expected UsageError, got ${String(e)}`);
    assert.match(e.message, pattern);
    return true;
  });
}

function shape(p: { phases: Phase[] }): [number, number, number][] {
  return p.phases.map((x) => [x.from, x.to, x.durationMs]);
}

test('stress: steps, stop-on-breach, recovery and limit seeking', () => {
  const p = plan('stress', '--step-users', '50', '--max-users', '200');
  assert.equal(p.profile, 'stress');
  assert.equal(p.phases.length, 5);
  assert.deepEqual(p.phases.slice(0, 4).map((x) => x.stopOnBreach), [true, true, true, true]);
  assert.deepEqual(p.phases.slice(0, 4).map((x) => x.to), [50, 100, 150, 200]);
  assert.equal(p.phases[4]!.isRecovery, true);
  assert.equal(p.phases[4]!.stopOnBreach, false);
  assert.equal(p.phases[4]!.from, 10); // step / 5
  assert.equal(p.phases[4]!.durationMs, 45_000);
  assert.equal(p.seeksLimit, true);
  assert.equal(p.pick, 'random');
  assert.equal(p.model, 'closed');
});

test('stress: defaults, open model and short steps', () => {
  const d = plan('stress');
  assert.equal(d.phases.length, 12 + 1); // 25..300
  assert.equal(d.phases[0]!.durationMs, 60_000);
  const open = plan('stress', '--model', 'open', '--step-rps', '20', '--max-rps', '60', '--step-duration', '20s');
  assert.equal(open.model, 'open');
  assert.deepEqual(open.phases.map((x) => x.kind), ['rate', 'rate', 'rate', 'rate']);
  assert.equal(open.phases[3]!.from, 10); // max(1, step / 2)
  assert.equal(open.phases[3]!.durationMs, 20_000); // min(step duration, 45 s)
  assert.match(open.phases[0]!.name, /req\/s/);
});

test('stress: degenerate numbers are usage errors, never an endless loop', () => {
  const o = (patch: Partial<TestOptions>): TestOptions => ({ ...parseArgs(['stress', ...A]), ...patch });
  throwsUsage(() => buildPlan(o({ stepUsers: 0 })), /--step-users must be at least 1/);
  throwsUsage(() => buildPlan(o({ stepUsers: -5 })), /--step-users must be at least 1/);
  throwsUsage(() => buildPlan(o({ stepUsers: Number.NaN })), /--step-users/);
  throwsUsage(() => buildPlan(o({ stepUsers: 50, maxUsers: 10 })), /--max-users must be at least --step-users/);
  throwsUsage(() => buildPlan(o({ stepUsers: 1, maxUsers: 1_000_000 })), /--step-users.*too many steps/s);
  throwsUsage(() => buildPlan(o({ stepDurationMs: 0 })), /--step-duration must be greater than 0/);
  throwsUsage(() => buildPlan(o({ model: 'open', stepRps: 0 })), /--step-rps must be at least 1/);
  throwsUsage(() => buildPlan(o({ model: 'open', stepRps: 20, maxRps: 5 })), /--max-rps must be at least --step-rps/);
});

test('levelAt interpolates linearly and clamps', () => {
  const ramp = phase(0, 100, 10_000);
  assert.equal(levelAt(ramp, 5000), 50);
  assert.equal(levelAt(ramp, 0), 0);
  assert.equal(levelAt(ramp, 20_000), 100);
  assert.equal(levelAt(ramp, -5), 0);
  assert.equal(levelAt(phase(100, 20, 10_000), 5000), 60);
  assert.equal(levelAt(phase(3, 9, 0), 0), 9); // zero-length phase: its target, not NaN
});

test('cumulativeArrivals integrates the rate', () => {
  const steady = { ...phase(10, 10, 10_000), kind: 'rate' as const };
  assert.equal(cumulativeArrivals(steady, 5000), 50);
  assert.equal(cumulativeArrivals(steady, 99_000), 100); // clamps to the phase end
  assert.equal(cumulativeArrivals(steady, -1), 0);
  assert.equal(cumulativeArrivals({ ...phase(0, 10, 10_000), kind: 'rate' }, 10_000), 50); // triangle
  assert.equal(cumulativeArrivals(phase(5, 5, 0), 1000), 0);
});

test('totalDurationMs, peakLevel and phaseUnit', () => {
  const p = plan('spike');
  assert.equal(totalDurationMs(p), 60_000 + 10_000 + 60_000 + 10_000 + 90_000);
  assert.equal(peakLevel(p), 200);
  assert.equal(phaseUnit(phase(1, 1, 1)), 'users');
  assert.equal(phaseUnit({ ...phase(1, 1, 1), kind: 'rate' }), 'req/s');
  assert.equal(peakLevel({ ...p, phases: [] }), 0);
  assert.equal(totalDurationMs({ ...p, phases: [] }), 0);
});

test('unknown profile lists the valid ones', () => {
  const o = parseArgs(A);
  throwsUsage(() => buildPlan({ ...o, profile: 'bogus' }), new RegExp(`'bogus'.*${PROFILES.join(', ')}`));
  // an unknown profile is rejected even when --stage is present
  throwsUsage(() => buildPlan({ ...o, profile: 'bogus', stages: ['5@1m'] }), /Unknown profile/);
});

test('custom without stages mentions --stage', () => {
  throwsUsage(() => plan('custom'), /--stage/);
  throwsUsage(() => buildPlan({ ...parseArgs(A), profile: 'custom', stages: [','] }), /--stage/);
});

test('load: default shape', () => {
  const p = plan('load');
  assert.equal(p.profile, 'load');
  assert.equal(p.title, 'Load test (expected busy-day traffic)');
  assert.deepEqual(shape(p), [[0, 50, MIN], [50, 50, 5 * MIN], [50, 0, 15_000]]);
  assert.equal(p.pick, 'random');
  assert.equal(p.model, 'closed');
  assert.equal(p.thinkMinMs, 1000);
  assert.equal(p.thinkMaxMs, 3000);
  assert.match(p.customerDescription, /^Realistic traffic was simulated: load was increased gradually to 50 visitors at the same time, held there for 5 minutes, then reduced\. /);
  assert.equal(p.phases[1]!.name, 'Steady load (50 users)');
});

test('load with a starting level', () => {
  const p = plan('load', '--start-users', '30', '--users', '50', '--start-duration', '2m', '--ramp', '3m', '--duration', '10m');
  assert.deepEqual(shape(p), [[30, 30, 2 * MIN], [30, 50, 3 * MIN], [50, 50, 10 * MIN], [50, 0, 15_000]]);
  assert.equal(p.pick, 'random');
  assert.equal(p.phases[0]!.name, 'Initial load (30 users)');
  assert.equal(p.phases[1]!.name, 'Increase 30→50 users');
  assert.match(
    p.customerDescription,
    /30 visitors at the same time for 2 minutes, then increased gradually to 50 visitors at the same time over 3 minutes and held there for 10 minutes, then reduced\./,
  );
});

test('load: open model uses rate levels and --start-rps', () => {
  const p = plan('load', '--model', 'open', '--rps', '40', '--start-rps', '10');
  assert.equal(p.model, 'open');
  assert.deepEqual(p.phases.map((x) => x.kind), ['rate', 'rate', 'rate', 'rate']);
  assert.deepEqual(shape(p).slice(0, 2), [[10, 10, MIN], [10, 40, MIN]]);
  assert.match(p.customerDescription, /10 page requests per second/);
  assert.equal(plan('load', '--model', 'open').phases[1]!.to, 25);
});

test('load: a zero ramp or start-duration drops that phase instead of making a zero-length one', () => {
  assert.deepEqual(shape(plan('load', '--ramp', '0')), [[50, 50, 5 * MIN], [50, 0, 15_000]]);
  const p = plan('load', '--start-users', '30', '--start-duration', '0', '--ramp', '1m');
  assert.deepEqual(shape(p), [[30, 50, MIN], [50, 50, 5 * MIN], [50, 0, 15_000]]);
  for (const x of buildPlan({ ...parseArgs(A), rampMs: 0, startUsers: 30, startDurationMs: 0 }).phases) {
    assert.ok(x.durationMs > 0 && Number.isFinite(x.from) && Number.isFinite(x.to));
  }
});

test('load: think-time overrides, and max never below min', () => {
  const p = plan('load', '--think-min', '4s');
  assert.equal(p.thinkMinMs, 4000);
  assert.equal(p.thinkMaxMs, 4000); // default max 3000 is raised to min
  const q = plan('load', '--think-min', '1s', '--think-max', '200');
  assert.equal(q.thinkMaxMs, 1000);
  assert.equal(plan('load', '--think', '0').thinkMaxMs, 0);
});

test('stages make the plan custom regardless of the named profile', () => {
  const p = plan('--model', 'open', '--stage', '30@2m', '--stage', '30-50@3m,50@5m');
  assert.equal(p.profile, 'custom');
  assert.equal(p.title, 'Custom load scenario');
  assert.equal(p.phases.length, 3);
  assert.deepEqual(p.phases.map((x) => x.kind), ['rate', 'rate', 'rate']);
  assert.equal(totalDurationMs(p), 10 * MIN);
  assert.equal(p.pick, 'random');
  assert.match(p.customerDescription, /30 requests per second for 2 minutes; 30 → 50 requests per second over 3 minutes; 50 requests per second for 5 minutes\./);

  const viaStress = buildPlan({ ...parseArgs(['stress', ...A]), stages: ['10@1m'] });
  assert.equal(viaStress.profile, 'custom');
  assert.equal(viaStress.seeksLimit, false);

  // the exact input from the brief: one entry holding a comma list
  const direct = buildPlan({ ...parseArgs(['--model', 'open', ...A]), stages: ['30@2m', '30-50@3m,50@5m'] });
  assert.equal(direct.profile, 'custom');
  assert.equal(direct.phases.length, 3);
  assert.equal(totalDurationMs(direct), 10 * MIN);
});

test('parseStages: hold, ramp up, ramp down, separators and names', () => {
  const ph = parseStages(['10@30s', '10-40@1m', '40 to 5 @ 90s', '5>5@1h', '2.5@500ms'], 'users');
  assert.deepEqual(ph.map((x) => [x.from, x.to, x.durationMs]), [
    [10, 10, 30_000], [10, 40, 60_000], [40, 5, 90_000], [5, 5, 3_600_000], [2.5, 2.5, 500],
  ]);
  assert.equal(ph[0]!.name, 'Stage 1: hold 10 users');
  assert.equal(ph[1]!.name, 'Stage 2: ramp up 10→40 users');
  assert.equal(ph[2]!.name, 'Stage 3: ramp down 40→5 users');
  assert.ok(ph.every((x) => x.kind === 'users' && !x.stopOnBreach && !x.isRecovery));
  assert.match(parseStages(['5@1m'], 'rate')[0]!.name, /5 req\/s/);
  assert.deepEqual(parseStages([], 'users'), []);
});

test('parseStages rejects bad syntax naming the stage and the accepted forms', () => {
  for (const bad of ['abc', '30', '30@', '@2m', '30-@2m', '-5@1m']) {
    throwsUsage(() => parseStages([bad], 'users'), new RegExp(`Invalid stage '${bad}'.*LEVEL@DURATION.*FROM-TO@DURATION.*30@2m.*30-50@3m`));
  }
  throwsUsage(() => parseStages(['30@soon'], 'users'), /--stage.*soon/);
  throwsUsage(() => parseStages(['30@0s'], 'users'), /--stage.*0s.*greater than 0/);
});

test('parseStages bounds levels and durations: no Infinity, no absurd values', () => {
  const huge = '9'.repeat(400);
  throwsUsage(() => parseStages([`${huge}@1m`], 'users'), /--stage.*'9{400}@1m'/);
  throwsUsage(() => parseStages([`5-${huge}@1m`], 'users'), /--stage.*'5-9{400}@1m'/);
  throwsUsage(() => parseStages([`5@${huge}s`], 'users'), /--stage.*'5@9{400}s'/);
  throwsUsage(() => parseStages(['5000000@1m'], 'users'), /--stage.*'5000000@1m'.*1,000,000/);
  throwsUsage(() => parseStages(['5-5000000@1m'], 'rate'), /--stage.*'5-5000000@1m'.*1,000,000/);
  throwsUsage(() => parseStages(['5@169h'], 'users'), /--stage.*'5@169h'.*7 days/);
  throwsUsage(() => buildPlan({ ...parseArgs(A), stages: ['5000000@1m'] }), /--stage/);

  const edge = parseStages(['1000000@168h', '0-1000000@1ms'], 'users');
  assert.deepEqual(edge.map((x) => [x.from, x.to, x.durationMs]), [
    [1_000_000, 1_000_000, 168 * 3_600_000], [0, 1_000_000, 1],
  ]);
  assert.equal(totalDurationMs({ ...plan('smoke'), phases: edge }), 168 * 3_600_000 + 1);
});

test('smoke', () => {
  const p = plan('smoke');
  assert.equal(p.profile, 'smoke');
  assert.equal(p.title, 'Smoke test (quick health check)');
  assert.equal(p.defaultMaxUrls, 50);
  assert.equal(p.endOnExhaustion, true);
  assert.equal(p.pick, 'sequential');
  assert.equal(p.model, 'closed');
  assert.deepEqual(shape(p), [[2, 2, 3_600_000]]);
  assert.equal(p.thinkMinMs, 0);
  assert.equal(plan('smoke', '--mode', 'random').pick, 'random');
  assert.match(p.customerDescription, /^A quick health check\. 2 test visitors/);
});

test('crawl', () => {
  const p = plan('crawl');
  assert.equal(p.pick, 'sequential');
  assert.equal(p.defaultMaxUrls, undefined);
  assert.equal(p.endOnExhaustion, true);
  assert.deepEqual(shape(p), [[10, 10, 6 * 3_600_000]]);
  assert.equal(plan('crawl', '--users', '4').phases[0]!.to, 4);
  assert.match(p.customerDescription, /by 10 test visitors working in parallel/);
  // A URL list gets neutral wording, a sitemap keeps the sitemap wording.
  assert.equal(p.title, 'Full URL list coverage test');
  assert.equal(p.phases[0]!.name, 'Full URL list sweep');
  assert.match(p.customerDescription, /^Every page in the URL list was opened once/);
  const fromSitemap = buildPlan(parseArgs(['crawl', '--sitemap', 'https://a/sitemap.xml']));
  assert.equal(fromSitemap.title, 'Full sitemap coverage test');
  assert.equal(fromSitemap.phases[0]!.name, 'Full sitemap sweep');
  assert.match(fromSitemap.customerDescription, /^Every page listed in the sitemap was opened once/);
});

test('soak', () => {
  const p = plan('soak');
  assert.equal(p.pick, 'hotspot');
  assert.deepEqual(shape(p), [[0, 30, MIN], [30, 30, 30 * MIN]]);
  assert.equal(p.thinkMinMs, 2000);
  assert.equal(p.thinkMaxMs, 5000);
  assert.equal(p.title, 'Endurance (soak) test');
  assert.match(p.customerDescription, /constant load of 30 visitors at the same time was kept up for 30 minutes/);
  assert.equal(plan('soak', '--model', 'open').phases[1]!.to, 15);
});

test('spike', () => {
  const p = plan('spike');
  assert.equal(p.phases.length, 5);
  assert.equal(p.phases[4]!.isRecovery, true);
  assert.deepEqual(shape(p), [
    [20, 20, 60_000], [20, 200, 10_000], [200, 200, 60_000], [200, 20, 10_000], [20, 20, 90_000],
  ]);
  assert.equal(p.title, 'Spike test (sudden surge of traffic)');
  assert.match(p.customerDescription, /surged to 200 visitors/);
  const small = plan('spike', '--users', '5', '--duration', '30s');
  assert.equal(small.phases[0]!.from, 2); // closed baseline never below 2
  assert.equal(small.phases[2]!.durationMs, 30_000);
  assert.equal(plan('spike', '--model', 'open').phases[2]!.to, 100);
});

test('every profile builds from defaults, with no NaN anywhere', () => {
  for (const name of PROFILES.filter((n) => n !== 'custom')) {
    for (const model of ['closed', 'open'] as const) {
      const p = plan(name, '--model', model);
      assert.ok(p.phases.length > 0, name);
      assert.ok(p.title.length > 0 && p.customerDescription.length > 0, name);
      for (const x of p.phases) {
        assert.ok(Number.isFinite(x.from) && Number.isFinite(x.to) && x.durationMs > 0, `${name}: ${x.name}`);
        assert.ok(!/NaN|undefined/.test(x.name), x.name);
      }
      assert.ok(!/NaN|undefined/.test(p.customerDescription), p.customerDescription);
    }
  }
});

test('invalid level and duration overrides are usage errors', () => {
  const base = parseArgs(A);
  throwsUsage(() => buildPlan({ ...base, users: 0 }), /--users must be at least 1/);
  throwsUsage(() => buildPlan({ ...base, model: 'open', rps: 0 }), /--rps must be at least 1/);
  throwsUsage(() => buildPlan({ ...base, profile: 'smoke', users: 0 }), /--users must be at least 1/);
  throwsUsage(() => buildPlan({ ...base, profile: 'soak', users: Number.NaN }), /--users/);
  throwsUsage(() => buildPlan({ ...base, durationMs: 0 }), /--duration must be greater than 0/);
  throwsUsage(() => buildPlan({ ...base, profile: 'spike', durationMs: 0 }), /--duration must be greater than 0/);
  throwsUsage(() => buildPlan({ ...base, rampMs: -1 }), /--ramp must not be negative/);
  throwsUsage(() => buildPlan({ ...base, startUsers: 10, startDurationMs: -1 }), /--start-duration must not be negative/);
});

test('load and custom descriptions say "sitemap" only for sitemap runs', () => {
  const stage = ['--stage', '10@1m'];
  for (const profile of [['load'], ['custom', ...stage]]) {
    const fromList = buildPlan(parseArgs([...profile, '--urls', 'https://a/;https://b/']));
    assert.doesNotMatch(fromList.customerDescription, /sitemap/i, `${profile[0]} with --urls: ${fromList.customerDescription}`);
    assert.match(fromList.customerDescription, /URL list/);
    const fromSitemap = buildPlan(parseArgs([...profile, '--sitemap', 'https://a/sitemap.xml']));
    assert.match(fromSitemap.customerDescription, /from (the )?sitemap/);
    assert.doesNotMatch(fromSitemap.customerDescription, /URL list/);
  }
});

/**
 * The coordinator: runs the plan phase by phase over N worker threads (`worker.ts`), merges their results into
 * `run.results`, applies the protective stop and the stress "skip to recovery on breach" rule, and emits a
 * `LiveSnapshot` twice a second for the live dashboard. Port of the .NET LoadRunner.cs (phases, protective stop) for
 * a multi-threaded generator. The same code path serves one worker.
 */
import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { duration, ms, num, pct } from '../core/fmt.ts';
import { levelAt, peakLevel, phaseUnit } from '../core/plan.ts';
import { ABORT_MIN_REQUESTS, ABORT_WINDOW_SEC } from '../core/types.ts';
import type { Phase } from '../core/types.ts';
import { passesSlo, phaseStats } from './analyze.ts';
import { createSharedOrder } from './picker.ts';
import { ErrorKind } from './result-store.ts';
import type { ResultColumns } from './result-store.ts';
import type { PhaseRun, RunData } from './run-data.ts';
import { chooseWorkers } from './split.ts';
import type { FromWorker, ToWorker, WorkerStatus } from './worker-protocol.ts';

/** What the live dashboard shows; emitted every 500 ms and once more, with the final totals, at the end. */
export interface LiveSnapshot {
  elapsedMs: number;
  /** Expected length of the run: phases done + the current one + those still to come (an estimate for a sweep). */
  plannedMs: number;
  phaseIndex: number;
  phaseCount: number;
  phaseName: string;
  /** 0..1; share of URLs handed out for a sequential sweep, otherwise share of the phase time. */
  phaseProgress: number;
  /** Live virtual users (closed model) or requests in flight (open model), summed over the workers. */
  users: number;
  /** The phase's target level right now (users or requests per second). */
  targetUsers: number;
  unit: 'users' | 'req/s';
  /** Completed requests per second over the last 5 s. */
  rps: number;
  total: number;
  failed: number;
  errorPct: number;
  /** Rolling percentiles of successful requests over the last 10 s. */
  p50: number;
  p95: number;
  p99: number;
  ttfbP95: number;
  /** One point per second of the rolling p95, the last 120. */
  p95History: number[];
  /** `"200": n, "500": n, "timeout": n, "connection": n, "loop": n, "too many redirects": n, "bad content": n`. */
  tally: Record<string, number>;
  /** The 3 slowest successful requests of the last 10 s. */
  slowest: { url: string; ms: number }[];
  generator: { workers: number; maxLagMs: number; cpuPct: number; inFlight: number };
  /** The protective stop (or a crashed worker) ended the run. */
  aborted: boolean;
}

export interface RunHooks {
  log: (m: string) => void;
  onSnapshot?: (s: LiveSnapshot) => void;
}

const SNAPSHOT_MS = 500;
const PHASE_TICK_MS = 100;
const READY_TIMEOUT_MS = 30_000;
/** In-flight requests get the request timeout plus this long after a soft stop (natural end, protective stop). */
const WORKER_STOP_GRACE_MS = 2000;
/** After a user abort in-flight requests get this long in total, then they are cut (and not counted). */
const USER_ABORT_GRACE_MS = 5000;
/** A worker gets this long beyond its in-flight grace to post `done` (closing its pool, last batch). */
const STOP_SLACK_MS = 3000;
/** Longest wait for a stress step's in-flight requests before the step is judged. */
const STRESS_SETTLE_MS = 1000;
const HARD_STOP_GRACE_MS = 2000;
const LATENCY_WINDOW_SEC = 10;
const RATE_WINDOW_SEC = 5;
const HISTORY_POINTS = 120;
/** Latencies kept per second of the live window (reservoir sample): bounds the cost of a snapshot. */
const BUCKET_SAMPLES = 1000;

// ---- live window: per-second buckets of the merged stream ----------------------------------------------

interface Bucket {
  count: number;
  failed: number;
  /** Successful requests seen (for reservoir sampling). */
  okSeen: number;
  lat: Float64Array;
  ttfb: Float64Array;
  kept: number;
  /** Up to 3 slowest successful requests, slowest first. */
  slow: { url: number; ms: number }[];
}

class LiveWindow {
  private readonly buckets = new Map<number, Bucket>();

  add(c: ResultColumns, i: number): void {
    const sec = Math.max(0, Math.floor((c.startMs[i]! + c.latencyMs[i]!) / 1000));
    let b = this.buckets.get(sec);
    if (b === undefined) {
      b = { count: 0, failed: 0, okSeen: 0, lat: new Float64Array(BUCKET_SAMPLES), ttfb: new Float64Array(BUCKET_SAMPLES), kept: 0, slow: [] };
      this.buckets.set(sec, b);
    }
    b.count++;
    if (c.kind[i] !== ErrorKind.None) {
      b.failed++;
      return;
    }
    const latency = c.latencyMs[i]!;
    const slot = b.okSeen < BUCKET_SAMPLES ? b.okSeen : Math.floor(Math.random() * (b.okSeen + 1));
    b.okSeen++;
    if (slot < BUCKET_SAMPLES) {
      b.lat[slot] = latency;
      b.ttfb[slot] = c.ttfbMs[i]!;
      b.kept = Math.min(BUCKET_SAMPLES, b.okSeen);
    }
    if (b.slow.length < 3 || latency > b.slow[b.slow.length - 1]!.ms) {
      b.slow.push({ url: c.urlIndex[i]!, ms: latency });
      b.slow.sort((x, y) => y.ms - x.ms);
      if (b.slow.length > 3) b.slow.pop();
    }
  }

  /** Buckets of the last `seconds` seconds up to `nowSec`; older buckets are dropped. */
  private recent(nowSec: number, seconds: number): Bucket[] {
    const list: Bucket[] = [];
    for (const [sec, b] of this.buckets) {
      if (sec <= nowSec - ABORT_WINDOW_SEC - 1) this.buckets.delete(sec);
      else if (sec > nowSec - seconds) list.push(b);
    }
    return list;
  }

  counts(nowSec: number, seconds: number): { count: number; failed: number } {
    let count = 0;
    let failed = 0;
    for (const b of this.recent(nowSec, seconds)) {
      count += b.count;
      failed += b.failed;
    }
    return { count, failed };
  }

  latency(nowSec: number): { p50: number; p95: number; p99: number; ttfbP95: number; slowest: { url: number; ms: number }[] } {
    const buckets = this.recent(nowSec, LATENCY_WINDOW_SEC);
    let n = 0;
    for (const b of buckets) n += b.kept;
    const lat = new Float64Array(n);
    const ttfb = new Float64Array(n);
    let at = 0;
    const slow: { url: number; ms: number }[] = [];
    for (const b of buckets) {
      lat.set(b.lat.subarray(0, b.kept), at);
      ttfb.set(b.ttfb.subarray(0, b.kept), at);
      at += b.kept;
      slow.push(...b.slow);
    }
    lat.sort();
    ttfb.sort();
    slow.sort((x, y) => y.ms - x.ms);
    return { p50: nearestRank(lat, 50), p95: nearestRank(lat, 95), p99: nearestRank(lat, 99), ttfbP95: nearestRank(ttfb, 95), slowest: slow.slice(0, 3) };
  }
}

function nearestRank(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p * sorted.length) / 100) - 1))]!;
}

function tallyKey(kind: number, status: number): string {
  switch (kind) {
    case ErrorKind.Timeout:
      return 'timeout';
    case ErrorKind.Connection:
      return 'connection';
    case ErrorKind.RedirectLoop:
      return 'loop';
    case ErrorKind.TooManyRedirects:
      return 'too many redirects';
    case ErrorKind.BadContent:
      return 'bad content';
    default:
      return status > 0 ? String(status) : 'connection';
  }
}

// ---- workers ----------------------------------------------------------------------------------------------

interface Slot {
  index: number;
  worker: Worker;
  ready: boolean;
  finished: boolean;
  whenFinished: Promise<void>;
  status: WorkerStatus;
  lagMs: number;
  cpuPct: number;
}

function workerUrl(): URL {
  return new URL('./worker' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'), import.meta.url);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

function levelText(p: Phase, sweep: boolean): string {
  const level = p.from === p.to ? num(p.to) : `${num(p.from)}→${num(p.to)}`;
  return `${level} ${phaseUnit(p)}, ${sweep ? 'until every URL is done' : duration(p.durationMs)}`;
}

/** Test seams; not part of the public engine API (not re-exported from `index.ts`). */
export interface RunInternals {
  /** Creates worker `index` from the worker entry `url`; default `new Worker(url)`. */
  createWorker?: (url: URL, index: number) => Worker;
  /** Workers ignore soft stops, so teardown has to fall back to the hard stop and `terminate()`. */
  ignoreSoftStop?: boolean;
}

const CLOSED_PORT_CODES: ReadonlySet<string> = new Set(['ERR_WORKER_NOT_RUNNING', 'ERR_CLOSED_MESSAGE_PORT']);

function isClosedPort(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CLOSED_PORT_CODES.has(code);
}

/**
 * Runs the load described by `run.plan` against `run.urls` and fills `run.results`, `samples`, `phaseRuns`,
 * `redirectChains`, `errorExamples`, `droppedArrivals`, `aborted`/`abortReason`, `interrupted`, `startedAt`,
 * `endedAt`, `totalMs` and `workers`. Always resolves with whatever was collected: after a user abort, the protective
 * stop, a crashed worker, a throwing hook or an internal error (then `aborted` with `abortReason`). Every worker is
 * stopped or terminated before it resolves.
 */
export async function runLoad(run: RunData, hooks: RunHooks, signal: AbortSignal, internals: RunInternals = {}): Promise<RunData> {
  const { plan, options: o, urls } = run;
  const phases = plan.phases;
  run.phaseRuns = phases.map((phase, index): PhaseRun => ({ index, phase, startMs: 0, endMs: 0, peakUsers: 0, skipped: false, breached: false }));
  run.startedAt = new Date();
  run.workers = 0;
  const started = new Array<boolean>(phases.length).fill(false);

  let clock0 = performance.now();
  const clockMs = (): number => Math.max(0, Math.round(performance.now() - clock0));

  /** Hooks belong to the caller (the console may hit EPIPE): their failures never end the run. */
  const log = (m: string): void => {
    try {
      hooks.log(m);
    } catch {
      // nothing sensible to do: the run goes on and the report still gets written
    }
  };

  // ---- stop handling ----
  let stopping = false;
  let wakeStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (wakeStop = resolve));
  const requestStop = (): void => {
    stopping = true;
    wakeStop();
  };
  const abortRun = (reason: string): void => {
    log(reason);
    if (!run.aborted) {
      run.aborted = true;
      run.abortReason = reason;
    }
    requestStop();
  };
  const crash = (err: unknown): void => abortRun(`A load-generator worker crashed: ${errorText(err)}`);
  const fail = (err: unknown): void => abortRun(`The runner failed: ${errorText(err)}`);

  const sleepOrStop = async (msToWait: number): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([stopped, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, msToWait))))]);
    clearTimeout(timer);
  };

  // ---- live state ----
  const live = new LiveWindow();
  const tally = new Map<string, number>();
  let failed = 0;
  let current = -1;
  let phaseStartedAt = 0;
  const p95History: number[] = [];
  let historySec = 1;
  let lastProtectiveSec = 0;
  let internalErrorsWarned = false;

  const shared = plan.pick === 'sequential' && urls.length > 0 ? createSharedOrder(urls.length, o.seed) : undefined;
  const cursor = shared === undefined ? undefined : new Int32Array(shared, 0, 1);
  const handedOut = (): number => (cursor === undefined ? 0 : Math.min(urls.length, Atomics.load(cursor, 0)));
  /** A sequential run ends when every URL has been requested (whatever the profile). */
  const sweep = cursor !== undefined;

  const slots: Slot[] = [];
  const finishers = new Map<Slot, () => void>();
  let wakeReady: () => void = () => {};
  const allReady = new Promise<void>((resolve) => (wakeReady = resolve));
  const checkReady = (): void => {
    if (slots.every((s) => s.ready || s.finished)) wakeReady();
  };
  const finish = (slot: Slot): void => {
    slot.finished = true;
    finishers.get(slot)?.();
    checkReady();
  };
  const allFinished = (): boolean => slots.every((s) => s.finished);

  const updatePeak = (): void => {
    const pr = run.phaseRuns[current];
    if (pr === undefined) return;
    let sum = 0;
    for (const s of slots) {
      if (!s.finished && s.status.phase === current) sum += pr.phase.kind === 'rate' ? s.status.inFlight : s.status.users;
    }
    pr.peakUsers = Math.max(pr.peakUsers, sum);
  };

  const onMessage = (slot: Slot, m: FromWorker): void => {
    switch (m.type) {
      case 'ready':
        slot.ready = true;
        checkReady();
        break;
      case 'batch': {
        const c = m.columns;
        run.results.appendColumns(c);
        for (let i = 0; i < c.length; i++) {
          live.add(c, i);
          if (c.kind[i] !== ErrorKind.None) failed++;
          const key = tallyKey(c.kind[i]!, c.status[i]!);
          tally.set(key, (tally.get(key) ?? 0) + 1);
        }
        slot.status = m.status;
        updatePeak();
        break;
      }
      case 'sample':
        run.samples.push(m.sample);
        slot.lagMs = m.sample.eventLoopLagMs;
        slot.cpuPct = m.sample.cpuPct;
        break;
      case 'meta':
        for (const [url, chain] of m.chains) if (!run.redirectChains.has(url)) run.redirectChains.set(url, chain);
        for (const [key, message] of m.examples) if (!run.errorExamples.has(key)) run.errorExamples.set(key, message);
        run.droppedArrivals += m.dropped;
        if (m.internalErrors > 0 && !internalErrorsWarned) {
          internalErrorsWarned = true;
          log(`⚠ The load generator lost ${num(m.internalErrors)} request(s) to an internal error; they are not in the results: ${m.internalError ?? 'unknown error'}`);
        }
        break;
      case 'done':
        finish(slot);
        void slot.worker.terminate().catch(() => undefined);
        break;
    }
  };

  const send = (slot: Slot, m: ToWorker): void => {
    if (slot.finished) return;
    try {
      slot.worker.postMessage(m);
    } catch (err) {
      if (!slot.finished && !isClosedPort(err)) crash(err);
    }
  };
  const broadcast = (m: ToWorker): void => {
    for (const s of slots) send(s, m);
  };

  // ---- snapshots and the protective stop ----
  const snapshot = (final: boolean): LiveSnapshot => {
    const now = performance.now();
    const elapsedMs = Math.max(0, now - clock0);
    const nowSec = Math.floor(elapsedMs / 1000);
    const idx = Math.max(0, current);
    const phase = phases[idx];
    const inPhase = current >= 0 ? Math.max(0, now - phaseStartedAt) : 0;
    let progress = 0;
    if (current >= 0 && phase !== undefined) {
      if (sweep) progress = handedOut() / urls.length;
      else progress = phase.durationMs > 0 ? inPhase / phase.durationMs : 1;
    }
    progress = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;

    let plannedMs = 0;
    for (const pr of run.phaseRuns) {
      if (pr.skipped) continue;
      if (pr.index === current && !final) plannedMs += sweep && progress > 0 ? inPhase / progress : pr.phase.durationMs;
      else if (started[pr.index]) plannedMs += Math.max(0, pr.endMs - pr.startMs);
      else if (!final && pr.index > current) plannedMs += pr.phase.durationMs;
    }
    if (final || !Number.isFinite(plannedMs)) plannedMs = elapsedMs;

    let users = 0;
    let inFlight = 0;
    let maxLagMs = 0;
    let cpu = 0;
    for (const s of slots) {
      maxLagMs = Math.max(maxLagMs, s.lagMs);
      cpu += s.cpuPct;
      if (s.finished) continue;
      inFlight += s.status.inFlight;
      users += phase?.kind === 'rate' ? s.status.inFlight : s.status.users;
    }
    const level = phase !== undefined && current >= 0 && !stopping ? levelAt(phase, inPhase) : 0;
    const targetUsers = phase?.kind === 'rate' ? level : Math.round(level);

    const lat = live.latency(nowSec);
    const recent = live.counts(nowSec, RATE_WINDOW_SEC);
    const rateSpan = Math.max(0.001, Math.min(elapsedMs / 1000, RATE_WINDOW_SEC - 1 + (elapsedMs % 1000) / 1000));
    while (historySec <= nowSec) {
      p95History.push(lat.p95);
      if (p95History.length > HISTORY_POINTS) p95History.shift();
      historySec++;
    }
    const total = run.results.length;
    return {
      elapsedMs,
      plannedMs,
      phaseIndex: idx,
      phaseCount: phases.length,
      phaseName: phase?.name ?? '',
      phaseProgress: progress,
      users,
      targetUsers,
      unit: phase === undefined ? 'users' : phaseUnit(phase),
      rps: recent.count / rateSpan,
      total,
      failed,
      errorPct: total === 0 ? 0 : (failed * 100) / total,
      p50: lat.p50,
      p95: lat.p95,
      p99: lat.p99,
      ttfbP95: lat.ttfbP95,
      p95History: p95History.slice(),
      tally: Object.fromEntries(tally),
      slowest: lat.slowest.map((s) => ({ url: urls[s.url] ?? `(unknown URL #${s.url})`, ms: s.ms })),
      generator: { workers: run.workers, maxLagMs, cpuPct: slots.length === 0 ? 0 : cpu / slots.length, inFlight },
      aborted: run.aborted,
    };
  };

  const protectiveStop = (): void => {
    const nowSec = Math.floor(clockMs() / 1000);
    if (nowSec === lastProtectiveSec) return;
    lastProtectiveSec = nowSec;
    if (stopping || run.aborted) return;
    const w = live.counts(nowSec, ABORT_WINDOW_SEC);
    if (w.count < ABORT_MIN_REQUESTS) return;
    const errPct = (w.failed * 100) / w.count;
    if (errPct <= o.abortErrorPct) return;
    abortRun(`Stopped early: ${Math.round(errPct)}% of the last ${num(w.count)} requests failed (limit ${pct(o.abortErrorPct)}).`);
  };

  let snapshotError = false;
  const emit = (final: boolean): void => {
    if (hooks.onSnapshot === undefined) return;
    try {
      hooks.onSnapshot(snapshot(final));
    } catch (err) {
      if (!snapshotError) log(`Live view failed: ${errorText(err)}`);
      snapshotError = true;
    }
  };

  /** Waits until the in-flight requests that started before `cutoffMs` are recorded (at most 1 s, or the timeout). */
  const settle = async (cutoffMs: number): Promise<void> => {
    const until = performance.now() + Math.min(STRESS_SETTLE_MS, o.timeoutMs);
    while (!stopping && performance.now() < until) {
      const settled = slots.every(
        (s) => s.finished || (s.status.atMs >= cutoffMs && (s.status.oldestInFlightMs < 0 || s.status.oldestInFlightMs >= cutoffMs)),
      );
      if (settled) return;
      await sleepOrStop(Math.min(25, until - performance.now()));
    }
  };

  // ---- teardown: soft stop, then hard stop, then terminate; never hangs ----
  let tearingDown = false;
  let deadline = Infinity;
  const waitForWorkers = async (): Promise<void> => {
    while (!allFinished()) {
      const left = deadline - performance.now();
      if (left <= 0) return;
      await delay(Math.min(left, 50));
    }
  };
  const onAbort = (): void => {
    requestStop();
    if (tearingDown && !allFinished()) {
      // Ctrl+C while the run winds down: cut the wait for in-flight requests short.
      broadcast({ type: 'stop', hard: false, graceMs: USER_ABORT_GRACE_MS, completeSchedule: false });
      deadline = Math.min(deadline, performance.now() + USER_ABORT_GRACE_MS + STOP_SLACK_MS);
    }
  };
  const teardown = async (naturalEnd: boolean): Promise<void> => {
    tearingDown = true;
    requestStop();
    const graceMs = signal.aborted ? USER_ABORT_GRACE_MS : o.timeoutMs + WORKER_STOP_GRACE_MS;
    deadline = performance.now() + graceMs + STOP_SLACK_MS;
    broadcast({ type: 'stop', hard: false, graceMs, completeSchedule: naturalEnd });
    await waitForWorkers();
    if (!allFinished()) {
      broadcast({ type: 'stop', hard: true, graceMs: 0, completeSchedule: false });
      deadline = performance.now() + HARD_STOP_GRACE_MS;
      await waitForWorkers();
    }
    await Promise.allSettled(slots.map(async (s) => s.worker.terminate()));
  };

  // ---- the run ----
  let liveTimer: NodeJS.Timeout | undefined;
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) requestStop();
  let naturalEnd = false;
  try {
    if (!stopping) {
      const count = chooseWorkers(o.workers, peakLevel(plan), availableParallelism());
      const url = workerUrl();
      const create = internals.createWorker ?? ((u: URL) => new Worker(u));
      for (let index = 0; index < count; index++) {
        let worker: Worker;
        try {
          worker = create(url, index);
        } catch (err) {
          abortRun(`A load-generator worker could not be started: ${errorText(err)}`);
          break;
        }
        let done: () => void = () => {};
        const whenFinished = new Promise<void>((resolve) => (done = resolve));
        const slot: Slot = {
          index, worker, ready: false, finished: false, whenFinished,
          status: { phase: -1, users: 0, inFlight: 0, idle: false, atMs: 0, oldestInFlightMs: -1 }, lagMs: 0, cpuPct: 0,
        };
        finishers.set(slot, done);
        slots.push(slot);
        worker.on('message', (m: FromWorker) => {
          try {
            onMessage(slot, m);
          } catch (err) {
            fail(err);
          }
        });
        worker.on('error', (err) => crash(err));
        worker.on('exit', () => finish(slot));
      }
      run.workers = slots.length;

      let readyTimer: NodeJS.Timeout | undefined;
      const readyTimeout = new Promise<boolean>((resolve) => (readyTimer = setTimeout(() => resolve(true), READY_TIMEOUT_MS)));
      const timedOut = await Promise.race([allReady.then(() => false), stopped.then(() => false), readyTimeout]);
      clearTimeout(readyTimer);
      if (timedOut) crash(new Error(`not ready within ${duration(READY_TIMEOUT_MS)}`));
    }

    clock0 = performance.now();
    const epochMs = performance.timeOrigin + clock0;
    if (!stopping) {
      const testHooks = internals.ignoreSoftStop === true ? { ignoreSoftStop: true } : undefined;
      for (const s of slots) {
        send(s, { type: 'init', urls, options: o, plan, index: s.index, count: slots.length, sharedOrder: shared, epochMs, testHooks });
      }
      liveTimer = setInterval(() => {
        try {
          protectiveStop();
          emit(false);
        } catch (err) {
          fail(err);
        }
      }, SNAPSHOT_MS);
    }

    const sweepDone = (): boolean => sweep && handedOut() >= urls.length && slots.every((s) => s.finished || s.status.idle);

    let skipToRecovery = false;
    let exhausted = false;
    for (let i = 0; i < phases.length && !stopping && !exhausted; i++) {
      const pr = run.phaseRuns[i]!;
      const phase = pr.phase;
      if (skipToRecovery && !phase.isRecovery) {
        pr.skipped = true;
        continue;
      }
      current = i;
      started[i] = true;
      phaseStartedAt = performance.now();
      pr.startMs = clockMs();
      log(`▶ Phase ${i + 1}/${phases.length}: ${phase.name} [${levelText(phase, sweep)}]`);
      broadcast({ type: 'phase', index: i, startEpochMs: performance.timeOrigin + phaseStartedAt });

      for (;;) {
        if (stopping) break;
        if (sweepDone()) {
          exhausted = true;
          break;
        }
        const left = phaseStartedAt + phase.durationMs - performance.now();
        if (left <= 0) break;
        await sleepOrStop(Math.min(PHASE_TICK_MS, left));
      }

      if (phase.stopOnBreach && !stopping) {
        // Judge the step on its own requests: wait (briefly) for those still in flight. The step's level is held meanwhile.
        await settle(clockMs());
        pr.endMs = Math.max(pr.startMs, clockMs());
        const stats = phaseStats(run, i); // copies every column: once per phase, never per tick
        if (!passesSlo(stats, o)) {
          pr.breached = true;
          skipToRecovery = true;
          log(`⚠ Limit reached in '${phase.name}': p95 ${ms(stats.latency.p95)}, errors ${pct(stats.errorPct)}. Skipping to the recovery phase.`);
        }
      } else {
        pr.endMs = Math.max(pr.startMs, clockMs());
      }
    }
    naturalEnd = !stopping;
  } catch (err) {
    fail(err);
  } finally {
    for (const pr of run.phaseRuns) {
      if (!started[pr.index]) pr.skipped = true;
      else if (pr.endMs === 0 && pr.index === current) pr.endMs = Math.max(pr.startMs, clockMs());
    }
    try {
      await teardown(naturalEnd);
    } catch (err) {
      fail(err);
      for (const s of slots) void s.worker.terminate().catch(() => undefined);
    }
    clearInterval(liveTimer);
    signal.removeEventListener('abort', onAbort);
    run.interrupted = signal.aborted;
    run.endedAt = new Date();
    run.totalMs = clockMs();
    emit(true);
  }
  return run;
}
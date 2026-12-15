/**
 * Load-generator worker thread: runs its share of the load (closed model: virtual users with think time; open model:
 * an arrival schedule) and streams the results to the coordinator. Port of the load loops of the .NET LoadRunner.cs.
 * Started by `runner.ts`; see `worker-protocol.ts` for the messages. Importing this module outside a worker thread
 * does nothing.
 *
 * Load-generator health: `cpuPct` is this thread's event-loop utilisation (`performance.eventLoopUtilization()`,
 * 0-100), because `process.cpuUsage()` covers the whole process and cannot be told apart per worker thread.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { cumulativeArrivals, levelAt } from '../core/plan.ts';
import type { Phase } from '../core/types.ts';
import { createPicker } from './picker.ts';
import { createProbe } from './probe.ts';
import type { ProbeOutcome } from './probe.ts';
import { ErrorKind, ResultStore } from './result-store.ts';
import { errorExampleKey } from './run-data.ts';
import { splitUsers } from './split.ts';
import type { FromWorker, InitMessage, ToWorker, WorkerStatus } from './worker-protocol.ts';

const ADJUST_MS = 100;
const ARRIVAL_MS = 5;
const BATCH_MS = 250;
const SAMPLE_MS = 1000;
const LAG_RESOLUTION_MS = 10;
/** In-flight requests get this long beyond the request timeout to finish after a soft stop. */
const STOP_GRACE_MS = 2000;
const MAX_START_JITTER_MS = 1000;
/** The stop-time sample is skipped when the last one is younger than this. */
const MIN_SAMPLE_GAP_MS = 500;

interface VirtualUser {
  stopping: boolean;
  /** Aborted to cut the user's think-time pause short. */
  wake: AbortController;
}

interface Generator {
  startPhase(index: number, startEpochMs: number): void;
  stop(m: { hard: boolean; graceMs: number; completeSchedule: boolean }): Promise<void>;
}

if (parentPort !== null) listen(parentPort);

function listen(port: MessagePort): void {
  const post = (m: FromWorker, transfer: ArrayBuffer[] = []): void => port.postMessage(m, transfer);
  let gen: Generator | undefined;
  port.on('message', (m: ToWorker) => {
    switch (m.type) {
      case 'init':
        gen ??= createGenerator(m, post);
        break;
      case 'phase':
        gen?.startPhase(m.index, m.startEpochMs);
        break;
      case 'stop':
        if (gen === undefined) post({ type: 'done' });
        else void gen.stop(m);
        break;
    }
  });
  post({ type: 'ready' });
}

function createGenerator(init: InitMessage, post: (m: FromWorker, transfer?: ArrayBuffer[]) => void): Generator {
  const { urls, options: o, plan, index, count } = init;
  const clockStartMs = init.epochMs - performance.timeOrigin;
  const picker = createPicker(plan.pick, urls.length, o.seed, init.sharedOrder, index);
  const runController = new AbortController();
  const probe = createProbe({ urls, options: o, clockStartMs }, runController.signal);
  const maxInFlight = Math.max(1, Math.ceil(o.maxInFlight / count));
  const share = 1 / count;
  const thinkMin = Math.max(0, plan.thinkMinMs);
  const thinkMax = Math.max(thinkMin, plan.thinkMaxMs);
  const ignoreSoftStop = init.testHooks?.ignoreSoftStop === true;

  let store = new ResultStore();
  const chainsSent = new Set<number>();
  const examplesSent = new Set<string>();
  let newChains: [number, string][] = [];
  let newExamples: [string, string][] = [];
  let dropped = 0;
  let internalErrors = 0;
  let internalError: string | undefined;

  /** Request in flight -> its start on the run clock. */
  const inFlight = new Map<Promise<void>, number>();
  const users: VirtualUser[] = [];
  let phase: Phase | undefined;
  let phaseIndex = -1;
  let phaseStart = 0;
  let issued = 0;
  let stopping = false;
  let lastSampleAt = -Infinity;
  let graceTimer: NodeJS.Timeout | undefined;
  let graceDeadline = Infinity;
  let endGrace: () => void = () => {};

  const lag = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  lag.enable();
  let elu = performance.eventLoopUtilization();

  const adjustTimer = setInterval(adjustUsers, ADJUST_MS);
  const arrivalTimer = plan.phases.some((p) => p.kind === 'rate') ? setInterval(arrive, ARRIVAL_MS) : undefined;
  const batchTimer = setInterval(flush, BATCH_MS);
  const sampleTimer = setInterval(sample, SAMPLE_MS);

  /** Milliseconds into the current phase on this thread's monotonic clock; never negative or NaN. */
  function phaseElapsed(): number {
    const t = performance.now() - phaseStart;
    return Number.isFinite(t) && t > 0 ? t : 0;
  }

  function liveUsers(): number {
    let live = 0;
    for (const u of users) if (!u.stopping) live++;
    return live;
  }

  function execute(urlIndex: number): Promise<void> {
    const startedAt = performance.now() - clockStartMs;
    const p: Promise<void> = probe
      .send(urlIndex, Math.max(0, phaseIndex))
      .then(record, (err: unknown) => {
        // The probe classifies every request failure itself; a rejection is a bug. Count it, never hide it.
        internalErrors++;
        internalError ??= err instanceof Error ? err.message || err.name : String(err);
      })
      .finally(() => {
        inFlight.delete(p);
        if (inFlight.size === 0 && picker.exhausted) flush(); // let the coordinator see the end of a sweep at once
      });
    inFlight.set(p, startedAt);
    return p;
  }

  function record(outcome: ProbeOutcome): void {
    const r = outcome.record;
    if (r.kind === ErrorKind.Cancelled) return;
    store.push(r);
    if (outcome.chain !== undefined && !chainsSent.has(r.urlIndex)) {
      chainsSent.add(r.urlIndex);
      newChains.push([r.urlIndex, outcome.chain]);
    }
    if (outcome.errorMessage !== undefined) {
      const key = errorExampleKey(r.urlIndex, r.kind);
      if (!examplesSent.has(key)) {
        examplesSent.add(key);
        newExamples.push([key, outcome.errorMessage]);
      }
    }
  }

  // ---- closed model ---------------------------------------------------------------------------------

  function adjustUsers(): void {
    if (stopping || phase === undefined) return;
    const target = phase.kind === 'users' ? splitUsers(levelAt(phase, phaseElapsed()), count)[index]! : 0;
    let live = liveUsers();
    while (live < target && !picker.exhausted) {
      spawnUser();
      live++;
    }
    // Retire the newest users first; a retired user finishes its request in flight.
    for (let i = users.length - 1; i >= 0 && live > target; i--) {
      const u = users[i]!;
      if (u.stopping) continue;
      retire(u);
      live--;
    }
  }

  function spawnUser(): void {
    const u: VirtualUser = { stopping: false, wake: new AbortController() };
    users.push(u);
    void userLoop(u).finally(() => {
      const at = users.indexOf(u);
      if (at >= 0) users.splice(at, 1);
    });
  }

  function retire(u: VirtualUser): void {
    u.stopping = true;
    u.wake.abort();
  }

  async function userLoop(u: VirtualUser): Promise<void> {
    // De-synchronise users that start in the same tick so they do not move in lock-step.
    const jitter = Math.min(thinkMax, MAX_START_JITTER_MS);
    if (jitter > 0 && !(await pause(Math.random() * jitter, u))) return;
    while (!u.stopping) {
      const urlIndex = picker.next();
      if (urlIndex === undefined) return;
      await execute(urlIndex);
      const think = thinkMin + Math.random() * (thinkMax - thinkMin);
      if (think > 0 && !(await pause(think, u))) return;
    }
  }

  /** Think time; false when the user was retired meanwhile. */
  async function pause(ms: number, u: VirtualUser): Promise<boolean> {
    try {
      await sleep(ms, undefined, { signal: u.wake.signal });
    } catch {
      return false;
    }
    return !u.stopping;
  }

  // ---- open model -----------------------------------------------------------------------------------

  function arrive(): void {
    if (stopping || phase === undefined || phase.kind !== 'rate') return;
    // Worker i issues floor(cum/count + (count-1-i)/count): the workers take turns and their sum is exactly floor(cum).
    const expected = Math.floor(cumulativeArrivals(phase, phaseElapsed()) * share + (count - 1 - index) * share);
    while (issued < expected) {
      issued++;
      if (inFlight.size >= maxInFlight) {
        // The generator cannot keep up (or the server stalls): count it, do not pile on.
        dropped++;
        continue;
      }
      const urlIndex = picker.next();
      if (urlIndex === undefined) {
        issued = expected;
        return;
      }
      void execute(urlIndex);
    }
  }

  // ---- reporting ------------------------------------------------------------------------------------

  function status(): WorkerStatus {
    let oldest = Infinity;
    for (const at of inFlight.values()) if (at < oldest) oldest = at;
    return {
      phase: phaseIndex,
      users: liveUsers(),
      inFlight: inFlight.size,
      idle: picker.exhausted && inFlight.size === 0,
      atMs: performance.now() - clockStartMs,
      oldestInFlightMs: oldest === Infinity ? -1 : oldest,
    };
  }

  function flush(): void {
    const columns = store.takeColumns(0);
    if (columns.length > 0) store = new ResultStore();
    const transfer = [
      columns.urlIndex, columns.phaseIndex, columns.startMs, columns.latencyMs, columns.ttfbMs,
      columns.bytes, columns.status, columns.hops, columns.kind,
    ].map((a) => a.buffer as ArrayBuffer);
    post({ type: 'batch', columns, status: status() }, transfer);
    if (newChains.length > 0 || newExamples.length > 0 || dropped > 0 || internalErrors > 0) {
      const meta: FromWorker = { type: 'meta', chains: newChains, examples: newExamples, dropped, internalErrors };
      if (internalError !== undefined) meta.internalError = internalError;
      post(meta);
      newChains = [];
      newExamples = [];
      dropped = 0;
      internalErrors = 0;
      internalError = undefined;
    }
  }

  function sample(): void {
    lastSampleAt = performance.now();
    const now = performance.eventLoopUtilization();
    const busy = performance.eventLoopUtilization(now, elu).utilization;
    elu = now;
    const meanMs = lag.mean / 1e6 - LAG_RESOLUTION_MS;
    lag.reset();
    const rateNow = phase?.kind === 'rate' ? levelAt(phase, phaseElapsed()) * share : undefined;
    post({
      type: 'sample',
      sample: {
        offsetMs: Math.max(0, Math.round(performance.now() - clockStartMs)),
        users: stopping ? 0 : (rateNow ?? liveUsers()),
        inFlight: inFlight.size,
        cpuPct: Number.isFinite(busy) ? Math.min(100, Math.max(0, busy * 100)) : 0,
        eventLoopLagMs: Number.isFinite(meanMs) && meanMs > 0 ? meanMs : 0,
        worker: index,
      },
    });
  }

  // ---- control --------------------------------------------------------------------------------------

  function startPhase(i: number, startEpochMs: number): void {
    if (stopping) return;
    const next = plan.phases[i];
    if (next === undefined) return;
    arrive(); // arrivals of the previous phase that are still due
    phase = next;
    phaseIndex = i;
    issued = 0;
    const start = startEpochMs - performance.timeOrigin;
    phaseStart = Number.isFinite(start) ? Math.min(start, performance.now()) : performance.now();
    adjustUsers();
    arrive();
  }

  async function stop(m: { hard: boolean; graceMs: number; completeSchedule: boolean }): Promise<void> {
    if (!m.hard && ignoreSoftStop) return;
    if (m.hard) runController.abort();
    const deadline = performance.now() + Math.max(0, m.graceMs);
    if (stopping) {
      // A later stop may only shorten the wait (e.g. the user pressed Ctrl+C during the end of the run).
      if (deadline < graceDeadline) {
        graceDeadline = deadline;
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => endGrace(), Math.max(0, m.graceMs));
      }
      return;
    }
    if (m.completeSchedule) arrive();
    stopping = true;
    clearInterval(adjustTimer);
    if (arrivalTimer !== undefined) clearInterval(arrivalTimer);
    for (const u of users) retire(u);

    // No new work from here on; let what is in flight finish (bounded), then cut the rest and close the pool.
    graceDeadline = deadline;
    const grace = new Promise<void>((resolve) => {
      endGrace = resolve;
      graceTimer = setTimeout(resolve, Math.max(0, m.graceMs));
    });
    await Promise.race([Promise.allSettled([...inFlight.keys()]), grace]);
    clearTimeout(graceTimer);
    runController.abort();
    await probe.close();

    clearInterval(batchTimer);
    clearInterval(sampleTimer);
    if (performance.now() - lastSampleAt >= MIN_SAMPLE_GAP_MS) sample();
    flush();
    lag.disable();
    post({ type: 'done' });
  }
  return { startPhase, stop };
}

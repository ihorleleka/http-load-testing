/**
 * Messages between the coordinator (`runner.ts`) and a load-generator worker thread (`worker.ts`). Types only.
 *
 * Life of a worker: it posts `ready` once its modules are loaded; the coordinator then sends `init` (which starts the
 * run clock), a `phase` message at the start of every phase and finally `stop`. The worker answers with a `batch`
 * every 250 ms (new results plus its current status), a `sample` every second, `meta` whenever it saw a new redirect
 * chain or error message (and at the end), and `done` after its last batch.
 */

import type { TestOptions, TestPlan } from '../core/types.ts';
import type { ResultColumns } from './result-store.ts';
import type { Sample } from './run-data.ts';

export interface InitMessage {
  type: 'init';
  urls: string[];
  options: TestOptions;
  plan: TestPlan;
  /** This worker's index, 0-based. */
  index: number;
  /** Number of workers in the run. */
  count: number;
  /** Shared sequential order (`createSharedOrder`), present when the plan picks URLs sequentially. */
  sharedOrder?: SharedArrayBuffer;
  /** Run clock origin as an epoch time (`performance.timeOrigin + performance.now()` of the coordinator). */
  epochMs: number;
  /** Test seams only. `ignoreSoftStop`: the worker ignores `stop{hard:false}` (exercises the hard-stop path). */
  testHooks?: { ignoreSoftStop?: boolean };
}

export interface PhaseMessage {
  type: 'phase';
  /** Index into `plan.phases`. */
  index: number;
  /** When the phase started, as an epoch time on the same scale as `InitMessage.epochMs`. */
  startEpochMs: number;
}

/**
 * `hard: false` stops creating work and lets in-flight requests finish for at most `graceMs` (a later stop may shorten
 * that); `hard: true` also aborts them. `completeSchedule`: first issue the open-model arrivals still due in the
 * current phase (natural end of the run).
 */
export interface StopMessage {
  type: 'stop';
  hard: boolean;
  graceMs: number;
  completeSchedule: boolean;
}

export type ToWorker = InitMessage | PhaseMessage | StopMessage;

/** What a worker is doing right now; sent with every batch. */
export interface WorkerStatus {
  /** Phase index the worker is running, -1 before the first phase. */
  phase: number;
  /** Live virtual users (closed model; users being retired are not counted). */
  users: number;
  /** Requests in flight. */
  inFlight: number;
  /** The sequential picker has handed out every URL and nothing is in flight. */
  idle: boolean;
  /** Run-clock time the status was taken. */
  atMs: number;
  /** Run-clock start of the oldest request in flight, -1 when none is. */
  oldestInFlightMs: number;
}

export type FromWorker =
  | { type: 'ready' }
  | { type: 'batch'; columns: ResultColumns; status: WorkerStatus }
  | { type: 'sample'; sample: Sample }
  /**
   * New redirect chains (`[urlIndex, chain]`), new error examples (`[errorExampleKey, message]`), arrivals dropped and
   * requests lost to an internal error of the generator (not recorded) since the last `meta`.
   */
  | { type: 'meta'; chains: [number, string][]; examples: [string, string][]; dropped: number; internalErrors: number; internalError?: string }
  | { type: 'done' };

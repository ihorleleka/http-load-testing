/**
 * Everything the engine observed during a run; the input of the analyzer. Port of the .NET tool's Models.cs
 * (RunData / PhaseRun / Sample). The runner fills it, `analyze()` turns it into a `RunSummary`.
 */

import type { Phase, TestOptions, TestPlan } from '../core/types.ts';
import type { ErrorKindCode, ResultStore } from './result-store.ts';
import type { SourceInfo } from './targets.ts';

/** About once per second per worker: a view of the load generator itself. */
export interface Sample {
  /** Milliseconds since the run clock started. */
  offsetMs: number;
  /** Simulated users (closed model) or the current target request rate (open model). */
  users: number;
  inFlight: number;
  /**
   * How busy the worker thread was since its last sample, 0-100: its event-loop utilisation
   * (`performance.eventLoopUtilization()`), a per-thread stand-in for CPU use (`process.cpuUsage()` covers the whole process).
   */
  cpuPct: number;
  /** How late the worker's timers fire; high values mean the generator itself is struggling. */
  eventLoopLagMs: number;
  /** Index of the worker that took the sample. */
  worker: number;
}

/** What actually happened to one planned phase. */
export interface PhaseRun {
  /** Position in `plan.phases`; matches `RequestRecord.phaseIndex`. */
  index: number;
  phase: Phase;
  startMs: number;
  /** 0 until the phase has ended. */
  endMs: number;
  peakUsers: number;
  /** Never started (an earlier stop-on-breach ended the run first). */
  skipped: boolean;
  /** A stress step that broke the targets. */
  breached: boolean;
}

export interface RunData {
  options: TestOptions;
  plan: TestPlan;
  urls: string[];
  mode: 'urls' | 'sitemap';
  /** URLs found in the sources before de-duplication and filtering (`TargetResult.totalInSources`). */
  sourceCount: number;
  /** Duplicate URLs dropped while loading the sources. */
  duplicates: number;
  /** The sitemap URLs given (empty in URL-list mode). */
  roots: string[];
  sources: SourceInfo[];
  commandLine: string;
  results: ResultStore;
  samples: Sample[];
  phaseRuns: PhaseRun[];
  /** First URL index -> its redirect chain text. */
  redirectChains: Map<number, string>;
  /** Key `${urlIndex}:${kindCode}` -> first error message seen for that URL and error kind. */
  errorExamples: Map<string, string>;
  startedAt: Date;
  endedAt: Date;
  /** Open-model arrivals that were not sent because `maxInFlight` was reached. */
  droppedArrivals: number;
  /** The protective stop ended the run. */
  aborted: boolean;
  abortReason?: string;
  /** The user ended the run (Ctrl+C). */
  interrupted: boolean;
  /** Number of worker threads that produced the results. */
  workers: number;
  totalMs: number;
}

/** Key of `RunData.errorExamples`. */
export function errorExampleKey(urlIndex: number, kind: ErrorKindCode): string {
  return `${urlIndex}:${kind}`;
}

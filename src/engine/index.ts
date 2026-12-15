/** Public entry of the engine (Node only): prepare, run and analyse a load test. Port of TestEngine.cs. */
import type { TestOptions } from '../core/types.ts';
import { analyze } from './analyze.ts';
import type { RunSummary } from './analyze.ts';
import { prepare } from './prepare.ts';
import { runLoad } from './runner.ts';
import type { RunHooks } from './runner.ts';

export * from './analyze.ts';
export { prepare } from './prepare.ts';
export { runLoad } from './runner.ts';
export type { LiveSnapshot, RunHooks } from './runner.ts';
export type { PhaseRun, RunData, Sample } from './run-data.ts';
export { errorExampleKey } from './run-data.ts';
export { ErrorKind, errorKindName, ResultStore } from './result-store.ts';
export type { ErrorKindCode, RequestRecord, ResultColumns } from './result-store.ts';
export type { GroupStats, LatencyStats } from './stats.ts';
export type { SourceInfo } from './targets.ts';

/** Prepare, run and analyse in one call. Rejects only when preparing fails (bad options, no URLs, abort while loading sitemaps). */
export async function runTest(o: TestOptions, hooks: Partial<RunHooks> = {}, signal: AbortSignal = new AbortController().signal): Promise<RunSummary> {
  const log = hooks.log ?? (() => {});
  const run = await prepare(o, '(api)', log, signal);
  await runLoad(run, { ...hooks, log }, signal);
  return analyze(run);
}

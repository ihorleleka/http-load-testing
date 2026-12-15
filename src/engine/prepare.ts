/** Builds the plan and loads the targets; nothing is requested from the site under test yet. Port of TestEngine.PrepareAsync. */
import { buildPlan } from '../core/plan.ts';
import type { TestOptions } from '../core/types.ts';
import { ResultStore } from './result-store.ts';
import type { RunData } from './run-data.ts';
import { loadTargets } from './targets.ts';

/**
 * @throws UsageError for a bad plan or when no URL is left; rejects with the abort reason when `signal` fires while
 * sitemaps are loading.
 */
export async function prepare(
  o: TestOptions,
  commandLine: string,
  log: ((m: string) => void) | undefined,
  signal: AbortSignal,
): Promise<RunData> {
  const plan = buildPlan(o);
  const targets = await loadTargets(o, plan.defaultMaxUrls, log, signal);
  const now = new Date();
  return {
    options: o,
    plan,
    urls: targets.urls,
    mode: targets.mode,
    sourceCount: targets.totalInSources,
    duplicates: targets.duplicates,
    roots: targets.roots,
    sources: targets.sources,
    commandLine,
    results: new ResultStore(),
    samples: [],
    phaseRuns: [],
    redirectChains: new Map(),
    errorExamples: new Map(),
    startedAt: now,
    endedAt: now,
    droppedArrivals: 0,
    aborted: false,
    interrupted: false,
    workers: 0,
    totalMs: 0,
  };
}

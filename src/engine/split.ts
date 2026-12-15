/** Dividing a phase's target level over worker threads, and choosing how many workers to use. Pure. */

const MAX_WORKERS = 64;

function assertWorkers(workers: number): void {
  if (!Number.isInteger(workers) || workers < 1) {
    throw new RangeError(`workers must be an integer >= 1, got ${workers}`);
  }
}

/**
 * Splits `round(level)` virtual users over `workers`: floor(n / workers) each, the remainder going
 * to the first workers (50 over 4 => [13, 13, 12, 12]). Negative, NaN or infinite levels count as 0.
 * Raising the level by 1 raises exactly one worker's share by exactly 1 and never lowers another,
 * so a ramp never tears users down and recreates them.
 */
export function splitUsers(level: number, workers: number): number[] {
  assertWorkers(workers);
  const total = Number.isFinite(level) && level > 0 ? Math.round(level) : 0;
  const base = Math.floor(total / workers);
  const remainder = total - base * workers;
  const shares: number[] = [];
  for (let i = 0; i < workers; i++) shares.push(i < remainder ? base + 1 : base);
  return shares;
}

/** Splits a requests/second rate into `workers` equal fractional shares. Negative, NaN or infinite rates count as 0. */
export function splitRate(rate: number, workers: number): number[] {
  assertWorkers(workers);
  const total = Number.isFinite(rate) && rate > 0 ? rate : 0;
  return new Array<number>(workers).fill(total / workers);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Picks the worker-thread count. A number is floored and clamped to 1..64 (NaN => 1). `'auto'` uses one
 * worker below a peak of 100 and otherwise min(cpus - 1, ceil(peak / 100)) clamped to 1..64;
 * `cpus` below 1 or NaN counts as 1.
 */
export function chooseWorkers(requested: 'auto' | number, peak: number, cpus: number): number {
  if (requested !== 'auto') {
    return Number.isNaN(requested) ? 1 : clamp(Math.floor(requested), 1, MAX_WORKERS);
  }
  if (Number.isNaN(peak) || peak < 100) return 1;
  const cores = Number.isNaN(cpus) || cpus < 1 ? 1 : Math.floor(cpus);
  return clamp(Math.min(cores - 1, Math.ceil(peak / 100)), 1, MAX_WORKERS);
}

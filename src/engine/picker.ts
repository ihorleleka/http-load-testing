import type { PickMode } from '../core/types.ts';
import { mulberry32, seededShuffle } from './prng.ts';

// Seeds are truncated to 32 bits (mulberry32 works on uint32), so seeds that differ only above
// bit 31 behave identically.

/** Chooses which target URL index a worker requests next. */
export interface UrlPicker {
  /** The next index, or `undefined` when a one-pass picker has handed out every URL. */
  next(): number | undefined;
  /** True once a one-pass picker has handed out every URL; always false for endless pickers. */
  readonly exhausted: boolean;
}

function checkCount(count: number): void {
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`count must be an integer >= 1, got ${count}`);
}

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i);

function hotSize(count: number): number {
  return Math.max(1, Math.floor(count / 5));
}

/** Shuffled order whose first {@link hotSize} entries are the hot set; a function of `(count, seed)` only. */
function hotOrder(count: number, seed: number): number[] {
  return seededShuffle(range(count), seed);
}

/** The hotspot "hot set" for a run: the first `max(1, floor(count/5))` entries of a seeded shuffle. */
export function hotSetOf(count: number, seed: number): number[] {
  checkCount(count);
  return hotOrder(count, seed).slice(0, hotSize(count));
}

/** Independent per-worker draw stream; the same `(seed, workerIndex)` always reproduces the same sequence. */
function workerStream(seed: number, workerIndex: number): () => number {
  return mulberry32((seed ^ 0x9e3779b9) + Math.imul(workerIndex + 1, 0x85ebca6b));
}

/**
 * Shared sequential order: an Int32Array `[cursor, ...order]` where `order` is a seeded shuffle
 * of `0..count-1`. Pass the buffer to every worker thread; pickers over it issue each index once.
 */
export function createSharedOrder(count: number, seed: number): SharedArrayBuffer {
  checkCount(count);
  const sab = new SharedArrayBuffer((count + 1) * Int32Array.BYTES_PER_ELEMENT);
  const view = new Int32Array(sab);
  view.set(seededShuffle(range(count), seed), 1);
  return sab;
}

function sequentialPicker(count: number, shared: SharedArrayBuffer): UrlPicker {
  const view = new Int32Array(shared);
  if (view.length !== count + 1) {
    throw new RangeError(`shared order holds ${view.length - 1} entries, expected ${count}`);
  }
  return {
    get exhausted() {
      return Atomics.load(view, 0) >= count;
    },
    next() {
      // Check first so the cursor never grows past `count` once everything is handed out.
      if (Atomics.load(view, 0) >= count) return undefined;
      const slot = Atomics.add(view, 0, 1);
      return slot < count ? view[slot + 1] : undefined;
    },
  };
}

function randomPicker(count: number, seed: number, workerIndex: number): UrlPicker {
  const rnd = workerStream(seed, workerIndex);
  return { exhausted: false, next: () => Math.floor(rnd() * count) };
}

function hotspotPicker(count: number, seed: number, workerIndex: number): UrlPicker {
  const order = hotOrder(count, seed); // global: identical in every worker
  const hot = hotSize(count);
  const rnd = workerStream(seed, workerIndex);
  return {
    exhausted: false,
    next() {
      const fromHot = hot >= count || rnd() < 0.8;
      const index = fromHot ? Math.floor(rnd() * hot) : hot + Math.floor(rnd() * (count - hot));
      return order[index];
    },
  };
}

/**
 * Create a picker. Callers pass the GLOBAL run `seed` (the same in every worker) and their own
 * `workerIndex`:
 * - `hotspot`: the hot set depends on `seed` only, so every worker hammers the same URLs;
 * - `random` / `hotspot`: the draw stream depends on `(seed, workerIndex)`, so workers draw
 *   different sequences and a worker's sequence is reproducible;
 * - `sequential`: needs the buffer from {@link createSharedOrder} (whose seed fixes the order);
 *   `workerIndex` is irrelevant.
 */
export function createPicker(
  mode: PickMode,
  count: number,
  seed: number,
  shared?: SharedArrayBuffer,
  workerIndex = 0,
): UrlPicker {
  checkCount(count);
  switch (mode) {
    case 'sequential':
      if (!shared) throw new Error('sequential picker needs a shared order');
      return sequentialPicker(count, shared);
    case 'hotspot':
      return hotspotPicker(count, seed, workerIndex);
    case 'random':
      return randomPicker(count, seed, workerIndex);
  }
}

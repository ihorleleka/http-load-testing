/**
 * Column-oriented store for millions of request results (typed arrays, amortised doubling growth) and the
 * error kinds they carry. Port of `RequestResult` / `ErrorKind` from the .NET tool's Models.cs.
 */

export const ErrorKind = {
  None: 0,
  Timeout: 1,
  Connection: 2,
  Http4xx: 3,
  Http5xx: 4,
  RedirectLoop: 5,
  TooManyRedirects: 6,
  BadContent: 7,
  Cancelled: 8,
} as const;

export type ErrorKindCode = (typeof ErrorKind)[keyof typeof ErrorKind];

const KIND_NAMES: Record<number, string> = Object.fromEntries(Object.entries(ErrorKind).map(([name, code]) => [code, name]));

/** `'Http5xx'`, `'Timeout'`, ... for reports; `'Unknown'` for a code outside {@link ErrorKind}. */
export function errorKindName(code: ErrorKindCode): string {
  return KIND_NAMES[code] ?? 'Unknown';
}

/** One completed request (a whole redirect chain counts as one request). */
export interface RequestRecord {
  urlIndex: number;
  phaseIndex: number;
  /** Milliseconds since the run clock started. */
  startMs: number;
  latencyMs: number;
  ttfbMs: number;
  bytes: number;
  /** Final HTTP status, 0 when none was received. */
  status: number;
  hops: number;
  kind: ErrorKindCode;
}

/** Rows as parallel typed arrays; only the first `length` entries are meaningful. */
export interface ResultColumns {
  urlIndex: Int32Array;
  phaseIndex: Uint16Array;
  startMs: Int32Array;
  latencyMs: Float32Array;
  ttfbMs: Float32Array;
  bytes: Int32Array;
  status: Int16Array;
  hops: Uint8Array;
  kind: Uint8Array;
  length: number;
}

const INITIAL_CAPACITY = 1024;
const COLUMN_NAMES = ['urlIndex', 'phaseIndex', 'startMs', 'latencyMs', 'ttfbMs', 'bytes', 'status', 'hops', 'kind'] as const;

export class ResultStore {
  private urlIndex = new Int32Array(INITIAL_CAPACITY);
  private phaseIndex = new Uint16Array(INITIAL_CAPACITY);
  private startMs = new Int32Array(INITIAL_CAPACITY);
  private latencyMs = new Float32Array(INITIAL_CAPACITY);
  private ttfbMs = new Float32Array(INITIAL_CAPACITY);
  private bytes = new Int32Array(INITIAL_CAPACITY);
  private status = new Int16Array(INITIAL_CAPACITY);
  private hops = new Uint8Array(INITIAL_CAPACITY);
  private kind = new Uint8Array(INITIAL_CAPACITY);
  private count = 0;

  get length(): number {
    return this.count;
  }

  push(r: RequestRecord): void {
    this.reserve(this.count + 1);
    const i = this.count++;
    this.urlIndex[i] = r.urlIndex;
    this.phaseIndex[i] = r.phaseIndex;
    this.startMs[i] = r.startMs;
    this.latencyMs[i] = r.latencyMs;
    this.ttfbMs[i] = r.ttfbMs;
    this.bytes[i] = r.bytes;
    this.status[i] = r.status;
    this.hops[i] = r.hops;
    this.kind[i] = r.kind;
  }

  at(i: number): RequestRecord {
    if (!Number.isInteger(i) || i < 0 || i >= this.count) {
      throw new RangeError(`Index ${i} is outside the result store (length ${this.count})`);
    }
    return {
      urlIndex: this.urlIndex[i]!,
      phaseIndex: this.phaseIndex[i]!,
      startMs: this.startMs[i]!,
      latencyMs: this.latencyMs[i]!,
      ttfbMs: this.ttfbMs[i]!,
      bytes: this.bytes[i]!,
      status: this.status[i]!,
      hops: this.hops[i]!,
      kind: this.kind[i]! as ErrorKindCode,
    };
  }

  /** Appends the first `c.length` rows of `c` (e.g. columns produced by {@link takeColumns} in another thread). */
  appendColumns(c: ResultColumns): void {
    if (!Number.isInteger(c.length) || c.length < 0) throw new RangeError(`Invalid column length ${c.length}`);
    for (const name of COLUMN_NAMES) {
      if (c[name].length < c.length) throw new RangeError(`Column ${name} holds ${c[name].length} rows, expected ${c.length}`);
    }
    if (c.length === 0) return;
    this.reserve(this.count + c.length);
    const at = this.count;
    this.urlIndex.set(c.urlIndex.subarray(0, c.length), at);
    this.phaseIndex.set(c.phaseIndex.subarray(0, c.length), at);
    this.startMs.set(c.startMs.subarray(0, c.length), at);
    this.latencyMs.set(c.latencyMs.subarray(0, c.length), at);
    this.ttfbMs.set(c.ttfbMs.subarray(0, c.length), at);
    this.bytes.set(c.bytes.subarray(0, c.length), at);
    this.status.set(c.status.subarray(0, c.length), at);
    this.hops.set(c.hops.subarray(0, c.length), at);
    this.kind.set(c.kind.subarray(0, c.length), at);
    this.count += c.length;
  }

  /**
   * Copies rows `[from, length)` into fresh, exactly-sized typed arrays (each with its own `ArrayBuffer`, so they
   * can be transferred to another thread). The store itself is left untouched.
   */
  takeColumns(from: number): ResultColumns {
    const start = Math.min(Math.max(Math.trunc(from) || 0, 0), this.count);
    return {
      urlIndex: this.urlIndex.slice(start, this.count),
      phaseIndex: this.phaseIndex.slice(start, this.count),
      startMs: this.startMs.slice(start, this.count),
      latencyMs: this.latencyMs.slice(start, this.count),
      ttfbMs: this.ttfbMs.slice(start, this.count),
      bytes: this.bytes.slice(start, this.count),
      status: this.status.slice(start, this.count),
      hops: this.hops.slice(start, this.count),
      kind: this.kind.slice(start, this.count),
      length: this.count - start,
    };
  }

  filter(fn: (r: RequestRecord) => boolean): RequestRecord[] {
    const out: RequestRecord[] = [];
    for (let i = 0; i < this.count; i++) {
      const r = this.at(i);
      if (fn(r)) out.push(r);
    }
    return out;
  }

  *[Symbol.iterator](): Iterator<RequestRecord> {
    for (let i = 0; i < this.count; i++) yield this.at(i);
  }

  /** Grows every column (doubling) until it can hold `needed` rows. */
  private reserve(needed: number): void {
    const capacity = this.urlIndex.length;
    if (needed <= capacity) return;
    let next = capacity;
    while (next < needed) next *= 2;
    this.urlIndex = grow(this.urlIndex, next, Int32Array);
    this.phaseIndex = grow(this.phaseIndex, next, Uint16Array);
    this.startMs = grow(this.startMs, next, Int32Array);
    this.latencyMs = grow(this.latencyMs, next, Float32Array);
    this.ttfbMs = grow(this.ttfbMs, next, Float32Array);
    this.bytes = grow(this.bytes, next, Int32Array);
    this.status = grow(this.status, next, Int16Array);
    this.hops = grow(this.hops, next, Uint8Array);
    this.kind = grow(this.kind, next, Uint8Array);
  }
}

function grow<T extends Int32Array | Uint16Array | Float32Array | Int16Array | Uint8Array>(
  old: T,
  capacity: number,
  ctor: new (length: number) => T,
): T {
  const bigger = new ctor(capacity);
  bigger.set(old);
  return bigger;
}

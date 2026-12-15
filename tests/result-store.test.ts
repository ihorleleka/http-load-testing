import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorKind, errorKindName, ResultStore } from '../src/engine/result-store.ts';
import type { RequestRecord } from '../src/engine/result-store.ts';

function record(i: number): RequestRecord {
  return {
    urlIndex: i % 5000,
    phaseIndex: i % 7,
    startMs: i * 3,
    latencyMs: (i % 1000) + 0.25,
    ttfbMs: (i % 500) + 0.5,
    bytes: 1000 + (i % 100_000),
    status: i % 11 === 0 ? 500 : 200,
    hops: i % 4,
    kind: (i % 9) as RequestRecord['kind'],
  };
}

function assertSame(actual: RequestRecord, expected: RequestRecord): void {
  assert.equal(actual.urlIndex, expected.urlIndex);
  assert.equal(actual.phaseIndex, expected.phaseIndex);
  assert.equal(actual.startMs, expected.startMs);
  assert.ok(Math.abs(actual.latencyMs - expected.latencyMs) < 0.01);
  assert.ok(Math.abs(actual.ttfbMs - expected.ttfbMs) < 0.01);
  assert.equal(actual.bytes, expected.bytes);
  assert.equal(actual.status, expected.status);
  assert.equal(actual.hops, expected.hops);
  assert.equal(actual.kind, expected.kind);
}

test('push 100 000 records and read them back with at()', () => {
  const store = new ResultStore();
  const n = 100_000;
  for (let i = 0; i < n; i++) store.push(record(i));
  assert.equal(store.length, n);
  for (const i of [0, 1, 2, 1023, 1024, 4097, 65_535, 65_536, 99_999]) assertSame(store.at(i), record(i));
});

test('at() throws RangeError outside [0, length)', () => {
  const store = new ResultStore();
  store.push(record(0));
  assert.throws(() => store.at(1), RangeError);
  assert.throws(() => store.at(-1), RangeError);
  assert.throws(() => store.at(0.5), RangeError);
  assert.throws(() => new ResultStore().at(0), RangeError);
});

test('takeColumns + appendColumns into a second store is lossless', () => {
  const a = new ResultStore();
  for (let i = 0; i < 20_000; i++) a.push(record(i));

  const b = new ResultStore();
  b.push(record(999_999));
  const cols = a.takeColumns(0);
  assert.equal(cols.length, 20_000);
  b.appendColumns(cols);
  assert.equal(b.length, 20_001);
  assertSame(b.at(0), record(999_999));
  for (let i = 0; i < 20_000; i++) assertSame(b.at(i + 1), a.at(i));
});

test('takeColumns(from) copies only rows [from, length) into exactly-sized, independent buffers', () => {
  const store = new ResultStore();
  for (let i = 0; i < 100; i++) store.push(record(i));
  const cols = store.takeColumns(60);
  assert.equal(cols.length, 40);
  for (const column of [cols.urlIndex, cols.phaseIndex, cols.startMs, cols.latencyMs, cols.ttfbMs, cols.bytes, cols.status, cols.hops, cols.kind]) {
    assert.equal(column.length, 40);
    assert.equal(column.byteOffset, 0);
    assert.equal(column.buffer.byteLength, column.byteLength);
  }
  assert.equal(cols.urlIndex[0], record(60).urlIndex);

  // mutating the copy must not touch the store, and the store keeps its rows
  cols.urlIndex[0] = -1;
  assert.equal(store.length, 100);
  assertSame(store.at(60), record(60));

  assert.equal(store.takeColumns(100).length, 0);
  assert.equal(store.takeColumns(1_000).length, 0);
  assert.equal(store.takeColumns(-5).length, 100);
});

test('taken columns survive a structured-clone transfer of their buffers', () => {
  const src = new ResultStore();
  for (let i = 0; i < 10; i++) src.push(record(i));
  const taken = src.takeColumns(5);
  const buffers = [taken.urlIndex, taken.phaseIndex, taken.startMs, taken.latencyMs, taken.ttfbMs, taken.bytes, taken.status, taken.hops, taken.kind].map(
    (c) => c.buffer as ArrayBuffer,
  );
  const moved = structuredClone(taken, { transfer: buffers });
  assert.equal(taken.urlIndex.length, 0); // detached
  const dst = new ResultStore();
  dst.appendColumns(moved);
  assert.equal(dst.length, 5);
  for (let i = 0; i < 5; i++) assertSame(dst.at(i), record(i + 5));
});

test('appendColumns rejects columns whose arrays are shorter than length', () => {
  const store = new ResultStore();
  const cols = new ResultStore();
  cols.push(record(1));
  const taken = cols.takeColumns(0);
  assert.throws(() => store.appendColumns({ ...taken, length: 2 }), RangeError);
  assert.equal(store.length, 0);
});

test('filter and iterator walk records in order', () => {
  const store = new ResultStore();
  for (let i = 0; i < 50; i++) store.push(record(i));
  const failing = store.filter((r) => r.kind !== ErrorKind.None);
  assert.equal(failing.length, 50 - Math.ceil(50 / 9));
  let i = 0;
  for (const r of store) assertSame(r, record(i++));
  assert.equal(i, 50);
  assert.deepEqual([...new ResultStore()], []);
});

test('errorKindName maps every code to its name', () => {
  assert.equal(errorKindName(ErrorKind.None), 'None');
  assert.equal(errorKindName(ErrorKind.Timeout), 'Timeout');
  assert.equal(errorKindName(ErrorKind.Http5xx), 'Http5xx');
  assert.equal(errorKindName(ErrorKind.TooManyRedirects), 'TooManyRedirects');
  assert.equal(errorKindName(ErrorKind.Cancelled), 'Cancelled');
  assert.equal(errorKindName(99 as never), 'Unknown');
});

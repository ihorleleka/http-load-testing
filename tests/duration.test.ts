import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDuration, UsageError } from '../src/core/duration.ts';

test('parseDuration accepts units, clock form and bare numbers', () => {
  const table: [string, boolean | undefined, number][] = [
    ['500ms', undefined, 500],
    ['90s', undefined, 90_000],
    ['5m', undefined, 300_000],
    ['1h', undefined, 3_600_000],
    ['00:00:10', undefined, 10_000],
    ['01:02:03', undefined, 3_723_000],
    ['45', undefined, 45_000],
    ['45', true, 45],
    ['1.5s', undefined, 1500],
    ['0.5m', undefined, 30_000],
    ['  30S ', undefined, 30_000],
    ['250MS', undefined, 250],
    ['5 m', undefined, 300_000],
    ['0', undefined, 0],
  ];
  for (const [text, defaultMs, expected] of table) {
    assert.equal(parseDuration('x', text, defaultMs), expected, `${text} (defaultMs=${defaultMs})`);
  }
});

test('parseDuration rejects garbage with a UsageError naming the option and value', () => {
  assert.throws(
    () => parseDuration('x', 'abc'),
    (err: unknown) =>
      err instanceof UsageError && err.message.includes('--x') && err.message.includes('abc'),
  );
  for (const bad of ['', '   ', 's', 'ms', '-5s', '1e3', 'Infinity', 'NaN', '0x10', '1:2', '00:61:00', '1.2.3s', '5 minutes']) {
    assert.throws(() => parseDuration('timeout', bad), UsageError, `"${bad}" should be rejected`);
  }
});

test('UsageError is an Error with a stable name', () => {
  const err = new UsageError('boom');
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'UsageError');
  assert.equal(err.message, 'boom');
});

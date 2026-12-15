import assert from 'node:assert/strict';
import { test } from 'node:test';

test('core entry point exports its public API', async () => {
  const core = await import('../src/core/index.ts');
  assert.equal(typeof core.parseDuration, 'function');
  assert.equal(typeof core.UsageError, 'function');
  assert.ok(new core.UsageError('x') instanceof Error);
  for (const name of ['ms', 'seconds', 'pct', 'num', 'num1', 'num2', 'bytes', 'duration', 'clock', 'cell', 'trunc'] as const) {
    assert.equal(typeof core[name], 'function', name);
  }
  assert.equal(typeof core.VERSION, 'string');
  assert.ok(core.DEFAULT_ERROR_MARKERS.length > 0);
});

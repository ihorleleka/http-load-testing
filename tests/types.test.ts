import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_ERROR_MARKERS, VERSION } from '../src/core/types.ts';

test('VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    version: string;
  };
  assert.equal(VERSION, pkg.version);
});

test('DEFAULT_ERROR_MARKERS lists the documented server-error markers', () => {
  assert.deepEqual([...DEFAULT_ERROR_MARKERS], [
    'Server Error in',
    'Unhandled Exception',
    'An unhandled exception',
    'NullReferenceException',
    'StackOverflowException',
    'System.InvalidOperationException',
    'Error 500',
    'HTTP Error 500',
  ]);
});

/**
 * Tiny text-snapshot helper: `matchSnapshot('final-pass-load', text)` compares with `tests/snapshots/<name>.txt`.
 * Run `UPDATE_SNAPSHOTS=1 npm test` (PowerShell: `$env:UPDATE_SNAPSHOTS=1; npm test`) to (re)write the files.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dirname, '..', 'snapshots');

/** Shows ANSI SGR sequences as readable tags (`<32>` … `</39>`) for a coloured snapshot. */
export function tagAnsi(s: string): string {
  return s.replace(/\u001b\[(\d+)m/g, (_, code: string) => (['39', '22', '0'].includes(code) ? `</${code}>` : `<${code}>`));
}

export function matchSnapshot(name: string, actual: string): void {
  const file = join(DIR, `${name}.txt`);
  const text = actual.endsWith('\n') ? actual : `${actual}\n`;
  if (process.env['UPDATE_SNAPSHOTS'] === '1') {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, text, 'utf8');
    return;
  }
  if (!existsSync(file)) assert.fail(`Snapshot ${name} is missing (${file}). Run with UPDATE_SNAPSHOTS=1 to create it.`);
  const expected = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (expected === text) return;
  const a = text.split('\n');
  const e = expected.split('\n');
  const at = a.findIndex((line, i) => line !== e[i]);
  const first = at < 0 ? Math.min(a.length, e.length) : at;
  const around = (lines: string[]): string =>
    lines
      .slice(Math.max(0, first - 2), first + 3)
      .map((l, i) => `  ${String(Math.max(0, first - 2) + i + 1).padStart(4)} | ${l}`)
      .join('\n');
  assert.fail(
    `Snapshot ${name} differs at line ${first + 1} (expected ${e.length} lines, got ${a.length}).\n` +
      `--- expected (${file})\n${around(e)}\n+++ actual\n${around(a)}\n` +
      'Run with UPDATE_SNAPSHOTS=1 if the change is intended.',
  );
}

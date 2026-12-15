import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const coreDir = join(import.meta.dirname, '..', 'src', 'core');
const builtins = new Set(builtinModules);

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/**
 * Replaces `//` and `/* *\/` comments with whitespace. Quoted strings and template
 * literals are skipped so a `//` inside e.g. 'https://x' does not hide the rest of a line.
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
    } else if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const importForms: RegExp[] = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

/** Returns a label for every browser-unsafe construct found in `source`. */
function scanForViolations(source: string): string[] {
  const text = stripComments(source);
  const found: string[] = [];
  for (const re of importForms) {
    for (const m of text.matchAll(re)) {
      const spec = m[1]!;
      if (spec.startsWith('node:') || builtins.has(spec)) found.push(`node import '${spec}'`);
    }
  }
  if (/\bBuffer\b/.test(text)) found.push('Buffer');
  if (/\bprocess\b/.test(text)) found.push('process');
  return found;
}

test('core entry point exists', () => {
  assert.ok(existsSync(join(coreDir, 'index.ts')), 'src/core/index.ts must exist');
});

test('core files import no node: modules, Buffer or process', () => {
  const files = listFiles(coreDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 0, 'expected at least one file under src/core');
  const violations: string[] = [];
  for (const file of files) {
    for (const v of scanForViolations(readFileSync(file, 'utf8'))) violations.push(`${file}: ${v}`);
  }
  assert.deepEqual(violations, []);
});

test('purity scanner catches every violation form', () => {
  const cases: [string, string][] = [
    ["import { x } from 'node:fs';", "node import 'node:fs'"],
    ["import { x } from 'fs';", "node import 'fs'"],
    ['import { x } from "path/posix";', "node import 'path/posix'"],
    ["import 'node:test';", "node import 'node:test'"],
    ["const m = await import('node:os');", "node import 'node:os'"],
    ["const m = require('crypto');", "node import 'crypto'"],
    ['const b = Buffer.from("x");', 'Buffer'],
    ['const e = process.env.HOME;', 'process'],
    ['if (typeof process !== "undefined") {}', 'process'],
  ];
  for (const [sample, expected] of cases) {
    assert.deepEqual(scanForViolations(sample), [expected], sample);
  }
});

test('purity scanner ignores comments and passes clean code', () => {
  const clean = [
    "// import { x } from 'node:fs'; Buffer process",
    "/* require('fs') Buffer",
    '   process.exit() */',
    "import { y } from './other.ts';",
    "export const url = 'https://example.com/a'; // trailing Buffer comment",
    "export const processed = 1; export const bufferSize = 2;",
  ].join('\n');
  assert.deepEqual(scanForViolations(clean), []);
});

test('purity scanner does not let a // inside a string hide the rest of the line', () => {
  assert.deepEqual(scanForViolations("const u = 'https://x'; const b = Buffer.alloc(1);"), ['Buffer']);
});

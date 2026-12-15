import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytes, cell, clock, duration, ms, num, num1, num2, pct, seconds, trunc } from '../src/core/fmt.ts';

test('ms switches from milliseconds to seconds at 1000', () => {
  assert.equal(ms(250), '250 ms');
  assert.equal(ms(999.4), '999 ms');
  assert.equal(ms(2500), '2.50 s');
  assert.equal(ms(1234567), '1,234.57 s');
});

test('seconds uses two decimals below 10 s and one above', () => {
  assert.equal(seconds(2500), '2.50 seconds');
  assert.equal(seconds(12500), '12.5 seconds');
});

test('pct renders zero, tiny and ordinary values', () => {
  assert.equal(pct(0), '0%');
  assert.equal(pct(0.001), '<0.01%');
  assert.equal(pct(1.5), '1.5%');
  assert.equal(pct(12.3456), '12.35%');
  assert.equal(pct(100), '100%');
});

test('num, num1 and num2 group digits with en-US separators', () => {
  assert.equal(num(1234567), '1,234,567');
  assert.equal(num(1234.5), '1,235');
  assert.equal(num1(1234.56), '1,234.6');
  assert.equal(num2(1234.5), '1,234.50');
  assert.equal(num(0), '0');
});

test('bytes scales to the largest fitting unit', () => {
  assert.equal(bytes(0), '0 B');
  assert.equal(bytes(512), '512 B');
  assert.equal(bytes(1536), '1.5 KB');
  assert.equal(bytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(bytes(3 * 1024 ** 4), '3.0 TB');
  assert.equal(bytes(5000 * 1024 ** 4), '5,000.0 TB');
});

test('duration picks seconds, minutes or hours', () => {
  assert.equal(duration(45000), '45 seconds');
  assert.equal(duration(1000), '1 second');
  assert.equal(duration(89000), '89 seconds');
  assert.equal(duration(300000), '5 minutes');
  assert.equal(duration(90000), '1.5 minutes');
  assert.equal(duration(60 * 60 * 1000), '60 minutes');
  assert.equal(duration(2 * 60 * 60 * 1000), '2 hours');
  assert.equal(duration(5400000 + 1800000), '2 hours');
});

test('clock renders hh:mm:ss without capping hours', () => {
  assert.equal(clock(3723000), '01:02:03');
  assert.equal(clock(0), '00:00:00');
  assert.equal(clock(999), '00:00:00');
  assert.equal(clock(100 * 3600 * 1000), '100:00:00');
});

test('cell escapes pipes and flattens newlines', () => {
  assert.equal(cell('a|b\nc'), 'a\\|b c');
  assert.equal(cell('x\r\ny'), 'x y');
  assert.equal(cell(undefined), '');
  assert.equal(cell(null), '');
});

test('trunc shortens with an ellipsis', () => {
  assert.equal(trunc('abcdef', 4), 'abc…');
  assert.equal(trunc('abcd', 4), 'abcd');
  assert.equal(trunc('abc', 4), 'abc');
  assert.equal(trunc('abcdef', 1), '…');
  assert.equal(trunc('abcdef', 0), '');
});

test('trunc counts code points and never leaves a lone surrogate', () => {
  assert.equal(trunc('😀😀😀', 2), '😀…');
  assert.equal(trunc('a😀b', 3), 'a😀b');
  assert.equal(trunc('ab😀cd', 3), 'ab…');
  for (let max = 0; max < 8; max++) {
    assert.doesNotMatch(trunc('x😀😀y😀z𝄞𝄞', max), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  }
});

test('non-finite numbers never leak NaN or Infinity', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    for (const out of [ms(bad), seconds(bad), pct(bad), num(bad), num1(bad), num2(bad), bytes(bad), duration(bad), clock(bad)]) {
      assert.doesNotMatch(out, /NaN|Infinity|∞/);
    }
  }
  assert.equal(ms(NaN), '0 ms');
  assert.equal(clock(NaN), '00:00:00');
});

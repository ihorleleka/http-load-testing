import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunSummary } from '../src/engine/analyze.ts';
import type { LiveSnapshot } from '../src/engine/runner.ts';
import { createTheme, CURSOR, paint, sanitize, stripAnsi, visibleLength } from '../src/report/console/ansi.ts';
import type { Theme } from '../src/report/console/ansi.ts';
import { renderFinalReport } from '../src/report/console/final.ts';
import { createLiveView, LIVE_FRAME_LINES, LiveRenderer, restoreCursor } from '../src/report/console/live.ts';
import type { LiveView } from '../src/report/console/live.ts';
import { bar, box, clip, sparkline, table, tick, truncUrl, verdictBanner } from '../src/report/console/widgets.ts';
import {
  FINAL_FIXTURES,
  failLoopsAnd500s,
  liveContext,
  liveSequence,
  midRampSnapshot,
  oneResult,
  passLoad,
  saturatedGenerator,
  zeroResult,
} from './helpers/console-fixtures.ts';
import { makeSummary } from './helpers/run-data.ts';
import { matchSnapshot, tagAnsi } from './helpers/snapshot.ts';

const theme = (o: Partial<Theme> = {}): Theme => ({ color: false, ascii: false, width: 100, ...o });

/** Every SGR style opened on a line is closed by its end, and no other escape sequence occurs. */
function assertBalanced(line: string): void {
  const foreign = line.replace(/\u001b\[\d+m/g, '');
  assert.ok(!foreign.includes('\u001b'), `foreign escape in ${JSON.stringify(line)}`);
  let bold = false;
  let dim = false;
  let fg = false;
  for (const m of line.matchAll(/\u001b\[(\d+)m/g)) {
    const code = Number(m[1]);
    if (code === 0) bold = dim = fg = false;
    else if (code === 1) bold = true;
    else if (code === 2) dim = true;
    else if (code === 22) bold = dim = false;
    else if (code === 39) fg = false;
    else if (code >= 30 && code <= 37) fg = true;
    else assert.fail(`unexpected SGR ${code}`);
  }
  assert.ok(!bold && !dim && !fg, `unclosed style in ${JSON.stringify(line)}`);
}

function assertClean(lines: string[], t: Theme, what: string): void {
  for (const line of lines) {
    assert.ok(!line.includes('\n'), `${what}: line contains a newline`);
    assert.ok(visibleLength(line) <= t.width, `${what}: ${visibleLength(line)} > ${t.width}: ${JSON.stringify(stripAnsi(line))}`);
    assert.doesNotMatch(line, /NaN|Infinity|undefined|\[object Object\]/, `${what}: ${line}`);
    assertBalanced(line);
    if (t.ascii) assert.match(line, /^[\u0020-\u007e\u001b]*$/, `${what}: non-ASCII in ${JSON.stringify(line)}`);
  }
}

// ---- ansi -----------------------------------------------------------------------------------------------------

test('createTheme: colour only on a TTY without NO_COLOR or --no-color; width clamped to 60..140', () => {
  const env = { isTty: true, columns: 120, noColorEnv: false, noColorFlag: false, ascii: false };
  assert.deepEqual(createTheme(env), { color: true, ascii: false, width: 120 });
  assert.equal(createTheme({ ...env, isTty: false }).color, false);
  assert.equal(createTheme({ ...env, noColorEnv: true }).color, false);
  assert.equal(createTheme({ ...env, noColorFlag: true }).color, false);
  assert.equal(createTheme({ ...env, columns: 300 }).width, 140);
  assert.equal(createTheme({ ...env, columns: 20 }).width, 60);
  assert.equal(createTheme({ ...env, columns: undefined }).width, 100);
  assert.equal(createTheme({ ...env, ascii: true }).ascii, true);
});

test('paint: identity without colour; ANSI that visibleLength ignores with colour', () => {
  const plain = paint(theme());
  for (const f of [plain.good, plain.warn, plain.bad, plain.dim, plain.bold, plain.accent]) assert.equal(f('abc'), 'abc');
  const p = paint(theme({ color: true }));
  for (const f of [p.good, p.warn, p.bad, p.dim, p.bold, p.accent]) {
    const s = f('abc');
    assert.notEqual(s, 'abc');
    assert.equal(visibleLength(s), 3);
    assert.equal(stripAnsi(s), 'abc');
    assertBalanced(s);
  }
  // Nesting re-opens the outer style after the inner one closes; multi-line text is styled per line.
  assert.equal(p.bold(`a${p.dim('b')}c`), '\u001b[1ma\u001b[2mb\u001b[22m\u001b[1mc\u001b[22m');
  for (const line of p.warn(`x${p.good('y')}\nz`).split('\n')) assertBalanced(line);
});

test('sanitize strips escapes and control characters and collapses line breaks', () => {
  assert.equal(sanitize('a\u001b[31mb\r\nc\u0007'), 'ab c');
  assert.equal(sanitize('x\u001b]0;title\u0007y\u001b]8;;http://e\u001b\\z'), 'xyz');
  assert.equal(sanitize('a\tb\n\n\nc\u2028d'), 'a b c d');
  assert.equal(sanitize('\u009b31mred\u0085x'), 'red x');
  // Bidi overrides/isolates, zero-width characters, BOM, soft hyphen, variation selectors.
  assert.equal(sanitize('a\u202Eb\u202Ac\u2066d\u2069e\u200Bf\u200Dg\uFEFFh\u00ADi\u2060j\uFE0Fk'), 'abcdefghijk');
  // Surrogate pairs survive, lone surrogates become U+FFFD.
  assert.equal(sanitize('ok 😀 \uD83D x \uDE00'), 'ok 😀 \uFFFD x \uFFFD');
  assert.equal(sanitize('ünïcødé 日本'), 'ünïcødé 日本');
});

test('visibleLength: our glyphs count 1, SGR sequences 0, wide characters 2', () => {
  const glyphs = '✔✖⚠◆▸█░▁▂▃▄▅▆▇█─│┌┐└┘├┤';
  assert.equal(visibleLength(glyphs), [...glyphs].length);
  const p = paint(theme({ color: true }));
  assert.equal(visibleLength(`${p.good('✔')} ${p.bold(p.bad('✖ fail'))} ${p.dim('░░▁▂')}${p.accent('◆')}`), 14);
  assert.equal(visibleLength('\u001b[1m\u001b[32m\u001b[22m\u001b[39m'), 0);
  assert.equal(visibleLength('日本'), 4);
  assert.equal(visibleLength('a😀b'), 4);
  assert.equal(visibleLength('e\u0301'), 1);
});

test('CURSOR sequences', () => {
  assert.equal(CURSOR.hide, '\u001b[?25l');
  assert.equal(CURSOR.show, '\u001b[?25h');
  assert.equal(CURSOR.up(3), '\u001b[3A');
  assert.equal(CURSOR.up(0), '');
  assert.equal(CURSOR.clearLine, '\u001b[2K');
});

// ---- widgets --------------------------------------------------------------------------------------------------

test('bar fills round(fraction * width) cells', () => {
  assert.equal(bar(theme({ ascii: true }), 0.5, 10), '#####-----');
  assert.equal(bar(theme(), 0.5, 10), '█████░░░░░');
  assert.equal(bar(theme({ ascii: true }), 0, 4), '----');
  assert.equal(bar(theme({ ascii: true }), 1, 4), '####');
  assert.equal(bar(theme({ ascii: true }), NaN, 4), '----');
  assert.equal(bar(theme({ ascii: true }), 0.01, 10), '#---------', 'a non-zero share shows at least one cell');
  const coloured = bar(theme({ color: true }), 0.3, 10, 'bad');
  assert.equal(stripAnsi(coloured), bar(theme(), 0.3, 10, 'bad'));
  assertBalanced(coloured);
});

test('sparkline maps min to the lowest and max to the highest glyph', () => {
  assert.equal(sparkline(theme(), [1, 5, 9], 10), '▁▅█');
  assert.equal(sparkline(theme({ ascii: true }), [0, 100], 10), '.@');
  assert.equal(sparkline(theme({ ascii: true }), [0, 1, 2, 3, 4, 5, 6, 7, 8], 10), '.:-=+*#%@', 'the ASCII ramp of the brief');
  assert.equal(sparkline(theme(), [7, 7, 7], 10), '▁▁▁');
  assert.equal(sparkline(theme(), [], 10), '');
  assert.equal(sparkline(theme(), [1, 2, 3, 4, 5, 6], 3), '▁▅█', 'keeps the last values');
  assert.equal(sparkline(theme(), [NaN, 1, Infinity], 5).length, 3);
});

test('table fits any width, pads by visible length and drops low-priority columns first', () => {
  const p = paint(theme({ color: true }));
  const long = 'x'.repeat(300);
  for (const width of [60, 100, 140]) {
    for (const color of [false, true]) {
      const t = theme({ width, color });
      const lines = table(t, ['Name', 'A', 'B', 'Text'], [[long, '1', '22', long], ['short', p.good('✔'), '3', 'ok']], 'lrrl');
      for (const line of lines) assert.ok(visibleLength(line) <= width, `${visibleLength(line)} > ${width}`);
      for (const line of lines) assertBalanced(line);
    }
  }
  const t = theme();
  const lines = table(t, ['Glyph', 'N'], [['✔ yes', '1'], ['✖', '22'], [paint(theme({ color: true })).bad('⚠ ab'), '333']], 'lr');
  const ends = lines.map((l) => visibleLength(l));
  assert.equal(new Set(ends).size, 1, 'right-aligned last column ends at the same column');
  const narrow = table(theme({ width: 60 }), ['Phase', 'Load', 'Time', 'Requests', 'p95'], [['Steady load (50 users)', '50 users', '60 seconds', '3,000', '560 ms'], ['Ramp up', '0→50 users', '20 seconds', '400', '1.20 s']], 'llrrr', { drop: [2, 1] });
  assert.match(narrow[0]!, /Phase/);
  assert.ok(narrow.every((l) => visibleLength(l) <= 60));
});

test('box and verdict banner span exactly the theme width', () => {
  for (const width of [60, 100, 140]) {
    for (const t of [theme({ width }), theme({ width, color: true }), theme({ width, ascii: true })]) {
      for (const line of box(t, 'Title', ['a', 'b'.repeat(500)])) assert.equal(visibleLength(line), width);
      for (const v of ['pass', 'warn', 'fail', 'limit-found'] as const) {
        const lines = verdictBanner(t, v, 'reason '.repeat(40), 'facts · more facts');
        for (const line of lines) {
          assert.equal(visibleLength(line), width);
          assertBalanced(line);
        }
      }
    }
  }
  assert.match(verdictBanner(theme(), 'limit-found', 'r').join('\n'), /◆ {2}L I M I T {3}F O U N D/);
  assert.match(verdictBanner(theme({ ascii: true }), 'pass', 'r').join('\n'), /OK {2}P A S S/);
});

test('tick is a coloured ✔/✖ or OK/X', () => {
  assert.equal(tick(theme(), true), '✔');
  assert.equal(tick(theme(), false), '✖');
  assert.equal(tick(theme({ ascii: true }), true), 'OK');
  assert.equal(tick(theme({ ascii: true }), false), 'X');
  assert.equal(stripAnsi(tick(theme({ color: true }), true)), '✔');
});

test('truncUrl keeps the host and the end of the path', () => {
  const t = theme();
  const u = 'https://example.com/a/b/c/d/e/f/g/h/very/long/tail';
  assert.equal(truncUrl(t, u, 100), u);
  const short = truncUrl(t, u, 36);
  assert.ok(short.startsWith('https://example.com/…'), short);
  assert.ok(short.endsWith('/long/tail'), short);
  assert.ok(visibleLength(short) <= 36);
  assert.equal(truncUrl(theme({ ascii: true }), u, 36).includes('/.../'), true);
  const hugeHost = `https://${'h'.repeat(80)}.example.com/page`;
  const cut = truncUrl(t, hugeHost, 30);
  assert.ok(visibleLength(cut) <= 30 && cut.endsWith('/page'), cut);
  for (let max = 1; max < 30; max++) {
    const s = truncUrl(t, 'https://e.com/😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀', max);
    assert.ok(visibleLength(s) <= max, `${s} > ${max}`);
    assert.doesNotMatch(s, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  }
});

test('clip truncates by visible width and keeps colour balanced', () => {
  const p = paint(theme({ color: true }));
  const s = `${p.good('abcdef')}${p.bad('ghij')}`;
  const c = clip(theme({ color: true }), s, 5);
  assert.equal(stripAnsi(c), 'abcd…');
  assertBalanced(c);
  assert.equal(clip(theme(), 'abc', 5), 'abc');
  assert.equal(clip(theme({ ascii: true }), 'abcdefgh', 6), 'abc...');
});

// ---- live view ------------------------------------------------------------------------------------------------

function allSnapshots(): LiveSnapshot[] {
  const nasty: LiveSnapshot = {
    ...midRampSnapshot(),
    elapsedMs: NaN,
    plannedMs: Infinity,
    phaseProgress: NaN,
    rps: NaN,
    errorPct: Infinity,
    p95History: [NaN, Infinity, 3],
    generator: { workers: 0, maxLagMs: NaN, cpuPct: NaN, inFlight: 0 },
  };
  const hostile: LiveSnapshot = {
    ...midRampSnapshot(),
    phaseName: `Phase\u001b[2J\n${'p'.repeat(5000)}`,
    tally: { '\u001b[31mevil\n': 5, '200': 1 },
    slowest: [{ url: `https://evil.test/\u001b[2J\n${'a'.repeat(5000)}`, ms: 10 }],
  };
  return [...liveSequence(), midRampSnapshot(), nasty, hostile, { ...midRampSnapshot(), unit: 'req/s', targetUsers: 12.5, users: 40 }];
}

test('live frame: constant height, never wider than the theme, balanced colour, ASCII mode', () => {
  for (const width of [60, 80, 100, 140]) {
    for (const t of [theme({ width }), theme({ width, color: true }), theme({ width, ascii: true })]) {
      const view = createLiveView(t, liveContext());
      for (const s of allSnapshots()) {
        const lines = view.frame(s);
        assert.equal(lines.length, LIVE_FRAME_LINES);
        assert.ok(lines.length <= 14);
        assertClean(lines, t, `live ${width}`);
        for (const line of lines) assert.ok(visibleLength(line) <= width - 1, 'a live line never fills the last column');
        if (t.color) assert.deepEqual(lines.map(stripAnsi), createLiveView({ ...t, color: false }, liveContext()).frame(s));
      }
    }
  }
});

test('live frame shows STOPPING when aborted and the targets with a tick', () => {
  const view = createLiveView(theme(), liveContext());
  const frame = view.frame({ ...midRampSnapshot(), aborted: true }).join('\n');
  assert.match(frame, /STOPPING/);
  const normal = view.frame(midRampSnapshot()).join('\n');
  assert.doesNotMatch(normal, /STOPPING/);
  assert.match(normal, /p95 1\.42 s ✔ target 3\.00 s/);
  assert.match(normal, /Ctrl\+C = stop and report/);
  assert.match(normal, /41 \/ 40 users/);
});

test('live plain line: compact, no ANSI, no control characters', () => {
  const view = createLiveView(theme({ color: true }), liveContext());
  assert.equal(
    view.plain(midRampSnapshot()),
    '[00:02:14/00:10:15] Increase 30→50 users | users 41/40 | 18.2 req/s | total 2,431 | err 0.29% | p95 1.42 s',
  );
  assert.match(view.plain({ ...midRampSnapshot(), aborted: true }), /STOPPING/);
  for (const s of allSnapshots()) {
    const line = view.plain(s);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(line), JSON.stringify(line));
    assert.doesNotMatch(line, /NaN|Infinity|undefined/);
  }
  assert.match(createLiveView(theme({ ascii: true }), liveContext()).plain(midRampSnapshot()), /^[\u0020-\u007e]+$/);
});

test('live frame snapshot (mid-ramp, width 100)', () => {
  matchSnapshot('live-mid-ramp', createLiveView(theme(), liveContext()).frame(midRampSnapshot()).join('\n'));
});

test('live frame snapshot (mid-ramp, width 60)', () => {
  matchSnapshot('live-mid-ramp.w60', createLiveView(theme({ width: 60 }), liveContext()).frame(midRampSnapshot()).join('\n'));
});

// ---- LiveRenderer ---------------------------------------------------------------------------------------------

function fakeView(heights: number[]): LiveView {
  let i = 0;
  return {
    frame: () => Array.from({ length: heights[Math.min(i++, heights.length - 1)]! }, (_, k) => `line ${k}`),
    plain: (s) => `plain ${s.total}`,
  };
}

test('LiveRenderer (TTY): hides the cursor, redraws in place, never shrinks, shows the cursor once', () => {
  const out: string[] = [];
  const r = new LiveRenderer((s) => out.push(s), fakeView([5, 3, 4]), true);
  r.update(midRampSnapshot());
  assert.ok(out[0]!.startsWith(CURSOR.hide));
  assert.equal(out[0]!.split('\n').length - 1, 5);
  r.update(midRampSnapshot());
  assert.ok(out[1]!.startsWith(CURSOR.up(5)), JSON.stringify(out[1]));
  assert.equal(out[1]!.split(CURSOR.clearLine).length - 1, 5, 'pads a shorter frame to the previous height');
  assert.ok(!out[1]!.includes(CURSOR.hide));
  r.update(midRampSnapshot());
  assert.ok(out[2]!.startsWith(CURSOR.up(5)));
  r.stop();
  r.stop();
  r.update(midRampSnapshot());
  const all = out.join('');
  assert.equal(all.split(CURSOR.show).length - 1, 1);
  assert.ok(all.endsWith(`\n${CURSOR.show}`), 'the last frame stays, followed by a newline');
  assert.equal(out.length, 4);
});

test('LiveRenderer (TTY) with the real view keeps a constant height', () => {
  const out: string[] = [];
  const r = new LiveRenderer((s) => out.push(s), createLiveView(theme({ color: true }), liveContext()), true);
  for (const s of liveSequence(6)) r.update(s);
  for (const [i, chunk] of out.entries()) {
    const head = i === 0 ? CURSOR.hide : CURSOR.up(LIVE_FRAME_LINES);
    assert.ok(chunk.startsWith(head));
    const rows = chunk.slice(head.length).split('\n');
    assert.equal(rows.pop(), '', 'every line ends with a newline');
    assert.equal(rows.length, LIVE_FRAME_LINES);
    for (const row of rows) assert.ok(row.startsWith(`\r${CURSOR.clearLine}`), JSON.stringify(row));
  }
  r.stop();
});

test('LiveRenderer (TTY) clips to a terminal narrower than the frame, also after a resize', () => {
  const wide = 'x'.repeat(59);
  const view: LiveView = { frame: () => [wide, `\u001b[32m${wide}\u001b[39m`, 'short'], plain: () => '' };
  let cols: number | undefined = 40;
  const out: string[] = [];
  const r = new LiveRenderer((s) => out.push(s), view, true, { columns: () => cols });
  const rowsOf = (chunk: string): string[] => chunk.split('\n').slice(0, -1).map((row) => row.replace(/^.*\r\u001b\[2K/, ''));
  r.update(midRampSnapshot());
  for (const row of rowsOf(out[0]!)) {
    assert.ok(visibleLength(row) <= 39, `${visibleLength(row)}: ${row}`);
    assertBalanced(row);
  }
  cols = 30; // the terminal was made narrower between two draws
  r.update(midRampSnapshot());
  assert.ok(out[1]!.startsWith(CURSOR.up(3)), 'cursor-up count equals the frame height');
  for (const row of rowsOf(out[1]!)) assert.ok(visibleLength(row) <= 29);
  cols = undefined; // unknown width: the frame is written as it is
  r.update(midRampSnapshot());
  assert.ok(rowsOf(out[2]!).some((row) => visibleLength(row) === 59));
  r.stop();
});

test('LiveRenderer (non-TTY): first line at once, then at most one per interval, never an escape', () => {
  const out: string[] = [];
  let now = 1000;
  const r = new LiveRenderer((s) => out.push(s), createLiveView(theme({ color: true }), liveContext()), false, { now: () => now, intervalMs: 5000 });
  const seq = liveSequence(30);
  r.update(seq[0]!);
  assert.equal(out.length, 1);
  for (let i = 1; i < 20; i++) {
    now += 500;
    r.update(seq[i]!);
  }
  // 19 updates over 9.5 s after the first line: lines at 6000 and 11000 at most.
  assert.equal(out.length, 2);
  now += 300;
  r.update(seq[20]!);
  r.stop();
  r.stop();
  assert.equal(out.length, 3, 'stop() prints the snapshot held back by the throttle, once');
  assert.ok(out[2]!.includes('total'), out[2]);
  for (const line of out) {
    assert.ok(!line.includes('\u001b'), JSON.stringify(line));
    assert.ok(line.endsWith('\n') && line.split('\n').length === 2);
  }
});

test('restoreCursor writes CURSOR.show', () => {
  const out: string[] = [];
  restoreCursor((s) => out.push(s));
  assert.deepEqual(out, [CURSOR.show]);
});

// ---- final report ---------------------------------------------------------------------------------------------

const WRITTEN = ['reports/shop-20261214-100000/report.html', 'reports/shop-20261214-100000/results.json'];

test('fixtures produce the intended verdicts', () => {
  const verdicts = Object.fromEntries(Object.entries(FINAL_FIXTURES).map(([name, f]) => [name, f().verdict]));
  assert.deepEqual(verdicts, {
    'pass-load': 'pass',
    'warn-load': 'warn',
    'fail-loops-500': 'fail',
    'stress-limit-found': 'limit-found',
    'url-list-crawl': 'fail',
    'zero-result': 'fail',
    'one-result': 'pass',
    'saturated-generator': 'pass',
  });
  assert.equal(saturatedGenerator().generator.saturated, true);
  assert.equal(failLoopsAnd500s().loopUrls, 2);
});

for (const [name, build] of Object.entries(FINAL_FIXTURES)) {
  test(`final report snapshot: ${name} (width 100)`, () => {
    matchSnapshot(`final-${name}`, renderFinalReport(theme(), build(), name === 'pass-load' ? WRITTEN : []).join('\n'));
  });
}

test('final report snapshot: fail-loops-500 at width 60', () => {
  const lines = renderFinalReport(theme({ width: 60 }), failLoopsAnd500s());
  for (const line of lines) assert.ok(visibleLength(line) <= 60);
  matchSnapshot('final-fail-loops-500.w60', lines.join('\n'));
});

test('final report snapshot: pass-load with colour (ANSI shown as tags)', () => {
  matchSnapshot('final-pass-load.color', tagAnsi(renderFinalReport(theme({ color: true }), passLoad(), WRITTEN).join('\n')));
});

test('final report: every fixture, width, colour and ASCII mode is clean; colour is purely additive', () => {
  for (const [name, build] of Object.entries(FINAL_FIXTURES)) {
    const s = build();
    for (const width of [60, 80, 100, 140]) {
      for (const ascii of [false, true]) {
        const plain = renderFinalReport(theme({ width, ascii }), s, WRITTEN);
        const coloured = renderFinalReport(theme({ width, ascii, color: true }), s, WRITTEN);
        assertClean(plain, theme({ width, ascii }), `${name} ${width}${ascii ? ' ascii' : ''}`);
        assertClean(coloured, theme({ width, ascii, color: true }), `${name} ${width} colour`);
        assert.ok(plain.every((l) => !l.includes('\u001b')));
        assert.deepEqual(coloured.map(stripAnsi), plain, `${name} ${width}: stripping colour gives the plain report`);
      }
    }
  }
});

test('final report: sections appear in the specified order and empty ones are left out', () => {
  const headings = (s: RunSummary): string[] =>
    renderFinalReport(theme(), s, WRITTEN)
      .map((l) => /^([A-Z][A-Za-z ]+?) ─+$/.exec(l)?.[1])
      .filter((h): h is string => h !== undefined);
  const order = [
    'TARGETS vs ACTUAL', 'LATENCY', 'THROUGHPUT', 'PHASES', 'CAPACITY', 'SLOWEST PAGES', 'PROBLEMS', 'REDIRECTS',
    'SPEED DISTRIBUTION', 'SECTIONS', 'STATUS CODES', 'TIMELINE', 'FINDINGS', 'GENERATOR', 'WHAT TO DO NEXT', 'FILES',
  ];
  for (const build of Object.values(FINAL_FIXTURES)) {
    const h = headings(build());
    assert.deepEqual(h, order.filter((x) => h.includes(x)));
  }
  const pass = headings(passLoad());
  for (const absent of ['PROBLEMS', 'CAPACITY', 'GENERATOR']) assert.ok(!pass.includes(absent), absent);
  assert.ok(headings(saturatedGenerator()).includes('GENERATOR'));
  const fail = headings(failLoopsAnd500s());
  for (const present of ['PROBLEMS', 'REDIRECTS', 'TIMELINE']) assert.ok(fail.includes(present), present);
  assert.ok(fail.includes('FILES'));
  assert.ok(!renderFinalReport(theme(), failLoopsAnd500s()).some((l) => l.startsWith('FILES')), 'no FILES section when nothing was written');
});

test('final report: capped lists end with +N more', () => {
  const text = renderFinalReport(theme(), failLoopsAnd500s()).join('\n');
  const block = text.slice(text.indexOf('Server error (HTTP 500)'), text.indexOf('Page not found'));
  assert.equal((block.match(/https:\/\/www\.example\.org\/products\/item-\d+/g) ?? []).length, 5);
  assert.match(block, /\+35 more/);

  const many = { ...passLoad(), omittedSections: 7 };
  assert.match(renderFinalReport(theme(), many).join('\n'), /\+7 more sections/);
});

test('final report: what to do next puts loops first, then server errors, 404s and slow pages; at most 5', () => {
  const lines = renderFinalReport(theme(), failLoopsAnd500s());
  const at = lines.findIndex((l) => l.startsWith('WHAT TO DO NEXT'));
  const steps = lines.slice(at + 1).filter((l) => /^ {2}\d\. /.test(l));
  assert.equal(steps.length, 5);
  assert.match(steps[0]!, /redirect rules/);
  assert.match(steps[1]!, /server logs/);
  assert.match(lines.slice(at).join(' '), /"not found" \(404\)[\s\S]*Speed up/);
  const pass = renderFinalReport(theme(), passLoad()).join('\n');
  assert.match(pass, /Nothing needs fixing/);
});

test('final report: zero and one result render calmly', () => {
  const zero = renderFinalReport(theme(), zeroResult()).join('\n');
  assert.match(zero, /No requests completed/);
  assert.match(zero, /F A I L/);
  assert.match(zero, /reachable/);
  for (const absent of ['LATENCY', 'THROUGHPUT', 'SPEED DISTRIBUTION', 'TIMELINE', 'PHASES']) assert.ok(!zero.includes(absent), absent);
  const none = renderFinalReport(theme(), makeSummary({ results: [], urls: [] })).join('\n');
  assert.match(none, /No requests completed/);
  const one = renderFinalReport(theme(), oneResult()).join('\n');
  assert.match(one, /1\.23 s/);
  assert.doesNotMatch(one, /1234\.09|0\.1000/);
  for (const text of [zero, none, one]) assert.doesNotMatch(text, /NaN|Infinity|undefined|\[object Object\]/);
});

test('final report: lists the files written', () => {
  const text = renderFinalReport(theme(), passLoad(), WRITTEN).join('\n');
  assert.match(text, /FILES ─+\n {2}▸ reports\/shop-20261214-100000\/report\.html\n {2}▸ reports\/shop-20261214-100000\/results\.json/);
});

test('final report: hostile target text cannot reach the terminal', () => {
  const evilUrl = `https://evil.test/\u001b[2J\u001b]0;pwned\u0007\n\u202Eath/${'x'.repeat(5000)}`;
  const evilMessage = `boom\u001b[31m\r\nRED${'m'.repeat(5000)}\u0007`;
  const s = makeSummary({
    urls: [evilUrl, `https://evil.test/${'y'.repeat(5000)}\nz`],
    errorExamples: new Map([['0:4', evilMessage]]),
    redirectChains: new Map([[1, `${evilUrl} -> [301] ${evilUrl}\u001b[2J -> [200]`]]),
    results: [
      ...Array.from({ length: 30 }, (_, i) => ({ url: 0, phase: 1, startMs: 10_000 + i * 1000, kind: 'Http5xx' as const })),
      ...Array.from({ length: 30 }, (_, i) => ({ url: 1, phase: 1, startMs: 10_000 + i * 1000, latencyMs: 200, hops: 1 })),
    ],
    args: ['load', '--urls', 'https://evil.test/a', '--duration', '60s', '--ramp', '10s', '--site-label', 'Evil\u001b[2J\nSite'],
  });
  for (const width of [60, 100]) {
    for (const color of [false, true]) {
      const t = theme({ width, color });
      const lines = renderFinalReport(t, s, [`reports/\u001b[2Jx`]);
      assertClean(lines, t, 'hostile');
      const text = lines.join('\n');
      assert.ok(!text.includes('\u0007') && !text.includes('\u202E') && !text.includes('\r'));
      if (!color) assert.ok(!text.includes('\u001b'));
      assert.match(text, /boom/);
    }
  }
});

test('final report: hostile verdict reason, abort reason and sitemap source/error are sanitised', () => {
  const evil = `\u001b[2J\u001b]0;x\u0007\r\n\u202E${'e'.repeat(3000)}`;
  const s: RunSummary = {
    ...failLoopsAnd500s(),
    verdictReason: `Reason ${evil}`,
  };
  s.run = {
    ...s.run,
    aborted: true,
    abortReason: `Abort ${evil}`,
    sources: [
      { source: `https://evil.test/sitemap.xml${evil}`, urlCount: 3, error: `Failed ${evil}` },
      { source: 'https://ok.test/sitemap.xml', urlCount: 64 },
    ],
  };
  for (const width of [60, 100]) {
    for (const color of [false, true]) {
      const t = theme({ width, color });
      const lines = renderFinalReport(t, s);
      assertClean(lines, t, 'hostile reasons');
      const text = stripAnsi(lines.join('\n'));
      assert.ok(!/[\u0000-\u0009\u000b-\u001f\u202e]/.test(text), 'no control or bidi characters');
      for (const word of ['Reason', 'Abort', 'Failed', 'evil.test']) assert.ok(text.includes(word), word);
    }
  }
});

test('final report: redirect findings list the chain once and wrap instead of clipping', () => {
  const pass = renderFinalReport(theme(), passLoad()).join('\n');
  assert.match(pass, /- https:\/\/shop\.example\.com\/products → \[301\] https:\/\/shop\.example\.com\/products\/ → \[200\]/);
  assert.doesNotMatch(pass, /products {2}→/);
  const narrow = renderFinalReport(theme({ width: 60 }), failLoopsAnd500s());
  const at = narrow.findIndex((l) => l.includes('slower than the 3-second target'));
  const block = narrow.slice(at, at + 12).join('\n');
  assert.match(block, /\(4\.89\s+seconds\)/, 'a long bullet wraps instead of being cut');
  assert.match(narrow.join('\n'), /\n {4}\+35 more\n/, '+N more is a plain line, not a bullet');
  assert.doesNotMatch(narrow.join('\n'), /- \+35 more/);
  const loop = narrow.slice(narrow.findIndex((l) => l.includes('Redirect loop')), narrow.findIndex((l) => l.includes('Server error'))).join('\n');
  assert.match(loop, /→ \[301\]/);
  assert.doesNotMatch(loop, /->/);
});

test('final report: the end date is shown when the run crosses midnight', () => {
  const base = passLoad();
  const s: RunSummary = { ...base, run: { ...base.run, startedAt: new Date('2026-12-14T23:59:00Z'), endedAt: new Date('2026-12-15T00:01:35Z') } };
  assert.match(renderFinalReport(theme(), s).join('\n'), /2026-12-14 23:59:00 → 2026-12-15 00:01:35 UTC/);
  assert.match(renderFinalReport(theme(), base).join('\n'), /2026-12-14 10:00:00 → 10:01:35 UTC/);
});

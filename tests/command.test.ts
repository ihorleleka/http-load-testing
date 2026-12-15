import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildCommand, quoteArgv, toArgv } from '../src/core/command.ts';
import type { Shell } from '../src/core/command.ts';
import { defaultOptions, OPTION_SPECS } from '../src/core/options.ts';
import type { OptionSpec } from '../src/core/options.ts';
import { parseArgs } from '../src/core/parse.ts';
import type { TestOptions } from '../src/core/types.ts';
import { bashSplit, cmdSplit, powershellSplit, shellSplit } from './helpers/shell-split.ts';

const PKG = '@ihorleleka/http-load-testing@latest';
const SPLIT: Record<Shell, (text: string) => string[]> = { bash: bashSplit, powershell: powershellSplit, cmd: cmdSplit };
const SHELLS: Shell[] = ['bash', 'powershell', 'cmd'];

/** Hostile on purpose: shell metacharacters, a comma inside a query string, a quote, a space, non-ASCII. */
const HOSTILE_URLS = [
  'https://a/x?a=1&b=2',
  'https://a/page#frag',
  'https://a/$HOME/`id`',
  'https://a/list?ids=1,2',
  "https://a/it's",
  'https://a/x;jsessionid=9',
  'https://a/pipe|redir<in>out(p)*?~!^%25',
  'https://a/back\\slash',
  'https://a/with%20space',
  'https://a/caf\u00e9',
  'https://b/',
];

const FIXTURES: Record<string, string[]> = {
  'homepage only': ['--urls', 'https://example.com/'],
  '10 urls with query strings': ['--urls', Array.from({ length: 10 }, (_, i) => `https://example.com/p${i}?a=1&b=2`).join(';')],
  'two sitemaps': ['--sitemap', 'https://a/sitemap.xml;https://b/sitemap.xml?x=1&y=2'],
  'load with start users, ramp, stages, open model': [
    'load', '--urls', 'https://a/', '--start-users', '5', '--start-duration', '2m', '--users', '50', '--ramp', '90s',
    '--duration', '10m', '--stage', '30@2m', '--stage', '30-50@3m', '--model', 'open', '--rps', '20', '--start-rps', '2',
  ],
  'stress with hostile headers': [
    'stress', '--urls', 'https://a/', '--yes', '--max-users', '400', '--step-users', '50', '--step-duration', '30s',
    '--header', 'X-Test: a b "c"', '--header', "Authorization: Bearer it's;ok", '--header', 'Cookie: a=1; b=$HOME & `x`',
  ],
  'custom think times': ['custom', '--urls', 'https://a/', '--think-min', '250', '--think-max', '2s', '--users', '3', '--duration', '45s'],
  'workers 4': ['--urls', 'https://a/', '--workers', '4'],
  'hostile url list': ['--urls', HOSTILE_URLS.join(';')],
  'everything else': [
    'soak', '--urls', 'https://a/', '--yes', '--http2', '--raw', '--quiet', '--no-color', '--ascii', '--no-body-checks',
    '--report', 'html,json,md', '--out', 'C:\\Users\\me\\My Reports\\', '--name', "it's a \"name\"", '--site-label', '100% \u00fcber',
    '--user-agent', 'Mozilla/5.0 (X11; Linux) "quoted" & more', '--base-url', 'https://staging/', '--include', 'a,b', '--exclude',
    '\\.pdf$', '--exclude', '^/(a|b)/', '--error-marker', 'Fatal error', '--error-marker', "can't", '--expect-text', 'Add to basket', '--max-urls', '25', '--seed', '-7',
    '--mode', 'hotspot', '--timeout', '1500ms', '--slo-p95', '2s', '--slo-errors', '0.0000001', '--abort-errors', '75.5',
    '--min-body-bytes', '0', '--max-redirects', '0', '--max-inflight', '10', '--progress', '1m',
  ],
};

test('round trip: parse(split(buildCommand(o))) equals o, in every shell', () => {
  for (const [name, args] of Object.entries(FIXTURES)) {
    const o = parseArgs(args);
    assert.deepEqual(parseArgs(toArgv(o)), o, `${name}: parseArgs(toArgv(o))`);
    for (const shell of SHELLS) {
      const words = SPLIT[shell](buildCommand(o, shell));
      assert.equal(words[0], 'npx', `${name} (${shell})`);
      assert.equal(words[1], PKG, `${name} (${shell})`);
      assert.deepEqual(words.slice(2), toArgv(o), `${name} (${shell}): the shell hands the program exactly the argv`);
      assert.deepEqual(parseArgs(words.slice(2)), o, `${name} (${shell})`);
    }
    // the brief's form
    assert.deepEqual(parseArgs(shellSplit(buildCommand(o, 'bash')).slice(2)), parseArgs(toArgv(o)), name);
  }
});

test('round trip: a newline in a value survives bash and PowerShell (single-quoted); cmd turns it into a space', () => {
  const o = parseArgs(['--urls', 'https://a/', '--header', 'X-Note: line one\nline two', '--name', 'a\r\nb']);
  for (const shell of ['bash', 'powershell'] as const) {
    const words = SPLIT[shell](buildCommand(o, shell));
    assert.deepEqual(parseArgs(words.slice(2)), o, shell);
  }
  const argv = cmdSplit(buildCommand(o, 'cmd'));
  assert.ok(argv.includes('X-Note: line one line two'));
  assert.ok(argv.includes('a  b'));
});

test('round trip: every option that has a read survives in every shell', () => {
  const value = (spec: OptionSpec): string => {
    if (spec.kind === 'enum') return spec.choices?.[0] ?? 'x';
    if (spec.kind === 'duration') return '7s';
    if (spec.kind === 'string') return 'x 7';
    return '7'; // int, number, durationMs (7 ms)
  };
  let covered = 0;
  for (const spec of OPTION_SPECS) {
    if (!spec.read) continue;
    const target = spec.key === 'urls' || spec.key === 'sitemap' ? [] : ['--urls', 'https://a/'];
    let args: string[];
    if (spec.key === 'urls') args = ['--urls', 'https://a/1;https://a/2?x=1,2'];
    else if (spec.key === 'sitemap') args = ['--sitemap', 'https://a/s.xml;https://b/s.xml'];
    else if (spec.key === 'workers') args = ['--workers', '2'];
    else if (spec.key === 'report') args = ['--report', 'html,md'];
    else if (spec.kind === 'flag') args = [`--${spec.key}`];
    else args = [`--${spec.key}`, value(spec)];

    const o = parseArgs([...target, ...args]);
    const argv = toArgv(o);
    assert.ok(argv.includes(`--${spec.key}`), `--${spec.key} is emitted when it differs from the default`);
    assert.deepEqual(parseArgs(argv), o, `--${spec.key}`);
    for (const shell of SHELLS) {
      assert.deepEqual(parseArgs(SPLIT[shell](buildCommand(o, shell)).slice(2)), o, `--${spec.key} (${shell})`);
    }
    covered++;
  }
  assert.equal(covered, OPTION_SPECS.length - 2); // all but config and think
});

test('defaults omitted', () => {
  const argv = toArgv(parseArgs(['load', '--urls', 'https://a/']));
  assert.deepEqual(argv, ['load', '--urls', 'https://a/']);
  assert.ok(!argv.includes('--timeout'));
  assert.deepEqual(toArgv(defaultOptions()), ['load']);
  // a value explicitly given but equal to the default is not repeated
  const same = parseArgs(['--urls', 'https://a/', '--timeout', '30s', '--seed', '12345', '--report', 'console', '--workers', 'auto']);
  assert.deepEqual(toArgv(same), ['load', '--urls', 'https://a/']);
});

test('the profile comes first, then specs in OPTION_SPECS order; urls are one joined value', () => {
  const o = parseArgs(['--timeout', '2m', 'stress', '--header', 'B: 2', '--urls', 'https://a/;https://b/', '--yes', '--header', 'A: 1', '--max-users', '9']);
  const argv = toArgv(o);
  assert.deepEqual(argv, [
    'stress', '--urls', 'https://a/;https://b/', '--max-users', '9', '--yes', '--timeout', '2m', '--header', 'B: 2', '--header', 'A: 1',
  ]);

  const sm = toArgv(parseArgs(['--sitemap', 'https://a/s.xml', '--sitemap', 'https://b/s.xml']));
  assert.deepEqual(sm, ['load', '--sitemap', 'https://a/s.xml;https://b/s.xml']);

  assert.deepEqual(toArgv(parseArgs(['--urls', 'https://a/', '--report', 'md,console'])), ['load', '--urls', 'https://a/', '--report', 'md,console']);
  assert.deepEqual(toArgv(parseArgs(['--urls', 'https://a/', '--error-marker', 'x', '--error-marker', 'y'])), [
    'load', '--urls', 'https://a/', '--error-marker', 'x', '--error-marker', 'y',
  ]);
});

test('duration text', () => {
  const only = (flag: string, value: string): string[] => toArgv(parseArgs(['--urls', 'https://a/', flag, value])).slice(3);
  assert.deepEqual(only('--duration', '120s'), ['--duration', '2m']);
  assert.deepEqual(only('--duration', '90s'), ['--duration', '90s']);
  assert.deepEqual(only('--duration', '1500ms'), ['--duration', '1500ms']);
  assert.deepEqual(only('--duration', '60m'), ['--duration', '1h']);
  assert.deepEqual(only('--think-min', '2000'), ['--think-min', '2s']);
  assert.deepEqual(only('--think-min', '0'), ['--think-min', '0s']);
  assert.deepEqual(only('--slo-p95', '1500'), ['--slo-p95', '1500ms']);
});

test('semicolons are quoted in all three shells', () => {
  const list = ['--urls', 'https://a/x?y=1&z=2;https://b/'];
  assert.equal(quoteArgv(list, 'bash'), "--urls 'https://a/x?y=1&z=2;https://b/'");
  assert.equal(quoteArgv(list, 'powershell'), "--urls 'https://a/x?y=1&z=2;https://b/'");
  assert.equal(quoteArgv(list, 'cmd'), '--urls "https://a/x?y=1&z=2;https://b/"');
  for (const shell of SHELLS) {
    assert.match(buildCommand(parseArgs(['--urls', 'https://a/;https://b/']), shell), /["']https:\/\/a\/;https:\/\/b\/["']/);
  }
});

test('hostile characters always force quoting; safe tokens stay bare', () => {
  for (const shell of SHELLS) {
    for (const bad of [
      'a;b', 'a&b', 'a|b', 'a#b', 'a$b', 'a b', "a'b", 'a"b', 'a<b', 'a>b', 'a(b', 'a)b', 'a\\b', 'a?b', 'a*b', 'a`b', 'a!b', 'a^b',
      'a~b', 'a[b]', 'a{b}', 'caf\u00e9', 'tab\there', '',
    ]) {
      assert.notEqual(quoteArgv([bad], shell), bad, `${shell}: ${JSON.stringify(bad)} must be quoted`);
      assert.deepEqual(SPLIT[shell](quoteArgv([bad], shell)), [bad], `${shell}: ${JSON.stringify(bad)} round trip`);
    }
    for (const ok of ['--urls', 'https://a/b.html', '30s', 'a=b', '1,2', 'x_y-z', '50%', 'user@host', '+1', 'C:/dir/file.txt', 'a:b']) {
      assert.equal(quoteArgv([ok], shell), ok, `${shell}: ${ok} stays bare`);
    }
  }
  assert.equal(quoteArgv(['a', 'b c', 'd'], 'bash'), "a 'b c' d");
  assert.equal(quoteArgv([], 'bash'), '');
  assert.equal(quoteArgv([''], 'bash'), "''");
  assert.equal(quoteArgv([''], 'cmd'), '""');
});

test('bash single quote escape', () => {
  assert.equal(quoteArgv(["X: it's"], 'bash'), "'X: it'\\''s'");
  assert.equal(quoteArgv(["'"], 'bash'), "''\\'''");
  assert.deepEqual(bashSplit(quoteArgv(["X: it's", "''", "a'"], 'bash')), ["X: it's", "''", "a'"]);
});

test('powershell quotes a bare --% (stop-parsing token); other shells leave it', () => {
  assert.equal(quoteArgv(['--name', '--%'], 'powershell'), "--name '--%'");
  assert.equal(quoteArgv(['--name', '--%'], 'bash'), '--name --%');
  assert.equal(quoteArgv(['--name', '--%'], 'cmd'), '--name --%');
  assert.equal(quoteArgv(['--%x', 'a--%'], 'powershell'), '--%x a--%'); // only the exact token is special
  const o = parseArgs(['--urls', 'https://a/', '--name', '--%', '--site-label', 'after']);
  const command = buildCommand(o, 'powershell');
  assert.ok(command.includes("'--%'"), command);
  assert.deepEqual(parseArgs(powershellSplit(command).slice(2)), o);
  assert.throws(() => powershellSplit('x --% y'), /unquoted "--%"/);
  for (const shell of SHELLS) assert.deepEqual(parseArgs(SPLIT[shell](buildCommand(o, shell)).slice(2)), o, shell);
});

test('bash quotes a token that starts with = (zsh expands =cmd); other shells are unchanged', () => {
  assert.equal(quoteArgv(['=cmd'], 'bash'), "'=cmd'");
  assert.equal(quoteArgv(['a=b', '--k=v'], 'bash'), 'a=b --k=v');
  assert.equal(quoteArgv(['=cmd'], 'powershell'), '=cmd');
  assert.equal(quoteArgv(['=cmd'], 'cmd'), '=cmd');
  const o = parseArgs(['--urls', 'https://a/', '--name', '=cmd']);
  const command = buildCommand(o, 'bash');
  assert.ok(command.includes("'=cmd'"), command);
  assert.deepEqual(parseArgs(bashSplit(command).slice(2)), o);
  assert.throws(() => bashSplit('x =cmd'), /unquoted "="/);
  assert.deepEqual(bashSplit("x 'a=b' a=b"), ['x', 'a=b', 'a=b']);
});

test('powershell single-quote escape', () => {
  assert.equal(quoteArgv(["X: it's"], 'powershell'), "'X: it''s'");
  assert.equal(quoteArgv(['X-Test: a b "c"'], 'powershell'), '\'X-Test: a b "c"\'');
  // typographic single quotes also terminate a PowerShell string, so they are doubled too
  assert.equal(quoteArgv(['\u2018x\u2019'], 'powershell'), "'\u2018\u2018x\u2019\u2019'");
  const o = parseArgs(['--urls', 'https://a/', '--header', "X: it's \u2018q\u2019 \u201aa\u201b"]);
  const words = powershellSplit(buildCommand(o, 'powershell'));
  assert.deepEqual(parseArgs(words.slice(2)), o);
  // a leading @ is splatting in PowerShell, so such a token is quoted there only
  assert.equal(quoteArgv(['@x'], 'powershell'), "'@x'");
  assert.equal(quoteArgv(['@x'], 'bash'), '@x');
  assert.equal(quoteArgv(['a@x'], 'powershell'), 'a@x');
});

test('cmd double quotes: a quote is doubled, backslashes before a quote are doubled, % is left alone', () => {
  assert.equal(quoteArgv(['X-Test: a b "c"'], 'cmd'), '"X-Test: a b ""c"""');
  assert.equal(quoteArgv(['C:\\Program Files\\x\\'], 'cmd'), '"C:\\Program Files\\x\\\\"');
  assert.equal(quoteArgv(['a\\"b c'], 'cmd'), '"a\\\\""b c"');
  assert.equal(quoteArgv(['100% sure'], 'cmd'), '"100% sure"');
  assert.equal(quoteArgv(['a\nb', 'c\r\nd'], 'cmd'), '"a b" "c  d"');
  for (const t of ['a "b', 'a\\"b c', 'C:\\x y\\', 'q"', '""', '\\\\"', 'x\\\\']) {
    assert.deepEqual(cmdSplit(quoteArgv([t], 'cmd')), [t], t);
  }
});

test('cmd: an odd number of embedded quotes cannot let a following & escape the quotes', () => {
  // cmd flips its "quoted" state on every double quote, so a backslash-escaped quote would end the quoting early
  // and the `&` would start a second command. Doubled quotes keep the state right (cmdSplit rejects anything else).
  for (const token of ['X: a "c & echo INJECTED', 'X: a "c" & "d & e', '" & calc', 'a|b"|c<d>"', '^"&']) {
    const command = quoteArgv(['--header', token, '--next'], 'cmd');
    assert.deepEqual(cmdSplit(command), ['--header', token, '--next'], token);
  }
});

test('the splitters reject what a real shell would act on', () => {
  assert.throws(() => bashSplit('--urls https://a/;rm'), /unquoted ";"/);
  assert.throws(() => bashSplit('a&b'), /unquoted/);
  assert.throws(() => bashSplit('"$HOME"'), /unquoted "\$"/);
  assert.throws(() => powershellSplit('--urls a;b'), /unquoted/);
  assert.throws(() => powershellSplit('@splat'), /unquoted "@"/);
  assert.throws(() => cmdSplit('a&b'), /unquoted "&"/);
  assert.throws(() => cmdSplit('"a\\" & b"'), /unquoted "&"/); // the \" closes the quoting as far as cmd is concerned
});

test('buildCommand', () => {
  const o = parseArgs(['stress', '--urls', 'https://a/x?y=1&z=2;https://b/', '--yes', '--header', "X: it's"]);
  assert.equal(
    buildCommand(o, 'bash'),
    `npx ${PKG} stress --urls 'https://a/x?y=1&z=2;https://b/' --yes --header 'X: it'\\''s'`,
  );
  assert.equal(
    buildCommand(o, 'powershell'),
    `npx '${PKG}' stress --urls 'https://a/x?y=1&z=2;https://b/' --yes --header 'X: it''s'`,
  );
  assert.equal(
    buildCommand(o, 'cmd'),
    `npx ${PKG} stress --urls "https://a/x?y=1&z=2;https://b/" --yes --header "X: it's"`,
  );
  assert.ok(buildCommand(o, 'bash', 'my-pkg@1.2.3').startsWith('npx my-pkg@1.2.3 stress '));
  assert.ok(buildCommand(o, 'bash', 'my pkg').startsWith("npx 'my pkg' stress "));
  for (const shell of SHELLS) {
    assert.doesNotMatch(buildCommand(parseArgs(['--urls', 'https://a/']), shell), /\n/);
  }
  assert.equal(buildCommand(parseArgs(['--urls', 'https://a/']), 'bash'), `npx ${PKG} load --urls https://a/`);
});

test('toArgv has no hard-coded flag list: it walks OPTION_SPECS', () => {
  const source = readFileSync(new URL('../src/core/command.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"`]--[a-z]/, 'no flag name literals in command.ts');
  const o: TestOptions = defaultOptions();
  assert.deepEqual(toArgv(o), ['load']);
});

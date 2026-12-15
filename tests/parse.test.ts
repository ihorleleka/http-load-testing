import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageError } from '../src/core/duration.ts';
import { defaultOptions, durationText, OPTION_SPECS, PROFILES } from '../src/core/options.ts';
import type { OptionSpec } from '../src/core/options.ts';
import { configPathOf, parseArgs, splitList, splitUrlList } from '../src/core/parse.ts';
import { VERSION } from '../src/core/types.ts';

const A = ['--urls', 'https://a/'];

function throwsUsage(argv: string[], pattern: RegExp, extra?: { config?: unknown }): void {
  assert.throws(() => parseArgs(argv, extra), (e: unknown) => {
    assert.ok(e instanceof UsageError, `expected UsageError, got ${String(e)}`);
    assert.match(e.message, pattern);
    return true;
  });
}

test('parses profile and overrides', () => {
  const o = parseArgs(['stress', '--max-users', '400', '--step-duration', '30s', '--slo-p95', '2s', '--yes', '--urls', 'https://a/']);
  assert.equal(o.profile, 'stress');
  assert.equal(o.maxUsers, 400);
  assert.equal(o.stepDurationMs, 30_000);
  assert.equal(o.sloP95Ms, 2000);
  assert.equal(o.yes, true);
});

test('defaults, --key=value, and unit defaults', () => {
  const o = parseArgs(A);
  assert.deepEqual(o, { ...defaultOptions(), urls: ['https://a/'] });
  assert.equal(o.profile, 'load');
  assert.equal(o.userAgent, `http-load-testing/${VERSION} (load-test)`);
  assert.deepEqual(o.report, ['console']);

  const p = parseArgs([...A, '--TIMEOUT=45', '--slo-p95=1500', '--progress', '10s', '--name=a=b']);
  assert.equal(p.timeoutMs, 45_000);
  assert.equal(p.sloP95Ms, 1500);
  assert.equal(p.progressIntervalMs, 10_000);
  assert.equal(p.name, 'a=b');
  assert.deepEqual(PROFILES, ['smoke', 'crawl', 'load', 'stress', 'spike', 'soak', 'custom']);
});

test('urls: separators', () => {
  const o = parseArgs(['--urls', ' https://a/1 ; https://a/2,https://a/3;; ']);
  assert.deepEqual(o.urls, ['https://a/1', 'https://a/2', 'https://a/3']);

  const r = parseArgs(['--urls', 'https://a/1;https://a/2', '--urls', 'https://a/3', '--urls', 'https://a/1,https://a/2']);
  assert.deepEqual(r.urls, ['https://a/1', 'https://a/2', 'https://a/3']);

  assert.deepEqual(splitList(' a ; b,c;; ,'), ['a', 'b', 'c']);
  assert.deepEqual(splitList('a b'), ['a b']);
  assert.deepEqual(splitList(' ;, '), []);
});

test('splitUrlList splits only at url boundaries', () => {
  // a comma inside a query string stays; the `;` before the next URL separates
  assert.deepEqual(splitUrlList('https://a/x?ids=1,2;https://b/'), ['https://a/x?ids=1,2', 'https://b/']);
  assert.deepEqual(splitUrlList('https://a/;https://b/,https://c/'), ['https://a/', 'https://b/', 'https://c/']);
  assert.deepEqual(splitUrlList('https://a/;'), ['https://a/']);
  assert.deepEqual(splitUrlList('https://a/; ,;  '), ['https://a/']);
  assert.deepEqual(splitUrlList('https://a/\nhttps://b/\r\n\r\nhttps://c/'), ['https://a/', 'https://b/', 'https://c/']);
  assert.deepEqual(splitUrlList(' https://a/ ,  HTTPS://b/ ;\thttp://c/'), ['https://a/', 'HTTPS://b/', 'http://c/']);
  assert.deepEqual(splitUrlList('a;b'), ['a;b']);
  assert.deepEqual(splitUrlList('https://a/x;jsessionid=1;https://b/'), ['https://a/x;jsessionid=1', 'https://b/']);
  assert.deepEqual(splitUrlList(' ;, '), []);
  assert.deepEqual(splitUrlList(''), []);

  const o = parseArgs(['--urls', 'https://a/x?ids=1,2;https://b/']);
  assert.deepEqual(o.urls, ['https://a/x?ids=1,2', 'https://b/']);
  assert.deepEqual(parseArgs(['--sitemap', 'https://a/s.xml?x=1,2,https://b/s.xml']).sitemaps, ['https://a/s.xml?x=1,2', 'https://b/s.xml']);
  throwsUsage(['--urls', 'a;b'], /--urls: 'a;b' is not a valid URL/);
});

test('urls survive shell-hostile characters', () => {
  const o = parseArgs(['--urls', 'https://a/x?y=1&z=2#f;https://b/$q']);
  assert.deepEqual(o.urls, ['https://a/x?y=1&z=2#f', 'https://b/$q']);
});

test('sitemap: same separators', () => {
  const o = parseArgs(['--sitemap', 'https://a/s.xml;https://b/s.xml', '--sitemap', 'https://c/s.xml']);
  assert.deepEqual(o.sitemaps, ['https://a/s.xml', 'https://b/s.xml', 'https://c/s.xml']);
  assert.deepEqual(o.urls, []);
});

test('target validation: none, both, ftp, not a url, empty', () => {
  throwsUsage([], /No target/);
  throwsUsage(['load'], /No target/);
  throwsUsage(['--urls', ' ; , '], /No target/);
  throwsUsage([...A, '--sitemap', 'https://a/s.xml'], /--urls and --sitemap/);
  throwsUsage(['--urls', 'ftp://x/file;https://a/'], /--urls: 'ftp:\/\/x\/file' must be an http/);
  throwsUsage(['--urls', 'https://a/', '--urls', 'ftp://x/file'], /--urls: 'ftp:\/\/x\/file' must be an http/);
  // a separator only splits before an http(s) URL, so these stay one item that `new URL` would accept: reject them by name
  throwsUsage(['--urls', 'https://a/;ftp://x/file'], /--urls: 'https:\/\/a\/;ftp:\/\/x\/file' looks like two addresses stuck together/);
  throwsUsage(['--urls', 'https://a/, ftp://x/file'], /--urls: 'https:\/\/a\/, ftp:\/\/x\/file' looks like two addresses/);
  throwsUsage(['--sitemap', 'https://a/s.xml;file:///c:/s.xml'], /--sitemap: 'https:\/\/a\/s\.xml;file:\/\/\/c:\/s\.xml' looks like two addresses/);
  throwsUsage(['--urls', 'https://a/, www.b.com'], /--urls: 'https:\/\/a\/, www\.b\.com' contains a space/);
  throwsUsage(['--urls', 'https://a/ https://b/'], /--urls: 'https:\/\/a\/ https:\/\/b\/' contains a space/);
  throwsUsage(['--urls', 'https://a/x\ty'], /contains a space/);
  throwsUsage(['--sitemap', 'https://a/s.xml www.b.com/s.xml'], /--sitemap: .* contains a space/);
  // still fine: commas / semicolons inside one URL, a trailing separator, and a list with a good item after a bad-looking one
  assert.deepEqual(parseArgs(['--urls', 'https://a/x?ids=1,2;https://b/']).urls, ['https://a/x?ids=1,2', 'https://b/']);
  assert.deepEqual(parseArgs(['--urls', 'https://a/x?ids=1;2,https://b/;']).urls, ['https://a/x?ids=1;2', 'https://b/']);
  assert.deepEqual(parseArgs(['--urls', 'https://a/x?next=http:%2F%2Fb/']).urls, ['https://a/x?next=http:%2F%2Fb/']);
  throwsUsage(['--urls', 'not a url'], /--urls: 'not a url' is not a valid URL/);
  throwsUsage(['--sitemap', 'localhost:3000/s.xml'], /--sitemap: 'localhost:3000\/s\.xml'/);
  throwsUsage(['--sitemap', 'file:///c:/s.xml'], /--sitemap: 'file:\/\/\/c:\/s\.xml'/);
});

test('--url and --site are not accepted; unknown option message is exact', () => {
  throwsUsage(['--url', 'https://a/'], /Unknown option/);
  throwsUsage(['--site', 'https://a/'], /Unknown option/);
  assert.throws(() => parseArgs([...A, '--x', '1']), { message: 'Unknown option --x. Use --help.' });
  assert.throws(() => parseArgs([...A, '--X=1']), { message: 'Unknown option --x. Use --help.' });
  assert.throws(() => parseArgs([...A, '-x']), { message: 'Unknown option -x. Use --help.' });
});

test('bad command lines', () => {
  throwsUsage([...A, '--users'], /Option --users needs a value/);
  throwsUsage([...A, 'stress', 'load'], /Unexpected argument 'load'/);
  throwsUsage([...A, '--http2=maybe'], /--http2/);
});

test('config merge', () => {
  const config = { users: 10, urls: ['https://a/'], duration: '2m', http2: true };
  const o = parseArgs(['--users', '77'], { config });
  assert.equal(o.users, 77);
  assert.equal(o.durationMs, 120_000);
  assert.equal(o.http2, true);
  assert.equal(o.urls.length, 1);
});

test('config: argv replaces a key, arrays repeat, profile and flags work, keys are case-insensitive', () => {
  const config = { Profile: 'Soak', urls: ['https://a/1', 'https://a/2'], header: ['A: 1', 'B: 2'], yes: true, quiet: false, think: 40 };
  const o = parseArgs(['--urls', 'https://z/'], { config });
  assert.equal(o.profile, 'soak');
  assert.deepEqual(o.urls, ['https://z/']);
  assert.deepEqual(o.headers, ['A: 1', 'B: 2']);
  assert.equal(o.yes, true);
  assert.equal(o.quiet, false);
  assert.deepEqual([o.thinkMinMs, o.thinkMaxMs], [40, 40]);
  assert.equal(parseArgs(['stress', ...A], { config }).profile, 'stress');
  assert.equal(parseArgs([...A, '--think-min', '5'], { config }).thinkMinMs, 5);
});

test('config: bad shapes are usage errors', () => {
  throwsUsage(A, /JSON object/, { config: [1] });
  throwsUsage(A, /JSON object/, { config: 'x' });
  throwsUsage(A, /'users' must be a string/, { config: { users: { a: 1 } } });
  throwsUsage(A, /Unknown option --nope/, { config: { nope: 1 } });
  throwsUsage(A, /--users/, { config: { users: 'many' } });
  assert.equal(parseArgs(A, { config: { name: null, users: [] } }).users, undefined);
});

test('configPathOf only extracts the path', () => {
  assert.equal(configPathOf(['stress', '--config', 'c.json']), 'c.json');
  assert.equal(configPathOf(['--config=a.json', '--config', 'b.json']), 'b.json');
  assert.equal(configPathOf(['stress', ...A]), undefined);
  assert.equal(configPathOf(['--header', '--config']), undefined);
  assert.throws(() => configPathOf(['--config']), UsageError);
  assert.throws(() => configPathOf(['--config=']), UsageError);
  // parseArgs accepts --config and does not read it
  assert.equal(parseArgs([...A, '--config', 'c.json']).users, undefined);
});

test('think', () => {
  const a = parseArgs([...A, '--think', '50']);
  assert.deepEqual([a.thinkMinMs, a.thinkMaxMs], [50, 50]);
  const b = parseArgs([...A, '--think-min', '10', '--think-max', '90']);
  assert.deepEqual([b.thinkMinMs, b.thinkMaxMs], [10, 90]);
  assert.equal(parseArgs([...A, '--think', '2s']).thinkMaxMs, 2000);
  assert.equal(parseArgs([...A, '--think', '0']).thinkMinMs, 0);
});

test('workers', () => {
  assert.equal(parseArgs([...A, '--workers', '4']).workers, 4);
  assert.equal(parseArgs([...A, '--workers', 'auto']).workers, 'auto');
  assert.equal(parseArgs([...A, '--workers', '64']).workers, 64);
  assert.equal(parseArgs(A).workers, 'auto');
  throwsUsage([...A, '--workers', '0'], /--workers/);
  throwsUsage([...A, '--workers', '65'], /--workers/);
  throwsUsage([...A, '--workers', 'many'], /--workers/);
  throwsUsage([...A, '--workers', '2.5'], /--workers/);
});

test('report: list, repeats, default, errors', () => {
  assert.deepEqual(parseArgs([...A, '--report', 'html,json,md']).report, ['html', 'json', 'md']);
  assert.deepEqual(parseArgs([...A, '--report', 'md', '--report=Console;md']).report, ['md', 'console']);
  assert.deepEqual(parseArgs([...A, '--report', 'html'], { config: { report: ['json'] } }).report, ['html']);
  throwsUsage([...A, '--report', 'pdf'], /--report: 'pdf'/);
  throwsUsage([...A, '--report', ' , '], /--report/);
  assert.equal(parseArgs([...A, '--no-color', '--ascii']).noColor, true);
  assert.equal(parseArgs([...A, '--no-color', '--ascii']).ascii, true);
});

test('stages, mode, model, base-url, repeatable text options', () => {
  const o = parseArgs([
    ...A, '--stage', '30@2m,30-50@3m', '--stages', '50@5m;10@1m', '--mode', 'HOTSPOT', '--model', 'open',
    '--base-url', 'https://staging/', '--include', 'a,b', '--exclude', '\\.pdf$', '--header', 'X: 1', '--header', 'Y: 2',
    '--error-marker', 'oops',
  ]);
  assert.deepEqual(o.stages, ['30@2m', '30-50@3m', '50@5m', '10@1m']);
  assert.equal(o.mode, 'hotspot');
  assert.equal(o.model, 'open');
  assert.equal(o.baseUrl, 'https://staging/');
  assert.deepEqual(o.include, ['a,b']);
  assert.deepEqual(o.exclude, ['\\.pdf$']);
  assert.deepEqual(o.headers, ['X: 1', 'Y: 2']);
  assert.deepEqual(o.errorMarkers, ['oops']);
  throwsUsage([...A, '--mode', 'fast'], /--mode: 'fast' is not one of random, sequential, hotspot/);
  throwsUsage([...A, '--model', 'x'], /--model/);
});

test('flags take no value but accept =false', () => {
  const o = parseArgs(['stress', '--yes', '--http2', '--raw', '--no-body-checks', '--quiet', ...A]);
  assert.deepEqual([o.yes, o.http2, o.raw, o.noBodyChecks, o.quiet], [true, true, true, true, true]);
  assert.equal(o.urls.length, 1); // the flag did not swallow the next token
  assert.equal(parseArgs([...A, '--http2=false']).http2, false);
  assert.equal(parseArgs([...A], { config: { http2: true } }).http2, true);
});

test('help bypasses target validation', () => {
  for (const argv of [['--help'], ['-h'], ['-?'], ['/?'], ['stress', '--help']]) {
    assert.equal(parseArgs(argv).help, true, argv.join(' '));
  }
  assert.equal(parseArgs(['--help', '--urls', 'ftp://x']).help, true);
  assert.equal(parseArgs(A).help, false);
});

test('range checks name the option', () => {
  const bad: [string, string][] = [
    ['--users', '-1'], ['--users', '1000001'], ['--users', '5.5'], ['--users', 'abc'], ['--users', ''],
    ['--rps', '-5'], ['--max-urls', '2000000'], ['--min-body-bytes', '-1'], ['--max-redirects', '-1'],
    ['--max-inflight', '1000001'], ['--step-users', '-3'], ['--seed', '2147483648'], ['--seed', '-2147483649'],
    ['--slo-errors', '100.5'], ['--slo-errors', '-1'], ['--slo-errors', 'x'], ['--abort-errors', '101'],
    ['--duration', '0s'], ['--duration', '8d'], ['--duration', '169h'], ['--duration', 'soon'], ['--timeout', '0'],
    ['--step-duration', '0'], ['--progress', '0'], ['--slo-p95', '0'], ['--ramp', '10000h'], ['--start-duration', '999h'],
    ['--think', '8d'], ['--think-max', '1000000h'],
  ];
  for (const [flag, value] of bad) {
    throwsUsage([...A, flag, value], new RegExp(`${flag}\\b`), undefined);
  }
});

test('range checks accept the edges', () => {
  const o = parseArgs([
    ...A, '--users', '0', '--rps', '1000000', '--seed', '-2147483648', '--slo-errors', '0', '--abort-errors', '100',
    '--duration', '168h', '--ramp', '0', '--start-duration', '0s', '--think-min', '0',
    '--max-urls', '0', '--slo-errors', '0.5',
  ]);
  assert.equal(o.users, 0);
  assert.equal(o.rps, 1_000_000);
  assert.equal(o.seed, -2_147_483_648);
  assert.equal(o.abortErrorPct, 100);
  assert.equal(o.sloErrorPct, 0.5);
  assert.equal(o.durationMs, 604_800_000);
  assert.equal(o.rampMs, 0);
  assert.equal(o.startDurationMs, 0);
  assert.equal(o.thinkMinMs, 0);
  assert.equal(o.maxUrls, 0);
  assert.equal(Object.is(parseArgs([...A, '--users=-0']).users, 0), true);
});

// ---- schema / parser drift guards ----

function sample(spec: OptionSpec): string[] {
  if (spec.key === 'urls') return ['--urls', 'https://a/1;https://a/2'];
  if (spec.key === 'sitemap') return ['--sitemap', 'https://a/s.xml'];
  if (spec.key === 'config') return ['--config', 'c.json'];
  if (spec.key === 'workers') return ['--workers', '2'];
  if (spec.key === 'report') return ['--report', 'html,md'];
  if (spec.kind === 'flag') return [`--${spec.key}`];
  const value: Record<string, string> = {
    int: '5', number: '5', duration: '5s', durationMs: '5', string: 'x', enum: spec.choices?.[0] ?? 'x', workers: '2',
  };
  return [`--${spec.key}`, value[spec.kind]];
}

test('every OPTION_SPECS key is accepted by parseArgs', () => {
  const keys = new Set<string>();
  for (const spec of OPTION_SPECS) {
    assert.ok(!keys.has(spec.key), `duplicate key ${spec.key}`);
    keys.add(spec.key);
    const target = spec.key === 'urls' || spec.key === 'sitemap' ? [] : A;
    assert.doesNotThrow(() => parseArgs([...target, ...sample(spec)]), `--${spec.key}`);
    for (const alias of spec.aliases ?? []) {
      assert.doesNotThrow(() => parseArgs([...target, `--${alias}`, 'x@1m']), `--${alias}`);
    }
  }
  for (const key of [
    'urls', 'sitemap', 'workers', 'report', 'no-color', 'ascii', 'config', 'yes', 'help', 'raw', 'quiet', 'name', 'site-label',
    'base-url', 'include', 'exclude', 'max-urls', 'seed', 'mode', 'model', 'users', 'start-users', 'start-rps', 'start-duration',
    'stage', 'max-users', 'step-users', 'max-rps', 'rps', 'step-rps', 'duration', 'ramp', 'step-duration', 'think', 'think-min',
    'think-max', 'timeout', 'http2', 'max-redirects', 'user-agent', 'header', 'no-body-checks', 'min-body-bytes', 'error-marker', 'expect-text',
    'max-inflight', 'slo-p95', 'slo-errors', 'abort-errors', 'out', 'progress',
  ]) {
    assert.ok(keys.has(key), `missing spec ${key}`);
  }
  assert.equal(keys.size, 51);
});

test('spec.read inverts spec.apply, and defaults read back as defaults', () => {
  for (const spec of OPTION_SPECS) {
    if (!spec.read) {
      assert.ok(['config', 'think'].includes(spec.key), `${spec.key} has no read`);
      continue;
    }
    const target = spec.key === 'urls' || spec.key === 'sitemap' ? [] : A;
    const o = parseArgs([...target, ...sample(spec)]);
    const written = spec.read(o);
    assert.ok(written.length > 0, `--${spec.key} reads back something`);

    // replay what toArgv will do: one value joined, or one occurrence per entry
    const replay = spec.joinWith !== undefined ? [written.join(spec.joinWith)] : written;
    const again = defaultOptions();
    replay.forEach((text, i) => {
      if (spec.kind === 'flag') {
        assert.equal(text, 'true');
        spec.apply(again, 'true', i === 0);
      } else {
        spec.apply(again, text, i === 0);
      }
    });
    assert.deepEqual(spec.read(again), written, `--${spec.key} round trip`);
  }
});

test('what every spec reads for the default options', () => {
  const expected: Record<string, string[]> = {
    urls: [], sitemap: [], 'base-url': [], include: [], exclude: [], 'max-urls': [], seed: ['12345'], mode: [],
    model: [], users: [], 'start-users': [], 'start-rps': [], 'start-duration': [], stage: [], 'max-users': [],
    'step-users': [], rps: [], 'max-rps': [], 'step-rps': [], duration: [], ramp: [], 'step-duration': [],
    'think-min': [], 'think-max': [], workers: ['auto'],
    'slo-p95': ['3s'], 'slo-errors': ['1'], 'abort-errors': ['50'], yes: [],
    timeout: ['30s'], http2: [], 'max-redirects': ['10'], 'user-agent': [`http-load-testing/${VERSION} (load-test)`],
    header: [], 'no-body-checks': [], 'min-body-bytes': ['2000'], 'error-marker': [], 'expect-text': [], 'max-inflight': ['5000'],
    report: ['console'], out: ['reports'], name: [], 'site-label': [], raw: [], quiet: [], 'no-color': [], ascii: [],
    progress: ['5s'], help: [],
  };
  const defaults = defaultOptions();
  const actual = Object.fromEntries(OPTION_SPECS.filter((s) => s.read).map((s) => [s.key, s.read?.(defaults)]));
  assert.deepEqual(actual, expected);
  assert.deepEqual(OPTION_SPECS.filter((s) => !s.read).map((s) => s.key), ['think', 'config']);
});

test('fractional percentages read back without an exponent and replay through apply', () => {
  const slo = OPTION_SPECS.find((s) => s.key === 'slo-errors')!;
  const abort = OPTION_SPECS.find((s) => s.key === 'abort-errors')!;
  for (const text of ['0.0000001', '0.5', '99.99', '0.000001234', '100', '0']) {
    const o = parseArgs([...A, '--slo-errors', text, '--abort-errors', text]);
    for (const spec of [slo, abort]) {
      const written = spec.read!(o);
      assert.equal(written.length, 1);
      assert.doesNotMatch(written[0], /e/i, `--${spec.key} ${text}`);
      const again = defaultOptions();
      spec.apply(again, written[0], true);
      assert.deepEqual(spec.read!(again), written, `--${spec.key} ${text}`);
    }
    assert.equal(o.sloErrorPct, Number(text));
  }
  const tiny = parseArgs([...A, '--slo-errors', '0.0000001']);
  assert.equal(tiny.sloErrorPct, 1e-7);
  assert.deepEqual(slo.read!(tiny), ['0.0000001']);
});

test('durationText picks the largest exact unit', () => {
  assert.equal(durationText(120_000), '2m');
  assert.equal(durationText(90_000), '90s');
  assert.equal(durationText(1500), '1500ms');
  assert.equal(durationText(3_600_000), '1h');
  assert.equal(durationText(0), '0s');
});

test('help text exists for every option', () => {
  for (const spec of OPTION_SPECS) {
    assert.ok(spec.help.length > 10, spec.key);
    assert.ok(['target', 'shape', 'criteria', 'http', 'output'].includes(spec.group), spec.key);
  }
  assert.equal(OPTION_SPECS.find((s) => s.key === 'yes')?.safety, true);
});

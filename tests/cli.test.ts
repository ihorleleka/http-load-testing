import assert from 'node:assert/strict';
import { execFile, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { OPTION_SPECS } from '../src/core/options.ts';
import { parseArgs } from '../src/core/parse.ts';
import { headerLines } from '../src/cli/header.ts';
import { USAGE } from '../src/cli/help.ts';
import { runCli } from '../src/cli/run.ts';
import type { CliIo } from '../src/cli/run.ts';
import { prepare } from '../src/engine/index.ts';
import { createTheme } from '../src/report/console/ansi.ts';
import { FakeSite } from './helpers/fake-site.ts';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '..');
const ESC = '\u001b';
const SGR = /\u001b\[[0-9;]*m/;
const CURSOR_HIDE = `${ESC}[?25l`;
const CURSOR_SHOW = `${ESC}[?25h`;

interface Result {
  code: number;
  out: string;
  err: string;
  /** Every write in order: `[channel, text]`. */
  events: Array<['out' | 'err', string]>;
}

interface RunOptions {
  isTty?: boolean;
  columns?: number;
  env?: Record<string, string | undefined>;
  /** Answers handed out by `readLine`, in order; `undefined` entries mean end of input. */
  answers?: Array<string | undefined>;
  signal?: AbortSignal;
}

async function run(argv: string[], o: RunOptions = {}): Promise<Result> {
  const events: Result['events'] = [];
  const answers = [...(o.answers ?? [])];
  const io: CliIo = {
    out: (s) => events.push(['out', s]),
    err: (s) => events.push(['err', s]),
    isTty: o.isTty ?? false,
    columns: o.columns,
    env: o.env ?? {},
    readLine: async () => answers.shift(),
  };
  const code = await runCli(argv, io, o.signal ?? new AbortController().signal);
  const text = (channel: 'out' | 'err'): string => events.filter((e) => e[0] === channel).map((e) => e[1]).join('');
  return { code, out: text('out'), err: text('err'), events };
}

async function withSite<T>(fn: (site: FakeSite) => Promise<T>): Promise<T> {
  const site = await FakeSite.start();
  try {
    return await fn(site);
  } finally {
    await site.close();
  }
}

let work: string;
let originalCwd: string;

before(() => {
  originalCwd = process.cwd();
  work = mkdtempSync(join(tmpdir(), 'hlt-cli-'));
  process.chdir(work);
});

after(() => {
  process.chdir(originalCwd);
  rmSync(work, { recursive: true, force: true });
});

const ok = (site: FakeSite, ...n: number[]): string => n.map((i) => `${site.baseUrl}/ok/${i}`).join(';');

describe('help and usage errors', () => {
  test('--help prints the usage, mentions every option, fits 100 columns and uses no escape sequences', async () => {
    const r = await run(['--help']);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    for (const spec of OPTION_SPECS) assert.ok(r.out.includes(`--${spec.key}`), `--${spec.key} is not in the help`);
    for (const line of r.out.split('\n')) assert.ok(line.length <= 100, `line wider than 100: ${line}`);
    assert.ok(!r.out.includes(ESC));
    assert.equal(r.out.trimEnd(), USAGE);
    for (const word of ['smoke', 'stress', 'EXIT CODES', 'EXAMPLES', '130', '--sitemap', '--urls', '--report html,md', '--rps']) {
      assert.ok(r.out.includes(word), `help lacks ${word}`);
    }
    assert.ok((r.out.match(/^ {2}# /gm) ?? []).length >= 6, 'at least 6 examples');
  });

  test('-h works, and --help wins over a missing config file or missing target', async () => {
    assert.equal((await run(['-h'])).code, 0);
    assert.equal((await run(['--help', '--config', 'nope.json'])).code, 0);
    assert.equal((await run(['stress', '--help'])).code, 0);
  });

  test('every documented example parses', () => {
    const examples = [...USAGE.slice(USAGE.indexOf('\nEXAMPLES\n')).matchAll(/^ {2}(http-load-testing .*(?:\n {6}.*)*)$/gm)].map((m) => m[1]!.replace(/\n\s+/g, ' '));
    assert.ok(examples.length >= 6);
    for (const line of examples) {
      const argv = line.replace(/^http-load-testing /, '').match(/"[^"]*"|\S+/g)!.map((t) => t.replace(/^"|"$/g, ''));
      assert.doesNotThrow(() => parseArgs(argv), line);
    }
  });

  test('a usage error prints `Error: ...` and the hint on stderr, nothing on stdout, and returns 64', async () => {
    const cases: Array<[string[], RegExp]> = [
      [[], /No target given/],
      [['--urls', 'https://a.example/', '--sitemap', 'https://a.example/sitemap.xml'], /cannot be combined/],
      [['--nope', '--urls', 'https://a.example/'], /--nope/],
      [['--urls', 'https://a.example/', '--report', 'pdf'], /pdf/],
      [['custom', '--urls', 'https://a.example/'], /--stage/],
      [['--urls', 'https://a.example/', '--workers'], /--workers/],
    ];
    for (const [argv, pattern] of cases) {
      const r = await run(argv);
      assert.equal(r.code, 64, argv.join(' '));
      assert.equal(r.out, '', argv.join(' '));
      assert.match(r.err, /^Error: /);
      assert.match(r.err, pattern);
      assert.match(r.err, /Run with --help for usage\.\n$/);
    }
  });

  test('--config: a missing file, invalid JSON and a JSON file with comments are usage errors', async () => {
    const missing = await run(['--config', join(work, 'missing.json')]);
    assert.equal(missing.code, 64);
    assert.match(missing.err, /Error: --config: cannot read .*does not exist/);

    writeFileSync(join(work, 'bad.json'), '{ "urls": ');
    const bad = await run(['--config', 'bad.json']);
    assert.equal(bad.code, 64);
    assert.match(bad.err, /not valid JSON/);
    assert.doesNotMatch(bad.err, /Comments/);

    writeFileSync(join(work, 'comment.json'), '{\n  // the site\n  "urls": "https://a.example/"\n}');
    const comment = await run(['--config', 'comment.json']);
    assert.equal(comment.code, 64);
    assert.match(comment.err, /Comments are not supported in JSON/);
  });

  test('--config supplies the options and the command line wins', async () => {
    await withSite(async (site) => {
      writeFileSync(join(work, 'ok.json'), `\uFEFF${JSON.stringify({ profile: 'smoke', urls: ok(site, 1, 2), users: 5, workers: 1 })}`);
      const r = await run(['--config', 'ok.json', '--users', '1', '--quiet']);
      assert.equal(r.code, 0, r.err + r.out);
      assert.equal(site.requests, 2);
    });
  });
});

describe('runs', () => {
  test('a healthy crawl passes, prints header, report and verdict, and writes no file', async () => {
    await withSite(async (site) => {
      const before = readdirSync(work).sort();
      const r = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap.xml`, '--workers', '2']);
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(r.out, /^PASS: /m);
      assert.match(r.out, /P A S S/);
      assert.ok(r.out.includes('Full sitemap coverage test'), 'header names the profile');
      assert.ok(r.out.includes('7 URLs'));
      assert.equal(r.err, '');
      assert.deepEqual(readdirSync(work).sort(), before, 'nothing was written to the working directory');
      assert.ok(!r.out.includes(ESC), 'no escape sequence without a TTY');
    });
  });

  test('--report html,json,md --out writes the three files and lists them in the console report', async () => {
    await withSite(async (site) => {
      const out = join(work, 'files');
      const r = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap.xml`, '--workers', '1', '--report', 'html,json,md', '--out', out]);
      assert.equal(r.code, 0, r.err + r.out);
      const folders = readdirSync(out);
      assert.equal(folders.length, 1);
      assert.match(folders[0]!, /^crawl-\d{8}-\d{6}$/);
      assert.deepEqual(readdirSync(join(out, folders[0]!)).sort(), ['report.html', 'report.md', 'results.json']);
      for (const name of ['report.md', 'report.html', 'results.json']) assert.ok(r.out.includes(name), `${name} is listed`);
      assert.ok(r.out.includes(join('files', folders[0]!, 'report.md')), 'paths below the working directory are shown relative');
      assert.ok(!r.out.includes(work), 'the relative path is shown, not the absolute one');
    });
  });

  test('a bad crawl fails (2) and names the redirect-loop URLs', async () => {
    await withSite(async (site) => {
      const r = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap-bad.xml`, '--workers', '2']);
      assert.equal(r.code, 2);
      assert.ok(r.out.includes(`${site.baseUrl}/loop-a`), r.out);
      assert.ok(r.out.includes(`${site.baseUrl}/self`), r.out);
      assert.match(r.out, /^FAIL: /m);
    });
  });

  test('--quiet prints only the verdict line (and the files line), keeps the exit code, and uses stdout only', async () => {
    await withSite(async (site) => {
      const good = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap.xml`, '--workers', '1', '--quiet']);
      assert.equal(good.code, 0);
      assert.equal(good.out.trimEnd().split('\n').length, 1, good.out);
      assert.match(good.out, /^PASS: /);

      const out = join(work, 'quiet-files');
      const bad = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap-bad.xml`, '--workers', '1', '--quiet', '--report', 'json', '--out', out]);
      assert.equal(bad.code, 2);
      const lines = bad.out.trimEnd().split('\n');
      assert.equal(lines.length, 2, bad.out);
      assert.match(lines[0]!, /^FAIL: /);
      assert.match(lines[1]!, /^Report files: .*results\.json$/);
      assert.ok(!bad.out.includes('LATENCY'));
      assert.equal(bad.err, '');
    });
  });

  test('a TTY run hides the cursor first and shows it exactly once at the end; colour is used', async () => {
    await withSite(async (site) => {
      const r = await run(['crawl', '--urls', ok(site, 1, 2), '--workers', '1'], { isTty: true, columns: 100 });
      assert.equal(r.code, 0, r.err);
      const hide = r.out.indexOf(CURSOR_HIDE);
      const show = r.out.indexOf(CURSOR_SHOW);
      assert.ok(hide >= 0 && show > hide, 'hide before show');
      assert.equal(r.out.split(CURSOR_HIDE).length - 1, 1);
      assert.equal(r.out.split(CURSOR_SHOW).length - 1, 1);
      assert.ok(r.out.indexOf('Full URL list') < hide, 'the header comes before the dashboard');
      assert.ok(SGR.test(r.out), 'colour sequences');
      assert.ok(r.out.indexOf('LATENCY') > show, 'the final report comes after the cursor is back');
    });
  });

  test('NO_COLOR and --no-color keep the TTY dashboard free of colour codes', async () => {
    await withSite(async (site) => {
      for (const [argv, env] of [
        [['crawl', '--urls', ok(site, 1, 2), '--workers', '1'], { NO_COLOR: '1' }],
        [['crawl', '--urls', ok(site, 1, 2), '--workers', '1', '--no-color'], {}],
      ] as const) {
        const r = await run([...argv], { isTty: true, columns: 100, env });
        assert.equal(r.code, 0, r.err);
        assert.ok(!SGR.test(r.out), 'no colour sequence');
        assert.ok(r.out.includes(CURSOR_HIDE), 'the dashboard still redraws in place');
      }
    });
  });

  test('without a TTY the output has no escape sequence at all, not even with progress lines', async () => {
    await withSite(async (site) => {
      const r = await run(['custom', '--urls', ok(site, 1, 2), '--stage', '2@2s', '--think', '100', '--workers', '1', '--progress', '500ms']);
      assert.equal(r.code, 0, r.err);
      assert.ok(!r.out.includes(ESC) && !r.err.includes(ESC));
      assert.match(r.out, /\[00:00:0\d\/00:00:0\d\]/, 'plain progress lines');
    });
  });

  test('a user abort in the middle of a run still prints the report and returns 130', async () => {
    await withSite(async (site) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('Interrupted')), 1200);
      const r = await run(['load', '--urls', ok(site, 1, 2), '--users', '2', '--ramp', '0', '--duration', '30s', '--think', '100', '--workers', '1', '--report', 'json', '--out', join(work, 'aborted')], {
        signal: controller.signal,
      });
      assert.equal(r.code, 130, r.err + r.out);
      assert.ok(r.out.includes('LATENCY'), 'the report is printed');
      assert.ok(r.out.includes('Stopped by the user'));
      assert.equal(readdirSync(join(work, 'aborted')).length, 1, 'requested files are still written');
      assert.ok(site.requests > 0);
    });
  });

  test('an abort before the run starts: 130, no request is made', async () => {
    await withSite(async (site) => {
      const early = new AbortController();
      early.abort();
      const urls = await run(['load', '--urls', ok(site, 1), '--workers', '1'], { signal: early.signal });
      assert.equal(urls.code, 130);
      assert.ok(urls.out.length > 0);

      const sitemap = await run(['load', '--sitemap', `${site.baseUrl}/sitemap.xml`], { signal: early.signal });
      assert.equal(sitemap.code, 130);
      assert.match(sitemap.out, /Cancelled\./);
      assert.equal(site.requests, 0);
    });
  });

  test('an unwritable --out: the console report is printed first, the error is one clear line, the code is 2', async () => {
    await withSite(async (site) => {
      const blocker = join(work, 'blocker');
      writeFileSync(blocker, 'a file where a folder is needed');
      const r = await run(['crawl', '--urls', ok(site, 1, 2), '--workers', '1', '--report', 'md', '--out', join(blocker, 'sub')]);
      assert.equal(r.code, 2);
      assert.match(r.err, /^Could not write the report files: Cannot write reports to .*blocker/);
      assert.doesNotMatch(r.err, /\n\s+at /, 'no stack trace');
      assert.equal(r.err.trimEnd().split('\n').length, 1);
      assert.ok(r.out.includes('LATENCY') && /^PASS: /m.test(r.out), 'the report was printed');
      assert.equal(r.events.at(-1)![0], 'err', 'the error comes after the console report');
      assert.ok(!r.out.includes('FILES'), 'nothing is listed as written');
    });
  });

  test('a write failure does not hide a worse verdict', async () => {
    await withSite(async (site) => {
      const blocker = join(work, 'blocker');
      const r = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap-bad.xml`, '--workers', '1', '--report', 'json', '--out', join(blocker, 'x'), '--quiet']);
      assert.equal(r.code, 2);
      assert.match(r.err, /Could not write the report files/);
    });
  });

  test('sitemap problems show up in the header as warnings while the run goes on', async () => {
    await withSite(async (site) => {
      const r = await run(['crawl', '--sitemap', `${site.baseUrl}/sitemap.xml;${site.baseUrl}/not-a-sitemap`, '--workers', '1']);
      assert.equal(r.code, 0, r.err + r.out);
      const header = r.out.slice(0, r.out.indexOf('\n\n'));
      assert.match(header, /2 sitemaps \(7 URLs\)/);
      assert.match(header, /⚠ .*not-a-sitemap/);
    });
  });
});

describe('heavy profiles', () => {
  test('stress without --yes and without a TTY: 64 and nothing is requested, not even a sitemap', async () => {
    await withSite(async (site) => {
      for (const target of [['--urls', ok(site, 1)], ['--sitemap', `${site.baseUrl}/sitemap.xml`]]) {
        for (const profile of ['stress', 'spike', 'soak']) {
          const r = await run([profile, ...target]);
          assert.equal(r.code, 64, profile);
          assert.equal(r.out, '');
          assert.match(r.err, new RegExp(`'${profile}' profile generates heavy load against 127\\.0\\.0\\.1`));
          assert.match(r.err, /--yes/);
        }
      }
      assert.equal(site.requests, 0);
    });
  });

  test('on a TTY the prompt is shown; anything but exactly YES cancels with 130', async () => {
    await withSite(async (site) => {
      for (const answer of ['no', 'yes', '', undefined]) {
        const r = await run(['stress', '--urls', ok(site, 1)], { isTty: true, answers: [answer] });
        assert.equal(r.code, 130, `answer ${String(answer)}`);
        assert.ok(r.out.includes('Type YES to continue: '));
        assert.ok(r.out.includes('127.0.0.1'), 'the warning names the host');
        assert.match(r.out, /Cancelled\./);
      }
      assert.equal(site.requests, 0);
    });
  });

  test('Ctrl+C at the prompt cancels with 130', async () => {
    await withSite(async (site) => {
      const controller = new AbortController();
      const never = new Promise<string | undefined>(() => {});
      const events: string[] = [];
      const io: CliIo = { out: (s) => events.push(s), err: () => {}, isTty: true, env: {}, readLine: () => never };
      setTimeout(() => controller.abort(), 200);
      assert.equal(await runCli(['stress', '--urls', ok(site, 1)], io, controller.signal), 130);
      assert.ok(events.join('').includes('Cancelled.'));
      assert.equal(site.requests, 0);
    });
  });

  test('YES proceeds (a one-step stress), and --yes skips the prompt', async () => {
    await withSite(async (site) => {
      const shape = ['--max-users', '2', '--step-users', '2', '--step-duration', '1s', '--think', '50', '--workers', '1', '--quiet'];
      const typed = await run(['stress', '--urls', ok(site, 1, 2), ...shape], { isTty: true, answers: ['YES'] });
      assert.ok(typed.code === 0 || typed.code === 1, `${typed.code}: ${typed.out}${typed.err}`);
      assert.ok(typed.out.includes('Type YES to continue: '));
      assert.ok(site.requests > 0);

      const before = site.requests;
      const flagged = await run(['stress', '--urls', ok(site, 1, 2), ...shape, '--yes']);
      assert.ok(flagged.code === 0 || flagged.code === 1, `${flagged.code}: ${flagged.out}${flagged.err}`);
      assert.ok(!flagged.out.includes('Type YES'));
      assert.ok(site.requests > before);
    });
  });
});

describe('header', () => {
  test('it is compact for a normal profile and never lists more than 12 phases for a long ladder', async () => {
    const quiet = { log: () => {} };
    const theme = createTheme({ isTty: false, noColorEnv: false, noColorFlag: false, ascii: false });

    const load = await prepare(parseArgs(['load', '--urls', 'https://a.example/;https://b.example/']), 'x', quiet.log, new AbortController().signal);
    const loadLines = headerLines(theme, load);
    assert.ok(loadLines.length >= 4 && loadLines.length <= 8, loadLines.join('\n'));
    assert.match(loadLines.join('\n'), /Targets +p95 ≤ 3\.00 s, errors ≤ 1%/);
    assert.match(loadLines.join('\n'), /protective stop when more than 50% of requests fail over the last 20 s/);

    const ladder = await prepare(parseArgs(['stress', '--urls', 'https://a.example/', '--max-users', '1000', '--step-users', '10']), 'x', quiet.log, new AbortController().signal);
    const lines = headerLines(theme, ladder);
    assert.ok(lines.length <= 14, `${lines.length} lines`);
    assert.ok(lines.filter((l) => /Step \d+|Recovery/.test(l)).length <= 12);
    assert.match(lines.join('\n'), /\+\d+ more steps/);
    for (const line of lines) assert.ok(line.length <= theme.width, line);
  });
});

describe('the built command', () => {
  before(
    () => {
      execSync('npm run build', { cwd: ROOT, stdio: 'pipe' });
    },
    { timeout: 180_000 },
  );

  const bin = join(ROOT, 'dist', 'cli', 'main.js');
  const node = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    execFileAsync(process.execPath, [bin, ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, NO_COLOR: undefined } }).then(
      (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }),
    );

  test('package.json bin points at dist/cli/main.js, which starts with a node shebang', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    assert.equal(pkg.bin['http-load-testing'], 'dist/cli/main.js');
    assert.ok(existsSync(bin));
    assert.ok(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n'));
  });

  test('--help exits 0 and prints the usage', async () => {
    const r = await node(['--help']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes('EXIT CODES'));
    assert.ok(!r.stdout.includes(ESC));
  });

  test('a quiet crawl of the fake site exits 0 and prints the verdict line without escape sequences', async () => {
    await withSite(async (site) => {
      const r = await node(['crawl', '--urls', `${site.baseUrl}/ok/1`, '--workers', '1', '--quiet']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^PASS: /m);
      assert.ok(!r.stdout.includes(ESC));
      assert.equal(r.stderr, '');
    });
  });

  test('an unknown option exits 64 and stderr names it', async () => {
    const r = await node(['--nope']);
    assert.equal(r.code, 64);
    assert.match(r.stderr, /--nope/);
    assert.equal(r.stdout, '');
  });

  test('stress without --yes and without a TTY exits 64 before any request', async () => {
    await withSite(async (site) => {
      const r = await node(['stress', '--urls', `${site.baseUrl}/ok/1`]);
      assert.equal(r.code, 64);
      assert.equal(site.requests, 0);
    });
  });
});

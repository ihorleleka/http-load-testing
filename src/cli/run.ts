/**
 * `runCli`: everything the `http-load-testing` command does, with the process wiring (stdout, stdin, signals) left to
 * `main.ts` so that tests can drive it with a fake `CliIo`. Flow: parse -> help -> theme -> plan check -> prepare ->
 * header -> confirmation (stress, spike, soak) -> run with the live view -> analyse -> report files -> console report.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { buildCommand } from '../core/command.ts';
import { UsageError } from '../core/duration.ts';
import { buildPlan } from '../core/plan.ts';
import { configPathOf, parseArgs } from '../core/parse.ts';
import type { TestOptions } from '../core/types.ts';
import { analyze, hostOf, prepare, runLoad, verdictLabel } from '../engine/index.ts';
import type { RunData, Verdict } from '../engine/index.ts';
import { createTheme, paint } from '../report/console/ansi.ts';
import { renderFinalReport } from '../report/console/final.ts';
import { createLiveView, LiveRenderer } from '../report/console/live.ts';
import { sanitize } from '../report/sanitize.ts';
import { paintTone, txt } from '../report/console/widgets.ts';
import type { Style } from '../report/console/widgets.ts';
import { writeReports } from '../report/writer.ts';
import { headerLines } from './header.ts';
import { USAGE } from './help.ts';

export interface CliIo {
  /** Everything meant for people: header, dashboard, report. */
  out: (s: string) => void;
  /** Errors and usage mistakes. */
  err: (s: string) => void;
  /** Whether `out` is an interactive terminal (live dashboard, colour, confirmation prompt). */
  isTty: boolean;
  columns?: number;
  env: Record<string, string | undefined>;
  /** One line typed by the user, or undefined at end of input. Only called to confirm a heavy profile. */
  readLine: () => Promise<string | undefined>;
}

export const EXIT_PASS = 0;
export const EXIT_WARN = 1;
export const EXIT_FAIL = 2;
export const EXIT_USAGE = 64;
export const EXIT_CANCELLED = 130;

const HEAVY_PROFILES: readonly string[] = ['stress', 'spike', 'soak'];

const VERDICT_TONE: Readonly<Record<Verdict, Style>> = { pass: 'good', warn: 'warn', fail: 'bad', 'limit-found': 'accent' };

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function usageError(io: CliIo, message: string): number {
  io.err(`Error: ${sanitize(message)}\nRun with --help for usage.\n`);
  return EXIT_USAGE;
}

/** Reads and parses the `--config` file. Throws a UsageError that names the file. */
function readConfig(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new UsageError(`--config: cannot read '${path}': ${code === 'ENOENT' ? 'the file does not exist' : reasonOf(e)}.`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    const withoutStrings = text.replace(/"(?:[^"\\\r\n]|\\.)*"/g, '""');
    const comments = /\/\/|\/\*/.test(withoutStrings) ? ' Comments are not supported in JSON.' : '';
    throw new UsageError(`--config: '${path}' is not valid JSON (${reasonOf(e)}).${comments}`);
  }
}

/** The options of a command line without its config file; undefined when it does not parse. */
function parseBare(argv: readonly string[]): TestOptions | undefined {
  try {
    return parseArgs(argv);
  } catch {
    return undefined;
  }
}

/** Host of the first thing the user pointed at (before any request is made). */
function hostFromOptions(o: TestOptions): string {
  for (const text of [o.baseUrl, o.urls[0], o.sitemaps[0]]) {
    if (text === undefined) continue;
    try {
      return new URL(text).hostname;
    } catch {
      // try the next one
    }
  }
  return 'the target';
}

/** Resolves with `p`'s value, or undefined as soon as `signal` aborts (or `p` fails). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const finish = (v: T | undefined): void => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const onAbort = (): void => finish(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(finish, () => finish(undefined));
  });
}

/** Relative to the working directory when the file is below it, otherwise absolute. */
function displayPath(file: string): string {
  const rel = relative(process.cwd(), file);
  return rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? file : rel;
}

function verdictCode(v: Verdict): number {
  return v === 'fail' ? EXIT_FAIL : v === 'warn' ? EXIT_WARN : EXIT_PASS;
}

/**
 * Runs the command and returns the exit code: 0 pass / limit found, 1 warnings, 2 failed, 64 usage error,
 * 130 stopped by the user or confirmation declined. `signal` is the user's abort (Ctrl+C).
 */
export async function runCli(argv: string[], io: CliIo, signal: AbortSignal): Promise<number> {
  const say = (s = ''): void => io.out(`${s}\n`);

  // ---- parse -------------------------------------------------------------------------------------------------------
  let options: TestOptions;
  try {
    if (parseBare(argv)?.help === true) {
      say(USAGE);
      return EXIT_PASS;
    }
    const configPath = configPathOf(argv);
    options = parseArgs(argv, configPath === undefined ? {} : { config: readConfig(configPath) });
    if (options.help) {
      say(USAGE);
      return EXIT_PASS;
    }
    const plan = buildPlan(options); // a bad shape is a usage error before anything is fetched
    if (HEAVY_PROFILES.includes(plan.profile) && !options.yes && !io.isTty) {
      io.err(
        `The '${plan.profile}' profile generates heavy load against ${sanitize(hostFromOptions(options))}. ` +
          'Nothing was requested. Re-run with --yes to confirm that you own the site or may test it, ' +
          'or run it from a terminal and type YES when asked.\nRun with --help for usage.\n',
      );
      return EXIT_USAGE;
    }
  } catch (e) {
    if (e instanceof UsageError) return usageError(io, e.message);
    throw e;
  }

  // ---- theme and targets -------------------------------------------------------------------------------------------
  const theme = createTheme({
    isTty: io.isTty,
    columns: io.columns,
    noColorEnv: (io.env.NO_COLOR ?? '') !== '',
    noColorFlag: options.noColor,
    ascii: options.ascii,
  });
  const p = paint(theme);

  if (!options.quiet && options.sitemaps.length > 0) {
    say(p.dim(`Loading ${options.sitemaps.length === 1 ? 'the sitemap' : `${options.sitemaps.length} sitemaps`}${theme.ascii ? '...' : '…'}`));
  }
  let run: RunData;
  try {
    const shell = process.platform === 'win32' ? 'powershell' : 'bash';
    run = await prepare(options, buildCommand(options, shell), undefined, signal);
  } catch (e) {
    if (signal.aborted) {
      say('Cancelled.');
      return EXIT_CANCELLED;
    }
    if (e instanceof UsageError) return usageError(io, e.message);
    throw e;
  }

  if (!options.quiet) {
    for (const line of headerLines(theme, run)) say(line);
  }

  // ---- confirmation for heavy profiles -----------------------------------------------------------------------------
  if (HEAVY_PROFILES.includes(run.plan.profile) && !options.yes) {
    const warn = `${theme.ascii ? '!' : '⚠'} This will generate heavy load against ${txt(theme, hostOf({ run }))}. Only test sites you own or have permission to test.`;
    say(p.warn(warn));
    io.out('Type YES to continue: ');
    const answer = await untilAborted(io.readLine(), signal);
    if (answer === undefined) say();
    if (answer?.trim() !== 'YES') {
      say('Cancelled.');
      return EXIT_CANCELLED;
    }
  }

  // ---- run ---------------------------------------------------------------------------------------------------------
  if (!options.quiet) say();
  const live = options.quiet
    ? undefined
    : new LiveRenderer(
        io.out,
        createLiveView(theme, { options, plan: run.plan, host: hostOf({ run }), urlCount: run.urls.length }),
        io.isTty && !options.quiet,
        { columns: () => io.columns, intervalMs: options.progressIntervalMs },
      );
  try {
    await runLoad(
      run,
      {
        // Plain-progress mode keeps the phase notes; on a terminal they would break the in-place dashboard.
        log: (m) => {
          if (!io.isTty && !options.quiet) say(txt(theme, m));
        },
        // After Ctrl+C the dashboard stays as it was: a line printed by the signal handler has moved the cursor.
        onSnapshot: (s) => {
          if (!signal.aborted) live?.update(s);
        },
      },
      signal,
    );
  } finally {
    live?.stop(); // shows the cursor again on every path
  }

  // ---- results -----------------------------------------------------------------------------------------------------
  const summary = analyze(run);
  const formats = options.report.filter((f) => f !== 'console');
  let written: string[] = [];
  let writeError: string | undefined;
  if (formats.length > 0) {
    try {
      written = (await writeReports(summary, formats)).files.map(displayPath);
    } catch (e) {
      writeError = reasonOf(e);
    }
  }

  const verdictLine = `${verdictLabel(summary.verdict)}: ${txt(theme, summary.verdictReason)}`;
  if (options.quiet) {
    say(verdictLine);
    if (written.length > 0) say(`Report files: ${written.map((f) => txt(theme, f)).join('; ')}`);
  } else {
    say();
    for (const line of renderFinalReport(theme, summary, written)) say(line);
    // The banner spells the verdict out in spaced capitals; this plain last line is what a person or a script greps for.
    say();
    say(paintTone(theme, VERDICT_TONE[summary.verdict], verdictLine));
    if (run.interrupted) say(p.dim('Stopped by the user (Ctrl+C): the report covers the part of the test that ran.'));
  }
  if (writeError !== undefined) io.err(`Could not write the report files: ${sanitize(writeError)}\n`);

  const code = run.interrupted ? EXIT_CANCELLED : verdictCode(summary.verdict);
  return writeError !== undefined && code === EXIT_PASS ? EXIT_FAIL : code;
}

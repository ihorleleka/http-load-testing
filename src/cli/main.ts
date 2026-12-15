#!/usr/bin/env node
/**
 * The `http-load-testing` executable: wires stdout, stderr, stdin and the environment to `runCli`, handles Ctrl+C
 * (first press: stop and report; second press: quit at once) and makes sure the terminal cursor is never left hidden.
 */
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';
import { CURSOR, createTheme, paint } from '../report/console/ansi.ts';
import { restoreCursor } from '../report/console/live.ts';
import { sanitize } from '../report/sanitize.ts';
import { fold } from '../report/console/widgets.ts';
import { EXIT_CANCELLED, runCli } from './run.ts';
import type { CliIo } from './run.ts';

/** Exit code of an unexpected error (EX_SOFTWARE): distinct from the verdict codes 0, 1 and 2. */
const EXIT_UNEXPECTED = 70;

/** Whether the dashboard has hidden the cursor and nobody has shown it again. */
let cursorHidden = false;

function out(text: string): void {
  const hide = text.lastIndexOf(CURSOR.hide);
  const show = text.lastIndexOf(CURSOR.show);
  if (hide >= 0 || show >= 0) cursorHidden = hide > show;
  process.stdout.write(text);
}

/** Shows the cursor if it is hidden. Safe to call from any exit path, any number of times. */
function restoreTerminal(): void {
  if (!cursorHidden || process.stdout.isTTY !== true) return;
  restoreCursor(out);
}

function fatal(e: unknown): never {
  const message = e instanceof Error ? e.message : String(e);
  restoreTerminal();
  process.stderr.write(`Unexpected error: ${sanitize(message).split('\n')[0]}\n`);
  if (process.env.HTTP_LOAD_TESTING_DEBUG === '1' && e instanceof Error && e.stack !== undefined) {
    process.stderr.write(`${e.stack}\n`);
  }
  process.exit(EXIT_UNEXPECTED);
}

process.on('exit', restoreTerminal);
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

const controller = new AbortController();

process.on('SIGINT', () => {
  if (controller.signal.aborted) {
    restoreTerminal();
    process.exit(EXIT_CANCELLED);
  }
  controller.abort(new Error('Interrupted by the user'));
  const theme = createTheme({
    isTty: process.stdout.isTTY === true,
    columns: process.stdout.columns,
    noColorEnv: (process.env.NO_COLOR ?? '') !== '',
    noColorFlag: process.argv.includes('--no-color'),
    ascii: process.argv.includes('--ascii'),
  });
  const message = fold(theme, 'Stopping – finishing in-flight requests and writing the report. Press Ctrl+C again to force quit.');
  out(`${process.stdout.isTTY === true ? '\n' : ''}${paint(theme).dim(message)}\n`);
});

let reader: Interface | undefined;
controller.signal.addEventListener('abort', () => reader?.close());

const io: CliIo = {
  out,
  err: (text) => process.stderr.write(text),
  isTty: process.stdout.isTTY === true,
  get columns() {
    return process.stdout.columns;
  },
  env: process.env,
  readLine: () =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin });
      reader = rl;
      let answered = false;
      rl.once('line', (line) => {
        answered = true;
        rl.close();
        resolve(line);
      });
      rl.once('close', () => {
        if (!answered) resolve(undefined);
      });
    }),
};

try {
  const code = await runCli(process.argv.slice(2), io, controller.signal);
  process.exitCode = code;
  // Let buffered output drain, but never hang on a handle that stayed open.
  setTimeout(() => process.exit(code), 5000).unref();
} catch (e) {
  fatal(e);
}

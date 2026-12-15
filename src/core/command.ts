/**
 * TestOptions -> a command line the user can paste into bash, PowerShell or cmd.
 *
 * `toArgv` walks OPTION_SPECS (the one list of flags) and writes every option whose value differs from the
 * default; `quoteArgv` quotes the tokens for a shell; `buildCommand` puts `npx <package>` in front.
 * Pure and browser-safe: the web page shows the same command the CLI would accept.
 */
import { defaultOptions, OPTION_SPECS } from './options.ts';
import type { TestOptions } from './types.ts';

export type Shell = 'bash' | 'powershell' | 'cmd';

export const DEFAULT_PACKAGE = '@ihorleleka/http-load-testing@latest';

function sameTexts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((text, i) => text === b[i]);
}

/**
 * The argument list that `parseArgs` turns back into `o`: the profile first (always), then each option, in
 * OPTION_SPECS order, whose value differs from the default. A list option with `joinWith` (urls, sitemap, report)
 * becomes ONE value joined with that separator; any other repeatable option is repeated once per item; a flag is
 * written alone. Durations are compact text (`2m`, `90s`, `1500ms`).
 */
export function toArgv(o: TestOptions): string[] {
  const defaults = defaultOptions();
  const argv: string[] = [o.profile];
  for (const spec of OPTION_SPECS) {
    if (!spec.read) continue; // config and the think shortcut are never written
    const texts = spec.read(o);
    if (sameTexts(texts, spec.read(defaults))) continue;

    const flag = `--${spec.key}`;
    if (spec.kind === 'flag') {
      argv.push(flag);
    } else if (spec.joinWith !== undefined) {
      argv.push(flag, texts.join(spec.joinWith));
    } else {
      for (const text of texts) argv.push(flag, text);
    }
  }
  return argv;
}

/** A token made only of these characters is safe unquoted in every supported shell. */
const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** PowerShell treats these (and their typographic twins) as quote characters: inside '...' each is doubled. */
const POWERSHELL_QUOTES = /['\u2018\u2019\u201a\u201b]/g;

function needsQuotes(token: string, shell: Shell): boolean {
  if (!BARE.test(token)) return true; // also true for the empty token
  // PowerShell: a bare @name is splatting, and a bare --% stops parsing for the rest of the line.
  if (shell === 'powershell') return token.startsWith('@') || token === '--%';
  // bash (zsh): a bare word starting with = is expanded to a command path
  return shell === 'bash' && token.startsWith('=');
}

function quoteBash(token: string): string {
  return `'${token.replaceAll("'", "'\\''")}'`;
}

function quotePowerShell(token: string): string {
  return `'${token.replace(POWERSHELL_QUOTES, (quote) => quote + quote)}'`;
}

/**
 * cmd.exe: double quotes. cmd flips its "quoted" state on every double quote (a backslash does not hide one), so an
 * embedded quote is written as two quotes: the program reads that as a literal quote, and cmd's state stays right
 * (a backslash-escaped quote followed by an ampersand would run a second command). Backslashes in front of a quote
 * (including the closing one) are doubled so they cannot escape it. A newline cannot be carried: it becomes a space.
 * `%` is left alone (cmd expands %NAME% even inside quotes; there is no escape that works on the command line).
 */
function quoteCmd(token: string): string {
  let out = '"';
  let backslashes = 0;
  for (const ch of token) {
    if (ch === '\\') {
      backslashes++;
      out += ch;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes) + '""';
      backslashes = 0;
    } else {
      backslashes = 0;
      out += ch === '\n' || ch === '\r' ? ' ' : ch;
    }
  }
  return `${out}${'\\'.repeat(backslashes)}"`;
}

/** Joins the tokens with spaces, quoting only those that need it. See `quoteBash`, `quotePowerShell`, `quoteCmd`. */
export function quoteArgv(argv: readonly string[], shell: Shell): string {
  const quote = shell === 'bash' ? quoteBash : shell === 'powershell' ? quotePowerShell : quoteCmd;
  return argv.map((token) => (needsQuotes(token, shell) ? quote(token) : token)).join(' ');
}

/** `npx <package> <profile> <options>` as one line for the shell. */
export function buildCommand(o: TestOptions, shell: Shell, pkg: string = DEFAULT_PACKAGE): string {
  return `npx ${quoteArgv([pkg], shell)} ${quoteArgv(toArgv(o), shell)}`;
}

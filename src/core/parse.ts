/** argv (+ optional config-file JSON) -> TestOptions. Pure: no file system, no process; the CLI reads `--config` itself. */
import { UsageError } from './duration.ts';
import { defaultOptions, specFor, splitList, splitUrlList } from './options.ts';
import type { TestOptions } from './types.ts';

export { splitList, splitUrlList };

interface Pair {
  key: string;
  value: string;
}

/** `-h`, `-?` and `/?` mean `--help`. */
const HELP_TOKENS: ReadonlySet<string> = new Set(['-h', '-?', '/?']);

function unknownOption(name: string): UsageError {
  return new UsageError(`Unknown option ${name}. Use --help.`);
}

/** Splits argv into `key=value` pairs. The first bare word is the profile (key `profile`). */
function tokenize(argv: readonly string[]): Pair[] {
  const pairs: Pair[] = [];
  let hasProfile = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (HELP_TOKENS.has(arg)) {
      pairs.push({ key: 'help', value: 'true' });
      continue;
    }

    if (!arg.startsWith('--')) {
      if (arg.startsWith('-')) throw unknownOption(arg);
      if (hasProfile) throw new UsageError(`Unexpected argument '${arg}'.`);
      hasProfile = true;
      pairs.push({ key: 'profile', value: arg });
      continue;
    }

    let key = arg.slice(2);
    let value: string | undefined;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    key = key.toLowerCase();

    const spec = specFor(key);
    if (!spec) throw unknownOption(`--${key}`);

    if (spec.kind === 'flag') {
      pairs.push({ key: spec.key, value: value ?? 'true' });
      continue;
    }

    if (value === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`Option --${key} needs a value.`);
      value = argv[++i];
    }
    pairs.push({ key: spec.key, value });
  }

  return pairs;
}

/** Config JSON object -> pairs: lower-cased keys, arrays become repeats, `true`/`false` become flag texts. */
function flattenConfig(config: unknown): Pair[] {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new UsageError('--config: the file must contain a JSON object.');
  }

  const pairs: Pair[] = [];
  for (const [name, raw] of Object.entries(config)) {
    const items: unknown[] = Array.isArray(raw) ? raw : [raw];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
        throw new UsageError(`--config: '${name}' must be a string, a number, a boolean or a list of those.`);
      }
      const key = name.toLowerCase();
      const spec = specFor(key);
      if (!spec && key !== 'profile') throw unknownOption(`--${key}`);
      pairs.push({ key: spec ? spec.key : key, value: String(item) });
    }
  }
  return pairs;
}

/** `;` or `,` (optionally followed by spaces) and then a `scheme://` that is not http(s): two addresses stuck together. */
const GLUED_OTHER_SCHEME = /[,;]\s*(?!https?:\/\/)[a-z][a-z0-9+.-]*:\/\//i;

function checkUrls(key: 'urls' | 'sitemap', items: readonly string[]): void {
  for (const item of items) {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new UsageError(`--${key}: '${item}' is not a valid URL.`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new UsageError(`--${key}: '${item}' must be an http:// or https:// URL.`);
    }
    // `new URL` accepts these, but they are two addresses (or a typo) glued together, not one URL
    if (GLUED_OTHER_SCHEME.test(item)) {
      throw new UsageError(
        `--${key}: '${item}' looks like two addresses stuck together. Start each address with http:// or https:// and separate them with ; or ,`,
      );
    }
    if (/\s/.test(item)) {
      throw new UsageError(
        `--${key}: '${item}' contains a space. Separate addresses with ; or , and start each with http:// or https://.`,
      );
    }
  }
}

function validateTarget(o: TestOptions): void {
  if (o.urls.length === 0 && o.sitemaps.length === 0) {
    throw new UsageError('No target given. Pass --urls "<url>;<url>" or --sitemap "<sitemap url>".');
  }
  if (o.urls.length > 0 && o.sitemaps.length > 0) {
    throw new UsageError('--urls and --sitemap cannot be combined. Give exactly one of them.');
  }
  checkUrls('urls', o.urls);
  checkUrls('sitemap', o.sitemaps);
  o.urls = [...new Set(o.urls)];
}

/**
 * Parses `[profile] [--key value | --key=value | --flag] ...`. `extra.config` (the parsed `--config` JSON) is
 * applied first; for every key that also appears on the command line, the command line replaces the config's
 * values (so repeatable keys are replaced, not merged).
 * @throws UsageError for unknown options, bad values, and (unless `--help`) a missing / mixed / malformed target.
 */
export function parseArgs(argv: readonly string[], extra: { config?: unknown } = {}): TestOptions {
  const fromArgv = tokenize(argv);
  const argvKeys = new Set(fromArgv.map((p) => p.key));
  const fromConfig = extra.config === undefined ? [] : flattenConfig(extra.config).filter((p) => !argvKeys.has(p.key));

  const o = defaultOptions();
  const seen = new Set<string>();
  for (const { key, value } of [...fromConfig, ...fromArgv]) {
    if (key === 'profile') {
      o.profile = value.trim().toLowerCase();
      continue;
    }
    const spec = specFor(key);
    if (!spec) throw unknownOption(`--${key}`);
    spec.apply(o, value, !seen.has(spec.key));
    seen.add(spec.key);
  }

  if (!o.help) validateTarget(o);
  return o;
}

/** The value of `--config` (last occurrence), or undefined. Throws UsageError for a malformed command line. */
export function configPathOf(argv: readonly string[]): string | undefined {
  const paths = tokenize(argv).filter((p) => p.key === 'config');
  if (paths.length === 0) return undefined;
  const path = paths[paths.length - 1].value.trim();
  if (path === '') throw new UsageError('Option --config needs a file path.');
  return path;
}

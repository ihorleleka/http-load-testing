/**
 * The option schema: `OPTION_SPECS` is the ONE list of flags. Everything else derives from it:
 *  - parse.ts looks a flag up by `key` and calls `spec.apply(options, rawText)` (argv -> TestOptions);
 *  - command.ts (`toArgv`) walks the same list and calls `spec.read(options)` (TestOptions -> argv texts),
 *    omitting a flag when `read(options)` equals `read(defaultOptions())`;
 *  - --help and the web wizard read `group`, `help`, `kind`, `choices`, `defaultText`, `safety`.
 *
 * `read` returns the current value already rendered the way it is typed on the command line:
 * `[]` when unset (or false for a flag), one entry per occurrence for repeatable options (list options such
 * as --urls/--sitemap/--report carry `joinWith`: emit ONE value with the entries joined), `['true']` for a
 * set flag (emit the bare flag), durations as compact text (`90s`, `2m`, `1500ms`). A spec without `read`
 * (`config`, and the `think` convenience, which sets both think-min and think-max) is never emitted.
 * To add a flag, add one entry here; nothing else lists flags.
 */
import { parseDuration, UsageError } from './duration.ts';
import { ABORT_WINDOW_SEC, VERSION } from './types.ts';
import type { LoadModel, PickMode, ReportFormat, TestOptions } from './types.ts';

export type OptionKind = 'int' | 'number' | 'duration' | 'durationMs' | 'string' | 'flag' | 'enum' | 'workers';
export type OptionGroup = 'target' | 'shape' | 'criteria' | 'http' | 'output';

export interface OptionSpec {
  key: string;
  /** Other accepted spellings of the flag (e.g. `stages`). */
  aliases?: readonly string[];
  /** `duration`: a bare number means seconds; `durationMs`: a bare number means milliseconds. */
  kind: OptionKind;
  repeatable?: boolean;
  choices?: readonly string[];
  group: OptionGroup;
  help: string;
  defaultText?: string;
  /** Needs `--yes` / explicit confirmation in the CLI. */
  safety?: boolean;
  /** Inclusive lower / upper bound: whole numbers, percentages, or milliseconds for durations. */
  min?: number;
  max?: number;
  /** When set, `read` entries are meant to be emitted as one value joined with this separator. */
  joinWith?: string;
  /** Applies ONE occurrence's raw text to `o` (list options split it themselves). `first` is true for the first occurrence of the key. Throws UsageError naming `--key`. */
  apply: (o: TestOptions, raw: string, first: boolean) => void;
  /** Current value as argv texts (see the file comment). Absent: never emitted by `toArgv`. */
  read?: (o: TestOptions) => string[];
}

export const PROFILES: readonly string[] = ['smoke', 'crawl', 'load', 'stress', 'spike', 'soak', 'custom'];

export const REPORT_FORMATS: readonly ReportFormat[] = ['console', 'html', 'json', 'md'];

export const MAX_COUNT = 1_000_000;
export const MAX_DURATION_MS = 7 * 24 * 3_600_000;

export function defaultOptions(): TestOptions {
  return {
    profile: 'load',
    urls: [],
    sitemaps: [],
    include: [],
    exclude: [],
    seed: 12345,
    stages: [],
    timeoutMs: 30_000,
    http2: false,
    maxRedirects: 10,
    userAgent: `http-load-testing/${VERSION} (load-test)`,
    headers: [],
    noBodyChecks: false,
    minBodyBytes: 2000,
    errorMarkers: [], // empty = use DEFAULT_ERROR_MARKERS (a user-given marker replaces the defaults, as in .NET)
    expectTexts: [],
    maxInFlight: 5000,
    sloP95Ms: 3000,
    sloErrorPct: 1,
    abortErrorPct: 50,
    outDir: 'reports',
    raw: false,
    quiet: false,
    yes: false,
    help: false,
    progressIntervalMs: 5000,
    report: ['console'],
    noColor: false,
    ascii: false,
    workers: 'auto',
  };
}

/** `a; b,c;;` -> `['a','b','c']`: splits on `,` and `;`, trims, drops empties (never splits on whitespace). For plain lists (stages, report); target lists use `splitUrlList`. */
export function splitList(value: string): string[] {
  return value
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Splits a `--urls` / `--sitemap` value. A newline always separates; `,` or `;` separates only when what follows
 * (after optional whitespace and further separators) is `http://`, `https://` (any case) or the end of the text,
 * so URLs such as `https://a/x?ids=1,2` stay whole. Items are trimmed, empties dropped.
 */
export function splitUrlList(value: string): string[] {
  return value
    .split(/\r?\n|[,;](?=[\s,;]*(?:https?:\/\/|$))/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Plain decimal text for a number, never in exponent form (`1e-7` -> `0.0000001`), so that `parseDecimal` accepts it. */
function fixedText(n: number): string {
  const text = String(n);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!m) return text;
  const [, sign, head, tail = '', exp] = m;
  const digits = head + tail;
  const shift = Number(exp) + 1; // digits before the decimal point
  if (shift <= 0) return `${sign}0.${'0'.repeat(-shift)}${digits}`;
  if (shift >= digits.length) return sign + digits + '0'.repeat(shift - digits.length);
  return `${sign}${digits.slice(0, shift)}.${digits.slice(shift)}`;
}

/** Compact duration text: the largest exact unit among h, m, s, ms (`0` -> `0s`). */
export function durationText(ms: number): string {
  if (ms === 0) return '0s';
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

// ---- value parsers (all throw UsageError naming the option) ----------------------------------

function fail(key: string, message: string): never {
  throw new UsageError(`--${key}: ${message}`);
}

function checkRange(key: string, n: number, min: number, max: number): number {
  if (n < min || n > max) fail(key, `${n} is out of range (${min} to ${max}).`);
  return n + 0; // normalises -0
}

function parseInteger(key: string, raw: string, min: number, max: number): number {
  const v = raw.trim();
  if (!/^[+-]?\d+$/.test(v)) fail(key, `'${raw}' is not a whole number.`);
  return checkRange(key, Number(v), min, max);
}

function parseDecimal(key: string, raw: string, min: number, max: number): number {
  const v = raw.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v)) fail(key, `'${raw}' is not a number.`);
  return checkRange(key, Number(v), min, max);
}

function parseSpan(key: string, raw: string, defaultMs: boolean, min: number, max: number): number {
  const ms = parseDuration(key, raw, defaultMs);
  if (ms < min) fail(key, min >= 1 ? `'${raw}' must be greater than 0.` : `'${raw}' must not be negative.`);
  if (ms > max) fail(key, `'${raw}' is longer than 7 days.`);
  return ms;
}

function parseBool(key: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  return fail(key, `'${raw}' is not true or false.`);
}

// ---- spec builders ----------------------------------------------------------------------------

type NumField = { [K in keyof TestOptions]-?: TestOptions[K] extends number | undefined ? K : never }[keyof TestOptions];
type BoolField = { [K in keyof TestOptions]-?: TestOptions[K] extends boolean ? K : never }[keyof TestOptions];
type StrField = 'name' | 'baseUrl' | 'siteLabel' | 'userAgent' | 'outDir';
type ListField = 'urls' | 'sitemaps' | 'include' | 'exclude' | 'headers' | 'errorMarkers' | 'expectTexts' | 'stages';

interface Base {
  key: string;
  group: OptionGroup;
  help: string;
  defaultText?: string;
}

function numberSpec(
  b: Base & { kind: 'int' | 'number'; field: NumField; min?: number; max?: number },
): OptionSpec {
  const min = b.min ?? 0;
  const max = b.max ?? MAX_COUNT;
  const parse = b.kind === 'int' ? parseInteger : parseDecimal;
  return {
    key: b.key, kind: b.kind, group: b.group, help: b.help, defaultText: b.defaultText, min, max,
    apply: (o, raw) => {
      o[b.field] = parse(b.key, raw, min, max);
    },
    read: (o) => (o[b.field] === undefined ? [] : [fixedText(o[b.field] as number)]),
  };
}

function durationSpec(
  b: Base & { field: NumField; defaultMs?: boolean; allowZero?: boolean },
): OptionSpec {
  const min = b.allowZero ? 0 : 1;
  const defaultMs = b.defaultMs ?? false;
  return {
    key: b.key, kind: defaultMs ? 'durationMs' : 'duration', group: b.group, help: b.help,
    defaultText: b.defaultText, min, max: MAX_DURATION_MS,
    apply: (o, raw) => {
      o[b.field] = parseSpan(b.key, raw, defaultMs, min, MAX_DURATION_MS);
    },
    read: (o) => {
      const v = o[b.field];
      return v === undefined ? [] : [durationText(v)];
    },
  };
}

function flagSpec(b: Base & { field: BoolField; safety?: boolean }): OptionSpec {
  return {
    key: b.key, kind: 'flag', group: b.group, help: b.help, defaultText: b.defaultText, safety: b.safety,
    apply: (o, raw) => {
      o[b.field] = parseBool(b.key, raw);
    },
    read: (o) => (o[b.field] ? ['true'] : []),
  };
}

function stringSpec(b: Base & { field: StrField }): OptionSpec {
  return {
    key: b.key, kind: 'string', group: b.group, help: b.help, defaultText: b.defaultText,
    apply: (o, raw) => {
      o[b.field] = raw;
    },
    read: (o) => (o[b.field] === undefined ? [] : [o[b.field] as string]),
  };
}

/** A repeatable string option. `split`: each occurrence may itself be a list: `true` = `a;b,c`, `'url'` = a target list (see `splitUrlList`). */
function listSpec(b: Base & { field: ListField; split?: boolean | 'url'; joinWith?: string; aliases?: string[] }): OptionSpec {
  const split = b.split === 'url' ? splitUrlList : splitList;
  return {
    key: b.key, aliases: b.aliases, kind: 'string', repeatable: true, group: b.group, help: b.help, defaultText: b.defaultText,
    joinWith: b.joinWith,
    apply: (o, raw) => {
      o[b.field].push(...(b.split ? split(raw) : [raw]));
    },
    read: (o) => o[b.field].slice(),
  };
}

function enumSpec<K extends 'model' | 'mode'>(
  b: Base & { field: K; choices: readonly NonNullable<TestOptions[K]>[] },
): OptionSpec {
  return {
    key: b.key, kind: 'enum', choices: b.choices, group: b.group, help: b.help, defaultText: b.defaultText,
    apply: (o, raw) => {
      const v = raw.trim().toLowerCase();
      const hit = b.choices.find((c) => c === v);
      if (hit === undefined) fail(b.key, `'${raw}' is not one of ${b.choices.join(', ')}.`);
      o[b.field] = hit;
    },
    read: (o) => (o[b.field] === undefined ? [] : [o[b.field] as string]),
  };
}

const LOAD_MODELS: readonly LoadModel[] = ['closed', 'open'];
const PICK_MODES: readonly PickMode[] = ['random', 'sequential', 'hotspot'];

// ---- the schema -------------------------------------------------------------------------------

export const OPTION_SPECS: readonly OptionSpec[] = [
  // what to test
  listSpec({ key: 'urls', field: 'urls', group: 'target', split: 'url', joinWith: ';',
    help: 'URLs to test, separated by ; or , before the next http(s):// (or one per line; repeatable). One URL = a homepage-only test. Use this OR --sitemap.' }),
  listSpec({ key: 'sitemap', field: 'sitemaps', group: 'target', split: 'url', joinWith: ';',
    help: 'Sitemap URLs (XML, index or .xml.gz), separated by ; or , before the next http(s):// (repeatable). Use this OR --urls.' }),
  stringSpec({ key: 'base-url', field: 'baseUrl', group: 'target',
    help: 'Re-point every URL at another host (e.g. test a staging slot).' }),
  listSpec({ key: 'include', field: 'include', group: 'target', help: 'Only test URLs matching this regex (repeatable).' }),
  listSpec({ key: 'exclude', field: 'exclude', group: 'target', help: 'Skip URLs matching this regex (repeatable).' }),
  numberSpec({ key: 'max-urls', kind: 'int', field: 'maxUrls', group: 'target', defaultText: 'profile default',
    help: 'Random (seeded) sample of this many URLs from the pool.' }),
  numberSpec({ key: 'seed', kind: 'int', field: 'seed', group: 'target', defaultText: '12345',
    min: -2_147_483_648, max: 2_147_483_647, help: 'Sampling seed.' }),
  enumSpec({ key: 'mode', field: 'mode', choices: PICK_MODES, group: 'target', defaultText: 'profile default',
    help: 'How pages are picked: random, sequential (each once) or hotspot (80% of traffic on 20% of pages).' }),

  // load shape
  enumSpec({ key: 'model', field: 'model', choices: LOAD_MODELS, group: 'shape', defaultText: 'closed',
    help: 'closed = concurrent users, open = arrival rate (use --rps).' }),
  numberSpec({ key: 'users', kind: 'int', field: 'users', group: 'shape', help: 'Concurrent users (closed model).' }),
  numberSpec({ key: 'start-users', kind: 'int', field: 'startUsers', group: 'shape',
    help: 'Load profile: begin at this many users, then ramp to --users.' }),
  numberSpec({ key: 'start-rps', kind: 'int', field: 'startRps', group: 'shape',
    help: 'Load profile (open model): begin at this rate, then ramp to --rps.' }),
  durationSpec({ key: 'start-duration', field: 'startDurationMs', group: 'shape', allowZero: true,
    help: 'How long to hold the starting level, e.g. 2m.' }),
  listSpec({ key: 'stage', aliases: ['stages'], field: 'stages', group: 'shape', split: true,
    help: 'Custom shape: LEVEL@TIME or FROM-TO@TIME, e.g. 30@2m or 30-50@3m (repeatable; also --stages).' }),
  numberSpec({ key: 'max-users', kind: 'int', field: 'maxUsers', group: 'shape', help: 'Stress/spike: highest user level.' }),
  numberSpec({ key: 'step-users', kind: 'int', field: 'stepUsers', group: 'shape', help: 'Stress: users added per step.' }),
  numberSpec({ key: 'rps', kind: 'int', field: 'rps', group: 'shape', help: 'Requests per second (open model).' }),
  numberSpec({ key: 'max-rps', kind: 'int', field: 'maxRps', group: 'shape', help: 'Stress (open model): highest rate.' }),
  numberSpec({ key: 'step-rps', kind: 'int', field: 'stepRps', group: 'shape', help: 'Stress (open model): rate added per step.' }),
  durationSpec({ key: 'duration', field: 'durationMs', group: 'shape', help: 'How long to hold the level, e.g. 30s, 5m, 1h.' }),
  durationSpec({ key: 'ramp', field: 'rampMs', group: 'shape', allowZero: true, help: 'Ramp-up time, e.g. 2m.' }),
  durationSpec({ key: 'step-duration', field: 'stepDurationMs', group: 'shape', help: 'Stress: time spent on each step.' }),
  {
    // Convenience only: sets think-min and think-max; has no field of its own and is never emitted.
    key: 'think', kind: 'durationMs', group: 'shape', min: 0, max: MAX_DURATION_MS,
    help: "Pause between a user's page views (ms by default); sets both --think-min and --think-max.",
    apply: (o, raw) => {
      const ms = parseSpan('think', raw, true, 0, MAX_DURATION_MS);
      o.thinkMinMs = ms;
      o.thinkMaxMs = ms;
    },
  },
  durationSpec({ key: 'think-min', field: 'thinkMinMs', group: 'shape', defaultMs: true, allowZero: true,
    help: 'Shortest pause between page views (ms by default).' }),
  durationSpec({ key: 'think-max', field: 'thinkMaxMs', group: 'shape', defaultMs: true, allowZero: true,
    help: 'Longest pause between page views (ms by default).' }),
  {
    key: 'workers', kind: 'workers', group: 'shape', defaultText: 'auto', min: 1, max: 64,
    help: 'Load-generator threads: auto or 1..64.',
    apply: (o, raw) => {
      const v = raw.trim().toLowerCase();
      if (v === 'auto') {
        o.workers = 'auto';
        return;
      }
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 64) {
        fail('workers', `'${raw}' must be auto or a whole number from 1 to 64.`);
      }
      o.workers = Number(v);
    },
    read: (o) => [String(o.workers)],
  },

  // criteria & safety
  durationSpec({ key: 'slo-p95', field: 'sloP95Ms', group: 'criteria', defaultMs: true, defaultText: '3s',
    help: 'p95 latency target (ms by default; 2s also works).' }),
  numberSpec({ key: 'slo-errors', kind: 'number', field: 'sloErrorPct', group: 'criteria', min: 0, max: 100,
    defaultText: '1', help: 'Error-rate target, percent.' }),
  numberSpec({ key: 'abort-errors', kind: 'number', field: 'abortErrorPct', group: 'criteria', min: 0, max: 100,
    defaultText: '50', help: `Protective stop when the error rate over the last ${ABORT_WINDOW_SEC} s exceeds this percent.` }),
  flagSpec({ key: 'yes', field: 'yes', group: 'criteria', safety: true,
    help: 'Skip the confirmation for stress, spike and soak.' }),

  // HTTP
  durationSpec({ key: 'timeout', field: 'timeoutMs', group: 'http', defaultText: '30s', help: 'Per-request timeout.' }),
  flagSpec({ key: 'http2', field: 'http2', group: 'http', help: 'Use HTTP/2.' }),
  numberSpec({ key: 'max-redirects', kind: 'int', field: 'maxRedirects', group: 'http', defaultText: '10',
    help: 'Redirects followed per request.' }),
  stringSpec({ key: 'user-agent', field: 'userAgent', group: 'http', defaultText: 'http-load-testing/<version> (load-test)',
    help: 'User-Agent header.' }),
  listSpec({ key: 'header', field: 'headers', group: 'http', help: 'Extra request header, "Name: value" (repeatable).' }),
  flagSpec({ key: 'no-body-checks', field: 'noBodyChecks', group: 'http', help: 'Do not inspect response bodies.' }),
  numberSpec({ key: 'min-body-bytes', kind: 'int', field: 'minBodyBytes', group: 'http', defaultText: '2000',
    help: 'Bodies smaller than this count as suspicious.' }),
  listSpec({ key: 'error-marker', field: 'errorMarkers', group: 'http',
    help: 'Text that marks a response as an error page (repeatable; replaces the built-in markers).' }),
  listSpec({ key: 'expect-text', field: 'expectTexts', group: 'http',
    help: 'Text every page must contain, e.g. a footer or product name (repeatable, case-sensitive; also with --no-body-checks).' }),
  numberSpec({ key: 'max-inflight', kind: 'int', field: 'maxInFlight', group: 'http', defaultText: '5000',
    help: 'Cap on simultaneous requests; extra arrivals are dropped and counted.' }),

  // output
  {
    key: 'report', kind: 'enum', repeatable: true, choices: REPORT_FORMATS, group: 'output', defaultText: 'console', joinWith: ',',
    help: 'Reports to produce, comma separated: console, html, json, md (files go to --out).',
    apply: (o, raw, first) => {
      const picked: ReportFormat[] = first ? [] : o.report.slice();
      for (const item of splitList(raw)) {
        const v = item.toLowerCase();
        const hit = REPORT_FORMATS.find((f) => f === v);
        if (hit === undefined) fail('report', `'${item}' is not one of ${REPORT_FORMATS.join(', ')}.`);
        if (!picked.includes(hit)) picked.push(hit);
      }
      if (picked.length === 0) fail('report', `give at least one of ${REPORT_FORMATS.join(', ')}.`);
      o.report = picked;
    },
    read: (o) => o.report.slice(),
  },
  stringSpec({ key: 'out', field: 'outDir', group: 'output', defaultText: 'reports',
    help: 'Directory for report files (used only when a file format is requested).' }),
  stringSpec({ key: 'name', field: 'name', group: 'output', help: 'Label for this run (used in the report folder name).' }),
  stringSpec({ key: 'site-label', field: 'siteLabel', group: 'output', help: 'Site name shown in the report.' }),
  flagSpec({ key: 'raw', field: 'raw', group: 'output', help: 'Add every request record to results.json.' }),
  flagSpec({ key: 'quiet', field: 'quiet', group: 'output', help: 'No live dashboard and no console report; only the exit code and files.' }),
  flagSpec({ key: 'no-color', field: 'noColor', group: 'output', help: 'Disable colours.' }),
  flagSpec({ key: 'ascii', field: 'ascii', group: 'output', help: 'Use plain ASCII instead of box-drawing and block glyphs.' }),
  durationSpec({ key: 'progress', field: 'progressIntervalMs', group: 'output', defaultText: '5s',
    help: 'Interval of the plain progress lines when output is not a terminal.' }),
  {
    // The CLI reads the file and hands its JSON to parseArgs as `extra.config`; nothing to apply here.
    key: 'config', kind: 'string', group: 'output',
    help: 'JSON file with the same keys as these options (the command line wins).',
    apply: () => {},
  },
  flagSpec({ key: 'help', field: 'help', group: 'output', help: 'Show usage.' }),
];

const BY_KEY: ReadonlyMap<string, OptionSpec> = new Map(
  OPTION_SPECS.flatMap((s) => [s.key, ...(s.aliases ?? [])].map((k): [string, OptionSpec] => [k, s])),
);

/** Looks a spec up by its flag name or alias (case-insensitive, without --); undefined when unknown. */
export function specFor(key: string): OptionSpec | undefined {
  return BY_KEY.get(key.toLowerCase());
}

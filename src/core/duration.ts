/** Thrown for invalid user input (bad option values, bad targets); the CLI maps it to exit code 64. */
export class UsageError extends Error {
  override name = 'UsageError';
}

const UNITS: readonly (readonly [string, number])[] = [
  ['ms', 1],
  ['s', 1000],
  ['m', 60_000],
  ['h', 3_600_000],
];

const PLAIN_NUMBER = /^(?:\d+\.?\d*|\.\d+)$/;
const CLOCK = /^(\d+):([0-5]?\d):([0-5]?\d)(?:\.(\d+))?$/;

/**
 * Parses `500ms`, `90s`, `5m`, `1h`, `hh:mm:ss` or a bare number into whole milliseconds.
 * A bare number means seconds, or milliseconds when `defaultMs` is set.
 * @throws UsageError naming `--key` and the offending text.
 */
export function parseDuration(key: string, text: string, defaultMs = false): number {
  const v = text.trim();

  const clock = CLOCK.exec(v);
  if (clock) {
    const [, h, m, s, frac] = clock;
    const fraction = frac ? Number(`0.${frac}`) : 0;
    return Math.round((Number(h) * 3600 + Number(m) * 60 + Number(s) + fraction) * 1000);
  }

  const lower = v.toLowerCase();
  for (const [suffix, factor] of UNITS) {
    if (!lower.endsWith(suffix)) continue;
    const digits = lower.slice(0, -suffix.length).trim();
    if (PLAIN_NUMBER.test(digits)) return Math.round(Number(digits) * factor);
  }

  if (PLAIN_NUMBER.test(v)) return Math.round(Number(v) * (defaultMs ? 1 : 1000));

  throw new UsageError(`--${key}: '${text}' is not a duration (try 30s, 5m, 1h).`);
}

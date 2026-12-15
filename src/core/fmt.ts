/** Locale-independent formatting helpers shared by the console and the report files. */

const LOCALE = 'en-US';

/** Report code must never print NaN/Infinity, so non-finite input is shown as zero. */
function finite(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function grouped(n: number, fractionDigits: number): string {
  return finite(n).toLocaleString(LOCALE, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
}

function trimmed(n: number, maxFractionDigits: number): string {
  return String(Number(finite(n).toFixed(maxFractionDigits)));
}

function plural(value: string, unit: string): string {
  return `${value} ${unit}${value === '1' ? '' : 's'}`;
}

export function num(n: number): string {
  return grouped(n, 0);
}

export function num1(n: number): string {
  return grouped(n, 1);
}

export function num2(n: number): string {
  return grouped(n, 2);
}

/** Milliseconds below one second, otherwise seconds with two decimals. */
export function ms(n: number): string {
  const v = finite(n);
  return v < 1000 ? `${num(v)} ms` : `${num2(v / 1000)} s`;
}

/** Customer wording: always seconds, two decimals below 10 s, one decimal above. */
export function seconds(msValue: number): string {
  const s = finite(msValue) / 1000;
  return `${grouped(s, s < 10 ? 2 : 1)} seconds`;
}

/** A percentage given as 0-100: `0%`, `<0.01%`, otherwise up to two decimals. */
export function pct(n: number): string {
  const v = finite(n);
  if (v === 0) return '0%';
  if (v < 0.01) return '<0.01%';
  return `${trimmed(v, 2)}%`;
}

export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = finite(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${grouped(v, i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Human duration from milliseconds: seconds under 90 s, minutes under 90 min, else hours. */
export function duration(msValue: number): string {
  const seconds = finite(msValue) / 1000;
  if (seconds < 90) return plural(trimmed(seconds, 0), 'second');
  const minutes = seconds / 60;
  if (minutes < 90) return plural(trimmed(minutes, 1), 'minute');
  return plural(trimmed(minutes / 60, 1), 'hour');
}

/** `hh:mm:ss`; hours are not capped at 24. */
export function clock(msValue: number): string {
  const total = Math.max(0, Math.floor(finite(msValue) / 1000));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

/** Makes a value safe inside a Markdown table cell: escapes pipes and flattens line breaks. */
export function cell(s: string | null | undefined): string {
  return (s ?? '').replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ');
}

/** At most `max` code points (an ellipsis included); never splits a surrogate pair. */
export function trunc(s: string, max: number): string {
  if (s.length <= max) return s;
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return max < 1 ? '' : `${chars.slice(0, max - 1).join('')}…`;
}

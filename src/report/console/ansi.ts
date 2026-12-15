/**
 * The lowest console layer: the theme (colour on/off, ASCII fallback, width), hand-written ANSI colours, cursor
 * control, sanitising of text that came from the target, and measuring the visible width of a line. Pure: nothing
 * here writes to the terminal.
 */

export interface Theme {
  color: boolean;
  ascii: boolean;
  /** Columns available to a line; every rendered line fits in it. */
  width: number;
}

export const MIN_WIDTH = 60;
export const MAX_WIDTH = 140;
export const DEFAULT_WIDTH = 100;

/** Colour only on a TTY without `NO_COLOR` / `--no-color`; width = terminal columns clamped to 60..140 (100 when unknown). */
export function createTheme(env: { isTty: boolean; columns?: number; noColorEnv: boolean; noColorFlag: boolean; ascii: boolean }): Theme {
  const cols = env.columns;
  const width = cols !== undefined && Number.isFinite(cols) && cols > 0 ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(cols))) : DEFAULT_WIDTH;
  return { color: env.isTty && !env.noColorEnv && !env.noColorFlag, ascii: env.ascii, width };
}

export interface Paint {
  good(s: string): string;
  warn(s: string): string;
  bad(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
  accent(s: string): string;
}

const CSI = '\u001b[';

/**
 * SGR wrapper with its own close code (so styles nest: an inner close re-opens the outer style) that never spans a
 * line break: each line of `s` is wrapped separately, so every line is self-contained.
 */
function style(open: number, close: number): (s: string) => string {
  const on = `${CSI}${open}m`;
  const off = `${CSI}${close}m`;
  const line = (s: string): string => (s === '' ? '' : on + s.split(off).join(off + on) + off);
  return (s) => (s.includes('\n') ? s.split('\n').map(line).join('\n') : line(s));
}

const identity = (s: string): string => s;

const COLOR_PAINT: Paint = {
  good: style(32, 39),
  warn: style(33, 39),
  bad: style(31, 39),
  accent: style(36, 39),
  dim: style(2, 22),
  bold: style(1, 22),
};

const PLAIN_PAINT: Paint = { good: identity, warn: identity, bad: identity, accent: identity, dim: identity, bold: identity };

/** Identity functions when colour is off, so stripping the colour output always gives the plain output. */
export function paint(t: Theme): Paint {
  return t.color ? COLOR_PAINT : PLAIN_PAINT;
}

export const CURSOR: { hide: string; show: string; up(n: number): string; clearLine: string } = {
  hide: `${CSI}?25l`,
  show: `${CSI}?25h`,
  up: (n: number): string => (Number.isFinite(n) && n > 0 ? `${CSI}${Math.floor(n)}A` : ''),
  clearLine: `${CSI}2K`,
};

/** Text from the target is made safe by ../sanitize.ts (shared with the report files). */
export { sanitize } from '../sanitize.ts';

const SGR_OR_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** Removes the ANSI sequences this module emits (and any other CSI sequence). */
export function stripAnsi(s: string): string {
  return s.replace(SGR_OR_CSI, '');
}

const ZERO_WIDTH = /[\p{Mn}\p{Me}\p{Cc}\p{Cf}\uFE00-\uFE0F]/u;
const EMOJI_WIDE = /\p{Emoji_Presentation}/u;

/** Terminal columns taken by one code point: 0 for marks and invisible characters, 2 for East Asian wide and emoji. */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x7f) return cp < 0x20 ? 0 : 1;
  if (cp < 0x300) return cp < 0xa0 ? 0 : 1;
  if (ZERO_WIDTH.test(ch)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return EMOJI_WIDE.test(ch) ? 2 : 1;
}

/**
 * Columns a string takes in the terminal: ANSI sequences count 0, our glyphs (✔ ✖ ⚠ ◆ ▸ █ ░ ▁…█ and box drawing) 1,
 * East Asian wide characters and emoji 2.
 */
export function visibleLength(s: string): number {
  const plain = s.includes('\u001b') ? stripAnsi(s) : s;
  let n = 0;
  for (const ch of plain) n += charWidth(ch);
  return n;
}

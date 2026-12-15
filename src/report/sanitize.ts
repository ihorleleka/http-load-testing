/**
 * Making text that came from the target safe: a pure string utility shared by the console renderer and the Markdown,
 * HTML and JSON reports (re-exported by `console/ansi.ts`).
 */

/** Any escape sequence: CSI (7-bit or C1), OSC/DCS/APC/PM/SOS strings (to BEL or ST), or a two-character escape. */
const ESCAPE_SEQUENCE =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|[\u001b][\]PX^_][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|[\u009d\u0090\u0098\u009e\u009f][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[ -~]?/g;
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
/** Control and format characters (bidi overrides, zero-width characters, BOM, soft hyphen) and variation selectors. */
const INVISIBLE = /[\p{Cc}\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const LONE_SURROGATE = /\p{Cs}/gu;

/**
 * Makes text that came from the target safe to print: removes escape sequences and every control or invisible
 * format character (bidi overrides U+202A–U+202E and U+2066–U+2069, zero-width characters, BOM), turns runs of line
 * breaks and tabs into one space and replaces lone surrogates with U+FFFD.
 */
export function sanitize(s: string): string {
  return String(s)
    .replace(ESCAPE_SEQUENCE, '')
    .replace(LINE_BREAKS, ' ')
    .replace(LONE_SURROGATE, '\uFFFD')
    .replace(INVISIBLE, '');
}

/** Like {@link sanitize}, but keeps line structure: every line is sanitised on its own and the lines are joined with `\n`. */
export function sanitizeLines(s: string): string {
  return String(s)
    .split(/\r\n|\r|\n/)
    .map(sanitize)
    .join('\n');
}

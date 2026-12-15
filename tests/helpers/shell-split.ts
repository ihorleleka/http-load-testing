/**
 * Word splitters for tests: they turn a command line back into the argv a real shell would hand to the program.
 * They are deliberately STRICT: an unquoted character that is special to the shell (`;`, `&`, `$`, `#`, `|`,
 * `<>()`, backslash, glob characters, ...) throws, so a test fails when quoting leaves something bare that the
 * real shell would act on. Only tokens made of `[A-Za-z0-9_@%+=:,./-]` may stay unquoted.
 */

const BARE = /[A-Za-z0-9_@%+=:,./-]/;
const SPACE = /\s/;

function unquoted(shell: string, ch: string, text: string): Error {
  return new Error(`${shell}: unquoted ${JSON.stringify(ch)} in ${JSON.stringify(text)}`);
}

/** bash / sh: bare words, 'single quotes' (no escapes inside), "double quotes" (backslash escapes `" \ $ ` newline). */
export function bashSplit(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  let quoted = false;
  let i = 0;
  const flush = () => {
    if (started && !quoted && cur.startsWith('=')) throw unquoted('bash', '=', text); // zsh expands a bare =cmd
    if (started) out.push(cur);
    quoted = false;
    cur = '';
    started = false;
  };

  while (i < text.length) {
    const ch = text[i];
    if (SPACE.test(ch)) {
      flush();
      i++;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) throw new Error(`bash: unterminated ' in ${JSON.stringify(text)}`);
      cur += text.slice(i + 1, end);
      started = true;
      quoted = true;
      i = end + 1;
    } else if (ch === '"') {
      i++;
      started = true;
      quoted = true;
      for (;;) {
        if (i >= text.length) throw new Error(`bash: unterminated " in ${JSON.stringify(text)}`);
        const c = text[i];
        if (c === '"') {
          i++;
          break;
        }
        if (c === '\\' && i + 1 < text.length && '"\\$`\n'.includes(text[i + 1])) {
          cur += text[i + 1];
          i += 2;
        } else if (c === '$' || c === '`') {
          throw unquoted('bash', c, text); // would expand inside double quotes
        } else {
          cur += c;
          i++;
        }
      }
    } else if (BARE.test(ch)) {
      cur += ch;
      started = true;
      i++;
    } else if (ch === '\\' && i + 1 < text.length) {
      quoted = true;
      cur += text[i + 1]; // backslash escapes the next character (only \' is ever produced)
      started = true;
      i += 2;
    } else {
      throw unquoted('bash', ch, text);
    }
  }
  flush();
  return out;
}

/** The splitter the brief calls `shellSplit`: bash style. */
export const shellSplit = bashSplit;

const PS_SINGLE_QUOTES = "'\u2018\u2019\u201a\u201b";

/** PowerShell: bare words and 'single quotes' where any single-quote character (incl. typographic ones) is doubled to be literal. A bare token must not start with `@` (splatting). */
export function powershellSplit(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  let quoted = false;
  let i = 0;
  const flush = () => {
    if (started && !quoted && cur === '--%') throw unquoted('powershell', '--%', text); // the stop-parsing token
    if (started) out.push(cur);
    quoted = false;
    cur = '';
    started = false;
  };

  while (i < text.length) {
    const ch = text[i];
    if (SPACE.test(ch)) {
      flush();
      i++;
    } else if (PS_SINGLE_QUOTES.includes(ch)) {
      started = true;
      quoted = true;
      i++;
      for (;;) {
        if (i >= text.length) throw new Error(`powershell: unterminated ' in ${JSON.stringify(text)}`);
        const c = text[i];
        if (PS_SINGLE_QUOTES.includes(c)) {
          const next = text[i + 1];
          if (next === c) {
            cur += c; // doubled = literal
            i += 2;
            continue;
          }
          if (next !== undefined && PS_SINGLE_QUOTES.includes(next)) {
            throw new Error(`powershell: a lone ${JSON.stringify(c)} next to another quote ends the string early in ${JSON.stringify(text)}`);
          }
          i++;
          break;
        }
        cur += c;
        i++;
      }
    } else if (BARE.test(ch)) {
      if (!started && ch === '@') throw unquoted('powershell', ch, text);
      cur += ch;
      started = true;
      i++;
    } else {
      throw unquoted('powershell', ch, text);
    }
  }
  flush();
  return out;
}

/**
 * cmd.exe + the Microsoft C runtime argument rules (what node.exe and most programs use):
 *  - cmd itself toggles "quoted" on EVERY `"` (a backslash does not protect it), and acts on `& | < > ( ) ^` while
 *    not quoted, so any special character outside that parity throws;
 *  - the program then splits the line: 2n backslashes + `"` = n backslashes and a quote delimiter, 2n+1 = n
 *    backslashes and a literal `"`, and `""` inside a quoted part is a literal `"`.
 */
export function cmdSplit(text: string): string[] {
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && !SPACE.test(ch) && !BARE.test(ch)) throw unquoted('cmd', ch, text);
  }
  if (quoted) throw new Error(`cmd: unterminated " in ${JSON.stringify(text)}`);

  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && SPACE.test(text[i])) i++;
    if (i >= text.length) break;

    let cur = '';
    let inQuote = false;
    const quote = () => {
      if (inQuote && text[i + 1] === '"') {
        cur += '"';
        i += 2;
      } else {
        inQuote = !inQuote;
        i++;
      }
    };

    while (i < text.length) {
      const ch = text[i];
      if (!inQuote && SPACE.test(ch)) break;
      if (ch === '\\') {
        let slashes = 0;
        while (text[i] === '\\') {
          slashes++;
          i++;
        }
        if (text[i] !== '"') {
          cur += '\\'.repeat(slashes);
          continue;
        }
        cur += '\\'.repeat(slashes >> 1);
        if (slashes % 2 === 1) {
          cur += '"';
          i++;
        } else {
          quote();
        }
      } else if (ch === '"') {
        quote();
      } else {
        cur += ch;
        i++;
      }
    }
    out.push(cur);
  }
  return out;
}

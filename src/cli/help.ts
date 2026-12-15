/**
 * The `--help` text. The option lists are generated from `OPTION_SPECS` (so a flag cannot exist without being
 * documented); profiles, exit codes and examples are written here. Plain text: no colour, wrapped at 100 columns.
 */
import { OPTION_SPECS, PROFILES, VERSION } from '../core/index.ts';
import type { OptionGroup, OptionSpec } from '../core/index.ts';
import { wrap } from '../report/console/widgets.ts';

export const HELP_WIDTH = 100;

const INDENT = '  ';
/** Width of the flag column of an option row (the description starts after it). */
const FLAG_W = 26;

const GROUP_TITLES: ReadonlyArray<readonly [OptionGroup, string]> = [
  ['target', 'WHAT TO TEST'],
  ['shape', 'LOAD SHAPE'],
  ['criteria', 'CRITERIA & SAFETY'],
  ['http', 'HTTP'],
  ['output', 'OUTPUT'],
];

/** Placeholder text of a flag's value, where the kind alone would not say enough. */
const PLACEHOLDERS: Readonly<Record<string, string>> = {
  urls: '<urls>',
  sitemap: '<urls>',
  'base-url': '<url>',
  include: '<regex>',
  exclude: '<regex>',
  mode: '<mode>',
  stage: '<shape>',
  'slo-errors': '<pct>',
  'abort-errors': '<pct>',
  header: '"Name: value"',
  'error-marker': '<text>',
  'expect-text': '<text>',
  report: '<formats>',
  out: '<dir>',
  config: '<file>',
};

function placeholder(spec: OptionSpec): string {
  const fixed = PLACEHOLDERS[spec.key];
  if (fixed !== undefined) return fixed;
  switch (spec.kind) {
    case 'flag':
      return '';
    case 'int':
    case 'number':
      return '<n>';
    case 'duration':
    case 'durationMs':
      return '<time>';
    case 'workers':
      return '<auto|n>';
    case 'enum':
      return spec.choices === undefined ? '<value>' : `<${spec.choices.join('|')}>`;
    default:
      return '<text>';
  }
}

function defaultNote(spec: OptionSpec): string {
  if (spec.defaultText === undefined) return '';
  const text = spec.defaultText.replace('<version>', VERSION);
  return text.startsWith('profile') ? ' The default depends on the profile.' : ` Default: ${text}.`;
}

/** One option: `  --flag <value>   description Default: x.`, the description wrapped under itself. */
function optionRows(spec: OptionSpec): string[] {
  const flag = `--${spec.key}${placeholder(spec) === '' ? '' : ` ${placeholder(spec)}`}`;
  const text = wrap(`${spec.help}${defaultNote(spec)}`, HELP_WIDTH - INDENT.length - FLAG_W);
  const hang = INDENT + ' '.repeat(FLAG_W);
  if (flag.length < FLAG_W) {
    return text.map((line, i) => (i === 0 ? INDENT + flag.padEnd(FLAG_W) + line : hang + line));
  }
  return [INDENT + flag, ...text.map((line) => hang + line)];
}

/** A paragraph wrapped to the help width. */
function paragraph(text: string, indent = ''): string[] {
  return wrap(text, HELP_WIDTH - indent.length).map((line) => indent + line);
}

/** `label  text` rows with the text wrapped under itself. */
function labelled(rows: ReadonlyArray<readonly [string, string]>, labelWidth: number): string[] {
  const hang = INDENT + ' '.repeat(labelWidth);
  return rows.flatMap(([label, text]) =>
    wrap(text, HELP_WIDTH - INDENT.length - labelWidth).map((line, i) => (i === 0 ? INDENT + label.padEnd(labelWidth) + line : hang + line)),
  );
}

const PROFILE_HELP: Readonly<Record<string, string>> = {
  smoke: 'quick health check of a sample of pages (2 users; sitemaps are capped at 50 URLs)',
  crawl: 'visit EVERY URL once (coverage: errors, redirect loops, bad pages); 10 users',
  load: 'ramp to N users, hold, ramp down (default 50 users, 5 min hold). Add --start-users 30 to begin at 30 and move to --users 50',
  stress: 'step the load up until the targets break, then check recovery (25-user steps up to 300) [needs --yes or typing YES]',
  spike: 'light load, a sudden surge, back down, recovery [needs --yes or typing YES]',
  soak: 'moderate constant load for a long time (default 30 users, 30 min) [needs --yes or typing YES]',
  custom: 'any shape via --stage (implied whenever --stage is used)',
};

const EXIT_CODES: ReadonlyArray<readonly [string, string]> = [
  ['0', 'passed, or the capacity limit was found (stress)'],
  ['1', 'passed with warnings'],
  [
    '2',
    'failed (a target was missed, redirect loops, errors, the protective stop). Also returned when the verdict was a pass but the requested report files could not be written',
  ],
  ['64', 'usage error (also: stress, spike or soak without --yes when there is no terminal to ask on)'],
  ['130', 'stopped with Ctrl+C (the report is still printed and written), or the YES confirmation was declined'],
];

const SITEMAP = 'https://example.com/sitemap.xml';

const EXAMPLES: ReadonlyArray<readonly [string, string]> = [
  ['Homepage only, quick health check', 'smoke --urls https://example.com/'],
  ['10 random pages of a sitemap (the same ones every time; change them with --seed)', `load --sitemap ${SITEMAP} --max-urls 10 --seed 42`],
  ['Two sitemaps, every page once', `crawl --sitemap "https://a.example/sitemap.xml;https://b.example/sitemap.xml"`],
  ['30 users for 2 min, then up to 50', `load --sitemap ${SITEMAP} --start-users 30 --users 50 --start-duration 2m --ramp 3m --duration 10m`],
  ['Your own stages', `--sitemap ${SITEMAP} --stage 30@2m --stage 30-50@3m --stage 50@5m`],
  ['Find the limit (heavy: needs --yes)', `stress --sitemap ${SITEMAP} --max-users 400 --step-users 50 --yes`],
  ['Also write HTML and Markdown reports', `load --sitemap ${SITEMAP} --report html,md --out reports`],
  ['Fixed request rate (open model)', `load --urls https://example.com/ --model open --rps 40 --duration 5m`],
];

function build(): string {
  const lines: string[] = [];
  const section = (title: string, body: string[]): void => {
    lines.push('', title, ...body);
  };

  lines.push(...paragraph(`http-load-testing ${VERSION} - load testing for URL lists and sitemaps, with a live console dashboard`));
  section('USAGE', [
    `${INDENT}http-load-testing [profile] [options]`,
    `${INDENT}npx @ihorleleka/http-load-testing@latest [profile] [options]`,
    '',
    ...paragraph(
      'Give exactly one target: --urls (one or more pages) or --sitemap (one or more sitemaps). Put lists in quotes, ' +
        'e.g. --urls "https://a.example/;https://b.example/", so that your shell keeps the ; (or &) intact. ' +
        'The results are printed in the console; --report adds html, json or md files.',
      INDENT,
    ),
  ]);

  section('PROFILES', labelled(PROFILES.map((p) => [p, PROFILE_HELP[p] ?? ''] as const), 9));

  for (const [group, title] of GROUP_TITLES) {
    section(title, OPTION_SPECS.filter((s) => s.group === group).flatMap(optionRows));
  }

  section('EXIT CODES', labelled(EXIT_CODES, 5));

  section('ENVIRONMENT', [
    ...labelled(
      [
        ['NO_COLOR', 'set it to turn colours off (same as --no-color); colours are also off when output is not a terminal'],
        ['HTTP_LOAD_TESTING_DEBUG', 'set it to 1 to see a stack trace for an unexpected error'],
      ],
      26,
    ),
  ]);

  const examples: string[] = [];
  for (const [what, command] of EXAMPLES) {
    examples.push(`${INDENT}# ${what}`);
    // A flag and its value stay on one line (non-breaking space while wrapping).
    const wrapped = wrap(`http-load-testing ${command}`.replace(/(--[\w-]+) (?!--)/g, '$1\u00a0'), HELP_WIDTH - INDENT.length - 4).map((l) => l.replaceAll('\u00a0', ' '));
    wrapped.forEach((line, i) => examples.push(`${INDENT}${i === 0 ? '' : '    '}${line}`));
  }
  section('EXAMPLES', examples);

  return lines.join('\n');
}

export const USAGE: string = build();

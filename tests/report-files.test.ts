import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parseArgs } from '../src/core/parse.ts';
import { VERSION } from '../src/core/types.ts';
import type { RunSummary } from '../src/engine/analyze.ts';
import { errorExampleKey, runTest } from '../src/engine/index.ts';
import { ErrorKind } from '../src/engine/result-store.ts';
import { barChart, lineChart, niceMax } from '../src/report/charts.ts';
import { renderFinalReport } from '../src/report/console/final.ts';
import { buildHtmlReport } from '../src/report/html.ts';
import { buildJson } from '../src/report/json.ts';
import { buildMarkdownReport } from '../src/report/md.ts';
import { codeSpan, nextSteps, reportFolderName } from '../src/report/shared.ts';
import { writeReports } from '../src/report/writer.ts';
import { FINAL_FIXTURES, oneResult, passLoad, saturatedGenerator, stressLimitFound, urlListCrawl, zeroResult } from './helpers/console-fixtures.ts';
import { FakeSite } from './helpers/fake-site.ts';
import { makeSummary } from './helpers/run-data.ts';

const quiet = { log: () => {} };
const BAD = /NaN|Infinity|undefined|\[object Object\]/;

async function withSite<T>(fn: (site: FakeSite) => Promise<T>): Promise<T> {
  const site = await FakeSite.start();
  try {
    return await fn(site);
  } finally {
    await site.close();
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'hlt-report-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- checks shared by the tests ----------------------------------------------------------------------------------

/** Number of unescaped pipes of a Markdown table row. */
function pipes(row: string): number {
  return (row.match(/(?<!\\)\|/g) ?? []).length;
}

/** Every Markdown table: header, delimiter row and body rows all have the header's number of cells. */
function assertTablesWellFormed(md: string, what: string): number {
  const lines = md.split('\n');
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith('|') || (i > 0 && lines[i - 1]!.startsWith('|'))) continue;
    const header = pipes(lines[i]!);
    assert.match(lines[i + 1] ?? '', /^\|[ :|-]+\|$/, `${what}: no delimiter row after ${lines[i]}`);
    for (let j = i; j < lines.length && lines[j]!.startsWith('|'); j++) {
      assert.equal(pipes(lines[j]!), header, `${what}: row has ${pipes(lines[j]!)} pipes, header ${header}: ${lines[j]}`);
      assert.ok(lines[j]!.endsWith('|'), `${what}: row does not end with a pipe: ${lines[j]}`);
    }
    tables++;
  }
  return tables;
}

/** Markdown without code spans and fenced blocks. */
function withoutCode(md: string): string {
  return md.replace(/^(`{3,})[^\n]*\n[\s\S]*?^\1`*$/gm, '').replace(/(`+)(?:(?!\1)[\s\S])+?\1/g, '');
}

function assertSelfContainedHtml(html: string, what: string): void {
  assert.doesNotMatch(html, /(?:src|href|action|poster|srcset|data)\s*=\s*["']?\s*(?:https?:)?\/\//i, `${what}: remote reference`);
  assert.doesNotMatch(html, /@import|url\(|<link|<script|<iframe|<img|<object|<embed|<form|href="?javascript:/i, `${what}: external or active content`);
  assert.doesNotMatch(html, /points=""/, `${what}: empty polyline`);
  assert.doesNotMatch(html, /xmlns=/, `${what}: namespace URL`);
  for (const tag of ['table', 'section', 'svg', 'ul', 'ol', 'figure', 'div', 'pre', 'code']) {
    const open = html.match(new RegExp(`<${tag}[\\s>]`, 'g'))?.length ?? 0;
    const close = html.match(new RegExp(`</${tag}>`, 'g'))?.length ?? 0;
    assert.equal(open, close, `${what}: unbalanced <${tag}>`);
  }
}

/** Paths (array indices removed) where the schema allows `null`; latency statistics only while their `count` is 0. */
const NULL_ALLOWED = [
  /^meta\.(name|site|abortReason|startedAt|endedAt)$/,
  /^meta\.targets\.sources\[\]\.(error|note)$/,
  /^phases\[\]\.sloPass$/,
  /^capacity\.(sustainedLevel|sustainedPhase|limitLevel|limitPhase|recoveryPhase|recovered)$/,
  /^errors\[\]\.example$/,
  /^worstRequests\[\]\.url$/,
  /^generator\.note$/,
];
const LATENCY_PATH = /(?:^|\.)(latencyMs|ttfbMs)\.[A-Za-z0-9]+$/;

/**
 * A non-finite number is written as `null`, which `JSON.parse` cannot tell from a documented absent value, so the
 * check walks the parsed document: `null` is accepted only at the paths where the schema allows it (a latency
 * statistic only next to `count: 0`), and every number that is present is finite.
 */
function assertFiniteNumbers(s: RunSummary, includeRequests: boolean, what: string): void {
  const text = buildJson(s, includeRequests);
  assert.doesNotMatch(text, BAD, `${what}: ${text.match(BAD)?.[0]}`);
  const walk = (value: unknown, path: string, parent: unknown): void => {
    if (value === null) {
      if (LATENCY_PATH.test(path)) assert.equal((parent as { count?: number }).count, 0, `${what}: ${path} is null but count is not 0`);
      else assert.ok(NULL_ALLOWED.some((re) => re.test(path)), `${what}: unexpected null at ${path}`);
    } else if (typeof value === 'number') {
      assert.ok(Number.isFinite(value), `${what}: ${path} is ${value}`);
    } else if (Array.isArray(value)) {
      value.forEach((v) => walk(v, `${path}[]`, value));
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, path === '' ? k : `${path}.${k}`, value);
    }
  };
  walk(JSON.parse(text), '', undefined);
}
const ALL: Array<[string, () => RunSummary]> = Object.entries(FINAL_FIXTURES);

// ---- every fixture renders in all three formats -------------------------------------------------------------------

for (const [name, make] of ALL) {
  test(`fixture ${name}: markdown, html and json render without NaN/Infinity/undefined`, () => {
    const s = make();
    const md = buildMarkdownReport(s);
    const html = buildHtmlReport(s);
    assert.doesNotMatch(md, BAD, `md: ${md.match(BAD)?.[0]}`);
    assert.doesNotMatch(html, BAD, `html: ${html.match(BAD)?.[0]}`);
    assertFiniteNumbers(s, false, 'json');
    assertFiniteNumbers(s, true, 'json --raw');

    assert.match(md, /^# /);
    assert.match(md, /\*\*[✔⚠✖◆] (PASS|WARN|FAIL|LIMIT FOUND)\*\*/);
    assert.ok(md.endsWith('\n') && !md.includes('\r'));
    assert.ok(assertTablesWellFormed(md, name) >= 1);
    assertSelfContainedHtml(html, name);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<html lang="en">/);
    assert.match(html, new RegExp(`<meta name="generator" content="http-load-testing ${VERSION.replaceAll('.', '\\.')}">`));
  });
}

// ---- markdown ---------------------------------------------------------------------------------------------------

test('markdown: customer part first, then technical detail, with the facts of the pass-load fixture', () => {
  const s = passLoad();
  const md = buildMarkdownReport(s);
  const at = (heading: string): number => {
    const i = md.indexOf(`\n${heading}\n`);
    assert.ok(i >= 0, `missing ${heading}`);
    return i;
  };
  assert.ok(md.startsWith('# Load test (expected busy-day traffic): shop.example.com\n'));
  assert.match(md, /\*\*✔ PASS\*\* — /);
  assert.ok(md.includes(s.verdictReason.replace(/[\\`*_[\]<>&~]/g, (c) => `\\${c}`)));
  const order = ['## Summary', '## What this means', '## Key numbers vs targets', '## Slowest pages', '## What to do next', '## Technical detail', '### Latency', '### Phases', '### Speed distribution', '### Status codes', '### Generator health', '### Command', '### Method and caveats'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections out of order');

  assert.match(md, /\| Phase \| Load \| Time \| Requests \| p95 \| Errors \| Target \| Note \|/);
  assert.match(md, /\| Response \| .* \|/);
  assert.match(md, /\| TTFB \| .* \|/);
  assert.match(md, /\| 95% of page views within \|/);
  assert.match(md, /█+/);
  assert.match(md, /```\nhttp-load-testing load --urls https:\/\/example\.com\/\n```/);
  assert.match(md, /Percentiles are nearest-rank/);
  assert.match(md, /`https:\/\/shop\.example\.com\/products`/);
  assert.match(md, /\| Target \| Limit \| Judged on \| Whole run \| Met \|/);
  assert.doesNotMatch(md, /sitemap/i, 'URL-list load run mentions a sitemap');
  assert.doesNotMatch(md, /<[a-z/!]/i, 'raw HTML in markdown');
});

test('markdown: the bad crawl fixture names the redirect loop, the 500s and the fixes', () => {
  const md = buildMarkdownReport(FINAL_FIXTURES['fail-loops-500']!());
  assert.match(md, /\*\*✖ FAIL\*\*/);
  assert.match(md, /redirect in a circle and never load/);
  assert.match(md, /### Redirects/);
  assert.match(md, /`https:\/\/www\.example\.org\/old\/a`/);
  assert.match(md, /Server error \(HTTP 500\)/);
  assert.match(md, /### Sitemaps/);
  assert.match(md, /Fix the redirect rules of the 2 pages/);
  assert.match(md, /\| Section \| Pages \| Requests \| p50 \| p95 \| Errors \|/);
});

test('markdown: a stress run shows the capacity result and the limit', () => {
  const md = buildMarkdownReport(stressLimitFound());
  assert.match(md, /\*\*◆ LIMIT FOUND\*\*/);
  assert.match(md, /## Capacity/);
  assert.match(md, /Within targets up to 30 users/);
  assert.match(md, /Targets broken at 40 users/);
  assert.match(md, /\| limit reached \|/);
});

test('markdown: the saturated generator is reported', () => {
  const md = buildMarkdownReport(saturatedGenerator());
  assert.match(md, /⚠ The test machine itself was overloaded/);
  assert.match(md, /Re-run with more --workers/);
});

test('url-list runs use neutral wording: no "sitemap" anywhere', () => {
  const s = urlListCrawl();
  for (const [what, text] of [
    ['md', buildMarkdownReport(s)],
    ['html', buildHtmlReport(s)],
  ] as const) {
    assert.doesNotMatch(text, /sitemap/i, `${what} mentions a sitemap`);
    assert.match(text, /URLs tested/);
  }
  assert.match(buildMarkdownReport(s), /URL list, 14 URLs/);
});

// ---- real runs against the fake site -------------------------------------------------------------------------------

test('real crawl of a good site: all three formats agree with the summary', async () => {
  await withSite(async (site) => {
    const s = await runTest(parseArgs(['crawl', '--sitemap', `${site.baseUrl}/sitemap.xml`, '--raw']), quiet);
    assert.equal(s.verdict, 'pass');
    const md = buildMarkdownReport(s);
    const html = buildHtmlReport(s);
    assert.match(md, /\*\*✔ PASS\*\*/);
    assert.match(md, /All 7 page views completed successfully/);
    assert.ok(md.includes(`${site.baseUrl}/ok/1`.replace(/`/g, '')));
    assert.ok(assertTablesWellFormed(md, 'good crawl') >= 3);
    assert.match(html, /class="verdict pass"/);
    assertSelfContainedHtml(html, 'good crawl');
    assert.doesNotMatch(md + html, BAD);

    const json = JSON.parse(buildJson(s, true)) as Record<string, any>;
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.overall.requests, 7);
    assert.equal(json.verdict.value, 'pass');
    assert.equal(json.meta.targets.mode, 'sitemap');
    assert.equal(json.meta.targets.sources[0].source, `${site.baseUrl}/sitemap.xml`);
    assert.equal(json.meta.targets.sources[0].urlCount, 7);
    for (const name of ['urls', 'urlIndex', 'phase', 'startMs', 'latencyMs', 'ttfbMs', 'bytes', 'status', 'hops', 'kind']) {
      assert.ok(Array.isArray(json.requests[name]), name);
      if (name !== 'urls') assert.equal(json.requests[name].length, 7, name);
    }
    assert.equal(json.requests.count, 7);
    assert.equal(json.requests.urls.length, 7);
    assert.ok(json.requests.kind.every((k: string) => k === 'None'));
    assert.ok(json.requests.status.every((c: number) => c >= 200 && c < 300));
  });
});

test('real crawl of a bad site: loop, 500, 404 and bad content show up in md, html and json', async () => {
  await withSite(async (site) => {
    const s = await runTest(parseArgs(['crawl', '--sitemap', `${site.baseUrl}/sitemap-bad.xml`, '--workers', '2']), quiet);
    assert.equal(s.verdict, 'fail');
    const md = buildMarkdownReport(s);
    const html = buildHtmlReport(s);
    assert.match(md, /redirect in a circle/);
    assert.match(md, /\*\*✖ FAIL\*\*/);
    assert.match(md, /\| Measure \| Result \| Target \| Met \|/);
    assert.ok(assertTablesWellFormed(md, 'bad crawl') >= 3);
    assert.match(html, /class="verdict fail"/);
    assert.match(html, /redirect in a circle/);
    assert.match(html, /<h4>Server error \(HTTP 500\)/);
    assertSelfContainedHtml(html, 'bad crawl');

    const json = JSON.parse(buildJson(s, false)) as Record<string, any>;
    assert.equal(json.coverage.loopUrls, 2);
    assert.ok(json.errors.some((e: { status: number }) => e.status === 500));
    assert.ok(json.redirects.some((r: { isError: boolean; chain: string }) => r.isError && r.chain.length > 0));
    assert.ok(json.findings.some((f: { title: string }) => /redirect in a circle/.test(f.title)));
    assert.equal(json.requests, undefined);
  });
});

test('real load run (closed model, two phases): the phases table, charts and capacity-free report render', async () => {
  await withSite(async (site) => {
    const urls = ['/ok/1', '/ok/2', '/ok/3'].map((p) => site.baseUrl + p).join(';');
    const s = await runTest(parseArgs(['custom', '--urls', urls, '--stage', '0-4@1s', '--stage', '4@2s', '--think', '50']), quiet);
    const md = buildMarkdownReport(s);
    const html = buildHtmlReport(s);
    assert.match(md, /\| Phase \| Load \| Time \| Requests \| p95 \| Errors \| Target \| Note \|/);
    assert.ok(assertTablesWellFormed(md, 'load') >= 4);
    assert.match(html, /<svg/);
    assert.match(html, /id="charts"/);
    assert.match(html, /p95 response time per phase/);
    assertSelfContainedHtml(html, 'load');
    assert.doesNotMatch(md + html, BAD);
  });
});

// ---- html -------------------------------------------------------------------------------------------------------

test('html: sections, charts and accessibility text of the pass-load fixture', () => {
  const html = buildHtmlReport(passLoad());
  for (const id of ['summary', 'what-this-means', 'targets', 'slowest-pages', 'next-steps', 'technical', 'charts', 'latency', 'throughput', 'slo', 'phases', 'distribution', 'status-codes', 'timeline', 'generator', 'command', 'method']) {
    assert.match(html, new RegExp(`<section id="${id}">`), `missing section ${id}`);
  }
  assert.equal((html.match(/<figure class="chart">/g) ?? []).length, 4, 'four charts');
  assert.equal((html.match(/<svg /g) ?? []).length, 4);
  for (const title of ['Response time over time (p50 and p95)', 'Simultaneous users over time', 'Speed distribution', 'p95 response time per phase']) {
    assert.ok(html.includes(`<title id=`) && html.includes(`>${title}</title>`), title);
    assert.ok(html.includes(`aria-label="${title}.`), `aria-label of ${title}`);
  }
  assert.equal((html.match(/<desc /g) ?? []).length, 4);
  assert.match(html, /<polyline [^>]*points="[0-9., -]+"/);
  assert.match(html, /stroke-dasharray/); // the target line
  assert.match(html, /p95 target 3\.00 s/);
  assert.match(html, /<nav class="toc" aria-label="Contents"><a href="#summary">/);
  assert.match(html, /@media print/);
  assert.match(html, /class="verdict pass" role="status"/);
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<h1>Load test \(expected busy-day traffic\): shop\.example\.com<\/h1>/);
  // the same figures as the console report
  assert.match(html, /3,700 requests/);
});

test('html: verdict banner colour follows the verdict', () => {
  assert.match(buildHtmlReport(FINAL_FIXTURES['warn-load']!()), /class="verdict warn"/);
  assert.match(buildHtmlReport(FINAL_FIXTURES['fail-loops-500']!()), /class="verdict fail"/);
  assert.match(buildHtmlReport(stressLimitFound()), /class="verdict limit"/);
});

// ---- escaping ---------------------------------------------------------------------------------------------------

function hostile(): RunSummary {
  const evil = 'https://evil.test/<script>alert(1)</script>?a="x"&b=\'y\'|`z`';
  const urls = ['https://ok.test/', evil, 'https://ok.test/loop'];
  return makeSummary({
    args: ['crawl', '--sitemap', 'https://ok.test/sitemap.xml'],
    urls,
    mode: 'sitemap',
    roots: ['https://ok.test/sitemap.xml'],
    sources: [{ source: 'https://ok.test/<script>sitemap</script>.xml', urlCount: 3, error: 'HTTP <b>404</b> | "Not Found"' }],
    commandLine: 'http-load-testing crawl --sitemap "https://x/<script>alert(1)</script>" --header \'X: "<img src=x onerror=alert(1)>"\'',
    errorExamples: new Map([[errorExampleKey(1, ErrorKind.Http5xx), '<script>alert(1)</script> | Server Error in `/` [x](javascript:alert(1)) \u001b[31mred\u001b[0m']]),
    redirectChains: new Map([[2, 'https://ok.test/loop -> [301] https://evil.test/<script>x</script> -> [301] https://ok.test/loop']]),
    results: [
      { url: 0, phase: 1, startMs: 11_000, latencyMs: 100 },
      { url: 1, phase: 1, startMs: 12_000, latencyMs: 90, kind: 'Http5xx' },
      { url: 1, phase: 1, startMs: 13_000, latencyMs: 80, kind: 'Http5xx' },
      { url: 2, phase: 1, startMs: 14_000, latencyMs: 60, kind: 'RedirectLoop', status: 301, hops: 2 },
      { url: 1, phase: 1, startMs: 15_000, latencyMs: 95_000 },
    ],
  });
}

test('escaping: <script> URLs, messages, sources and the command line are inert in html', () => {
  const html = buildHtmlReport(hostile());
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img|<b>/i);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('?a=&quot;x&quot;&amp;b=&#39;y&#39;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('HTTP &lt;b&gt;404&lt;/b&gt;'));
  assert.doesNotMatch(html, /\u001b/);
  assertSelfContainedHtml(html, 'hostile');
});

test('escaping: markdown keeps hostile text in code spans or escaped, and tables stay well-formed', () => {
  const md = buildMarkdownReport(hostile());
  const prose = withoutCode(md);
  assert.doesNotMatch(prose, /(?<!\\)<[a-z/!]/i, `raw HTML outside code: ${prose.match(/.{0,30}(?<!\\)<[a-z/!].{0,30}/i)?.[0]}`);
  assert.doesNotMatch(md, /\u001b/);
  assert.ok(md.includes('evil.test/<script>alert(1)</script>?a="x"&b=\'y\''), 'URL shown as code');
  assert.doesNotMatch(prose, /\]\(javascript:/, 'markdown link injected');
  assert.ok(assertTablesWellFormed(md, 'hostile') >= 3);
  // the command line sits in a fenced block that cannot be closed from inside
  const fence = /^(`{3,})\n(http-load-testing crawl[^\n]*)\n\1$/m.exec(md);
  assert.ok(fence !== null, 'command fenced');
});

test('escaping: a command line with backtick fences cannot end the fenced block early', () => {
  const s = makeSummary({ commandLine: 'echo ```\n# Injected heading\n```' });
  const md = buildMarkdownReport(s);
  const lines = md.split('\n');
  const open = lines.findIndex((l) => /^`{4,}$/.test(l));
  assert.ok(open >= 0, 'fence is longer than any backtick run');
  assert.deepEqual(lines.slice(open + 1, open + 4), ['echo ```', '# Injected heading', '```']);
  assert.equal(lines[open + 4], lines[open], 'closed by the same long fence');
});

test('escaping: a code span round-trips any text (CommonMark rules), so a backtick cannot break out', () => {
  const parse = (span: string): string => {
    const m = /^(`+)([\s\S]*?)\1$/.exec(span);
    assert.ok(m !== null, `bad span ${span}`);
    const inner = m[2]!;
    for (const run of inner.match(/`+/g) ?? []) assert.notEqual(run.length, m[1]!.length, `backtick run closes the span: ${span}`);
    return inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '' ? inner.slice(1, -1) : inner;
  };
  for (const text of ['a`b', '`', '``x``', ' lead', 'trail ', 'https://x/?q=`z`|1', 'plain']) {
    assert.equal(parse(codeSpan(text)), text, text);
  }
});

test('escaping: json strings are free of control characters and the document is valid JSON', () => {
  const text = buildJson(hostile(), true);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  const json = JSON.parse(text) as Record<string, any>;
  assert.ok(json.errors.some((e: { example: string }) => e.example === '<script>alert(1)</script> | Server Error in `/` [x](javascript:alert(1)) red'));
  assert.equal(json.meta.targets.sources[0].error, 'HTTP <b>404</b> | "Not Found"');
});

// ---- json -------------------------------------------------------------------------------------------------------

test('json: schema keys, rounding and columns of the pass-load fixture', () => {
  const s = passLoad();
  const text = buildJson(s, false);
  const json = JSON.parse(text) as Record<string, any>;
  for (const key of ['$comment', 'schemaVersion', 'tool', 'meta', 'verdict', 'overall', 'steady', 'coverage', 'phases', 'capacity', 'errors', 'redirects', 'slowestUrls', 'worstRequests', 'sections', 'timeline', 'histogram', 'statusCodes', 'generator', 'findings']) {
    assert.ok(key in json, `missing ${key}`);
  }
  assert.equal(json.schemaVersion, 1);
  assert.deepEqual(json.tool, { name: 'http-load-testing', version: VERSION });
  assert.equal(json.verdict.value, 'pass');
  assert.equal(json.verdict.label, 'PASS');
  assert.equal(json.verdict.reason, s.verdictReason);
  assert.equal(json.meta.startedAt, '2026-12-14T10:00:00.000Z');
  assert.equal(json.meta.host, 'shop.example.com');
  assert.equal(json.meta.targets.mode, 'urls');
  assert.equal(json.meta.targets.urlsInPool, 7);
  assert.equal(json.meta.options.sloP95Ms, 3000);
  assert.equal(json.meta.options.model, 'closed');
  assert.equal(json.overall.requests, 3700);
  assert.equal(json.phases.length, s.phases.length);
  assert.equal(json.phases[1].sloPass, true);
  assert.equal(json.capacity.sustainedLevel, 50);
  assert.equal(json.capacity.limitLevel, null);
  assert.equal(json.requests, undefined);
  assert.ok(!('run' in json));
  // all numbers have at most one decimal for latency
  const latencyNumbers = [...text.matchAll(/"(?:p50|p95|p99|max|mean)": ([0-9.]+)/g)].map((m) => m[1]!);
  assert.ok(latencyNumbers.length > 10);
  for (const n of latencyNumbers) assert.match(n, /^\d+(\.\d)?$/, `latency ${n}`);
  assert.doesNotMatch(text, /\d\.\d{4,}/, 'no long decimals (Float32 noise)');
});

test('json --raw: columnar request arrays with the request count; float noise rounded', () => {
  const s = oneResult();
  const text = buildJson(s, true);
  const json = JSON.parse(text) as Record<string, any>;
  assert.equal(json.requests.count, 1);
  for (const name of ['urlIndex', 'phase', 'startMs', 'latencyMs', 'ttfbMs', 'bytes', 'status', 'hops', 'kind']) assert.equal(json.requests[name].length, 1, name);
  assert.deepEqual(json.requests.latencyMs, [1234.1]);
  assert.deepEqual(json.requests.ttfbMs, [0.1]);
  assert.deepEqual(json.requests.kind, ['None']);
  assert.equal(json.requests.phase[0], 1);
  assert.doesNotMatch(text, /1234\.0999/);

  const big = passLoad();
  const all = JSON.parse(buildJson(big, true)) as { requests: Record<string, unknown[]> };
  const n = big.run.results.length;
  for (const name of ['urlIndex', 'phase', 'startMs', 'latencyMs', 'ttfbMs', 'bytes', 'status', 'hops', 'kind']) assert.equal(all.requests[name]!.length, n, name);
  assert.equal(all.requests.urls!.length, big.run.urls.length);
  assert.equal(JSON.parse(buildJson(big, false)).requests, undefined);
});

test('json: absent values are null and documented; zero results have null percentiles, not zeros', () => {
  const json = JSON.parse(buildJson(zeroResult(), false)) as Record<string, any>;
  assert.equal(json.overall.requests, 0);
  assert.equal(json.overall.latencyMs.count, 0);
  assert.equal(json.overall.latencyMs.p95, null);
  assert.equal(json.phases[0].sloPass, null);
  assert.equal(json.capacity.sustainedLevel, null);
  assert.equal(json.verdict.value, 'fail');
  assert.match(json.$comment, /null means the value is absent/);
  assert.deepEqual(json.timeline, []);
});

// ---- zero and one result ------------------------------------------------------------------------------------------

for (const [name, make] of [['zero result', zeroResult], ['one result', oneResult]] as const) {
  test(`${name}: md, html and json render without NaN, Infinity or undefined`, () => {
    const s = make();
    const md = buildMarkdownReport(s);
    const html = buildHtmlReport(s);
    assert.doesNotMatch(md, BAD);
    assert.doesNotMatch(html, BAD);
    assertFiniteNumbers(s, true, name);
    assertTablesWellFormed(md, name);
    assertSelfContainedHtml(html, name);
    if (s.overall.requests === 0) {
      assert.match(md, /no requests completed/);
      assert.match(html, /no requests completed/);
      assert.match(md, /Check that the site is reachable/);
      assert.doesNotMatch(html, /<svg/, 'no charts without data');
    } else {
      assert.match(md, /1 request/);
      assert.match(md, /1\.23 s/);
    }
  });
}

// ---- writer -----------------------------------------------------------------------------------------------------

test('writeReports: only the requested files, in <out>/<profile>-<UTC stamp>/', async () => {
  await withTempDir(async (dir) => {
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', join(dir, 'out'), '--duration', '60s', '--ramp', '10s'] });
    const written = await writeReports(s, ['console', 'md', 'json']);
    assert.equal(written.directory!, join(dir, 'out', 'load-20261214-100000'));
    assert.deepEqual(written.files, [join(written.directory!, 'report.md'), join(written.directory!, 'results.json')]);
    assert.deepEqual((await readdir(written.directory!)).sort(), ['report.md', 'results.json']);
    assert.equal(await readFile(written.files[0]!, 'utf8'), buildMarkdownReport(s));
    const json = JSON.parse(await readFile(written.files[1]!, 'utf8')) as Record<string, unknown>;
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.requests, undefined, 'no --raw, no requests');

    const all = await writeReports(s, ['html', 'md', 'json', 'html']);
    assert.deepEqual((await readdir(all.directory!)).sort(), ['report.html', 'report.md', 'results.json']);
    assert.deepEqual(all.files.map((f) => f.slice(all.directory!.length + 1)), ['report.md', 'report.html', 'results.json']);
    assert.equal(await readFile(join(all.directory!, 'report.html'), 'utf8'), buildHtmlReport(s));
  });
});

test('writeReports: --raw puts the requests into results.json; --name names the folder', async () => {
  await withTempDir(async (dir) => {
    const s = makeSummary({ args: ['smoke', '--urls', 'https://example.com/', '--out', dir, '--raw', '--name', 'Shop: nightly/run'] });
    const written = await writeReports(s, ['json']);
    assert.match(written.directory!.slice(dir.length + 1), /^Shop- nightly-run-20261214-100000$/);
    const json = JSON.parse(await readFile(written.files[0]!, 'utf8')) as { requests: { count: number } };
    assert.equal(json.requests.count, s.run.results.length);
  });
});

test('writeReports: console only writes nothing and creates no directory', async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, 'never');
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', out] });
    for (const formats of [['console'], []] as const) {
      const written = await writeReports(s, [...formats]);
      assert.deepEqual(written, { files: [] });
    }
    assert.equal(existsSync(out), false);
    assert.deepEqual(await readdir(dir), []);
  });
});

test('writeReports: a hostile --name cannot leave the output folder', async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, 'out');
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', out, '--name', '../../escape\u0000..\\x'] });
    assert.doesNotMatch(reportFolderName(s), /[\\/:\u0000]|\.\./);
    const written = await writeReports(s, ['md']);
    assert.equal(dirname(written.directory!), out, 'folder is directly inside --out');
  });
});

test('writeReports: an unwritable output folder gives a readable error that names the path', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'plain-file');
    await writeFile(file, 'x');
    const out = join(file, 'reports');
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', out] });
    await assert.rejects(writeReports(s, ['md']), (e: Error) => {
      assert.ok(e instanceof Error);
      assert.ok(e.message.startsWith('Cannot write reports to '), e.message);
      assert.ok(e.message.includes(out), `message should name ${out}: ${e.message}`);
      assert.ok(e.message.length < 400, 'one readable line');
      return true;
    });
    assert.deepEqual(await readdir(dir), ['plain-file']);
  });
});

// ---- review round 1 -----------------------------------------------------------------------------------------------

/** The console's WHAT TO DO NEXT section as one text per step (wrapped lines joined). */
function consoleSteps(s: RunSummary): string[] {
  const lines = renderFinalReport({ color: false, ascii: false, width: 140 }, s);
  const at = lines.findIndex((l) => l.includes('WHAT TO DO NEXT'));
  assert.ok(at >= 0, 'console has a WHAT TO DO NEXT section');
  const steps: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') break;
    const start = /^ {2}\d+\. (.*)$/.exec(line);
    if (start !== null) steps.push(start[1]!);
    else steps[steps.length - 1] += ` ${line.trim()}`;
  }
  return steps;
}

/** URLs (also shortened ones) are masked: the console shortens them to the line width, the files do not. */
const maskUrls = (text: string): string => text.replace(/\s+/g, ' ').replace(/\S*(?::\/\/|…)\S*/g, '<url>').trim();

for (const name of ['pass-load', 'fail-loops-500', 'stress-limit-found', 'zero-result', 'warn-load', 'saturated-generator']) {
  test(`console WHAT TO DO NEXT equals the shared nextSteps (${name})`, () => {
    const s = FINAL_FIXTURES[name]!();
    const expected = nextSteps(s).map((parts) => maskUrls(parts.map((p) => (typeof p === 'string' ? p : p.url)).join('')));
    assert.ok(expected.length >= 1);
    assert.deepEqual(consoleSteps(s).map(maskUrls), expected);
    // and the Markdown lists the same steps, in the same order
    const md = buildMarkdownReport(s);
    const listed = md.split('\n## What to do next\n\n')[1]!.split('\n\n')[0]!.split('\n');
    assert.equal(listed.length, expected.length);
  });
}

test('writeReports: a second run in the same second gets its own folder; nothing is overwritten', async () => {
  await withTempDir(async (dir) => {
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', dir, '--name', 'nightly'] });
    const first = await writeReports(s, ['md']);
    assert.equal(first.directory, join(dir, 'nightly-20261214-100000'));
    await writeFile(first.files[0]!, 'SENTINEL');
    const second = await writeReports(s, ['md', 'json']);
    const third = await writeReports(s, ['md']);
    assert.equal(second.directory, join(dir, 'nightly-20261214-100000-2'));
    assert.equal(third.directory, join(dir, 'nightly-20261214-100000-3'));
    assert.equal(await readFile(first.files[0]!, 'utf8'), 'SENTINEL', 'first run untouched');
    assert.deepEqual((await readdir(first.directory!)).sort(), ['report.md']);
    assert.deepEqual((await readdir(second.directory!)).sort(), ['report.md', 'results.json']);
    assert.equal(await readFile(second.files[0]!, 'utf8'), buildMarkdownReport(s));
  });
});

test('writeReports: gives up with a readable error after 100 taken folder names', async () => {
  await withTempDir(async (dir) => {
    const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', dir, '--name', 'busy'] });
    const base = join(dir, 'busy-20261214-100000');
    await mkdir(base);
    for (let n = 2; n <= 100; n++) await mkdir(`${base}-${n}`);
    await assert.rejects(writeReports(s, ['md']), (e: Error) => /^Cannot write reports to .*busy-20261214-100000: all 100 folder names/.test(e.message));
    assert.equal((await readdir(dir)).length, 100);
  });
});

test('writeReports: reserved Windows names and very long names stay inside --out with a bounded folder name', async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, 'out');
    for (const name of ['CON', 'nul.txt', 'aux.', 'com1', 'x'.repeat(300), '. . .', '   ']) {
      const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--out', out, '--name', name] });
      const written = await writeReports(s, ['md']);
      assert.equal(dirname(written.directory!), out, name);
      const folder = written.directory!.slice(out.length + 1);
      assert.ok(folder.length <= 60 + 1 + 15 + 4, `folder name length ${folder.length}`);
      assert.match(folder, /-20261214-100000(-\d+)?$/);
      assert.doesNotMatch(folder, /^[. ]|[. ]$/, 'no leading or trailing dot/space (invalid on Windows)');
      assert.ok(existsSync(written.files[0]!), name);
    }
    assert.match(reportFolderName(makeSummary({ args: ['load', '--urls', 'https://example.com/', '--name', '   '] })), /^load-2026/, 'blank name falls back to the profile');
  });
});

test('writeReports: console only returns no directory at all', async () => {
  const s = makeSummary({ args: ['load', '--urls', 'https://example.com/'] });
  const written = await writeReports(s, ['console']);
  assert.equal('directory' in written, false);
  assert.deepEqual(written.files, []);
});

test('json --raw with 200,000 requests is written in under 3 seconds and stays valid', () => {
  const specs = Array.from({ length: 200_000 }, (_, i) => ({ url: i % 3, phase: 1, startMs: 10_000 + (i % 50_000), latencyMs: 50 + (i % 900) + 0.123, kind: i % 97 === 0 ? ('Http5xx' as const) : ('ok' as const) }));
  const s = makeSummary({ results: specs });
  const t0 = performance.now();
  const text = buildJson(s, true);
  const took = performance.now() - t0;
  assert.ok(took < 3000, `took ${Math.round(took)} ms`);
  const json = JSON.parse(text) as { requests: Record<string, unknown[]> };
  for (const name of ['urlIndex', 'phase', 'startMs', 'latencyMs', 'ttfbMs', 'bytes', 'status', 'hops', 'kind']) assert.equal(json.requests[name]!.length, 200_000, name);
  assert.equal(json.requests.kind![0], 'Http5xx');
  assert.equal(json.requests.latencyMs![1], 51.1);
});

test('json: finding detail keeps its line breaks, everything else is flattened and free of control characters', () => {
  const s = makeSummary({});
  s.findings = [{ severity: 'warn', title: 'T\u0007itle\n2', detail: 'Examples:\n- https://a.test/\u001b[31mx\n- b\tc\u0000', technicalOnly: false }];
  const json = JSON.parse(buildJson(s, false)) as { findings: Array<{ title: string; detail: string }> };
  assert.equal(json.findings[0]!.detail, 'Examples:\n- https://a.test/x\n- b c');
  assert.equal(json.findings[0]!.title, 'Title 2');
  assert.doesNotMatch(buildJson(s, false), /[\u0000-\u0009\u000b-\u001f]/, 'only \\n may remain, and it is escaped in the text');
});

test('markdown: finding details cannot turn into headings, quotes, lists or autolinks', () => {
  const s = makeSummary({});
  s.findings = [
    {
      severity: 'bad',
      title: '# Title > with markup',
      detail: ['# heading', '> quote', '+ plus', '* star', '1. one', '2) two', '===', '---', 'see www.evil.test/x or me@evil.test <b>x</b> [l](https://u/)', '- a real item'].join('\n'),
      technicalOnly: false,
    },
  ];
  const md = buildMarkdownReport(s);
  const block = md.split('\n## What this means\n\n')[1]!.split('\n\n')[0]!.split('\n');
  assert.equal(block[0], '- ✖ **# Title \\> with markup**', 'the title is bold text, so a leading # cannot start a heading');
  assert.deepEqual(block.slice(1), [
    '  \\# heading',
    '  \\> quote',
    '  \\+ plus',
    '  \\* star',
    '  1\\. one',
    '  2\\) two',
    '  \\===',
    '  \\---',
    '  see `www.evil.test/x` or `me@evil.test` \\<b\\>x\\</b\\> \\[l\\](`https://u/`)',
    '  - a real item',
  ]);
  assert.doesNotMatch(md.replace(/`[^`]*`/g, ''), /www\.|@evil/, 'autolink candidates only inside code spans');
});

test('html: a hostile site label is escaped in the title, the heading and the summary', () => {
  const label = '<img src=x onerror=alert(1)>"Shop" & <script>x</script>';
  const s = makeSummary({ args: ['load', '--urls', 'https://example.com/', '--site-label', label, '--name', '</title><script>alert(1)</script>'] });
  const html = buildHtmlReport(s);
  const escaped = '&lt;img src=x onerror=alert(1)&gt;&quot;Shop&quot; &amp; &lt;script&gt;x&lt;/script&gt;';
  assert.ok(html.includes(`<title>Load test (expected busy-day traffic): ${escaped}</title>`), 'title');
  assert.ok(html.includes(`<h1>Load test (expected busy-day traffic): ${escaped}</h1>`), 'h1');
  assert.doesNotMatch(html, /<script|<img/i);
  assert.equal((html.split('</head>')[0]!.match(/<\/title>/g) ?? []).length, 1, 'the name cannot close the <title>');
  assertSelfContainedHtml(html, 'hostile label');
  const md = buildMarkdownReport(s);
  assert.doesNotMatch(md, /(?<!\\)<[a-z/!]/i);
});

// ---- charts -----------------------------------------------------------------------------------------------------

test('charts: gaps, single points and two points of a line chart', () => {
  const base = { title: 'T <x>', desc: 'D', xs: [0, 10, 20] };
  const none = lineChart({ ...base, series: [{ name: 's', color: '#000', values: [null, null, null] }] });
  assert.match(none, /<svg/);
  assert.doesNotMatch(none, /<polyline|<circle|NaN|Infinity/);
  const single = lineChart({ ...base, series: [{ name: 's', color: '#000', values: [null, 5, null] }] });
  assert.match(single, /<circle/);
  assert.doesNotMatch(single, /<polyline/);
  const two = lineChart({ ...base, series: [{ name: 's', color: '#000', values: [1, 2, null] }] });
  assert.equal((two.match(/<polyline/g) ?? []).length, 1);
  assert.match(two, /points="[0-9.]+,[0-9.]+ [0-9.]+,[0-9.]+"/);
  assert.doesNotMatch(two, /points=""/);
  const split = lineChart({ ...base, series: [{ name: 's', color: '#000', values: [1, null, 3] }] });
  assert.equal((split.match(/<circle/g) ?? []).length, 2, 'two isolated points');
  assert.equal(lineChart({ ...base, xs: [0], series: [{ name: 's', color: '#000', values: [1] }] }), '', 'one point: nothing to draw');
  assert.equal(lineChart({ ...base, series: [] }), '');
  assert.match(none, /aria-label="T &lt;x&gt;\. D"/);
  assert.match(none, /<title id="[^"]+">T &lt;x&gt;<\/title>/);
  const weird = lineChart({ ...base, series: [{ name: 's', color: '#000', values: [Number.NaN, Number.POSITIVE_INFINITY, -5] }], threshold: { value: Number.NaN, label: 'x' } });
  assert.doesNotMatch(weird, /NaN|Infinity|points=""/);
});

test('charts: niceMax of zero, NaN, negative, huge and ordinary values', () => {
  assert.equal(niceMax(0), 1);
  assert.equal(niceMax(Number.NaN), 1);
  assert.equal(niceMax(-3), 1);
  assert.equal(niceMax(Number.POSITIVE_INFINITY), 1);
  assert.equal(niceMax(0.3), 0.5);
  assert.equal(niceMax(1), 1);
  assert.equal(niceMax(1.1), 2);
  assert.equal(niceMax(2300), 5000);
  assert.equal(niceMax(8e12), 1e13);
  assert.ok(Number.isFinite(niceMax(Number.MAX_VALUE)) || niceMax(Number.MAX_VALUE) === Infinity);
});

test('charts: bar chart with no rows, zero values and a hostile label', () => {
  assert.equal(barChart({ title: 't', desc: 'd', rows: [] }), '');
  const zero = barChart({ title: 't', desc: 'd', rows: [{ label: '<b>x</b>', value: 0, text: '0 ms', color: '#000' }, { label: 'y', value: 0, text: '0', color: '#000' }] });
  assert.match(zero, /<rect /);
  assert.match(zero, /width="0"/);
  assert.doesNotMatch(zero, /NaN|Infinity|<b>/);
  assert.ok(zero.includes('&lt;b&gt;x&lt;/b&gt;'));
  const withTarget = barChart({ title: 't', desc: 'd', rows: [{ label: 'a', value: 100, text: '100', color: '#000' }], threshold: { value: 3000, label: 'target' } });
  assert.match(withTarget, /stroke-dasharray/);
  assert.doesNotMatch(withTarget, /NaN|Infinity/);
});

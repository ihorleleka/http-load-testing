/**
 * Target loading: turns `--urls` or `--sitemap` into the pool of URLs to test.
 * Pipeline: collect -> rewrite to --base-url -> de-duplicate -> --include/--exclude -> cap (seeded pick).
 * Sitemaps may be indexes (followed, depth <= 4, cycle-safe) or gzip files; a bad source is reported in
 * `sources[].error` and never aborts the load unless the pool ends up empty.
 */
import { gunzipSync } from 'node:zlib';
import { UsageError } from '../core/duration.ts';
import type { TestOptions } from '../core/types.ts';
import { seededShuffle } from './prng.ts';

export { seededShuffle } from './prng.ts';

/** One place the URLs came from: a leaf sitemap, or the whole `--urls` list. */
export interface SourceInfo {
  source: string;
  urlCount: number;
  error?: string;
  /** Non-fatal remark, e.g. URLs ignored because of the per-sitemap limit. */
  note?: string;
}

export interface TargetResult {
  urls: string[];
  /** URLs found in the sources, before de-duplication. */
  totalInSources: number;
  duplicates: number;
  /** The sitemap URLs given (empty in URL-list mode). */
  roots: string[];
  sources: SourceInfo[];
  mode: 'urls' | 'sitemap';
}

export const MAX_SITEMAP_TEXT_BYTES = 50 * 1024 * 1024;
export const MAX_URLS_PER_SITEMAP = 50_000;
/** Sitemap documents fetched per run (indexes included). */
export const MAX_SITEMAP_FETCHES = 1_000;
/** URLs kept across all sitemaps of a run. */
export const MAX_TOTAL_URLS = 1_000_000;
/** Failed sitemaps listed individually in `sources`; further failures are summarised in one entry. */
export const MAX_FAILED_SOURCES = 20;
/** Sources named in the "no URLs found" message before `+N more`. */
const MAX_ERRORS_IN_MESSAGE = 5;

export interface TargetLimits {
  maxFetches: number;
  maxTotalUrls: number;
  maxFailedSources: number;
}

const DEFAULT_LIMITS: TargetLimits = {
  maxFetches: MAX_SITEMAP_FETCHES,
  maxTotalUrls: MAX_TOTAL_URLS,
  maxFailedSources: MAX_FAILED_SOURCES,
};

const num = (n: number) => n.toLocaleString('en-US');
const MAX_INDEX_DEPTH = 4;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_ELEMENT_DEPTH = 64;

// ------------------------------------------------------------------ parsing

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/y;
const LOC_CLOSE = /<\/(?:[\w.-]+:)?loc\s*>/gi;
const ENTITY = /&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()]!;
    const code = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/** Text of a `<loc>`: CDATA sections verbatim, everything else entity-decoded, then trimmed. */
function locText(raw: string): string {
  return raw
    .split(/<!\[CDATA\[([\s\S]*?)\]\]>/)
    .map((part, i) => (i % 2 === 1 ? part : decodeEntities(part)))
    .join('')
    .trim();
}

function isHttpUrl(text: string): boolean {
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tolerant `<loc>` extractor (no XML library). Any namespace prefix; CDATA; XML entities; comments skipped.
 * A `<loc>` counts when its parent is `<url>` or `<sitemap>` (or the root): `<image:loc>` and friends are ignored.
 * `<sitemap>` parents and everything inside a `<sitemapindex>` become `children`, the rest `urls`.
 * Non-http(s) values are dropped. Malformed input never throws; whatever was found is returned.
 */
export function parseSitemapXml(text: string): { urls: string[]; children: string[] } {
  const urls: string[] = [];
  const children: string[] = [];
  const stack: string[] = [];
  let i = 0;
  while ((i = text.indexOf('<', i)) !== -1) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', i) || text.startsWith('<!', i)) {
      const end = text.indexOf('>', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    TAG.lastIndex = i;
    const m = TAG.exec(text);
    if (!m) {
      // No unquoted '>' ahead: resume after the next '>' (stepping one character would rescan to the end each time).
      const gt = text.indexOf('>', i + 1);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    i = TAG.lastIndex;
    const local = m[2]!.slice(m[2]!.lastIndexOf(':') + 1).toLowerCase();
    if (m[1] === '/') {
      const at = stack.lastIndexOf(local);
      if (at >= 0) stack.length = at;
      continue;
    }
    if (m[3]!.endsWith('/')) continue; // self-closing
    if (local !== 'loc') {
      if (stack.length >= MAX_ELEMENT_DEPTH) break; // absurdly nested: stop, keep what we have
      stack.push(local);
      continue;
    }
    LOC_CLOSE.lastIndex = i;
    const close = LOC_CLOSE.exec(text);
    if (!close) break;
    const value = locText(text.slice(i, close.index));
    i = LOC_CLOSE.lastIndex;
    const parent = stack[stack.length - 1];
    const rootish = parent === undefined || parent === 'urlset' || parent === 'sitemapindex';
    if (!(parent === 'url' || parent === 'sitemap' || rootish) || !isHttpUrl(value)) continue;
    (parent === 'sitemap' || stack.includes('sitemapindex') ? children : urls).push(value);
  }
  return { urls, children };
}

/** Bytes of a sitemap to text: gzip (magic 1F 8B) is gunzipped, a UTF-8 BOM is stripped. Output over `maxBytes` throws. */
export function decodeSitemapBytes(bytes: Uint8Array, maxBytes = MAX_SITEMAP_TEXT_BYTES): string {
  let data = bytes;
  if (data.length > 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      data = gunzipSync(data, { maxOutputLength: maxBytes });
    } catch (err) {
      if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge(maxBytes);
      throw err;
    }
  }
  if (data.length > maxBytes) throw tooLarge(maxBytes);
  return new TextDecoder('utf-8').decode(data);
}

function tooLarge(maxBytes: number): Error {
  return new Error(`sitemap is larger than ${Math.round(maxBytes / (1024 * 1024))} MB after decoding`);
}

/** Reads a response body, failing as soon as it exceeds `maxBytes` (also covers fetch's own content-encoding decoding). */
export async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ------------------------------------------------------------------ filtering, rewriting, picking

function compile(option: 'include' | 'exclude', patterns: string[]): RegExp[] {
  return patterns.map((p) => {
    try {
      return new RegExp(p, 'i');
    } catch (err) {
      throw new UsageError(`--${option}: '${p}' is not a valid regular expression (${(err as Error).message}).`);
    }
  });
}

/** Keeps URLs matching any include pattern (all when none) and no exclude pattern; patterns are case-insensitive regexes. */
export function filterUrls(urls: string[], include: string[], exclude: string[]): string[] {
  return applyFilters(urls, compile('include', include), compile('exclude', exclude));
}

function applyFilters(urls: string[], inc: RegExp[], exc: RegExp[]): string[] {
  return urls.filter((u) => (inc.length === 0 || inc.some((r) => r.test(u))) && !exc.some((r) => r.test(u)));
}

/** `https://prod/x/y?z=1` + `https://stage/` -> `https://stage/x/y?z=1`. Unchanged without a base or for a non-absolute url. */
export function rewriteBase(url: string, baseUrl?: string): string {
  if (!baseUrl) return url;
  try {
    const u = new URL(url);
    return baseUrl.replace(/\/+$/, '') + u.pathname + u.search;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------------ loading

interface Collector {
  userAgent: string;
  signal: AbortSignal;
  log: ((m: string) => void) | undefined;
  limits: TargetLimits;
  visited: Set<string>;
  all: string[];
  sources: SourceInfo[];
  fetches: number;
  fetchLimitNoted: boolean;
  totalLimitNoted: boolean;
  failures: number;
  failureSummary: SourceInfo | undefined;
}

/** Records a failed sitemap; beyond `maxFailedSources` the failures are folded into one summary entry. */
function addFailure(c: Collector, source: string, error: string): void {
  c.failures++;
  if (c.failures <= c.limits.maxFailedSources) {
    c.sources.push({ source, urlCount: 0, error });
    return;
  }
  if (!c.failureSummary) {
    c.failureSummary = { source: '(other sitemaps)', urlCount: 0, error: '' };
    c.sources.push(c.failureSummary);
  }
  c.failureSummary.error = `${num(c.failures - c.limits.maxFailedSources)} more sitemap(s) failed`;
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : '';
  return cause && !err.message.includes(cause) ? `${err.message}: ${cause}` : err.message;
}

async function fetchSitemap(url: string, c: Collector): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': c.userAgent },
      signal: AbortSignal.any([c.signal, timeout]),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`);
    }
    return await readLimited(res, MAX_SITEMAP_TEXT_BYTES);
  } catch (err) {
    c.signal.throwIfAborted();
    if (timeout.aborted) throw new Error(`timed out after ${REQUEST_TIMEOUT_MS / 60_000} minutes`);
    throw err;
  }
}

async function collect(source: string, depth: number, c: Collector): Promise<void> {
  const key = source.toLowerCase();
  if (c.visited.has(key)) return; // cycle or repeat
  c.visited.add(key);
  if (depth > MAX_INDEX_DEPTH) {
    addFailure(c, source, `sitemap index nesting is deeper than ${MAX_INDEX_DEPTH} levels`);
    return;
  }
  if (c.all.length >= c.limits.maxTotalUrls) {
    if (!c.totalLimitNoted) {
      c.totalLimitNoted = true;
      c.sources.push({ source, urlCount: 0, note: `total URL limit (${num(c.limits.maxTotalUrls)}) reached; remaining sitemaps ignored` });
    }
    return;
  }
  if (c.fetches >= c.limits.maxFetches) {
    if (!c.fetchLimitNoted) {
      c.fetchLimitNoted = true;
      c.sources.push({ source, urlCount: 0, note: `sitemap fetch limit (${num(c.limits.maxFetches)}) reached; remaining sitemaps ignored` });
    }
    return;
  }
  c.fetches++;
  try {
    const parsed = parseSitemapXml(decodeSitemapBytes(await fetchSitemap(source, c)));
    if (parsed.children.length > 0) {
      c.log?.(`  ${source}: index with ${parsed.children.length} sitemap(s)`);
      let kids = parsed.children;
      if (kids.length > MAX_URLS_PER_SITEMAP) {
        c.sources.push({
          source,
          urlCount: 0,
          note: `${kids.length - MAX_URLS_PER_SITEMAP} more sitemaps ignored (limit ${MAX_URLS_PER_SITEMAP.toLocaleString('en-US')} per index)`,
        });
        kids = kids.slice(0, MAX_URLS_PER_SITEMAP);
      }
      for (const child of kids) await collect(child, depth + 1, c);
    }
    if (parsed.urls.length > 0 || parsed.children.length === 0) {
      if (parsed.urls.length === 0) {
        addFailure(c, source, 'no URLs found (not a sitemap: no <loc> entries)');
        c.log?.(`  ⚠ ${source}: no URLs found`);
        return;
      }
      const perSitemap = Math.min(parsed.urls.length, MAX_URLS_PER_SITEMAP);
      const kept = parsed.urls.slice(0, Math.min(perSitemap, Math.max(0, c.limits.maxTotalUrls - c.all.length)));
      c.all.push(...kept);
      const info: SourceInfo = { source, urlCount: kept.length };
      const notes: string[] = [];
      if (parsed.urls.length > perSitemap) {
        notes.push(`${parsed.urls.length - perSitemap} more URLs ignored (limit ${num(MAX_URLS_PER_SITEMAP)} per sitemap)`);
      }
      if (kept.length < perSitemap) {
        notes.push(`${perSitemap - kept.length} more URLs ignored (total limit ${num(c.limits.maxTotalUrls)} reached)`);
        c.totalLimitNoted = true;
      }
      if (notes.length > 0) info.note = notes.join('; ');
      c.sources.push(info);
      c.log?.(`  ${source}: ${kept.length.toLocaleString('en-US')} URL(s)`);
    }
  } catch (err) {
    c.signal.throwIfAborted();
    const message = describeError(err);
    addFailure(c, source, message);
    c.log?.(`  ⚠ ${source}: ${message}`);
  }
}

/**
 * Loads the target pool. URL-list mode applies only an explicit `--max-urls`; sitemap mode applies
 * `maxUrls ?? planDefaultMax`. Throws UsageError when no URL is left. Rejects with the abort reason when cancelled.
 */
export async function loadTargets(
  o: TestOptions,
  planDefaultMax: number | undefined,
  log: ((m: string) => void) | undefined,
  signal: AbortSignal,
  limits: Partial<TargetLimits> = {},
): Promise<TargetResult> {
  if (o.urls.length > 0 && o.sitemaps.length > 0) {
    throw new UsageError('Use either --urls or --sitemap, not both.');
  }
  if (o.urls.length === 0 && o.sitemaps.length === 0) {
    throw new UsageError('No targets given: pass --urls or --sitemap.');
  }
  // Compile the filters first: a bad pattern must fail before any network request.
  const inc = compile('include', o.include);
  const exc = compile('exclude', o.exclude);

  const mode: TargetResult['mode'] = o.sitemaps.length > 0 ? 'sitemap' : 'urls';
  const sources: SourceInfo[] = [];
  const roots: string[] = [];
  let all: string[];

  if (mode === 'urls') {
    all = [...o.urls];
    sources.push({ source: 'URL list', urlCount: all.length });
  } else {
    all = [];
    const seenRoots = new Set<string>();
    for (const root of o.sitemaps) if (seenRoots.add(root.toLowerCase())) roots.push(root);
    const collector: Collector = {
      userAgent: o.userAgent,
      signal,
      log,
      limits: { ...DEFAULT_LIMITS, ...limits },
      visited: new Set(),
      all,
      sources,
      fetches: 0,
      fetchLimitNoted: false,
      totalLimitNoted: false,
      failures: 0,
      failureSummary: undefined,
    };
    for (const root of roots) await collect(root, 0, collector);
  }

  const distinct = [...new Set(all.map((u) => rewriteBase(u, o.baseUrl)))];

  if (distinct.length === 0) {
    // Limit notes first: they explain why the rest was not even tried, and must not be cut off by many errors.
    const problems = [
      ...sources.filter((s) => !s.error && s.urlCount === 0 && s.note),
      ...sources.filter((s) => s.error),
    ].map((s) => `${s.source}: ${s.error || s.note}`);
    const shown = problems.slice(0, MAX_ERRORS_IN_MESSAGE);
    if (problems.length > shown.length) shown.push(`+${problems.length - shown.length} more`);
    throw new UsageError('No URLs were found in the sitemap(s).' + (shown.length > 0 ? ` ${shown.join('; ')}` : ''));
  }

  let pool = applyFilters(distinct, inc, exc);
  if (pool.length === 0) {
    throw new UsageError(`No URLs are left after applying --include/--exclude (${distinct.length} found).`);
  }

  const max = o.maxUrls ?? (mode === 'sitemap' ? planDefaultMax : undefined);
  if (max !== undefined && max > 0 && pool.length > max) pool = seededShuffle(pool, o.seed).slice(0, max);

  return { urls: pool, totalInSources: all.length, duplicates: all.length - distinct.length, roots, sources, mode };
}

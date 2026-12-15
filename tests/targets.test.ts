import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { defaultOptions, UsageError } from '../src/core/index.ts';
import type { TestOptions } from '../src/core/index.ts';
import {
  MAX_SITEMAP_FETCHES,
  decodeSitemapBytes,
  filterUrls,
  loadTargets,
  parseSitemapXml,
  readLimited,
  rewriteBase,
  seededShuffle,
} from '../src/engine/targets.ts';
import { FakeSite } from './helpers/fake-site.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const opts = (patch: Partial<TestOptions>): TestOptions => ({ ...defaultOptions(), ...patch });
const never = () => new AbortController().signal;

describe('parseSitemapXml', () => {
  it('reads a urlset ignoring namespaces, trimming whitespace and skipping image:loc', () => {
    const xml = `<?xml version="1.0"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
        <url>
          <loc>
             https://a.test/one
          </loc>
          <image:image><image:loc>https://a.test/img.png</image:loc></image:image>
        </url>
        <url><loc>https://a.test/two</loc></url>
      </urlset>`;
    assert.deepEqual(parseSitemapXml(xml), { urls: ['https://a.test/one', 'https://a.test/two'], children: [] });
  });

  it('handles prefixed element names', () => {
    const xml = '<s:urlset xmlns:s="x"><s:url><s:loc>https://a.test/p</s:loc></s:url></s:urlset>';
    assert.deepEqual(parseSitemapXml(xml).urls, ['https://a.test/p']);
  });

  it('decodes entities and CDATA', () => {
    const xml =
      '<urlset><url><loc>https://a.test/?x=1&amp;y=2&#38;z=&#x33;</loc></url>' +
      '<url><loc><![CDATA[https://a.test/?a=1&b=2]]></loc></url>' +
      '<url><loc>https://a.test/&lt;q&gt;&quot;&apos;</loc></url></urlset>';
    assert.deepEqual(parseSitemapXml(xml).urls, [
      'https://a.test/?x=1&y=2&z=3',
      'https://a.test/?a=1&b=2',
      `https://a.test/<q>"'`,
    ]);
  });

  it('does not decode entities twice', () => {
    assert.deepEqual(parseSitemapXml('<urlset><url><loc>https://a.test/?q=&amp;lt;</loc></url></urlset>').urls, [
      'https://a.test/?q=&lt;',
    ]);
  });

  it('ignores non-http(s) and empty loc values, and comments', () => {
    const xml =
      '<urlset><!-- <url><loc>https://a.test/commented</loc></url> -->' +
      '<url><loc>ftp://a.test/x</loc></url><url><loc>javascript:alert(1)</loc></url><url><loc> </loc></url>' +
      '<url><loc>HTTPS://a.test/UP</loc></url></urlset>';
    assert.deepEqual(parseSitemapXml(xml).urls, ['HTTPS://a.test/UP']);
  });

  it('turns a sitemapindex into children', () => {
    const xml =
      '<sitemapindex xmlns="x"><sitemap><loc>https://a.test/s1.xml</loc><lastmod>2020-01-01</lastmod></sitemap>' +
      '<sitemap><loc>https://a.test/s2.xml.gz</loc></sitemap></sitemapindex>';
    assert.deepEqual(parseSitemapXml(xml), { urls: [], children: ['https://a.test/s1.xml', 'https://a.test/s2.xml.gz'] });
  });

  it('treats a <sitemap> parent as a child even without a sitemapindex root', () => {
    const r = parseSitemapXml('<urlset><sitemap><loc>https://a.test/s.xml</loc></sitemap><url><loc>https://a.test/u</loc></url></urlset>');
    assert.deepEqual(r, { urls: ['https://a.test/u'], children: ['https://a.test/s.xml'] });
  });

  it('never throws on malformed input and returns what it found', () => {
    for (const bad of [
      '',
      'plain text',
      '<html><body><p>hello</p></body></html>',
      '<urlset><url><loc>https://a.test/ok</loc></url><url><loc>https://a.test/cut',
      '<urlset><url><loc>https://a.test/a</loc></urlset></url><<<>>><!-- unterminated',
      '<![CDATA[ never closed',
      '<a b="c>d" <url',
    ]) {
      assert.doesNotThrow(() => parseSitemapXml(bad));
    }
    assert.deepEqual(parseSitemapXml('<urlset><url><loc>https://a.test/ok</loc></url><url><loc>https://a.test/cut').urls, [
      'https://a.test/ok',
    ]);
    assert.deepEqual(parseSitemapXml('<html><body><p>hello</p></body></html>'), { urls: [], children: [] });
  });

  it('parses junk tags in linear time and still finds locs around them', () => {
    const good = (n: string) => `<url><loc>https://a.test/${n}</loc></url>`;
    for (const junk of ['<a '.repeat(200_000), '<a "x" '.repeat(100_000), "<a '".repeat(100_000), '<'.repeat(300_000)]) {
      const started = performance.now();
      let r: { urls: string[]; children: string[] } | undefined;
      assert.doesNotThrow(() => {
        r = parseSitemapXml(`<urlset>${good('before')}${junk}`);
      });
      const ms = performance.now() - started;
      assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
      assert.deepEqual(r!.urls, ['https://a.test/before']);
    }
    const mixed = parseSitemapXml(`<urlset>${good('one')}<a b="c <junk <junk <junk>${good('two')}</urlset>`);
    assert.deepEqual(mixed.urls, ['https://a.test/one', 'https://a.test/two']);
  });
});

describe('decodeSitemapBytes', () => {
  it('returns plain text and strips a UTF-8 BOM', () => {
    assert.equal(decodeSitemapBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('<urlset/>')])), '<urlset/>');
    assert.equal(decodeSitemapBytes(enc('héllo')), 'héllo');
  });

  it('gunzips content that starts with the gzip magic bytes', () => {
    const gz = gzipSync(Buffer.from('<urlset><url><loc>https://a.test/g</loc></url></urlset>'));
    assert.equal(gz[0], 0x1f);
    assert.equal(gz[1], 0x8b);
    assert.equal(decodeSitemapBytes(gz), '<urlset><url><loc>https://a.test/g</loc></url></urlset>');
  });

  it('refuses output larger than the limit (decompression bomb), gzip or plain', () => {
    const bomb = gzipSync(Buffer.alloc(50_000, 0x61));
    assert.ok(bomb.length < 1000);
    assert.throws(() => decodeSitemapBytes(bomb, 10_000), /larger than/);
    assert.throws(() => decodeSitemapBytes(new Uint8Array(20_000), 10_000), /larger than/);
    assert.equal(decodeSitemapBytes(bomb, 50_000).length, 50_000);
  });

  it('throws on a corrupt gzip stream', () => {
    assert.throws(() => decodeSitemapBytes(new Uint8Array([0x1f, 0x8b, 1, 2, 3])));
  });
});

describe('readLimited', () => {
  it('reads a body within the limit and rejects one beyond it', async () => {
    assert.deepEqual([...(await readLimited(new Response('abc'), 10))], [97, 98, 99]);
    await assert.rejects(readLimited(new Response('x'.repeat(100)), 10), /larger than/);
  });
});

describe('filterUrls', () => {
  const urls = ['https://a.test/Blog/1', 'https://a.test/blog/2', 'https://a.test/shop/3', 'https://a.test/shop/4?draft=1'];

  it('keeps everything without filters', () => {
    assert.deepEqual(filterUrls(urls, [], []), urls);
  });

  it('include is case-insensitive and any-of', () => {
    assert.deepEqual(filterUrls(urls, ['/BLOG/'], []), ['https://a.test/Blog/1', 'https://a.test/blog/2']);
    assert.deepEqual(filterUrls(urls, ['blog/1', 'shop/3'], []), ['https://a.test/Blog/1', 'https://a.test/shop/3']);
  });

  it('exclude wins over include', () => {
    assert.deepEqual(filterUrls(urls, ['/shop/'], ['draft']), ['https://a.test/shop/3']);
    assert.deepEqual(filterUrls(urls, [], ['BLOG']), ['https://a.test/shop/3', 'https://a.test/shop/4?draft=1']);
  });

  it('rejects an invalid regex naming the option and the pattern', () => {
    assert.throws(() => filterUrls(urls, ['('], []), (e: unknown) => e instanceof UsageError && /--include/.test(e.message) && e.message.includes("'('"));
    assert.throws(() => filterUrls(urls, [], ['[a-']), (e: unknown) => e instanceof UsageError && /--exclude/.test(e.message) && e.message.includes('[a-'));
  });
});

describe('rewriteBase', () => {
  it('swaps the origin and keeps path and query', () => {
    assert.equal(rewriteBase('https://prod/x/y?z=1', 'https://stage/'), 'https://stage/x/y?z=1');
    assert.equal(rewriteBase('https://prod/x', 'https://stage/app'), 'https://stage/app/x');
  });

  it('leaves the url alone without a base or when it is not absolute', () => {
    assert.equal(rewriteBase('https://prod/x', undefined), 'https://prod/x');
    assert.equal(rewriteBase('https://prod/x', ''), 'https://prod/x');
    assert.equal(rewriteBase('not a url', 'https://stage/'), 'not a url');
  });
});

describe('seededShuffle', () => {
  const items = Array.from({ length: 30 }, (_, i) => i);

  it('is deterministic per seed and does not mutate the input', () => {
    const copy = [...items];
    const a = seededShuffle(items, 1);
    assert.deepEqual(items, copy);
    assert.deepEqual(seededShuffle(items, 1), a);
    assert.notDeepEqual(seededShuffle(items, 2), a);
    assert.deepEqual([...a].sort((x, y) => x - y), items);
    assert.notDeepEqual(a, items);
  });

  it('handles empty and single-item lists', () => {
    assert.deepEqual(seededShuffle([], 1), []);
    assert.deepEqual(seededShuffle(['x'], 1), ['x']);
  });
});

describe('loadTargets: url list mode', () => {
  const many = Array.from({ length: 120 }, (_, i) => `https://a.test/p/${i}`);

  it('does not apply the profile default cap, but applies an explicit --max-urls', async () => {
    const all = await loadTargets(opts({ urls: many }), 50, undefined, never());
    assert.equal(all.urls.length, 120);
    assert.equal(all.mode, 'urls');
    assert.deepEqual(all.roots, []);
    assert.deepEqual(all.sources, [{ source: 'URL list', urlCount: 120 }]);

    const a = await loadTargets(opts({ urls: many, maxUrls: 10, seed: 1 }), 50, undefined, never());
    const b = await loadTargets(opts({ urls: many, maxUrls: 10, seed: 1 }), 50, undefined, never());
    assert.equal(a.urls.length, 10);
    assert.deepEqual(a.urls, b.urls);
    assert.equal(a.totalInSources, 120);
  });

  it('counts duplicates and keeps first occurrences in order', async () => {
    const r = await loadTargets(opts({ urls: ['https://a.test/1', 'https://a.test/2', 'https://a.test/1'] }), undefined, undefined, never());
    assert.deepEqual(r.urls, ['https://a.test/1', 'https://a.test/2']);
    assert.equal(r.totalInSources, 3);
    assert.equal(r.duplicates, 1);
    assert.equal(r.sources[0]!.urlCount, 3);
  });

  it('applies base-url rewriting before de-duplicating, then include/exclude', async () => {
    const r = await loadTargets(
      opts({
        urls: ['https://prod/a?x=1', 'https://other/a?x=1', 'https://prod/skip', 'https://prod/b'],
        baseUrl: 'https://stage',
        exclude: ['skip'],
      }),
      undefined,
      undefined,
      never(),
    );
    assert.deepEqual(r.urls, ['https://stage/a?x=1', 'https://stage/b']);
    assert.equal(r.duplicates, 1);
  });

  it('throws UsageError when filters leave nothing, or when nothing / both modes are given', async () => {
    await assert.rejects(loadTargets(opts({ urls: many, include: ['zzz'] }), undefined, undefined, never()), UsageError);
    await assert.rejects(loadTargets(opts({}), undefined, undefined, never()), UsageError);
    await assert.rejects(
      loadTargets(opts({ urls: many, sitemaps: ['https://a.test/s.xml'] }), undefined, undefined, never()),
      UsageError,
    );
  });
});

describe('loadTargets: sitemap mode (fake site)', () => {
  let site: FakeSite;
  before(async () => {
    site = await FakeSite.start();
  });
  after(async () => {
    await site.close();
  });
  const at = (p: string) => `${site.baseUrl}${p}`;
  const load = (sitemaps: string[], patch: Partial<TestOptions> = {}, def?: number, signal = never()) =>
    loadTargets(opts({ sitemaps, ...patch }), def, undefined, signal);

  it('loads a plain sitemap', async () => {
    const r = await load([at('/sitemap.xml')]);
    assert.equal(r.mode, 'sitemap');
    assert.equal(r.urls.length, 7);
    assert.deepEqual(r.urls, FakeSite.goodPaths.map(at));
    assert.deepEqual(r.roots, [at('/sitemap.xml')]);
    assert.deepEqual(r.sources, [{ source: at('/sitemap.xml'), urlCount: 7 }]);
    assert.equal(r.totalInSources, 7);
    assert.equal(r.duplicates, 0);
  });

  it('sends the configured User-Agent', async () => {
    const before = site.log.length;
    await load([at('/sitemap.xml')], { userAgent: 'my-agent/9' });
    assert.equal(site.log[before]!.headers['user-agent'], 'my-agent/9');
  });

  it('loads a .xml.gz sitemap (magic bytes) and a content-encoded gzip sitemap', async () => {
    assert.equal((await load([at('/gz-sitemap.xml')])).urls.length, 7);
    assert.equal((await load([at('/gz-encoded-sitemap.xml')])).urls.length, 7);
  });

  it('follows an index with a self reference and unions good + bad (13)', async () => {
    const r = await load([at('/sitemap-index.xml')]);
    assert.equal(r.urls.length, 13);
    assert.equal(r.sources.length, 2);
    assert.ok(r.sources.every((s) => s.error === undefined));
  });

  it('compares visited sitemaps case-insensitively', async () => {
    const r = await load([at('/sitemap.xml'), at('/SITEMAP.XML')]);
    assert.equal(r.urls.length, 7);
    assert.equal(r.sources.length, 1);
  });

  it('records a bad source (an HTML page with no URLs) next to a good one without failing', async () => {
    const r = await load([at('/sitemap.xml'), at('/nope.xml')]);
    assert.equal(r.urls.length, 7);
    assert.equal(r.sources.length, 2);
    const bad = r.sources.find((s) => s.source === at('/nope.xml'));
    assert.ok(bad?.error);
    assert.equal(bad.urlCount, 0);
  });

  it('records an HTTP 404 and a network error as source errors', async () => {
    const r = await load([at('/sitemap.xml'), at('/missing'), 'http://127.0.0.1:1/sitemap.xml']);
    assert.equal(r.urls.length, 7);
    const errors = r.sources.filter((s) => s.error);
    assert.equal(errors.length, 2);
    assert.match(errors[0]!.error!, /404/);
  });

  it('throws UsageError naming the source when the only sitemap is an HTML page (no URLs found)', async () => {
    await assert.rejects(load([at('/not-a-sitemap')]), (e: unknown) => {
      assert.ok(e instanceof UsageError);
      assert.match(e.message, /No URLs were found/);
      assert.ok(e.message.includes(at('/not-a-sitemap')));
      return true;
    });
  });

  it('applies maxUrls ?? planDefaultMax with a seeded pick, and --max-urls wins', async () => {
    const a = await load([at('/sitemap.xml')], { seed: 7 }, 3);
    const b = await load([at('/sitemap.xml')], { seed: 7 }, 3);
    assert.equal(a.urls.length, 3);
    assert.deepEqual(a.urls, b.urls);
    assert.equal(a.totalInSources, 7);
    assert.equal((await load([at('/sitemap.xml')], { maxUrls: 5 }, 3)).urls.length, 5);
    assert.equal((await load([at('/sitemap.xml')], {}, 100)).urls.length, 7);
  });

  it('rewrites to --base-url and filters', async () => {
    const r = await load([at('/sitemap.xml')], { baseUrl: 'https://stage.test', include: ['/ok/'] });
    assert.deepEqual(r.urls, [1, 2, 3, 4, 5].map((n) => `https://stage.test/ok/${n}`));
  });

  it('keeps at most 50,000 URLs per sitemap and notes the rest', async () => {
    const r = await load([at('/sitemap-huge.xml')]);
    assert.equal(r.urls.length, 50_000);
    assert.equal(r.sources[0]!.urlCount, 50_000);
    assert.match(r.sources[0]!.note ?? '', /10 more.*50,000/);
    assert.equal(r.sources[0]!.error, undefined);
  });

  it('rejects with the abort reason when the signal is aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(load([at('/sitemap.xml')], {}, undefined, ac.signal), (e: unknown) => (e as Error).name === 'AbortError');
  });

  it('logs progress through the log callback', async () => {
    const lines: string[] = [];
    await loadTargets(opts({ sitemaps: [at('/sitemap.xml')] }), undefined, (m) => lines.push(m), never());
    assert.ok(lines.some((l) => l.includes('sitemap.xml')));
  });
});

describe('loadTargets: index depth limit', () => {
  it('stops a chain of indexes deeper than 4 and reports it', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const n = Number(/\/idx(\d+)\.xml/.exec(req.url ?? '')?.[1] ?? 0);
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      res.setHeader('content-type', 'application/xml');
      res.end(
        n < 8
          ? `<sitemapindex><sitemap><loc>${base}/idx${n + 1}.xml</loc></sitemap></sitemapindex>`
          : `<urlset><url><loc>https://deep.test/x</loc></url></urlset>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const result = loadTargets(opts({ sitemaps: [`${base}/idx0.xml`] }), undefined, undefined, never());
      await assert.rejects(result, (e: unknown) => e instanceof UsageError && /deeper than 4/.test(e.message));
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('loadTargets: global limits', () => {
  /** Serves whatever `answer(path+query, base)` returns as XML and counts requests. */
  async function withServer(
    answer: (url: string, base: string) => string | number,
    run: (base: string, hits: () => number) => Promise<void>,
  ): Promise<void> {
    const { createServer } = await import('node:http');
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      const reply = answer(req.url ?? '/', `http://127.0.0.1:${(server.address() as { port: number }).port}`);
      if (typeof reply === 'number') {
        res.statusCode = reply;
        res.end('nope');
        return;
      }
      res.setHeader('content-type', 'application/xml');
      res.end(reply);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`, () => hits);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  /** Every index answers with 50 fresh unique children, so the tree never ends. */
  const endless = (url: string, base: string) => {
    const seed = url.replace(/\W/g, '');
    return `<sitemapindex>${Array.from({ length: 50 }, (_, i) => `<sitemap><loc>${base}/s?n=${seed}_${i}</loc></sitemap>`).join('')}</sitemapindex>`;
  };

  it('stops an endless index tree at the fetch limit (default constant) and terminates', async () => {
    assert.equal(MAX_SITEMAP_FETCHES, 1000);
    await withServer(endless, async (base, hits) => {
      await assert.rejects(
        loadTargets(opts({ sitemaps: [`${base}/s?n=root`] }), undefined, undefined, never()),
        (e: unknown) => e instanceof UsageError && /sitemap fetch limit \(1,000\) reached/.test(e.message),
      );
      assert.equal(hits(), MAX_SITEMAP_FETCHES);
    });
  });

  it('honours an injected fetch limit and keeps URLs found before the limit', async () => {
    const answer = (url: string, base: string) =>
      url.startsWith('/leaf')
        ? `<urlset><url><loc>https://a.test/${url.slice(1)}</loc></url></urlset>`
        : `<sitemapindex>${Array.from({ length: 10 }, (_, i) => `<sitemap><loc>${base}/leaf${i}</loc></sitemap>`).join('')}</sitemapindex>`;
    await withServer(answer, async (base, hits) => {
      const r = await loadTargets(opts({ sitemaps: [`${base}/root`] }), undefined, undefined, never(), { maxFetches: 4 });
      assert.equal(hits(), 4);
      assert.equal(r.urls.length, 3);
      const notes = r.sources.filter((s) => s.note);
      assert.equal(notes.length, 1);
      assert.match(notes[0]!.note!, /sitemap fetch limit \(4\) reached; remaining sitemaps ignored/);
    });
  });

  it('stops at the total URL ceiling, notes it and does not fetch further sitemaps', async () => {
    const site = await FakeSite.start();
    try {
      const idx = `${site.baseUrl}/sitemap-index.xml`;
      const cut = await loadTargets(opts({ sitemaps: [idx] }), undefined, undefined, never(), { maxTotalUrls: 10 });
      assert.equal(cut.urls.length, 10);
      assert.match(cut.sources.find((s) => s.source.endsWith('/sitemap-bad.xml'))!.note!, /3 more URLs ignored \(total limit 10 reached\)/);

      const before = site.requests;
      const stop = await loadTargets(opts({ sitemaps: [idx] }), undefined, undefined, never(), { maxTotalUrls: 7 });
      assert.equal(stop.urls.length, 7);
      assert.equal(site.requests - before, 2, 'index + first sitemap only');
      assert.ok(stop.sources.some((s) => /total URL limit \(7\) reached; remaining sitemaps ignored/.test(s.note ?? '')));
    } finally {
      await site.close();
    }
  });

  it('folds failures beyond the cap into one summary entry and limits the empty-pool message', async () => {
    const answer = (url: string, base: string) =>
      url === '/root'
        ? `<sitemapindex>${Array.from({ length: 60 }, (_, i) => `<sitemap><loc>${base}/gone${i}</loc></sitemap>`).join('')}</sitemapindex>`
        : 404;
    await withServer(answer, async (base) => {
      const ok = await loadTargets(opts({ sitemaps: [`${base}/root`, `${base}/leaf`] }), undefined, undefined, never()).catch((e: unknown) => e);
      assert.ok(ok instanceof UsageError);
      assert.match(ok.message, /\+\d+ more$/);
      assert.equal(ok.message.split('; ').length, 6);
      assert.ok(ok.message.includes('HTTP 404'));
    });
    const lenient = (url: string, base: string) =>
      url === '/root'
        ? `<sitemapindex>${Array.from({ length: 60 }, (_, i) => `<sitemap><loc>${base}/gone${i}</loc></sitemap>`).join('')}<sitemap><loc>${base}/good</loc></sitemap></sitemapindex>`
        : url === '/good'
          ? '<urlset><url><loc>https://a.test/g</loc></url></urlset>'
          : 404;
    await withServer(lenient, async (base) => {
      const r = await loadTargets(opts({ sitemaps: [`${base}/root`] }), undefined, undefined, never());
      assert.deepEqual(r.urls, ['https://a.test/g']);
      assert.equal(r.sources.length, 20 + 1 + 1); // 20 listed failures, one summary, the good sitemap
      assert.equal(r.sources.filter((s) => s.error).length, 21);
      assert.match(r.sources.find((s) => s.source === '(other sitemaps)')!.error!, /^40 more sitemap\(s\) failed$/);
    });
  });
});

describe('loadTargets: filters fail fast', () => {
  it('rejects a bad --include/--exclude before any request is made', async () => {
    const site = await FakeSite.start();
    try {
      await assert.rejects(
        loadTargets(opts({ sitemaps: [`${site.baseUrl}/sitemap.xml`], include: ['('] }), undefined, undefined, never()),
        (e: unknown) => e instanceof UsageError && /--include/.test(e.message),
      );
      await assert.rejects(
        loadTargets(opts({ sitemaps: [`${site.baseUrl}/sitemap.xml`], exclude: ['[a-'] }), undefined, undefined, never()),
        (e: unknown) => e instanceof UsageError && /--exclude/.test(e.message),
      );
      assert.equal(site.requests, 0);
    } finally {
      await site.close();
    }
  });
});

describe('FakeSite', () => {
  it('counts requests, serves healthy pages and closes cleanly with open connections', async () => {
    const site = await FakeSite.start();
    const ok = await fetch(`${site.baseUrl}/ok/1`);
    const body = await ok.text();
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') ?? '', /html/);
    assert.ok(body.length > 2000 && body.endsWith('</html>'));
    const echo = await (await fetch(`${site.baseUrl}/echo-headers`, { headers: { 'x-test': 'yes' } })).text();
    assert.ok(echo.length > 2500 && echo.endsWith('</html>'));
    assert.match(echo, /<pre>[\s\S]*&quot;x-test&quot;: &quot;yes&quot;[\s\S]*<\/pre>/);
    assert.equal(site.requests, 2);
    assert.equal((await fetch(`${site.baseUrl}/redir`)).url, `${site.baseUrl}/ok/1`);
    assert.equal((await fetch(`${site.baseUrl}/boom`)).status, 500);
    assert.equal((await fetch(`${site.baseUrl}/missing`)).status, 404);
    assert.match(await (await fetch(`${site.baseUrl}/soft`)).text(), /Server Error in/);
    assert.equal(await (await fetch(`${site.baseUrl}/short`)).text(), '<html>hi</html>');
    await assert.rejects(fetch(`${site.baseUrl}/loop-a`));
    await assert.rejects(fetch(`${site.baseUrl}/self`));

    const stalled = await fetch(`${site.baseUrl}/stall`);
    const reading = stalled.text().then(
      () => 'finished',
      () => 'failed',
    );
    await assert.rejects(fetch(`${site.baseUrl}/reset`).then((r) => r.text()));
    await site.close();
    assert.equal(await reading, 'failed');
    await site.close(); // idempotent
    await assert.rejects(fetch(`${site.baseUrl}/ok/1`));
  });
});

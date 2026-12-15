/**
 * In-process web site with deliberately good and bad pages, so engine/CLI tests run offline.
 * Port of the .NET FakeSite. `FakeSite.start()` listens on an ephemeral loopback port; `close()` also drops
 * keep-alive and stalled connections, so a test never leaves the event loop busy.
 *
 * Routes (everything else answers like a healthy page):
 *   /ok/1..5          healthy HTML page
 *   /redir            301 -> /ok/1
 *   /slow             healthy page after 300 ms
 *   /loop-a, /loop-b  302 redirect loop;  /self  301 -> itself
 *   /boom             500;  /missing  404
 *   /soft             200 whose body contains "Server Error in '/' Application"
 *   /short            200 with a tiny body (`<html>hi</html>`)
 *   /echo-headers     healthy page that shows the request headers (JSON inside <pre>)
 *   /count/N          302 -> /count/N+1 (endless chain of distinct URLs);  /bad-location  302 with an unparseable Location;
 *   /case <-> /CASE   302 redirect loop that differs only in letter case;
 *   /no-location      302 without a Location;  /redir-frag  302 -> /ok/2#frag
 *   /gzip             healthy page sent with content-encoding: gzip
 *   /gzip-404         404 whose gzip-encoded body decodes to 100,013 bytes;  /big-gzip  200 HTML, 1.5 MB decoded, gzip-encoded
 *   /drip             200 HTML headers at once, then ONE byte every 100 ms for up to 60 s
 *   /redir-slowbody   301 -> /ok/1 whose body drips one byte every 100 ms
 *   /big              200 HTML of 1.5 MB without a closing </html>;  /json  200 application/json, long body
 *   /stall            sends headers, then never finishes the body
 *   /reset            destroys the socket in the middle of the body
 *   /sitemap.xml (goodPaths), /sitemap-bad.xml (badPaths), /sitemap-index.xml (both + itself),
 *   /gz-sitemap.xml (gzip bytes, no content-encoding), /gz-encoded-sitemap.xml (content-encoding: gzip),
 *   /sitemap-huge.xml (50,010 URLs), /not-a-sitemap (HTML, 200)
 * A "healthy" page is HTML, longer than 2,000 bytes, ends with `</html>` and contains no error-marker phrase.
 */
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';

export interface LoggedRequest {
  method: string;
  /** Path and query as received. */
  url: string;
  /** Path only. */
  path: string;
  headers: IncomingHttpHeaders;
}

const HUGE_SITEMAP_URLS = 50_010;
const GZIP_404_BODY = '<html>' + 'z'.repeat(100_000) + '</html>';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function filler(): string {
  return '<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>'.repeat(60);
}

function page(title: string, extraBody = ''): string {
  return `<!doctype html><html><head><title>${escapeHtml(title)}</title></head><body>${extraBody}${filler()}</body></html>`;
}

export class FakeSite {
  static readonly goodPaths: string[] = ['/ok/1', '/ok/2', '/ok/3', '/ok/4', '/ok/5', '/redir', '/slow'];
  static readonly badPaths: string[] = ['/loop-a', '/self', '/boom', '/missing', '/soft', '/short'];

  readonly baseUrl: string;
  /** Number of requests received so far (all paths). */
  requests = 0;
  /** Every request received, in arrival order. */
  readonly log: LoggedRequest[] = [];

  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private closing: Promise<void> | undefined;

  private constructor(server: Server, baseUrl: string) {
    this.server = server;
    this.baseUrl = baseUrl;
  }

  static async start(): Promise<FakeSite> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    const site = new FakeSite(server, `http://127.0.0.1:${port}`);
    server.on('connection', (socket) => {
      site.sockets.add(socket);
      socket.on('close', () => site.sockets.delete(socket));
    });
    server.on('request', (req, res) => {
      site.handle(req, res).catch(() => {
        // client went away
        res.destroy();
      });
    });
    return site;
  }

  /** Stops listening and destroys every open connection (keep-alive, stalled, mid-body). Safe to call twice. */
  close(): Promise<void> {
    this.closing ??= new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
      for (const socket of this.sockets) socket.destroy();
    });
    return this.closing;
  }

  /** A `<urlset>` listing the given paths on this site. */
  sitemap(paths: readonly string[]): string {
    return (
      '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      paths.map((p) => `<url><loc>${this.baseUrl}${p}</loc></url>`).join('') +
      '</urlset>'
    );
  }

  private sitemapIndex(paths: readonly string[]): string {
    return (
      '<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      paths.map((p) => `<sitemap><loc>${this.baseUrl}${p}</loc></sitemap>`).join('') +
      '</sitemapindex>'
    );
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.requests++;
    const path = new URL(req.url ?? '/', this.baseUrl).pathname;
    this.log.push({ method: req.method ?? 'GET', url: req.url ?? '/', path, headers: req.headers });

    switch (path) {
      case '/sitemap.xml':
        return send(res, 200, 'application/xml', this.sitemap(FakeSite.goodPaths));
      case '/sitemap-bad.xml':
        return send(res, 200, 'application/xml', this.sitemap(FakeSite.badPaths));
      case '/sitemap-index.xml':
        return send(
          res,
          200,
          'application/xml',
          this.sitemapIndex(['/sitemap.xml', '/sitemap-bad.xml', '/sitemap-index.xml']),
        );
      case '/gz-sitemap.xml':
        return send(res, 200, 'application/gzip', gzipSync(this.sitemap(FakeSite.goodPaths)));
      case '/gz-encoded-sitemap.xml':
        return send(res, 200, 'application/xml', gzipSync(this.sitemap(FakeSite.goodPaths)), {
          'content-encoding': 'gzip',
        });
      case '/sitemap-huge.xml': {
        const paths = Array.from({ length: HUGE_SITEMAP_URLS }, (_, i) => `/ok/${i + 1}`);
        return send(res, 200, 'application/xml', this.sitemap(paths));
      }
      case '/not-a-sitemap':
        return send(res, 200, 'text/html', page('not a sitemap'));
      case '/loop-a':
        return redirect(res, 302, '/loop-b');
      case '/loop-b':
        return redirect(res, 302, '/loop-a');
      case '/self':
        return redirect(res, 301, '/self');
      case '/case':
        return redirect(res, 302, '/CASE');
      case '/CASE':
        return redirect(res, 302, '/case');
      case '/bad-location':
        return redirect(res, 302, 'http://[');
      case '/no-location':
        res.writeHead(302, { 'content-length': 0 });
        return void res.end();
      case '/redir-frag':
        return redirect(res, 302, '/ok/2#frag');
      case '/gzip-404':
        return send(res, 404, 'text/html', gzipSync(GZIP_404_BODY), { 'content-encoding': 'gzip' });
      case '/big-gzip':
        return send(res, 200, 'text/html', gzipSync('<!doctype html><html><body>' + 'x'.repeat(1_500_000)), {
          'content-encoding': 'gzip',
        });
      case '/drip':
        res.writeHead(200, { 'content-type': 'text/html' });
        return drip(res);
      case '/redir-slowbody':
        res.writeHead(301, { location: '/ok/1' });
        return drip(res);
      case '/gzip':
        return send(res, 200, 'text/html', gzipSync(page('gzip')), { 'content-encoding': 'gzip' });
      case '/big':
        return send(res, 200, 'text/html', '<!doctype html><html><body>' + 'x'.repeat(1_500_000));
      case '/json':
        return send(res, 200, 'application/json', JSON.stringify({ filler: 'y'.repeat(3000) }));
      case '/redir':
        return redirect(res, 301, '/ok/1');
      case '/boom':
        return send(res, 500, 'text/html', 'boom');
      case '/missing':
        return send(res, 404, 'text/html', page('not found'));
      case '/soft':
        return send(res, 200, 'text/html', page('soft', "<p>Server Error in '/' Application</p>"));
      case '/short':
        return send(res, 200, 'text/html', '<html>hi</html>');
      case '/slow':
        await delay(300);
        return send(res, 200, 'text/html', page('slow'));
      case '/echo-headers':
        return send(
          res,
          200,
          'text/html',
          page('echo headers', `<pre>${escapeHtml(JSON.stringify(req.headers, null, 2))}</pre>`),
        );
      case '/stall':
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': 100_000 });
        res.write('<!doctype html><html><body>');
        return; // never ends; close() destroys the socket
      case '/reset':
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': 100_000 });
        res.write('<!doctype html><html><body>', () => res.socket?.destroy());
        return;
      default: {
        const count = /^\/count\/(\d+)$/.exec(path);
        if (count) return redirect(res, 302, `/count/${Number(count[1]) + 1}`);
        return send(res, 200, 'text/html', page(path));
      }
    }
  }
}

function send(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  extraHeaders: Record<string, string> = {},
): void {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, { 'content-type': contentType, 'content-length': bytes.length, ...extraHeaders });
  res.end(bytes);
}

/** Writes one byte every 100 ms for up to 60 s; stops as soon as the client goes away. */
function drip(res: ServerResponse): void {
  let sent = 0;
  const timer = setInterval(() => {
    if (++sent > 600) res.end();
    else res.write('x');
  }, 100);
  res.on('close', () => clearInterval(timer));
}

function redirect(res: ServerResponse, status: number, location: string): void {
  res.writeHead(status, { location, 'content-length': 0 });
  res.end();
}

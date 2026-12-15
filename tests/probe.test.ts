import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { defaultOptions } from '../src/core/index.ts';
import type { TestOptions } from '../src/core/index.ts';
import { createProbe } from '../src/engine/probe.ts';
import type { ProbeOutcome } from '../src/engine/probe.ts';
import { ErrorKind } from '../src/engine/result-store.ts';
import { FakeSite } from './helpers/fake-site.ts';

let site: FakeSite;
before(async () => {
  site = await FakeSite.start();
});
after(async () => {
  await site.close();
});

const never = () => new AbortController().signal;

/** Probes one path of the fake site with a fresh probe (closed afterwards). */
async function probeOnce(
  path: string,
  patch: Partial<TestOptions> = {},
  signal: AbortSignal = never(),
): Promise<ProbeOutcome> {
  const options: TestOptions = { ...defaultOptions(), ...patch };
  const probe = createProbe(
    { urls: [site.baseUrl + path], options, clockStartMs: performance.now() },
    signal,
  );
  try {
    return await probe.send(0, 0);
  } finally {
    await probe.close();
  }
}

test('a healthy page is ok with status, bytes and ordered timings', async () => {
  const { record, chain, errorMessage } = await probeOnce('/ok/1');
  assert.equal(record.kind, ErrorKind.None, errorMessage);
  assert.equal(record.status, 200);
  assert.ok(record.bytes > 2000);
  assert.equal(record.hops, 0);
  assert.ok(record.ttfbMs > 0);
  assert.ok(record.ttfbMs <= record.latencyMs);
  assert.equal(record.urlIndex, 0);
  assert.equal(record.phaseIndex, 0);
  assert.equal(chain, undefined);
  assert.equal(errorMessage, undefined);
});

test('startMs is measured from the run clock origin and phaseIndex/urlIndex are echoed', async () => {
  const options = defaultOptions();
  const clockStartMs = performance.now() - 5_000;
  const probe = createProbe({ urls: ['http://unused.invalid/', site.baseUrl + '/ok/2'], options, clockStartMs }, never());
  try {
    const { record } = await probe.send(1, 3);
    assert.equal(record.urlIndex, 1);
    assert.equal(record.phaseIndex, 3);
    assert.ok(record.startMs >= 5_000 && record.startMs < 6_000, `startMs ${record.startMs}`);
    assert.equal(record.kind, ErrorKind.None);
  } finally {
    await probe.close();
  }
});

test('a followed redirect is ok, counts a hop and yields a chain string', async () => {
  const { record, chain } = await probeOnce('/redir');
  assert.equal(record.kind, ErrorKind.None);
  assert.equal(record.hops, 1);
  assert.equal(record.status, 200);
  assert.equal(chain, `${site.baseUrl}/redir -> [301] ${site.baseUrl}/ok/1 -> [200]`);
  assert.ok(record.ttfbMs <= record.latencyMs);
});

test('a redirect target fragment is stripped', async () => {
  const before = site.log.length;
  const { record, chain } = await probeOnce('/redir-frag');
  assert.equal(record.kind, ErrorKind.None);
  assert.equal(chain, `${site.baseUrl}/redir-frag -> [302] ${site.baseUrl}/ok/2 -> [200]`);
  assert.deepEqual(site.log.slice(before).map((r) => r.path), ['/redir-frag', '/ok/2']);
});

test('redirect loops are detected (two-step and self)', async () => {
  const a = await probeOnce('/loop-a');
  assert.equal(a.record.kind, ErrorKind.RedirectLoop);
  assert.equal(
    a.errorMessage,
    `Redirect loop: ${site.baseUrl}/loop-a -> [302] ${site.baseUrl}/loop-b -> [302] ${site.baseUrl}/loop-a`,
  );
  assert.equal(a.chain, `${site.baseUrl}/loop-a -> [302] ${site.baseUrl}/loop-b -> [302] ${site.baseUrl}/loop-a`);
  assert.equal(a.record.hops, 1);

  const self = await probeOnce('/self');
  assert.equal(self.record.kind, ErrorKind.RedirectLoop);
  assert.equal(self.errorMessage, `Redirect loop: ${site.baseUrl}/self -> [301] ${site.baseUrl}/self`);
});

test('loop detection is case-insensitive', async () => {
  const { record, errorMessage } = await probeOnce('/case');
  assert.equal(record.kind, ErrorKind.RedirectLoop);
  assert.equal(errorMessage, `Redirect loop: ${site.baseUrl}/case -> [302] ${site.baseUrl}/CASE`);
});

test('more than maxRedirects hops is TooManyRedirects', async () => {
  const { record, errorMessage, chain } = await probeOnce('/count/1', { maxRedirects: 3 });
  assert.equal(record.kind, ErrorKind.TooManyRedirects);
  assert.equal(record.hops, 4);
  assert.match(errorMessage ?? '', /^More than 3 redirects: /);
  assert.ok(chain?.startsWith(`${site.baseUrl}/count/1 -> [302] ${site.baseUrl}/count/2`));

  const ok = await probeOnce('/count/1', { maxRedirects: 0 });
  assert.equal(ok.record.kind, ErrorKind.TooManyRedirects);
});

test('an unparseable Location is a Connection error', async () => {
  const { record, errorMessage } = await probeOnce('/bad-location');
  assert.equal(record.kind, ErrorKind.Connection);
  assert.equal(errorMessage, 'Invalid redirect location');
});

test('a redirect status without Location is a final non-2xx response', async () => {
  const { record, errorMessage, chain } = await probeOnce('/no-location');
  assert.equal(record.kind, ErrorKind.Http4xx);
  assert.equal(record.status, 302);
  assert.equal(errorMessage, 'Unexpected HTTP 302');
  assert.equal(chain, undefined);
});

test('500 is Http5xx and 404 is Http4xx', async () => {
  const boom = await probeOnce('/boom');
  assert.equal(boom.record.kind, ErrorKind.Http5xx);
  assert.equal(boom.record.status, 500);
  assert.equal(boom.errorMessage, 'HTTP 500 Internal Server Error');
  assert.ok(boom.record.bytes > 0);

  const missing = await probeOnce('/missing');
  assert.equal(missing.record.kind, ErrorKind.Http4xx);
  assert.equal(missing.record.status, 404);
  assert.equal(missing.errorMessage, 'HTTP 404 Not Found');
});

test('a 200 page showing an error marker is BadContent naming the marker', async () => {
  const { record, errorMessage } = await probeOnce('/soft');
  assert.equal(record.kind, ErrorKind.BadContent);
  assert.equal(record.status, 200);
  assert.match(errorMessage ?? '', /Server Error in/);
});

test('error markers are matched case-sensitively and custom markers work', async () => {
  const lower = await probeOnce('/soft', { errorMarkers: ['server error in'] });
  assert.equal(lower.record.kind, ErrorKind.None);
  const custom = await probeOnce('/ok/1', { errorMarkers: ['Lorem ipsum'] });
  assert.equal(custom.record.kind, ErrorKind.BadContent);
  assert.match(custom.errorMessage ?? '', /Lorem ipsum/);
  const empty = await probeOnce('/ok/1', { errorMarkers: [''] });
  assert.equal(empty.record.kind, ErrorKind.None, 'an empty marker must not match everything');
});

test('--expect-text: a 200 page missing the text is BadContent naming it; present text passes; every text is required', async () => {
  const present = await probeOnce('/ok/1', { expectTexts: ['<title>/ok/1</title>'] });
  assert.equal(present.record.kind, ErrorKind.None);
  const missing = await probeOnce('/ok/1', { expectTexts: ['Checkout'] });
  assert.equal(missing.record.kind, ErrorKind.BadContent);
  assert.equal(missing.record.status, 200);
  assert.equal(missing.errorMessage, "Expected text not found in page: 'Checkout'");
  const second = await probeOnce('/ok/1', { expectTexts: ['<title>/ok/1</title>', 'Checkout'] });
  assert.equal(second.record.kind, ErrorKind.BadContent);
  const caseSensitive = await probeOnce('/ok/1', { expectTexts: ['<TITLE>'] });
  assert.equal(caseSensitive.record.kind, ErrorKind.BadContent);
  const ignoredEmpty = await probeOnce('/ok/1', { expectTexts: [''] });
  assert.equal(ignoredEmpty.record.kind, ErrorKind.None, 'an empty expected text must not fail every page');
});

test('--expect-text still applies with --no-body-checks, and does not change non-2xx classification', async () => {
  const noChecks = await probeOnce('/ok/1', { noBodyChecks: true, expectTexts: ['Checkout'] });
  assert.equal(noChecks.record.kind, ErrorKind.BadContent);
  const noChecksOk = await probeOnce('/ok/1', { noBodyChecks: true, expectTexts: ['<title>'] });
  assert.equal(noChecksOk.record.kind, ErrorKind.None);
  const missing = await probeOnce('/missing', { expectTexts: ['Checkout'] });
  assert.equal(missing.record.kind, ErrorKind.Http4xx);
});

test('a tiny page is BadContent and mentions the size; minBodyBytes compares the total length', async () => {
  const { record, errorMessage } = await probeOnce('/short');
  assert.equal(record.kind, ErrorKind.BadContent);
  assert.equal(record.bytes, '<html>hi</html>'.length);
  assert.match(errorMessage ?? '', /only 15 bytes \(expected at least 2,000\)/);

  const ok = await probeOnce('/short', { minBodyBytes: 10 });
  assert.equal(ok.record.kind, ErrorKind.None);
});

test('noBodyChecks skips every body check', async () => {
  for (const path of ['/soft', '/short', '/json']) {
    const { record } = await probeOnce(path, { noBodyChecks: true });
    assert.equal(record.kind, ErrorKind.None, path);
  }
});

test('a non-HTML content type is BadContent', async () => {
  const { record, errorMessage } = await probeOnce('/json');
  assert.equal(record.kind, ErrorKind.BadContent);
  assert.equal(errorMessage, "Unexpected content type 'application/json'");
});

test('a big body is counted in full; the closing-tag check applies only when the whole body was inspected', async () => {
  const { record, errorMessage } = await probeOnce('/big');
  assert.equal(record.kind, ErrorKind.None, errorMessage);
  assert.ok(record.bytes > 1_500_000);
  assert.equal(record.status, 200);
});

test('a gzip-encoded page is decoded and the decoded bytes are counted', async () => {
  const plain = await probeOnce('/ok/1');
  const { record, errorMessage } = await probeOnce('/gzip');
  assert.equal(record.kind, ErrorKind.None, errorMessage);
  assert.ok(record.bytes > 2000);
  assert.ok(Math.abs(record.bytes - plain.record.bytes) < 100, `${record.bytes} vs ${plain.record.bytes}`);
});

test('a slow page takes at least its delay', async () => {
  const { record } = await probeOnce('/slow');
  assert.equal(record.kind, ErrorKind.None);
  assert.ok(record.latencyMs >= 250, `latency ${record.latencyMs}`);
});

test('a body that never finishes times out within the timeout and says so', async () => {
  const t0 = performance.now();
  const { record, errorMessage } = await probeOnce('/stall', { timeoutMs: 1000 });
  const took = performance.now() - t0;
  assert.equal(record.kind, ErrorKind.Timeout);
  assert.equal(errorMessage, 'No complete response within 1s');
  assert.equal(record.status, 200, 'the headers were received');
  assert.ok(record.ttfbMs < 500);
  assert.ok(took < 1500, `took ${took} ms`);
  assert.ok(record.latencyMs >= 900 && record.latencyMs < 1500, `latency ${record.latencyMs}`);
});

test('a socket reset mid-body is a Connection error', async () => {
  const { record, errorMessage } = await probeOnce('/reset');
  assert.equal(record.kind, ErrorKind.Connection);
  assert.match(errorMessage ?? '', /^[A-Za-z_0-9]+: .+/);
});

test('a refused connection is a Connection error', async () => {
  const dead = await FakeSite.start();
  const base = dead.baseUrl;
  await dead.close();
  const probe = createProbe({ urls: [`${base}/ok/1`], options: defaultOptions(), clockStartMs: performance.now() }, never());
  try {
    const { record, errorMessage } = await probe.send(0, 0);
    assert.equal(record.kind, ErrorKind.Connection);
    assert.match(errorMessage ?? '', /ECONNREFUSED/);
    assert.equal(record.status, 0);
    assert.ok(record.ttfbMs <= record.latencyMs);
  } finally {
    await probe.close();
  }
});

test('aborting the run signal mid-request is Cancelled and resolves promptly', async () => {
  const controller = new AbortController();
  const options = { ...defaultOptions(), timeoutMs: 30_000 };
  const probe = createProbe({ urls: [site.baseUrl + '/stall'], options, clockStartMs: performance.now() }, controller.signal);
  try {
    const pending = probe.send(0, 0);
    setTimeout(() => controller.abort(), 150);
    const t0 = performance.now();
    const { record, errorMessage } = await pending;
    assert.equal(record.kind, ErrorKind.Cancelled);
    assert.equal(errorMessage, undefined);
    assert.ok(performance.now() - t0 < 1000);
  } finally {
    await probe.close();
  }
});

test('an already-aborted run signal yields Cancelled without touching the server', async () => {
  const before = site.requests;
  const controller = new AbortController();
  controller.abort();
  const { record } = await probeOnce('/ok/1', {}, controller.signal);
  assert.equal(record.kind, ErrorKind.Cancelled);
  assert.equal(site.requests, before);
});

test('custom headers, the User-Agent and Accept reach the server', async () => {
  const before = site.log.length;
  const { record } = await probeOnce('/echo-headers', {
    userAgent: 'probe-test/9',
    headers: ['X-Probe: yes', 'x-colon:a:b:c', 'no-colon-here', ': empty-name', 'Bad Name: nope', 'X-Spaced :   padded  '],
  });
  assert.equal(record.kind, ErrorKind.None);
  const seen = site.log.slice(before).find((r) => r.path === '/echo-headers');
  assert.ok(seen);
  assert.equal(seen.headers['user-agent'], 'probe-test/9');
  assert.equal(seen.headers['accept'], 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8');
  assert.equal(seen.headers['x-probe'], 'yes');
  assert.equal(seen.headers['x-colon'], 'a:b:c');
  assert.equal(seen.headers['x-spaced'], 'padded');
  assert.equal(seen.headers['accept-encoding'], 'gzip, deflate, br');
  assert.equal(seen.headers['bad name'], undefined);
});

test('a custom header can override a default one', async () => {
  const before = site.log.length;
  await probeOnce('/echo-headers', { headers: ['accept: text/plain'] });
  const seen = site.log.slice(before).find((r) => r.path === '/echo-headers');
  assert.equal(seen?.headers['accept'], 'text/plain');
});

// h2 itself needs TLS/ALPN and is not covered here: this proves construction and the graceful HTTP/1.1 fallback only.
test('http2 enabled still works against an HTTP/1.1 server', async () => {
  const { record, errorMessage } = await probeOnce('/ok/3', { http2: true });
  assert.equal(record.kind, ErrorKind.None, errorMessage);
});

test('a probe reuses keep-alive connections across many sequential and concurrent requests and closes cleanly', async () => {
  const options = defaultOptions();
  const probe = createProbe({ urls: [site.baseUrl + '/ok/1', site.baseUrl + '/redir', site.baseUrl + '/boom'], options, clockStartMs: performance.now() }, never());
  try {
    const outcomes = await Promise.all(Array.from({ length: 60 }, (_, i) => probe.send(i % 3, 0)));
    assert.equal(outcomes.filter((o) => o.record.kind === ErrorKind.None).length, 40);
    assert.equal(outcomes.filter((o) => o.record.kind === ErrorKind.Http5xx).length, 20);
  } finally {
    const t0 = performance.now();
    await probe.close();
    assert.ok(performance.now() - t0 < 3000);
  }
});

test('close() does not hang while a request is stalled', async () => {
  const options = { ...defaultOptions(), timeoutMs: 30_000 };
  const probe = createProbe({ urls: [site.baseUrl + '/stall'], options, clockStartMs: performance.now() }, never());
  const pending = probe.send(0, 0);
  await new Promise((r) => setTimeout(r, 150));
  const t0 = performance.now();
  await probe.close();
  assert.ok(performance.now() - t0 < 3000, 'close took too long');
  const { record } = await pending;
  assert.equal(record.kind, ErrorKind.Cancelled);
});

test('no client sockets are left behind after redirects, errors, timeouts and aborts', async () => {
  const sockets = () => process.getActiveResourcesInfo().filter((n) => n === 'TCPSocketWrap').length;
  const baseline = sockets();
  const controller = new AbortController();
  const options = { ...defaultOptions(), timeoutMs: 400 };
  const paths = ['/ok/1', '/redir', '/loop-a', '/count/1', '/boom', '/soft', '/reset', '/stall', '/no-location', '/big', '/gzip'];
  const probe = createProbe({ urls: paths.map((p) => site.baseUrl + p), options, clockStartMs: performance.now() }, controller.signal);
  const outcomes = await Promise.all(paths.map((_, i) => probe.send(i, 0)));
  assert.equal(outcomes.length, paths.length);
  const aborted = probe.send(paths.indexOf('/stall'), 0);
  setTimeout(() => controller.abort(), 100);
  assert.equal((await aborted).record.kind, ErrorKind.Cancelled);
  await probe.close();
  for (let i = 0; i < 20 && sockets() > baseline; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(sockets() <= baseline, `sockets ${sockets()} > baseline ${baseline}`);
});

test('the timeout is an absolute deadline: a body dripping one byte at a time still times out', async () => {
  const t0 = performance.now();
  const { record, errorMessage } = await probeOnce('/drip', { timeoutMs: 1000 });
  const took = performance.now() - t0;
  assert.equal(record.kind, ErrorKind.Timeout);
  assert.equal(record.status, 200);
  assert.equal(errorMessage, 'No complete response within 1s');
  assert.ok(record.bytes === 0 && took < 1500, `took ${took} ms`);
});

test('a redirect whose body drips does not hold the chain: the next hop is followed promptly', async () => {
  const t0 = performance.now();
  const { record, chain, errorMessage } = await probeOnce('/redir-slowbody', { timeoutMs: 5000 });
  const took = performance.now() - t0;
  assert.equal(record.kind, ErrorKind.None, errorMessage);
  assert.equal(record.hops, 1);
  assert.equal(chain, `${site.baseUrl}/redir-slowbody -> [301] ${site.baseUrl}/ok/1 -> [200]`);
  assert.ok(took < 1500, `took ${took} ms`);
});

test('a redirect with a dripping body under a tight timeout is a result or a Timeout at the deadline, never a hang', async () => {
  const t0 = performance.now();
  const { record } = await probeOnce('/redir-slowbody', { timeoutMs: 100 });
  assert.ok(performance.now() - t0 < 1000);
  assert.ok(record.kind === ErrorKind.None || record.kind === ErrorKind.Timeout, `kind ${record.kind}`);
});

test('aborting the run while a redirect response body is still arriving is Cancelled, not a redirect/connection error', async () => {
  const controller = new AbortController();
  const options = { ...defaultOptions(), timeoutMs: 30_000 };
  const probe = createProbe({ urls: [site.baseUrl + '/redir-slowbody'], options, clockStartMs: performance.now() }, controller.signal);
  try {
    const before = site.requests;
    const pending = probe.send(0, 0);
    while (site.requests === before) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    const { record } = await pending;
    assert.equal(record.kind, ErrorKind.Cancelled);
  } finally {
    await probe.close();
  }
});

test('gzip-encoded error pages are decoded too: bytes count the decoded body', async () => {
  const { record } = await probeOnce('/gzip-404');
  assert.equal(record.kind, ErrorKind.Http4xx);
  assert.equal(record.status, 404);
  assert.equal(record.bytes, 100_013);
});

test('a response that decodes beyond the cap is BadContent; below the cap it is fine', async () => {
  const ctx = (maxDecodedBytes: number) => ({
    urls: [site.baseUrl + '/big-gzip'],
    options: defaultOptions(),
    clockStartMs: performance.now(),
    maxDecodedBytes,
  });
  const small = createProbe(ctx(1024 * 1024), never());
  try {
    const { record, errorMessage } = await small.send(0, 0);
    assert.equal(record.kind, ErrorKind.BadContent);
    assert.equal(errorMessage, 'Response body larger than 1 MB after decompression');
  } finally {
    await small.close();
  }
  const roomy = createProbe(ctx(2 * 1024 * 1024), never());
  try {
    const { record } = await roomy.send(0, 0);
    assert.equal(record.kind, ErrorKind.None);
    assert.ok(record.bytes > 1_500_000);
  } finally {
    await roomy.close();
  }
});
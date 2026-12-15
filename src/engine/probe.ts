/**
 * The HTTP probe: one logical page request per `send()`. Redirects are followed manually (so loops and long
 * chains are reported instead of hanging), the whole body is read (the timeout covers it) and the content is
 * validated. Port of the .NET tool's HttpProbe.cs on top of undici's `request` (never `fetch`).
 */
import { STATUS_CODES } from 'node:http';
import { Agent, interceptors, request } from 'undici';
import type { Dispatcher } from 'undici';
import { DEFAULT_ERROR_MARKERS } from '../core/types.ts';
import type { TestOptions } from '../core/types.ts';
import { ErrorKind } from './result-store.ts';
import type { ErrorKindCode, RequestRecord } from './result-store.ts';

export interface ProbeContext {
  urls: readonly string[];
  options: TestOptions;
  /** `performance.now()` at the start of the run; `startMs` of every record is relative to it. */
  clockStartMs: number;
  /** Decoded-body cap per request; default 256 MB. Exposed so tests can use a small cap. */
  maxDecodedBytes?: number;
}

export interface ProbeOutcome {
  record: RequestRecord;
  /**
   * Redirect chain (`A -> [301] B -> [200]`), set only when at least one redirect was followed and the request
   * ended OK, in a redirect loop or with too many redirects.
   */
  chain?: string;
  /** Human-readable reason when `record.kind` is neither None nor Cancelled. */
  errorMessage?: string;
}

export interface Probe {
  send(urlIndex: number, phaseIndex: number): Promise<ProbeOutcome>;
  /** Closes the connection pool; in-flight requests that fail because of it are reported as Cancelled. */
  close(): Promise<void>;
}

const MAX_INSPECT_BYTES = 1_000_000;
const TAIL_BYTES = 4096;
const MAX_CONNECT_TIMEOUT_MS = 15_000;
const CLOSE_GRACE_MS = 1_000;
const DRAIN_LIMIT_BYTES = 64 * 1024;
const DRAIN_WAIT_MS = 250;
const DEFAULT_MAX_DECODED_BYTES = 256 * 1024 * 1024;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BAD_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/;

export function createProbe(ctx: ProbeContext, runSignal: AbortSignal): Probe {
  const o = ctx.options;
  const maxDecodedBytes = ctx.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
  // HTTP/2 only takes effect over TLS (ALPN), which the test suite cannot exercise: tests prove construction and the
  // graceful HTTP/1.1 fallback only.
  const agent = new Agent({
    allowH2: o.http2,
    connections: null,
    keepAliveTimeout: 30_000,
    // our own AbortSignal bounds the whole request, so undici's 300 s defaults must not cut it short
    headersTimeout: 0,
    bodyTimeout: 0,
    connect: { timeout: Math.min(MAX_CONNECT_TIMEOUT_MS, o.timeoutMs) },
  });
  const dispatcher = agent.compose(
    // skipErrorResponses: false => bytes are counted on the DECODED body for every status, not only 2xx
    interceptors.decompress({ skipErrorResponses: false, maxSize: maxDecodedBytes }),
  );
  const headers = buildHeaders(o);
  const markers = (o.errorMarkers.length > 0 ? o.errorMarkers : DEFAULT_ERROR_MARKERS).filter((m) => m.length > 0).map((m) => ({ text: m, bytes: Buffer.from(m, 'utf8') }));
  const expected = o.expectTexts.filter((m) => m.length > 0).map((m) => ({ text: m, bytes: Buffer.from(m, 'utf8') }));
  const closeController = new AbortController();
  const inFlight = new Set<Promise<ProbeOutcome>>();
  let closing: Promise<void> | undefined;

  function send(urlIndex: number, phaseIndex: number): Promise<ProbeOutcome> {
    const outcome = probeOnce(urlIndex, phaseIndex);
    inFlight.add(outcome);
    const forget = () => void inFlight.delete(outcome); // tracking only: the caller still receives any rejection
    outcome.then(forget, forget);
    return outcome;
  }

  async function probeOnce(urlIndex: number, phaseIndex: number): Promise<ProbeOutcome> {
    const t0 = performance.now();
    const startMs = Math.round(t0 - ctx.clockStartMs);
    const timeoutSignal = AbortSignal.timeout(o.timeoutMs);
    const signal = AbortSignal.any([runSignal, timeoutSignal, closeController.signal]);

    let current = ctx.urls[urlIndex]!;
    const visited = new Set<string>([visitedKey(current)]);
    let chain: string[] | undefined;
    let hops = 0;
    let status = 0;
    let ttfb: number | undefined;
    let bytes = 0;
    let kind: ErrorKindCode = ErrorKind.None;
    let message: string | undefined;

    try {
      for (;;) {
        const res = await request(current, { method: 'GET', headers, dispatcher, signal });
        status = res.statusCode;
        const location = REDIRECT_STATUSES.has(status) ? headerText(res.headers['location']) : undefined;

        if (location) {
          // The hop is decided by headers alone: never wait on the redirect body (it may drip).
          await releaseRedirectBody(res.body);
          signal.throwIfAborted(); // run abort / timeout / close during the hop is classified in the catch below

          const next = resolveRedirect(location, current);
          if (next === undefined) {
            kind = ErrorKind.Connection;
            message = 'Invalid redirect location';
            break;
          }
          (chain ??= [current]).push(`[${status}] ${next}`);

          const key = visitedKey(next);
          if (visited.has(key)) {
            kind = ErrorKind.RedirectLoop;
            message = `Redirect loop: ${chain.join(' -> ')}`;
            break;
          }
          visited.add(key);
          if (++hops > o.maxRedirects) {
            kind = ErrorKind.TooManyRedirects;
            message = `More than ${o.maxRedirects} redirects: ${chain.join(' -> ')}`;
            break;
          }
          current = next;
          continue;
        }

        ttfb = performance.now() - t0;
        const inspectBody = (!o.noBodyChecks || expected.length > 0) && status >= 200 && status < 300;
        const body = await readBody(res.body, inspectBody);
        bytes = body.total;
        ({ kind, message } = validate(status, res.headers['content-type'], body));
        break;
      }
    } catch (err) {
      if (isExceededMaxSize(err)) {
        kind = ErrorKind.BadContent;
        message = `Response body larger than ${sizeText(maxDecodedBytes)} after decompression`;
      } else if (runSignal.aborted || closing !== undefined) {
        kind = ErrorKind.Cancelled;
      } else if (timeoutSignal.aborted) {
        kind = ErrorKind.Timeout;
        message = `No complete response within ${secondsText(o.timeoutMs)}s`;
      } else {
        kind = ErrorKind.Connection;
        message = describeError(err);
      }
    }

    const latencyMs = performance.now() - t0;
    const record: RequestRecord = {
      urlIndex,
      phaseIndex,
      startMs,
      latencyMs,
      ttfbMs: ttfb ?? latencyMs,
      bytes: Math.min(bytes, 0x7fffffff),
      status,
      hops: Math.min(hops, 255),
      kind,
    };
    const outcome: ProbeOutcome = { record };
    if (chain && (kind === ErrorKind.None || kind === ErrorKind.RedirectLoop || kind === ErrorKind.TooManyRedirects)) {
      outcome.chain = chain.join(' -> ') + (kind === ErrorKind.None ? ` -> [${status}]` : '');
    }
    if (kind !== ErrorKind.None && kind !== ErrorKind.Cancelled && message !== undefined) outcome.errorMessage = message;
    return outcome;
  }

  function validate(
    status: number,
    contentType: string | string[] | undefined,
    body: BodyInfo,
  ): { kind: ErrorKindCode; message?: string } {
    if (status >= 500) return { kind: ErrorKind.Http5xx, message: statusText(status) };
    if (status >= 400) return { kind: ErrorKind.Http4xx, message: statusText(status) };
    if (status < 200 || status >= 300) return { kind: ErrorKind.Http4xx, message: `Unexpected HTTP ${status}` };
    if (o.noBodyChecks) return missingExpectedText(body) ?? { kind: ErrorKind.None };

    const mediaType = (headerText(contentType)?.split(';')[0] ?? '').trim();
    if (mediaType !== '' && !mediaType.toLowerCase().includes('html')) {
      return { kind: ErrorKind.BadContent, message: `Unexpected content type '${mediaType}'` };
    }
    if (body.total < o.minBodyBytes) {
      return {
        kind: ErrorKind.BadContent,
        message: `Response body only ${body.total.toLocaleString('en-US')} bytes (expected at least ${o.minBodyBytes.toLocaleString('en-US')})`,
      };
    }
    for (const marker of markers) {
      if (body.kept.indexOf(marker.bytes) >= 0) {
        return { kind: ErrorKind.BadContent, message: `Error text found in page: '${marker.text}'` };
      }
    }
    const missing = missingExpectedText(body);
    if (missing) return missing;
    if (body.total <= MAX_INSPECT_BYTES) {
      const tail = body.kept.subarray(Math.max(0, body.kept.length - TAIL_BYTES)).toString('latin1').toLowerCase();
      if (!tail.includes('</html>')) return { kind: ErrorKind.BadContent, message: 'Page looks truncated (no closing </html>)' };
    }
    return { kind: ErrorKind.None };
  }

  /** The first --expect-text absent from the inspected part of the body (the first 1 MB). */
  function missingExpectedText(body: BodyInfo): { kind: ErrorKindCode; message: string } | undefined {
    for (const e of expected) {
      if (body.kept.indexOf(e.bytes) < 0) return { kind: ErrorKind.BadContent, message: `Expected text not found in page: '${e.text}'` };
    }
    return undefined;
  }

  async function close(): Promise<void> {
    closing ??= (async () => {
      // Let in-flight requests finish for a moment, then cut the rest (they report Cancelled).
      // agent.close() is not used: it forgets its pools, which makes a later destroy() a no-op and can wait forever on a stalled body.
      let timer: NodeJS.Timeout | undefined;
      const patient = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_GRACE_MS);
      });
      await Promise.race([Promise.allSettled([...inFlight]), patient]);
      clearTimeout(timer);
      closeController.abort();
      await agent.destroy().catch(() => undefined);
    })();
    return closing;
  }
  return { send, close };
}

/**
 * Frees a redirect response without waiting on it: a small body is dumped (so the connection can be reused),
 * a slow or large one is destroyed after a short grace period.
 */
async function releaseRedirectBody(body: Dispatcher.ResponseData['body']): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DRAIN_WAIT_MS);
  });
  await Promise.race([body.dump({ limit: DRAIN_LIMIT_BYTES }).catch(() => undefined), grace]);
  clearTimeout(timer);
  if (!body.destroyed) body.destroy();
}

interface BodyInfo {
  /** Decoded body length. */
  total: number;
  /** First {@link MAX_INSPECT_BYTES} bytes, kept only when the body is to be inspected. */
  kept: Buffer;
}

/** Streams the whole body, counting every byte and keeping the first 1 MB when `keep` is set. Always disposes it. */
async function readBody(body: Dispatcher.ResponseData['body'], keep: boolean): Promise<BodyInfo> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let kept = 0;
  try {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (keep && kept < MAX_INSPECT_BYTES) {
        const take = Math.min(chunk.length, MAX_INSPECT_BYTES - kept);
        chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        kept += take;
      }
    }
  } finally {
    if (!body.destroyed) body.destroy();
  }
  return { total, kept: Buffer.concat(chunks, kept) };
}

function buildHeaders(o: TestOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': o.userAgent,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    'accept-encoding': 'gzip, deflate, br',
  };
  for (const entry of o.headers) {
    const colon = entry.indexOf(':');
    if (colon <= 0) continue;
    const name = entry.slice(0, colon).trim();
    const value = entry.slice(colon + 1).trim();
    if (!HEADER_NAME.test(name) || BAD_HEADER_VALUE.test(value)) continue;
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

function headerText(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  return text === undefined || text === '' ? undefined : text;
}

/** Absolute http(s) URL without fragment, or undefined when `location` cannot be resolved. */
function resolveRedirect(location: string, current: string): string | undefined {
  try {
    const next = new URL(location, current);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') return undefined;
    next.hash = '';
    return next.href;
  } catch {
    return undefined;
  }
}

/** Case-insensitive identity of a URL for loop detection (fragment ignored). */
function visitedKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function statusText(status: number): string {
  return `HTTP ${status} ${STATUS_CODES[status] ?? ''}`.trimEnd();
}

function isExceededMaxSize(err: unknown): boolean {
  return err instanceof Error && (err as { code?: unknown }).code === 'UND_ERR_RES_EXCEEDED_MAX_SIZE';
}

function sizeText(bytes: number): string {
  const mb = 1024 * 1024;
  return bytes % mb === 0 ? `${bytes / mb} MB` : `${bytes.toLocaleString('en-US')} bytes`;
}

function secondsText(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}

/** `<error code or name>: <message>`, looking inside AggregateError / cause when the message is empty. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return `Error: ${String(err)}`;
  const code = (err as { code?: unknown }).code;
  const name = typeof code === 'string' && code !== '' ? code : err.name;
  let message = err.message;
  if (message === '' && err instanceof AggregateError) message = (err.errors[0] as Error | undefined)?.message ?? '';
  if (message === '' && err.cause instanceof Error) message = err.cause.message;
  return `${name}: ${message}`;
}

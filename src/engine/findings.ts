/**
 * Turns the numbers of a `RunSummary` into plain-language findings for the console and the report files. Port of
 * the .NET tool's FindingsBuilder.cs. The wording avoids jargon and is correct for one item as well as many.
 */

import { num, pct, seconds } from '../core/fmt.ts';
import { ErrorKind } from './result-store.ts';
import type { Finding, RunSummary, Severity } from './analyze.ts';

/** How many of the slowest URLs `RunSummary.slowestUrls` lists. */
export const SLOWEST_URLS = 15;

/** A steady phase needs this many requests to count for the capacity result (unless the runner stopped on it). */
export const MIN_CAPACITY_REQUESTS = 20;

const LISTED_EXAMPLES = 5;
const LISTED_LOOPS = 10;
const LISTED_REDIRECTS = 3;

/** `1 page`, `2 pages`, `1,000 pages`. */
export function pluralize(count: number, noun: string): string {
  return `${num(count)} ${noun}${count === 1 ? '' : 's'}`;
}

function finding(severity: Severity, title: string, detail: string, technicalOnly = false): Finding {
  return { severity, title, detail, technicalOnly };
}

/** `Examples:\n- a\n- b\n- +3 more` (`Example:` for one). `total` is how many exist beyond the listed ones. */
function listing(label: string, lines: string[], total: number): string {
  const head = lines.length === 1 && total <= 1 ? label : `${label}s`;
  const more = total > lines.length ? [`+${num(total - lines.length)} more`] : [];
  return `${head}:\n${[...lines, ...more].map((l) => `- ${l}`).join('\n')}`;
}

/** `3-second`, `2.5-second` (for "the 3-second target"). */
function secondsAdjective(ms: number): string {
  return `${String(Number((ms / 1000).toFixed(1)))}-second`;
}

function secondsText(ms: number): string {
  const s = Number((ms / 1000).toFixed(1));
  return `${String(s)} ${s === 1 ? 'second' : 'seconds'}`;
}

function levelText(level: number, unit: 'users' | 'req/s'): string {
  if (unit === 'users') return `${num(level)} simultaneous ${level === 1 ? 'visitor' : 'visitors'}`;
  return `${num(level)} page ${level === 1 ? 'request' : 'requests'} per second`;
}

export function buildFindings(s: RunSummary): Finding[] {
  const out: Finding[] = [];
  const o = s.run.options;
  const sitemapMode = s.run.mode === 'sitemap';
  const p95Target = o.sloP95Ms;
  const total = s.overall.requests;

  if (s.run.aborted) {
    out.push(
      finding(
        'bad',
        'Test stopped early for safety',
        `${s.run.abortReason ? `${s.run.abortReason} ` : ''}The site was failing most requests, so the test was ended to avoid further impact.`,
      ),
    );
  } else if (s.run.interrupted) {
    out.push(
      finding('info', 'Test was stopped before completion', 'The test was interrupted manually; results cover only the part that ran.'),
    );
  }

  // ---- redirect loops (the key regression guard) -------------------------------------------------
  const loops = s.redirects.filter((r) => r.isError);
  if (s.loopUrls > 0) {
    const one = s.loopUrls === 1;
    out.push(
      finding(
        'bad',
        `${pluralize(s.loopUrls, 'page')} ${one ? 'redirects' : 'redirect'} in a circle and never ${one ? 'loads' : 'load'}`,
        `Visitors would see a browser error for ${one ? 'this page' : 'these pages'}. ` +
          listing('Example', loops.slice(0, LISTED_LOOPS).map((l) => l.url), s.loopUrls),
      ),
    );
  } else if (total > 0) {
    out.push(
      finding(
        'good',
        'No redirect loops detected',
        `Across ${pluralize(s.distinctUrlsRequested, 'different page')}, no page redirected in a circle or ` +
          `through an excessive chain (more than ${num(o.maxRedirects)} redirects).`,
      ),
    );
  }

  // ---- failures by type --------------------------------------------------------------------------
  for (const e of s.errors) {
    if (e.kind === ErrorKind.RedirectLoop || e.kind === ErrorKind.TooManyRedirects) continue;
    const sev: Severity = s.overall.errorPct > o.sloErrorPct ? 'bad' : 'warn';
    const pagesText = `${pluralize(e.distinctUrls, 'page')} (${pluralize(e.count, 'request')})`;
    const examples = listing('Example', e.sampleUrls, e.distinctUrls);

    switch (e.kind) {
      case ErrorKind.Http5xx:
        out.push(finding(sev, `Server errors (HTTP ${e.status})`, `${pagesText} returned a server error. ${examples}`));
        break;
      case ErrorKind.Http4xx:
        if (e.status === 404) {
          out.push(
            finding(
              'warn',
              sitemapMode ? 'Pages listed in the sitemap that do not exist (HTTP 404)' : 'Pages that do not exist (HTTP 404)',
              `${pagesText} returned "not found". These should be ` +
                `${sitemapMode ? 'removed from the sitemap or fixed' : 'fixed or removed from the URL list'}. ${examples}`,
            ),
          );
        } else {
          out.push(
            finding(
              sev,
              `Unexpected response (HTTP ${e.status})`,
              `${pagesText} returned an error response. ${e.status === 429 ? 'The site is rate-limiting the test traffic. ' : ''}${examples}`,
            ),
          );
        }
        break;
      case ErrorKind.Timeout:
        out.push(
          finding(sev, 'Pages that did not respond in time', `${pagesText} did not complete within ${secondsText(o.timeoutMs)}. ${examples}`),
        );
        break;
      case ErrorKind.Connection:
        out.push(
          finding(
            sev,
            'Connection problems',
            `${pagesText} failed with a connection error (for example connection reset or refused). ${examples}`,
          ),
        );
        break;
      case ErrorKind.BadContent:
        out.push(
          finding(
            sev,
            'Pages that loaded but looked broken',
            `${pagesText} returned a page that was empty, truncated, of the wrong type, or contained an error message` +
              `${e.example ? ` (first example: "${e.example}")` : ''}. ${examples}`,
          ),
        );
        break;
      default:
        break; // Cancelled requests are not the site's fault.
    }
  }

  if (total > 0 && s.overall.failed === 0) {
    out.push(
      finding(
        'good',
        'No failed requests',
        total === 1 ? 'The only page view completed successfully.' : `All ${num(total)} page views completed successfully.`,
      ),
    );
  }

  // ---- address hygiene ---------------------------------------------------------------------------
  if (s.redirectedOkUrls > 0) {
    const one = s.redirectedOkUrls === 1;
    // The probe's chain already starts with the URL (`A -> [301] B -> [200]`); keep ASCII arrows, renderers convert them.
    const lines = s.redirects
      .filter((r) => !r.isError)
      .slice(0, LISTED_REDIRECTS)
      .map((r) => (!r.chain ? `${r.url}  (redirects to another address)` : r.chain.startsWith(`${r.url} -> `) ? r.chain : `${r.url} -> ${r.chain}`));
    out.push(
      finding(
        'info',
        `${pluralize(s.redirectedOkUrls, sitemapMode ? 'sitemap URL' : 'URL')} ${one ? 'redirects' : 'redirect'} to a different address`,
        `${one ? 'It works' : 'They work'}, but ` +
          (sitemapMode ? 'the sitemap should ideally list the final address' : 'it is faster to use the final address') +
          ' to avoid an extra round-trip. ' +
          listing('Example', lines, s.redirectedOkUrls),
      ),
    );
  }

  // ---- speed -------------------------------------------------------------------------------------
  const slowPages = s.slowestUrls.filter((u) => u.stats.latency.p95 > p95Target);
  if (slowPages.length > 0) {
    const atLeast = slowPages.length >= SLOWEST_URLS;
    out.push(
      finding(
        'warn',
        `${atLeast ? 'At least ' : ''}${pluralize(slowPages.length, 'page')} slower than the ${secondsAdjective(p95Target)} target`,
        listing(
          'Slowest page',
          slowPages.slice(0, LISTED_EXAMPLES).map((u) => `${u.url} (${seconds(u.stats.latency.p95)})`),
          slowPages.length,
        ),
      ),
    );
  }

  const speed = s.steady.requests > 0 ? s.steady : s.overall; // whole run when nothing reached the steady phase
  if (speed.latency.count > 0) {
    out.push(
      finding(
        speed.latency.p95 <= p95Target ? 'good' : 'warn',
        `95% of page views loaded within ${seconds(speed.latency.p95)}`,
        `The target is ${seconds(p95Target)}. The typical (median) page loaded in ${seconds(speed.latency.p50)}.`,
      ),
    );
  }

  // ---- capacity ----------------------------------------------------------------------------------
  const cap = s.capacity;
  if (s.run.plan.seeksLimit) {
    if (cap.limitPhase && cap.sustainedPhase) {
      const limit = cap.limitPhase.stats;
      // A step the runner stopped on can hold too few requests for percentiles to mean anything.
      const thin = cap.limitPhase.run.breached && limit.requests < MIN_CAPACITY_REQUESTS;
      const atLimit = levelText(cap.limitLevel ?? 0, cap.unit);
      const outcome = thin
        ? `the site already failed the targets at ${atLimit} (${
            limit.requests === 0 ? 'no requests' : `only ${pluralize(limit.requests, 'request')}`
          } completed in that step).`
        : `At ${atLimit}: 95% of page views took up to ${seconds(limit.latency.p95)} and ${pct(limit.errorPct)} of requests failed.`;
      out.push(
        finding(
          'info',
          `Capacity limit: between ${num(cap.sustainedLevel ?? 0)} and ${num(cap.limitLevel ?? 0)} ${cap.customerUnit}`,
          `Up to ${levelText(cap.sustainedLevel ?? 0, cap.unit)} the site met both targets. ` +
            (thin ? `Above that, ${outcome}` : outcome),
        ),
      );
    } else if (cap.sustainedPhase && !s.run.aborted) {
      out.push(
        finding(
          'good',
          `No capacity limit reached up to ${levelText(cap.sustainedLevel ?? 0, cap.unit)}`,
          'Both targets were met at every load step. A higher ceiling can be tested with --max-users / --max-rps.',
        ),
      );
    }
  } else if (cap.sustainedPhase) {
    out.push(
      finding(
        'good',
        `Handled ${levelText(cap.sustainedLevel ?? 0, cap.unit)} within targets`,
        `At this level 95% of page views loaded within ${seconds(cap.sustainedPhase.stats.latency.p95)} ` +
          `with ${pct(cap.sustainedPhase.stats.errorPct)} errors.`,
      ),
    );
  }

  if (cap.recovered !== undefined && cap.recoveryPhase) {
    const r = cap.recoveryPhase.stats;
    out.push(
      cap.recovered
        ? finding(
            'good',
            'The site recovered after the peak',
            `After the heavy phase, response times returned to ${seconds(r.latency.p95)} (95th percentile) with no lasting errors.`,
          )
        : finding(
            'warn',
            'The site had not fully recovered after the peak',
            `During the recovery period 95% of page views still took ${seconds(r.latency.p95)} with ${pct(r.errorPct)} errors.`,
          ),
    );
  }

  // ---- coverage ----------------------------------------------------------------------------------
  const available = s.run.sourceCount - s.run.duplicates;
  if (s.run.urls.length < available) {
    // Same cap rule as target loading: --max-urls, else the profile's default for sitemaps.
    const cap = o.maxUrls ?? (sitemapMode ? s.run.plan.defaultMaxUrls : undefined);
    const reasons: string[] = [];
    if (o.include.length > 0 || o.exclude.length > 0) reasons.push('narrowed by --include/--exclude');
    if (cap !== undefined && cap > 0 && s.run.urls.length === cap) reasons.push(`random sample capped at ${num(cap)} URLs`);
    out.push(
      finding(
        'info',
        sitemapMode ? 'Sample of the sitemap tested' : 'Sample of the URL list tested',
        `${num(s.run.urls.length)} of ${num(available)} ${sitemapMode ? 'sitemap pages' : 'URLs'} were included in this test` +
          `${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}.`,
      ),
    );
  }

  // ---- generator health (technical only) ---------------------------------------------------------
  if (s.generator.saturated && s.generator.note) {
    out.push(finding('warn', 'Test machine may be a bottleneck', s.generator.note, true));
  }

  return out;
}

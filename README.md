# http-load-testing

Load testing for websites from the command line. Give it a list of URLs or a sitemap, pick a profile (quick check, full crawl, ramped load, stress, spike, soak) and it drives real HTTP traffic from worker threads, shows a live dashboard while it runs and finishes with a readable report: did the site meet its targets, where is it slow, what is broken. Optional HTML, JSON and Markdown reports can be written to disk.

Runs on Node.js 24 or newer. Its only dependency is [undici](https://undici.nodejs.org/).

> **Only test sites you own or have permission to test.** A load test looks exactly like a denial-of-service attack to the target. Stress, spike and soak tests ask for confirmation (`--yes` or typing `YES`) because they can take a site down.

## Quick start

```sh
npx @ihorleleka/http-load-testing@latest smoke --urls https://example.com/
```

Or install it once and use the `http-load-testing` command:

```sh
npm install -g @ihorleleka/http-load-testing
http-load-testing --help
```

## Choosing what to test

Give exactly one of `--urls` or `--sitemap`. Keep lists in quotes so your shell does not treat `;` or `&` as its own syntax.

```sh
# Homepage only
http-load-testing smoke --urls https://example.com/

# A few specific pages
http-load-testing load --urls "https://example.com/;https://example.com/pricing"

# 10 random pages of a sitemap (the same 10 every run; change them with --seed)
http-load-testing load --sitemap https://example.com/sitemap.xml --max-urls 10 --seed 42

# Several sitemaps, index files and .xml.gz are fine
http-load-testing crawl --sitemap "https://a.example/sitemap.xml;https://b.example/sitemap.xml"
```

`--include` and `--exclude` (regular expressions, repeatable) filter the pool, `--base-url` re-points every URL at another host (for example a staging slot), and `--mode random|sequential|hotspot` controls how pages are picked.

## Profiles

| Profile | What it does | Confirmation |
|---------|--------------|--------------|
| `smoke` | Quick health check of a sample of pages: 2 users (sitemaps are capped at 50 URLs). | no |
| `crawl` | Visits **every** URL once, with 10 users. Coverage: errors, redirect loops, bad pages. | no |
| `load` | Ramps to N users, holds, ramps down. Default 50 users with a 5-minute hold. | no |
| `stress` | Steps the load up (25-user steps up to 300) until the targets break, then checks recovery. | yes |
| `spike` | Light load, a sudden surge, back down, recovery. | yes |
| `soak` | Moderate constant load for a long time (default 30 users, 30 minutes). | yes |
| `custom` | Any shape you describe with `--stage`. Implied whenever `--stage` is used. | no |

## Shaping the load

```sh
# 30 users for 2 minutes, then ramp up to 50 over 3 minutes and hold for 10
http-load-testing load --sitemap https://example.com/sitemap.xml \
  --start-users 30 --users 50 --start-duration 2m --ramp 3m --duration 10m

# Your own stages: LEVEL@TIME or FROM-TO@TIME
http-load-testing --sitemap https://example.com/sitemap.xml --stage 30@2m --stage 30-50@3m --stage 50@5m

# Find the limit
http-load-testing stress --sitemap https://example.com/sitemap.xml --max-users 400 --step-users 50 --yes

# A fixed request rate instead of concurrent users (open model)
http-load-testing load --urls https://example.com/ --model open --rps 40 --duration 5m
```

The **closed** model (default) simulates `--users` people who each view a page, think for `--think` (or `--think-min`/`--think-max`) and view the next. The **open** model starts requests at `--rps` per second no matter how fast the site answers, which is the better way to see how a site behaves when it slows down.

Targets: `--slo-p95` (default 3s) and `--slo-errors` (default 1%) decide pass, warn or fail. `--abort-errors` (default 50%) is a protective stop that ends a run early when most requests are failing.

## What you see

While the test runs on a terminal, a dashboard redraws in place:

```text
 http-load-testing  Load test  ·  shop.example.com  ·  8 URLs                   00:02:45 / 00:10:15
───────────────────────────────────────────────────────────────────────────────────────────────────
 ▸ Increase 30→50 users             phase 2/4    ████████████████████████████████████████░░░░░  88%
   Users        48 / 48 users  ·  13.9 req/s  ·  total 955  ·  errors 0.31% (3)
   Latency      p50 476 ms  ·  p95 1.43 s ✔ target 3.00 s  ·  p99 2.00 s  ·  TTFB p95 357 ms
   p95 trend    ▁▁▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▃▃▃▃▄▄▄▅▅▅▅▅▅▅▅▅▅▅▅▅▅▅▅▅▅▅▆▆▆▇▇▇▇███████████  600 ms – 1.41 s
   Responses    200 ×952   500 ×3
   Slowest now    2.28 s  https://shop.example.com/search?q=widgets&sort=price
                  1.71 s  https://shop.example.com/products/blue-widget

   Generator    2 workers  ·  lag 8 ms  ·  load 59%  ·  27 in flight
   Ctrl+C = stop and report
```

When it finishes, the report starts with the verdict and the numbers against your targets (excerpt at 100 columns, the full report also covers throughput, phases, slowest pages, redirects, the speed distribution, sections, status codes, a timeline and findings):

```text
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                                                                                  │
│   ✔  P A S S     The site met its targets.                                                       │
│                                                                                                  │
│   Steady-state p95 757 ms (target 3.00 s), errors 0% (target 1%).                                │
│   Load test (expected busy-day traffic) · 1.6 minutes · peak 50 users · 3,700 requests           │
│                                                                                                  │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘

  Site        shop.example.com · URL list (7 URLs)
  Run         2026-12-14 10:00:00 → 10:01:35 UTC · 7 of 7 URLs requested · 1 worker

TARGETS vs ACTUAL ──────────────────────────────────────────────────────────────────────────────────
  ✔  95% of page views within          757 ms   target 3.00 s
  ✔  Failed requests                       0%   target 1%  ·  0 of 3,000
  Measured over the steady phases (ramps excluded).

LATENCY ────────────────────────────────────────────────────────────────────────────────────────────
               p50     p75     p90     p95     p99   p99.9     max
  Response  194 ms  368 ms  557 ms  737 ms  1.10 s  1.82 s  2.14 s
  TTFB       74 ms  140 ms  212 ms  280 ms  416 ms  692 ms  814 ms
  Whole run, 3,700 successful requests. Response = until the last byte; TTFB = until the first byte.

THROUGHPUT ─────────────────────────────────────────────────────────────────────────────────────────
  ...
```

Colour is used on a terminal and switched off when output is piped, when `NO_COLOR` is set, or with `--no-color`. `--ascii` replaces box-drawing and block characters with plain ASCII. The report adapts down to narrow terminals (60 columns and up). When output is not a terminal, plain progress lines are printed every `--progress` interval (default 5s) instead of the dashboard, and no escape sequences are written. `--quiet` prints no dashboard or report, only a one-line verdict (plus the report file paths when files were written).

## Report files

```sh
http-load-testing load --sitemap https://example.com/sitemap.xml --report html,json,md --out reports
```

Each run gets its own folder under `--out` (default `reports`) with `report.html` (self-contained, with charts), `results.json` (add `--raw` for every request record) and `report.md`. Nothing is written unless you ask for a file format.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Passed, or the capacity limit was found (stress) |
| 1 | Passed with warnings |
| 2 | Failed: a target was missed, redirect loops, errors, or the protective stop. Also returned when a pass could not write the requested report files |
| 64 | Usage error (also stress, spike or soak without `--yes` when there is no terminal to ask on) |
| 70 | Unexpected internal error (set `HTTP_LOAD_TESTING_DEBUG=1` for a stack trace) |
| 130 | Stopped with Ctrl+C (the report is still printed and written) or the `YES` confirmation was declined |

This makes it usable in CI: `http-load-testing smoke --sitemap ... --report md` fails the build on a failed verdict.

## Using it as a CI gate

One user visiting a fixed set of pages once is a fast, deterministic smoke gate for a deploy. `crawl` visits every URL exactly once (unlike `smoke`, which is time-based and samples pages):

```sh
npx @ihorleleka/http-load-testing@latest crawl \
  --urls "https://staging.example.com/;https://staging.example.com/pricing;https://staging.example.com/products/widget" \
  --users 1 --slo-p95 2s --slo-errors 0 \
  --expect-text "Add to basket" \
  --quiet --report md,json --out reports
```

The step exits **0** on pass and **2** when a page returns 4xx/5xx, times out, shows an error page, redirects in a loop, is empty or truncated, lacks an `--expect-text`, or when p95 is above `--slo-p95`. Output contains no escape codes, so CI logs stay clean; `--quiet` leaves one verdict line and the paths of the report files.

- `--expect-text <text>` (repeatable, case-sensitive) fails any page whose body does not contain the text, so a 200 that serves the wrong thing is caught. It applies to **every** URL in the run, so use it for something all of them share (a footer, a brand name) or run one step per page group. Only the first 1 MB of a body is searched.
- `--slo-errors 0` makes any single failed page fail the gate (the default tolerates 1%). With only a few pages, p95 is close to the slowest page, and a single CI runner is noisy, so choose generous `--slo-p95` targets.
- A passed run with warnings exits **1**, which most CI systems also treat as a failure; use `|| [ $? -eq 1 ]` in the shell if warnings should not break the build.
- Upload `reports/` as a build artifact to keep the Markdown and JSON results.

GitHub Actions example:

```yaml
- uses: actions/setup-node@v5
  with: { node-version: 24 }
- name: Page gate
  run: >
    npx @ihorleleka/http-load-testing@latest crawl
    --urls "$STAGING_URL/;$STAGING_URL/pricing" --users 1 --slo-p95 2s --slo-errors 0
    --quiet --report md,json --out reports
- uses: actions/upload-artifact@v5
  if: always()
  with: { name: load-test-report, path: reports }
```

## Workers

Load is generated by worker threads so one busy event loop does not distort the measurements. `--workers auto` (the default) uses one worker below a peak of 100 users or requests per second, and otherwise one per 100 of peak, limited to your CPU count minus one. Set `--workers 1..64` to override. The report warns when the generator itself looks saturated (CPU, event-loop lag or dropped arrivals), because then the numbers describe your machine rather than the site.

## Performance

`node scripts/benchmark.ts` runs the same open-model scenario (`--think 0`, 5 seconds per cell) against a local fake site with 1, 2, 4 and 8 workers. Measured on Node v26.15.0, Intel Core Ultra 7 255H (16 logical CPUs), Windows 11:

| target req/s | workers | achieved req/s | p95 ms | max loop lag ms | dropped | generator saturated |
|--------------|---------|----------------|--------|-----------------|---------|---------------------|
|          100 |       1 |            100 |    1.4 |               7 |       0 |                  no |
|          100 |       2 |            100 |    1.4 |               7 |       0 |                  no |
|          100 |       4 |            100 |    1.5 |               7 |       0 |                  no |
|          100 |       8 |            100 |    1.6 |               7 |       0 |                  no |
|          300 |       1 |            300 |    1.4 |               7 |       0 |                  no |
|          300 |       2 |            299 |    1.3 |               7 |       0 |                  no |
|          300 |       4 |            300 |    1.4 |               7 |       0 |                  no |
|          300 |       8 |            300 |    1.3 |               7 |       0 |                  no |
|          600 |       1 |            599 |    1.7 |               7 |       0 |                  no |
|          600 |       2 |            600 |    1.6 |               7 |       0 |                  no |
|          600 |       4 |            600 |    1.5 |               6 |       0 |                  no |
|          600 |       8 |            599 |    1.6 |               7 |       0 |                  no |
|         1000 |       1 |            999 |    1.7 |               6 |       0 |                  no |
|         1000 |       2 |            998 |    1.5 |               6 |       0 |                  no |
|         1000 |       4 |            999 |    1.6 |               7 |       0 |                  no |
|         1000 |       8 |            997 |    1.7 |               6 |       0 |                  no |

A single worker sustained 1000 requests per second against the in-process fake site with no dropped arrivals, so the `auto` thresholds (100 per worker) are conservative on a fast machine: extra workers mostly add headroom for real network latency, TLS and heavier pages. The fake site shares the CPU with the generator, so treat the numbers as a comparison between worker counts, not as absolute capacity.

## Programmatic use

```ts
import { parseArgs } from '@ihorleleka/http-load-testing';
```

The package entry exports only the pure option, plan and formatting helpers (no Node APIs). The engine is used through the `http-load-testing` command.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`node scripts/preview-console.ts [fixture|live|all] [--width N] [--color] [--ascii]` prints the report fixtures and animates the live dashboard without any network traffic.

## License

MIT

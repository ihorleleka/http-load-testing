/**
 * Load-generator benchmark: the same open-model scenario at several request rates and worker counts,
 * against the in-process FakeSite. Shows where one worker thread stops keeping up.
 *
 *   node scripts/benchmark.ts [--rates 100,300,600,1000] [--workers 1,2,4,8] [--duration 5s]
 *
 * The fake site runs in this process, so it shares CPU with the generator: read the numbers as a
 * relative comparison between worker counts, not as absolute capacity.
 */

import os from 'node:os';
import { parseArgs } from '../src/core/parse.ts';
import { runTest } from '../src/engine/index.ts';
import { FakeSite } from '../tests/helpers/fake-site.ts';

const argv = process.argv.slice(2);
function list(name: string, fallback: number[]): number[] {
  const at = argv.indexOf(name);
  const raw = at >= 0 ? argv[at + 1] : undefined;
  if (raw === undefined) return fallback;
  const values = raw.split(',').map(Number);
  if (values.some((n) => !Number.isInteger(n) || n < 1)) throw new Error(`${name} needs a comma-separated list of positive integers`);
  return values;
}
const durationAt = argv.indexOf('--duration');
const duration = durationAt >= 0 ? (argv[durationAt + 1] ?? '5s') : '5s';
const rates = list('--rates', [100, 300, 600, 1000]);
const workerCounts = list('--workers', [1, 2, 4, 8]);

const site = await FakeSite.start();
const rows: string[][] = [['target req/s', 'workers', 'achieved req/s', 'p95 ms', 'max loop lag ms', 'dropped', 'generator saturated']];
try {
  for (const rate of rates) {
    for (const workers of workerCounts) {
      const options = parseArgs([
        'load', '--model', 'open', '--urls', `${site.baseUrl}/ok/1;${site.baseUrl}/ok/2;${site.baseUrl}/ok/3`,
        '--rps', String(rate), '--duration', duration, '--ramp', '0s', '--think', '0', '--workers', String(workers),
      ]);
      const s = await runTest(options, { log: () => {} });
      rows.push([
        String(rate),
        String(workers),
        s.steady.okRps.toFixed(0),
        s.steady.latency.p95.toFixed(1),
        s.generator.maxEventLoopLagMs.toFixed(0),
        String(s.generator.droppedArrivals),
        s.generator.saturated ? 'yes' : 'no',
      ]);
      process.stderr.write(`done: ${rate} req/s with ${workers} worker(s)\n`);
    }
  }
} finally {
  await site.close();
}

const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
const line = (r: string[]): string => `| ${r.map((cell, c) => cell.padStart(widths[c]!)).join(' | ')} |`;
const out = [line(rows[0]!), `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`, ...rows.slice(1).map(line)];
console.log(`Node ${process.version}, ${os.cpus().length} logical CPUs (${os.cpus()[0]?.model.trim()}), ${os.platform()} ${os.arch()}, ${duration} per cell\n`);
console.log(out.join('\n'));

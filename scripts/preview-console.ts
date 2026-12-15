/**
 * Prints the final-report fixtures and animates the live dashboard with the real LiveRenderer.
 *
 *   node scripts/preview-console.ts [fixture|live|all] [--color] [--width N] [--ascii] [--no-live]
 */

import { createTheme } from '../src/report/console/ansi.ts';
import { renderFinalReport } from '../src/report/console/final.ts';
import { createLiveView, LiveRenderer, restoreCursor } from '../src/report/console/live.ts';
import { FINAL_FIXTURES, liveContext, liveSequence } from '../tests/helpers/console-fixtures.ts';

const argv = process.argv.slice(2);
const flag = (name: string): boolean => argv.includes(name);
const widthAt = argv.indexOf('--width');
const width = widthAt >= 0 ? Number(argv[widthAt + 1]) : (process.stdout.columns ?? 100);
const which = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--width') ?? 'all';

const t = createTheme({ isTty: flag('--color'), columns: width, noColorEnv: false, noColorFlag: false, ascii: flag('--ascii') });
const out = (s: string): void => void process.stdout.write(s);

for (const [name, build] of Object.entries(FINAL_FIXTURES)) {
  if (which !== 'all' && which !== name) continue;
  out(`\n===== ${name} (width ${t.width}${t.color ? ', colour' : ''}${t.ascii ? ', ascii' : ''}) =====\n`);
  const written = name === 'pass-load' ? ['reports/shop-20261214-100000/report.html', 'reports/shop-20261214-100000/results.json'] : [];
  out(`${renderFinalReport(t, build(), written).join('\n')}\n`);
}

if ((which === 'all' || which === 'live') && !flag('--no-live')) {
  out('\n===== live dashboard =====\n');
  const renderer = new LiveRenderer(out, createLiveView(t, liveContext()), process.stdout.isTTY === true, { intervalMs: 1000 });
  process.on('exit', () => restoreCursor(out));
  for (const s of liveSequence()) {
    renderer.update(s);
    await new Promise((r) => setTimeout(r, 150));
  }
  renderer.stop();
}

/**
 * Writes the opt-in report files (`--report md,html,json`) to `<outDir>/<name ?? profile>-<yyyyMMdd-HHmmss UTC>/`.
 * The console format is ignored here (the console report is printed by the CLI). Node only.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ReportFormat } from '../core/types.ts';
import type { RunSummary } from '../engine/analyze.ts';
import { buildHtmlReport } from './html.ts';
import { buildJson } from './json.ts';
import { buildMarkdownReport } from './md.ts';
import { reportFolderName } from './shared.ts';

export interface WrittenFiles {
  /** Absolute path of the report folder; undefined when no file format was requested (nothing was created). */
  directory?: string;
  /** Absolute paths of the files written, in the order md, html, json. */
  files: string[];
}

type FileFormat = Exclude<ReportFormat, 'console'>;

const FILES: ReadonlyArray<{ format: FileFormat; name: string; build: (s: RunSummary) => string }> = [
  { format: 'md', name: 'report.md', build: buildMarkdownReport },
  { format: 'html', name: 'report.html', build: buildHtmlReport },
  { format: 'json', name: 'results.json', build: (s) => buildJson(s, s.run.options.raw) },
];

/** Folder names tried when `<name>-<stamp>` already exists (two runs in the same second): `-2` ... `-100`. */
const MAX_FOLDER_TRIES = 100;

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isExists(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'EEXIST';
}

/** Creates `<out>/<base>` (or `<base>-2`, `-3`, ... when taken) and returns its path; an existing folder is never reused. */
async function createRunFolder(out: string, base: string): Promise<string> {
  await mkdir(out, { recursive: true });
  for (let n = 1; n <= MAX_FOLDER_TRIES; n++) {
    const dir = join(out, n === 1 ? base : `${base}-${n}`);
    try {
      await mkdir(dir, { recursive: false });
      return dir;
    } catch (e) {
      if (!isExists(e)) throw e;
    }
  }
  throw new Error(`all ${MAX_FOLDER_TRIES} folder names starting with ${base} are taken`);
}

/**
 * Writes `report.md`, `report.html` and `results.json` for the requested formats. Everything is rendered before the
 * folder is created, so a failure while rendering leaves nothing behind. An existing folder of the same name is never
 * overwritten (a numeric suffix is added). A file-system error becomes an `Error` whose message names the path
 * (`Cannot write reports to <dir>: <reason>`). Without a file format nothing is created and `directory` is undefined.
 */
export async function writeReports(s: RunSummary, formats: ReportFormat[]): Promise<WrittenFiles> {
  const wanted = FILES.filter((f) => formats.includes(f.format));
  if (wanted.length === 0) return { files: [] };

  const out = resolve(s.run.options.outDir);
  const base = reportFolderName(s);
  const rendered = wanted.map((f) => ({ name: f.name, text: f.build(s) }));
  let directory: string;
  try {
    directory = await createRunFolder(out, base);
  } catch (e) {
    throw new Error(`Cannot write reports to ${join(out, base)}: ${reason(e)}`, { cause: e });
  }
  const files: string[] = [];
  for (const f of rendered) {
    const path = join(directory, f.name);
    try {
      await writeFile(path, f.text, 'utf8');
    } catch (e) {
      throw new Error(`Cannot write ${path}: ${reason(e)}`, { cause: e });
    }
    files.push(path);
  }
  return { directory, files };
}
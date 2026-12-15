export type PickMode = 'random' | 'sequential' | 'hotspot';
export type LoadModel = 'closed' | 'open';
export type PhaseKind = 'users' | 'rate';
export type ReportFormat = 'console' | 'html' | 'json' | 'md';

export interface Phase {
  name: string;
  kind: PhaseKind;
  from: number;
  to: number;
  durationMs: number;
  stopOnBreach: boolean;
  isRecovery: boolean;
}

export interface TestPlan {
  profile: string;
  title: string;
  customerDescription: string;
  phases: Phase[];
  pick: PickMode;
  model: LoadModel;
  thinkMinMs: number;
  thinkMaxMs: number;
  defaultMaxUrls?: number;
  endOnExhaustion: boolean;
  seeksLimit: boolean;
}

/** Every option, camelCase, durations in ms. Optional fields mean "use the profile default". */
export interface TestOptions {
  profile: string;
  name?: string;
  urls: string[];
  sitemaps: string[];
  baseUrl?: string;
  siteLabel?: string;
  include: string[];
  exclude: string[];
  maxUrls?: number;
  seed: number;
  model?: LoadModel;
  mode?: PickMode;
  users?: number;
  startUsers?: number;
  startRps?: number;
  startDurationMs?: number;
  stages: string[];
  maxUsers?: number;
  stepUsers?: number;
  rps?: number;
  maxRps?: number;
  stepRps?: number;
  durationMs?: number;
  rampMs?: number;
  stepDurationMs?: number;
  thinkMinMs?: number;
  thinkMaxMs?: number;
  timeoutMs: number;
  http2: boolean;
  maxRedirects: number;
  userAgent: string;
  headers: string[];
  noBodyChecks: boolean;
  minBodyBytes: number;
  errorMarkers: string[];
  /** Texts every successful page must contain (case-sensitive); a page missing one counts as bad content. */
  expectTexts: string[];
  maxInFlight: number;
  sloP95Ms: number;
  sloErrorPct: number;
  abortErrorPct: number;
  outDir: string;
  raw: boolean;
  quiet: boolean;
  yes: boolean;
  help: boolean;
  progressIntervalMs: number;
  report: ReportFormat[];
  noColor: boolean;
  ascii: boolean;
  workers: 'auto' | number;
}

export const DEFAULT_ERROR_MARKERS: readonly string[] = [
  'Server Error in',
  'Unhandled Exception',
  'An unhandled exception',
  'NullReferenceException',
  'StackOverflowException',
  'System.InvalidOperationException',
  'Error 500',
  'HTTP Error 500',
];

/** Protective stop: the error rate is judged over the last ABORT_WINDOW_SEC seconds, once at least ABORT_MIN_REQUESTS requests fall in that window. */
export const ABORT_WINDOW_SEC = 20;
export const ABORT_MIN_REQUESTS = 50;

/** Kept in sync with package.json by tests/types.test.ts. */
export const VERSION: string = '0.1.0';

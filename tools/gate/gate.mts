// The gate runner (docs/plans/archive/gate-modes.md): runs the steps of steps.mts, keeps each one's whole output in a log, prints as
// much of it as the mode asks, keeps a live HTML page and a history of step times. Every decision is a plain exported
// function below; `runGate` is the orchestration, and every effect it has — processes, clock, timers, files, output,
// signals, `open`, git — is in GateDeps, wired to the real ones in run.mts only.

import { join } from 'node:path';

import { parkedLine, parkedStepReason, type ParkedApps } from '../parked-apps.mjs';
import type { GateProgress } from './reporter.mjs';
import type { GateStep } from './steps.mjs';

const GATE_DIR = '.tmp/gate';
const RUNS_DIR = `${GATE_DIR}/runs`;
const HISTORY_FILE = `${GATE_DIR}/history.jsonl`;
// R4: the newest run folders kept, the new one included.
const KEEP_RUNS = 20;
// R5: the page's rewrite interval, and the lines of output it shows of a running step.
const PAGE_INTERVAL_MS = 2000;
const TAIL_LINES = 40;
// R7: SIGKILL this long after the SIGTERM of a step past its bound.
const KILL_GRACE_MS = 10_000;
// R3: the digest's caps.
const DIGEST_PLAIN_ALL = 120;
const DIGEST_PLAIN_HEAD = 20;
const DIGEST_PLAIN_TAIL = 100;
const DIGEST_FAILURE_LINES = 20;
const DIGEST_FAILURE_BUDGET = 148;

type Mode = 'normal' | 'quiet';
export type GateSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
export type KillSignal = GateSignal | 'SIGKILL';
type Outcome = 'passed' | 'failed' | 'bound' | 'interrupted' | 'parked' | 'not-run';
type Status = Outcome | 'running';
type RunResult = 'passed' | 'failed' | 'interrupted';

// R12: the exit code of a run ended by a signal is 128 plus its number.
const SIGNAL_NUMBERS: Readonly<Record<GateSignal, number>> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

// ---------------------------------------------------------------------------------------------------------------------
// Effects

export interface StepSpawn {
  readonly file: string;
  readonly args: readonly string[];
  // R11: where a vitest step's reporter writes, relative to the repository root; null for any other step.
  readonly progressPath: string | null;
}

export interface StepProcess {
  // Resolves with the exit code when the process and its output are done; a process ended by a signal has code 1.
  readonly done: Promise<number>;
  // Sends the signal to the step's whole process group.
  readonly kill: (signal: KillSignal) => void;
}

interface GateFiles {
  readonly mkdir: (path: string) => void;
  readonly writeFile: (path: string, text: string) => void;
  readonly appendFile: (path: string, text: string) => void;
  readonly rename: (from: string, to: string) => void;
  // null when the file does not exist.
  readonly readFile: (path: string) => string | null;
  readonly readdir: (path: string) => string[];
  readonly rm: (path: string) => void;
}

export interface GateDeps {
  readonly argv: readonly string[];
  readonly platform: string;
  // The running Node's `process.version`, and `.nvmrc`'s text (null when the file is missing): the gate runs only on
  // the one major the repository pins (node-24-upgrade's completion review, F3).
  readonly nodeVersion: string;
  readonly nvmrc: string | null;
  readonly pid: number;
  // The repository root: every file path below is joined to it; what is printed is relative to it.
  readonly root: string;
  readonly steps: readonly GateStep[];
  // The parked applications' record (tools/parked-apps.json) and ASHA_ALL_APPS=1's environment.
  readonly parked: ParkedApps;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly setInterval: (fn: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
  readonly spawn: (spec: StepSpawn, onOutput: (text: string) => void) => StepProcess;
  readonly files: GateFiles;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  // Subscribes to SIGINT, SIGTERM and SIGHUP; returns the unsubscribe.
  readonly onSignal: (handler: (signal: GateSignal) => void) => () => void;
  readonly open: (path: string) => Promise<void>;
  readonly git: (args: readonly string[]) => Promise<string>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Plain decisions

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h === 0 ? `${String(m)}m${s}s` : `${String(h)}h${String(m).padStart(2, '0')}m${s}s`;
}

// R4: the UTC start time as YYYYMMDDTHHMMSSZ, a `-`, and the runner's pid.
export function formatRunId(startMs: number, pid: number): string {
  const stamp = new Date(startMs)
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${String(pid)}`;
}

function logName(step: string): string {
  return step.replaceAll(':', '-');
}

const RUN_FOLDER = /^(\d{8}T\d{6}Z)-(\d+)$/;

interface RunFolder {
  readonly name: string;
  readonly stamp: string;
  readonly pid: number;
}

function byAge(a: RunFolder, b: RunFolder): number {
  if (a.stamp !== b.stamp) return a.stamp < b.stamp ? -1 : 1;
  return a.pid - b.pid;
}

// R4: the folders to delete so that, with the one about to be made, at most KEEP_RUNS remain.
export function foldersToDelete(names: readonly string[]): string[] {
  const runs: RunFolder[] = [];
  for (const name of names) {
    const match = RUN_FOLDER.exec(name);
    if (match !== null) runs.push({ name, stamp: match[1] ?? '', pid: Number(match[2]) });
  }
  runs.sort(byAge);
  return runs.slice(0, Math.max(0, runs.length - (KEEP_RUNS - 1))).map((r) => r.name);
}

export type ParsedArgs = { readonly mode: Mode; readonly open: boolean } | { readonly refused: string };

// R12: `--quiet` and `--open` are the only arguments; R5: `--open` is for macOS.
export function parseArgs(argv: readonly string[], platform: string): ParsedArgs {
  let mode: Mode = 'normal';
  let open = false;
  for (const arg of argv) {
    if (arg === '--quiet') mode = 'quiet';
    else if (arg === '--open') open = true;
    else return { refused: `unknown argument ${arg}: only --quiet and --open are accepted` };
  }
  if (open && platform !== 'darwin') {
    return { refused: `--open is refused on ${platform}: it opens the page with macOS's open` };
  }
  return { mode, open };
}

// The ANSI escape sequences; built from a code point, not written as a pattern, so no control character is in the source.
const ANSI = new RegExp(String.raw`${String.fromCodePoint(27)}\[[0-9;]*[A-Za-z]`, 'g');

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI, '');
}

const NPM_BANNER = /^> @?[^@\s]+@[^@\s]+ /;

// A step's output as lines: ANSI escapes removed, and npm's script banner (`> name@version script`, and the command
// line after it) removed (R3).
export function cleanLines(output: string): string[] {
  const lines = stripAnsi(output).replaceAll('\r\n', '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kept: string[] = [];
  let afterBanner = false;
  for (const line of lines) {
    const isBanner = NPM_BANNER.test(line);
    const isCommand = afterBanner && line.startsWith('> ');
    afterBanner = isBanner;
    if (!isBanner && !isCommand) kept.push(line);
  }
  return kept;
}

export function plainDigest(output: string, logPath: string): string[] {
  const lines = cleanLines(output);
  const body =
    lines.length <= DIGEST_PLAIN_ALL
      ? lines
      : [
          ...lines.slice(0, DIGEST_PLAIN_HEAD),
          `… ${String(lines.length - DIGEST_PLAIN_HEAD - DIGEST_PLAIN_TAIL)} lines left out …`,
          ...lines.slice(-DIGEST_PLAIN_TAIL),
        ];
  return [...body, `log: ${logPath}`];
}

function capped(lines: string[]): string[] {
  return lines.length <= DIGEST_FAILURE_LINES ? lines : [...lines.slice(0, DIGEST_FAILURE_LINES - 1), '…'];
}

// R3: a vitest step that recorded a failed test or an error, as the failures in the order they ended, then the errors.
export function vitestDigest(progress: GateProgress, logPath: string): string[] {
  const items = [
    ...progress.failures.map((f) => capped([`FAIL ${f.file} > ${f.name}`, ...cleanLines(f.message)])),
    ...progress.errors.map((e) => capped(cleanLines(e))),
  ];
  const body: string[] = [];
  for (const [index, item] of items.entries()) {
    if (body.length + item.length > DIGEST_FAILURE_BUDGET) {
      body.push(`… ${String(items.length - index)} more failures (see the log)`);
      break;
    }
    body.push(...item);
  }
  return [...body, `log: ${logPath}`];
}

function hasRecorded(progress: GateProgress | null): progress is GateProgress {
  return progress !== null && progress.failures.length + progress.errors.length > 0;
}

export function buildDigest(output: string, progress: GateProgress | null, logPath: string): string[] {
  return hasRecorded(progress) ? vitestDigest(progress, logPath) : plainDigest(output, logPath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isFailure(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['file'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['message'] === 'string'
  );
}

// A progress file read back (R11); a file that is not the reporter's is an error naming the path.
export function parseProgress(text: string, path: string): GateProgress {
  const value: unknown = JSON.parse(text);
  const ok =
    isRecord(value) &&
    isStrings(value['files']) &&
    isStrings(value['running']) &&
    isStrings(value['errors']) &&
    typeof value['filesDone'] === 'number' &&
    typeof value['passed'] === 'number' &&
    typeof value['failed'] === 'number' &&
    typeof value['skipped'] === 'number' &&
    Array.isArray(value['failures']) &&
    value['failures'].every(isFailure);
  if (!ok) throw new Error(`${path} is not a progress file of tools/gate/reporter.mts`);
  return value as unknown as GateProgress;
}

interface HistoryStep {
  readonly name: string;
  readonly outcome: Outcome;
  readonly ms: number | null;
}

export interface HistoryEntry {
  readonly id: string;
  readonly commit: string;
  readonly dirty: boolean;
  readonly mode: Mode;
  readonly result: RunResult;
  readonly ms: number;
  readonly steps: readonly HistoryStep[];
}

// R6: the history, one JSON object a line; a line that is not one ends the run, naming the file and the line.
export function parseHistory(text: string, file: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (line === '') continue;
    const at = `${file} line ${String(index + 1)}`;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`${at} is not valid JSON: ${(error as Error).message}`, { cause: error });
    }
    if (!isRecord(value) || !Array.isArray(value['steps'])) throw new Error(`${at} is not a history entry`);
    entries.push(value as unknown as HistoryEntry);
  }
  return entries;
}

// R5: a step's `ms` in the newest history line whose entry for it passed.
export function lastPassing(history: readonly HistoryEntry[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const entry of history.toReversed()) {
    for (const step of entry.steps) {
      if (step.outcome === 'passed' && step.ms !== null && !last.has(step.name)) last.set(step.name, step.ms);
    }
  }
  return last;
}

export interface StepView {
  readonly name: string;
  readonly status: Status;
  // Elapsed while running, final once ended, null before it starts.
  readonly ms: number | null;
  readonly lastPassMs: number | null;
}

function ended(step: StepView): boolean {
  return step.status !== 'not-run' && step.status !== 'running';
}

// R5: the phases are the static group, then each later step.
function phasesOf<T extends { readonly group: boolean }>(items: readonly T[]): T[][] {
  const group = items.filter((i) => i.group);
  return [...(group.length > 0 ? [group] : []), ...items.filter((i) => !i.group).map((i) => [i])];
}

export interface Progress {
  readonly fraction: number;
  readonly leftMs: number | null;
}

// R5: expected times when every step has a last passing time, else finished steps over all steps.
export function computeProgress(phases: readonly (readonly StepView[])[]): Progress {
  const all = phases.flat();
  if (all.some((s) => s.lastPassMs === null)) {
    return { fraction: all.filter(ended).length / all.length, leftMs: null };
  }
  let total = 0;
  let done = 0;
  for (const phase of phases) {
    const expected = Math.max(...phase.map((s) => s.lastPassMs ?? 0));
    total += expected;
    done += phase.every(ended) ? expected : Math.min(Math.max(...phase.map((s) => s.ms ?? 0)), expected);
  }
  return { fraction: done / total, leftMs: total - done };
}

type ProgressRead = { readonly progress: GateProgress } | { readonly error: string } | null;

interface PageStep extends StepView {
  readonly progress: ProgressRead;
  readonly tail: readonly string[];
  readonly digest: readonly string[] | null;
}

export interface PageModel {
  readonly id: string;
  readonly state: 'running' | RunResult;
  readonly elapsedMs: number;
  readonly steps: readonly PageStep[];
  readonly phases: readonly (readonly PageStep[])[];
}

function escapeHtml(text: string): string {
  return stripAnsi(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function vitestCell(read: ProgressRead): string {
  if (read === null) return '';
  if ('error' in read) return `progress unreadable: ${escapeHtml(read.error)}`;
  const p = read.progress;
  const counts = `files ${String(p.filesDone)}/${String(p.files.length)}, passed ${String(p.passed)}, failed ${String(p.failed)}, skipped ${String(p.skipped)}`;
  return p.running.length === 0 ? counts : `${counts}, running ${escapeHtml(p.running.join(', '))}`;
}

function stepRow(step: PageStep): string {
  const time = step.ms === null ? '' : formatDuration(step.ms);
  const last = step.lastPassMs === null ? '' : formatDuration(step.lastPassMs);
  return `<tr class="${step.status}"><td>${escapeHtml(step.name)}</td><td>${step.status}</td><td>${time}</td><td>${last}</td><td>${vitestCell(step.progress)}</td></tr>`;
}

function stepSections(steps: readonly PageStep[]): string[] {
  const sections: string[] = [];
  for (const step of steps) {
    if (step.status === 'running') {
      sections.push(`<h2>${escapeHtml(step.name)} output</h2>`, `<pre>${escapeHtml(step.tail.join('\n'))}</pre>`);
    }
    if (step.digest !== null) {
      sections.push(
        `<h2>${escapeHtml(step.name)} ${step.status}</h2>`,
        `<pre>${escapeHtml(step.digest.join('\n'))}</pre>`,
      );
    }
  }
  return sections;
}

// R5: the run's page, one table row to a line.
export function renderPage(model: PageModel): string {
  const progress = computeProgress(model.phases);
  const left = progress.leftMs === null ? '' : `, time left ${formatDuration(progress.leftMs)}`;
  const refresh = model.state === 'running' ? '<meta http-equiv="refresh" content="2">' : '';
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    refresh,
    `<title>gate ${escapeHtml(model.id)}</title>`,
    '<style>body{font-family:system-ui,sans-serif;margin:1rem}table{border-collapse:collapse}td,th{padding:.2rem .6rem;text-align:left}pre{background:#eee;padding:.5rem;overflow:auto}tr.passed{color:#060}tr.failed,tr.bound,tr.interrupted{color:#a00}tr.parked{color:#777}tr.running{font-weight:bold}tr.not-run{color:#777}</style>',
    '</head><body>',
    `<h1>gate ${escapeHtml(model.id)}</h1>`,
    `<p data-state="${model.state}">${model.state}: progress ${String(Math.round(progress.fraction * 100))}%${left}, elapsed ${formatDuration(model.elapsedMs)}</p>`,
    '<table>',
    '<tr><th>step</th><th>outcome</th><th>time</th><th>last passing</th><th>vitest</th></tr>',
    ...model.steps.map(stepRow),
    '</table>',
    ...stepSections(model.steps),
    '</body></html>',
    '',
  ].join('\n');
}

// A bound as the plan writes it: `10m`, or seconds when it is not a whole number of minutes.
function formatBound(ms: number): string {
  return ms % 60_000 === 0 ? `${String(ms / 60_000)}m` : `${String(ms / 1000)}s`;
}

function stepLine(name: string, outcome: Outcome, ms: number, boundMs: number): string {
  if (outcome === 'passed') return `✓ ${name} ${formatDuration(ms)}`;
  const why = {
    failed: '',
    bound: ` bound ${formatBound(boundMs)} reached`,
    interrupted: ' interrupted',
    parked: ' parked',
    'not-run': '',
  }[outcome];
  return `✗ ${name} ${formatDuration(ms)}${why}`;
}

export interface TableRow {
  readonly name: string;
  readonly ms: number | null;
  readonly lastPassMs: number | null;
}

// R2: each step's time beside its last passing time, and the run's total.
export function timesTable(rows: readonly TableRow[], totalMs: number): string[] {
  const width = Math.max(...rows.map((r) => r.name.length), 'total'.length);
  const cell = (ms: number | null): string => (ms === null ? '-' : formatDuration(ms)).padStart(9);
  return [
    `${'step'.padEnd(width)}${'time'.padStart(9)}${'last passing'.padStart(14)}`,
    ...rows.map((r) => `${r.name.padEnd(width)}${cell(r.ms)}${cell(r.lastPassMs).padStart(14)}`),
    `${'total'.padEnd(width)}${cell(totalMs)}`,
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

interface StepRecord {
  readonly step: GateStep;
  status: Status;
  startedAt: number | null;
  endedAt: number | null;
  output: string;
  proc: StepProcess | null;
  boundHit: boolean;
  parkedReason: string | null;
  boundTimer: unknown;
  killTimer: unknown;
  digest: string[] | null;
}

interface RunContext {
  readonly mode: Mode;
  readonly open: boolean;
  readonly id: string;
  readonly startedAt: number;
  readonly commit: string;
  readonly dirty: boolean;
  readonly last: ReadonlyMap<string, number>;
}

class GateRun {
  private readonly records: StepRecord[];
  private readonly deps: GateDeps;
  private readonly ctx: RunContext;
  private readonly runDir: string;
  private firstSignal: GateSignal | null = null;
  private over = false;
  private nextToPrint = 0;

  constructor(deps: GateDeps, ctx: RunContext) {
    this.deps = deps;
    this.ctx = ctx;
    this.runDir = `${RUNS_DIR}/${ctx.id}`;
    this.records = deps.steps.map((step) => ({
      step,
      status: 'not-run',
      startedAt: null,
      endedAt: null,
      output: '',
      proc: null,
      boundHit: false,
      parkedReason: null,
      boundTimer: null,
      killTimer: null,
      digest: null,
    }));
  }

  private abs(path: string): string {
    return join(this.deps.root, path);
  }

  private stem(record: StepRecord): string {
    return `${this.runDir}/${logName(record.step.name)}`;
  }

  private print(text: string): void {
    this.deps.stdout(`${text}\n`);
  }

  // R5: a vitest step's progress file, as the reporter last wrote it.
  private readProgress(record: StepRecord): ProgressRead {
    const path = `${this.stem(record)}.progress.json`;
    const text = record.step.vitest && record.status !== 'not-run' ? this.deps.files.readFile(this.abs(path)) : null;
    if (text === null) return null;
    try {
      return { progress: parseProgress(text, path) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  private view(record: StepRecord): StepView {
    const ms = record.startedAt === null ? null : (record.endedAt ?? this.deps.now()) - record.startedAt;
    return {
      name: record.step.name,
      status: record.status,
      ms,
      lastPassMs: this.ctx.last.get(record.step.name) ?? null,
    };
  }

  private result(): RunResult {
    if (this.firstSignal !== null) return 'interrupted';
    return this.records.every((r) => r.status === 'passed' || r.status === 'parked') ? 'passed' : 'failed';
  }

  private writePage(): void {
    const pageSteps = new Map<string, PageStep>(
      this.records.map((r) => [
        r.step.name,
        {
          ...this.view(r),
          progress: this.readProgress(r),
          tail: r.status === 'running' ? cleanLines(r.output).slice(-TAIL_LINES) : [],
          digest: r.digest,
        },
      ]),
    );
    const html = renderPage({
      id: this.ctx.id,
      state: this.over ? this.result() : 'running',
      elapsedMs: this.deps.now() - this.ctx.startedAt,
      steps: [...pageSteps.values()],
      phases: phasesOf(
        this.records.map((r) => ({ group: r.step.group, view: pageSteps.get(r.step.name) as PageStep })),
      ).map((phase) => phase.map((p) => p.view)),
    });
    const page = this.abs(`${this.runDir}/index.html`);
    this.deps.files.writeFile(`${page}.tmp`, html);
    this.deps.files.rename(`${page}.tmp`, page);
  }

  private onOutput(record: StepRecord, text: string): void {
    record.output += text;
    this.deps.files.appendFile(this.abs(`${this.stem(record)}.log`), text);
    if (this.ctx.mode === 'normal' && !record.step.group) this.deps.stdout(text);
  }

  private header(record: StepRecord): void {
    if (this.ctx.mode !== 'normal') return;
    const n = this.records.indexOf(record) + 1;
    this.print(`[${String(n)}/${String(this.records.length)}] ${record.step.name}`);
  }

  private start(record: StepRecord): void {
    const { step } = record;
    if (!step.group) this.header(record);
    record.status = 'running';
    record.startedAt = this.deps.now();
    const progressPath = step.vitest ? `${this.stem(record)}.progress.json` : null;
    const [file = '', ...args] = step.command.split(' ');
    record.proc = this.deps.spawn({ file, args, progressPath }, (text) => {
      this.onOutput(record, text);
    });
    record.boundTimer = this.deps.setTimeout(() => {
      this.onBound(record);
    }, step.boundMs);
    this.writePage();
  }

  // R7: SIGTERM to the step's group, SIGKILL after the grace.
  private onBound(record: StepRecord): void {
    record.boundHit = true;
    record.proc?.kill('SIGTERM');
    record.killTimer = this.deps.setTimeout(() => {
      record.proc?.kill('SIGKILL');
    }, KILL_GRACE_MS);
  }

  private markParked(record: StepRecord, reason: string): void {
    record.status = 'parked';
    record.parkedReason = reason;
    if (this.ctx.mode === 'normal' && !record.step.group) this.header(record);
    this.writePage();
    if (record.step.group) this.flushGroup();
    else this.report(record);
  }

  private outcomeOf(record: StepRecord, code: number): Outcome {
    if (record.boundHit) return 'bound';
    if (this.firstSignal !== null) return 'interrupted';
    return code === 0 ? 'passed' : 'failed';
  }

  private finish(record: StepRecord, code: number): void {
    this.deps.clearTimeout(record.boundTimer);
    this.deps.clearTimeout(record.killTimer);
    record.endedAt = this.deps.now();
    record.status = this.outcomeOf(record, code);
    if (record.status !== 'passed') {
      const read = this.readProgress(record);
      const progress = read !== null && 'progress' in read ? read.progress : null;
      record.digest = buildDigest(record.output, progress, `${this.stem(record)}.log`);
    }
    this.writePage();
  }

  private line(record: StepRecord): string {
    if (record.status === 'parked') return `⊘ ${record.step.name} ${record.parkedReason ?? 'parked'}`;
    const ms = (record.endedAt ?? 0) - (record.startedAt ?? 0);
    return stepLine(record.step.name, record.status as Outcome, ms, record.step.boundMs);
  }

  // Prints a finished step: for the static group, its whole output first (R2).
  private report(record: StepRecord): void {
    if (this.ctx.mode === 'normal') {
      if (record.step.group) {
        this.header(record);
        this.deps.stdout(record.output);
      }
      if (record.output !== '' && !record.output.endsWith('\n')) this.deps.stdout('\n');
    }
    this.print(this.line(record));
    for (const digestLine of record.digest ?? []) this.print(digestLine);
  }

  // R2, R3: the static group's steps print in the list's order, each once every earlier one has.
  private flushGroup(): void {
    const group = this.records.filter((r) => r.step.group);
    while (this.nextToPrint < group.length) {
      const record = group[this.nextToPrint];
      if (record === undefined || record.status === 'running') return;
      this.report(record);
      this.nextToPrint += 1;
    }
  }

  private async execute(record: StepRecord): Promise<void> {
    this.start(record);
    const code = await (record.proc as StepProcess).done;
    this.finish(record, code);
    if (record.step.group) this.flushGroup();
    else this.report(record);
  }

  private async runPhase(phase: readonly StepRecord[]): Promise<boolean> {
    await Promise.all(phase.map((r) => this.execute(r)));
    return phase.every((r) => r.status === 'passed');
  }

  // R12: the first signal goes on to every running step's group, a second sends SIGKILL.
  private onSignal(signal: GateSignal): void {
    const sending: KillSignal = this.firstSignal === null ? signal : 'SIGKILL';
    this.firstSignal ??= signal;
    for (const r of this.records) if (r.status === 'running') r.proc?.kill(sending);
  }

  private historyEntry(totalMs: number): HistoryEntry {
    return {
      id: this.ctx.id,
      commit: this.ctx.commit,
      dirty: this.ctx.dirty,
      mode: this.ctx.mode,
      result: this.result(),
      ms: totalMs,
      steps: this.records.map((r) => ({
        name: r.step.name,
        outcome: r.status === 'running' ? 'interrupted' : r.status,
        ms: r.startedAt === null ? null : (r.endedAt ?? 0) - r.startedAt,
      })),
    };
  }

  private async openPage(): Promise<void> {
    const page = this.abs(`${this.runDir}/index.html`);
    try {
      await this.deps.open(page);
    } catch (error) {
      this.deps.stderr(`gate: could not open the page ${page}: ${(error as Error).message}\n`);
    }
  }

  private conclude(): number {
    const totalMs = this.deps.now() - this.ctx.startedAt;
    this.over = true;
    this.writePage();
    this.deps.files.appendFile(this.abs(HISTORY_FILE), `${JSON.stringify(this.historyEntry(totalMs))}\n`);
    if (this.ctx.mode === 'normal') {
      const rows = this.records.map((r) => ({ ...this.view(r), name: r.step.name }));
      for (const row of timesTable(rows, totalMs)) this.print(row);
    }
    const failed = this.records.find((r) => r.status !== 'passed' && r.status !== 'parked');
    this.print(
      failed === undefined
        ? `gate: passed in ${formatDuration(totalMs)}`
        : `gate: failed at ${failed.step.name} after ${formatDuration(totalMs)}`,
    );
    if (this.firstSignal !== null) return 128 + SIGNAL_NUMBERS[this.firstSignal];
    return failed === undefined ? 0 : 1;
  }

  async run(): Promise<number> {
    this.print(`gate: run ${this.runDir}, page ${this.runDir}/index.html`);
    if (this.deps.parked.rulings.length > 0 || this.deps.parked.apps.length > 0) {
      this.print(parkedLine(this.deps.parked, this.deps.env));
    }
    this.writePage();
    if (this.ctx.open) await this.openPage();
    const timer = this.deps.setInterval(() => {
      this.writePage();
    }, PAGE_INTERVAL_MS);
    const unsubscribe = this.deps.onSignal((signal) => {
      this.onSignal(signal);
    });
    for (const phase of phasesOf(this.records.map((r) => ({ group: r.step.group, record: r })))) {
      if (this.firstSignal !== null) break;
      const runnable: StepRecord[] = [];
      for (const { record } of phase) {
        const reason = parkedStepReason(this.deps.parked, this.deps.env, record.step.suites);
        if (reason === null) {
          runnable.push(record);
          continue;
        }
        this.markParked(record, reason);
      }
      if (runnable.length > 0 && !(await this.runPhase(runnable))) break;
    }
    unsubscribe();
    this.deps.clearInterval(timer);
    return this.conclude();
  }
}

async function gitOutput(deps: GateDeps, args: readonly string[]): Promise<string> {
  try {
    return await deps.git(args);
  } catch (error) {
    throw new Error(`git ${args.join(' ')} failed: ${(error as Error).message}`, { cause: error });
  }
}

// R6, R4: everything that can end the run before a step, in order; the run's context, or the refusal.
async function prepare(deps: GateDeps): Promise<RunContext> {
  const args = parseArgs(deps.argv, deps.platform);
  if ('refused' in args) throw new Error(args.refused);
  const node = nodeRefusal(deps.nodeVersion, deps.nvmrc);
  if (node !== null) throw new Error(node);
  const startedAt = deps.now();
  const commit = (await gitOutput(deps, ['rev-parse', 'HEAD'])).trim();
  const dirty = (await gitOutput(deps, ['status', '--porcelain', '--untracked-files=no'])).trim() !== '';
  const historyFile = join(deps.root, HISTORY_FILE);
  const text = deps.files.readFile(historyFile);
  const last = lastPassing(text === null ? [] : parseHistory(text, HISTORY_FILE));
  const runs = join(deps.root, RUNS_DIR);
  deps.files.mkdir(runs);
  for (const name of foldersToDelete(deps.files.readdir(runs))) deps.files.rm(join(runs, name));
  const id = formatRunId(startedAt, deps.pid);
  deps.files.mkdir(join(runs, id));
  return { ...args, id, startedAt, commit, dirty, last };
}

/** Why the gate must not run on this Node, or null: its major is not `.nvmrc`'s, or there is no `.nvmrc`. */
function nodeRefusal(nodeVersion: string, nvmrc: string | null): string | null {
  if (nvmrc === null) return '.nvmrc is missing: it names the one Node major the gate runs on';
  const pinned = nvmrc.trim();
  const major = /^v(\d+)\./.exec(nodeVersion)?.[1];
  if (major === pinned) return null;
  return `Node ${nodeVersion} is running, not .nvmrc's ${pinned}: put Node ${pinned} first on PATH`;
}

// The gate: resolves with the exit code.
export async function runGate(deps: GateDeps): Promise<number> {
  let ctx: RunContext;
  try {
    ctx = await prepare(deps);
  } catch (error) {
    deps.stderr(`gate: ${(error as Error).message}\n`);
    return 1;
  }
  return new GateRun(deps, ctx).run();
}

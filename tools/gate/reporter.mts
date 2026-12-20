// The vitest reporter of the gate's vitest steps (docs/plans/archive/gate-modes.md R11): keeps one JSON file, named by
// ASHA_GATE_PROGRESS, current as the run goes — files done of total, tests passed, failed and skipped, the failures and
// the errors outside tests — which the runner reads for its page (R5) and its digests (R3). The decisions are plain
// functions over a GateProgress; the class only feeds them vitest's events and writes the file.

import { renameSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import type { Reporter, TestCase, TestModule, TestSpecification } from 'vitest/node';

export const PROGRESS_VARIABLE = 'ASHA_GATE_PROGRESS';

interface GateFailure {
  readonly file: string;
  readonly name: string;
  readonly message: string;
}

export interface GateProgress {
  readonly files: readonly string[];
  readonly filesDone: number;
  readonly running: readonly string[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly failures: readonly GateFailure[];
  readonly errors: readonly string[];
}

export interface ErrorLike {
  readonly message: string;
  readonly diff?: string;
}

// An error's message, then its diff when it has one.
export function errorText(error: ErrorLike): string {
  return error.diff === undefined || error.diff === '' ? error.message : `${error.message}\n${error.diff}`;
}

export function startProgress(files: readonly string[]): GateProgress {
  return { files, filesDone: 0, running: [], passed: 0, failed: 0, skipped: 0, failures: [], errors: [] };
}

export function moduleStarted(progress: GateProgress, file: string): GateProgress {
  return { ...progress, running: [...progress.running, file] };
}

export function moduleEnded(progress: GateProgress, file: string, errors: readonly string[]): GateProgress {
  return {
    ...progress,
    filesDone: progress.filesDone + 1,
    running: progress.running.filter((f) => f !== file),
    errors: [...progress.errors, ...errors],
  };
}

export interface TestOutcome {
  readonly file: string;
  readonly name: string;
  readonly state: 'passed' | 'failed' | 'skipped' | 'pending';
  readonly firstError: ErrorLike | undefined;
}

export function testResult(progress: GateProgress, test: TestOutcome): GateProgress {
  if (test.state === 'passed') return { ...progress, passed: progress.passed + 1 };
  if (test.state === 'skipped') return { ...progress, skipped: progress.skipped + 1 };
  if (test.state === 'pending') return progress;
  const message = test.firstError === undefined ? 'failed with no error recorded' : errorText(test.firstError);
  return {
    ...progress,
    failed: progress.failed + 1,
    failures: [...progress.failures, { file: test.file, name: test.name, message }],
  };
}

export function runEnded(progress: GateProgress, unhandled: readonly ErrorLike[]): GateProgress {
  return { ...progress, running: [], errors: [...progress.errors, ...unhandled.map(errorText)] };
}

export interface ProgressFs {
  readonly writeFileSync: (path: string, text: string) => void;
  readonly renameSync: (from: string, to: string) => void;
}

export type ProgressWriter = (path: string, progress: GateProgress) => void;

// The file is written whole beside itself and renamed over, so a reader never sees half of it.
export function writeProgress(
  path: string,
  progress: GateProgress,
  fs: ProgressFs = { writeFileSync, renameSync },
): void {
  const temporary = `${path}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(progress)}\n`);
  fs.renameSync(temporary, path);
}

function progressPath(env: Readonly<Record<string, string | undefined>>): string {
  const path = env[PROGRESS_VARIABLE];
  if (path === undefined || path === '') {
    throw new Error(`${PROGRESS_VARIABLE} is not set: tools/gate/reporter.mts is the gate runner's reporter`);
  }
  return path;
}

function moduleErrors(testModule: TestModule): string[] {
  const own = testModule.errors().map(errorText);
  const suites = [...testModule.children.allSuites()].flatMap((suite) => suite.errors().map(errorText));
  return [...own, ...suites];
}

export class ProgressReporter implements Reporter {
  private readonly path: string;
  private readonly write: ProgressWriter;
  private progress = startProgress([]);

  constructor(path: string, write: ProgressWriter) {
    this.path = path;
    this.write = write;
  }

  private update(next: GateProgress): void {
    this.progress = next;
    this.write(this.path, next);
  }

  onTestRunStart(specifications: ReadonlyArray<TestSpecification>): void {
    this.update(
      startProgress(
        specifications.map((s) => relative(s.project.config.root, s.moduleId)).sort((a, b) => (a < b ? -1 : 1)),
      ),
    );
  }

  onTestModuleStart(testModule: TestModule): void {
    this.update(moduleStarted(this.progress, testModule.relativeModuleId));
  }

  onTestModuleEnd(testModule: TestModule): void {
    this.update(moduleEnded(this.progress, testModule.relativeModuleId, moduleErrors(testModule)));
  }

  onTestCaseResult(testCase: TestCase): void {
    const result = testCase.result();
    this.update(
      testResult(this.progress, {
        file: testCase.module.relativeModuleId,
        name: testCase.fullName,
        state: result.state,
        firstError: result.state === 'failed' ? result.errors[0] : undefined,
      }),
    );
  }

  onTestRunEnd(_testModules: ReadonlyArray<TestModule>, unhandledErrors: ReadonlyArray<ErrorLike>): void {
    this.update(runEnded(this.progress, unhandledErrors));
  }
}

// What `--reporter=./tools/gate/reporter.mts` loads: vitest makes it with an argument of its own, which it ignores.
export default class GateReporter extends ProgressReporter {
  constructor() {
    super(progressPath(process.env), writeProgress);
  }
}

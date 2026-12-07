// The resource scheduler's ledger (docs/plans/archive/resource-scheduler.md A5, A22): while the plan's own unit tests run, a
// line for every event a RecordingLogger is given (its level, its name and its fields' keys), every process a launcher
// returned to the job runner or a FakeLauncher made, every signal sent to one, every signal the start's sweep sent
// (with whether the record it read and the identity `ps` gave name that pid, its start time and `--job <id>`), and
// every `process.kill` of the test's own process. resources-signals.test.ts and resources-inspect.test.ts run the
// plan's tests in a child vitest with ASHA_PLAN_LEDGER set (tests/helpers/plan-ledger.setup.ts installs this) and
// read the lines back: nothing here decides a check, it only records.

import { appendFileSync } from 'node:fs';

import { expect } from 'vitest';

import { JobRunner, type JobRunnerProps } from '../../src/daemon/jobs/runner.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import type { LaunchedProcess, ProcessLauncher } from '../../src/daemon/process/launcher.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeLauncher, RecordingLogger } from './fakes.js';

/** One line of the ledger. */
export type LedgerLine =
  | {
      readonly k: 'log';
      readonly at: string;
      readonly level: string;
      readonly event: string;
      readonly keys: string[];
      /** A `job.state` line's state, whose level it decides (the build notes' Log events). */
      readonly to?: string;
    }
  | { readonly k: 'launched'; readonly at: string; readonly pid: number | null; readonly by: 'job-runner' | 'fake' }
  | { readonly k: 'kill'; readonly at: string; readonly pid: number | null; readonly signal: string }
  | {
      readonly k: 'sweep-signal';
      readonly at: string;
      readonly pid: number;
      readonly signal: string;
      /** Whether a record the sweep read names this pid, the identity's start time and `--job <its id>`. */
      readonly match: boolean;
    }
  | { readonly k: 'process.kill'; readonly at: string; readonly pid: number; readonly signal: string };

/** Which test made a line: its file and name. */
function at(): string {
  const state = expect.getState();
  return `${state.testPath ?? '?'} > ${state.currentTestName ?? '(outside a test)'}`;
}

/** A process whose every `kill` is recorded before it is passed on. */
function watched(process: LaunchedProcess, note: (line: LedgerLine) => void): LaunchedProcess {
  const kill = process.kill.bind(process);
  Object.defineProperty(process, 'kill', {
    configurable: true,
    value: (signal: NodeJS.Signals): void => {
      note({ k: 'kill', at: at(), pid: process.pid ?? null, signal });
      kill(signal);
    },
  });
  return process;
}

/** The props a runner is given, with its launcher, its sweep's identify, signal and store reading recorded. */
function recorded(props: JobRunnerProps, note: (line: LedgerLine) => void): JobRunnerProps {
  let read: readonly JobRecord[] = [];
  const identities = new Map<number, { readonly startedAt: string; readonly args: string } | undefined>();
  const launcher: ProcessLauncher = {
    launch: (command, args, options) => {
      const process = props.launcher.launch(command, args, options);
      note({ k: 'launched', at: at(), pid: process.pid ?? null, by: 'job-runner' });
      return watched(process, note);
    },
  };
  const store = new Proxy(props.store, {
    get(target, key) {
      if (key === 'all')
        return async () => {
          read = await target.all();
          return read;
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const matches = (pid: number): boolean => {
    const now = identities.get(pid);
    if (now === undefined) return false;
    // Whitespace runs between the arguments: "--job  9f3c" splits at the two spaces; "a-b" is one word.
    const words = now.args.split(/\s+/);
    return read.some(
      (r) =>
        (r.state === 'starting' || r.state === 'running') &&
        r.pid === pid &&
        r.pidStartedAt === now.startedAt &&
        words.some((w, i) => w === '--job' && words[i + 1] === r.id),
    );
  };
  return {
    ...props,
    launcher,
    store,
    identify: async (pid) => {
      const identity = await props.identify(pid);
      identities.set(pid, identity);
      return identity;
    },
    orphans: {
      ...props.orphans,
      signal: (pid, signal) => {
        note({ k: 'sweep-signal', at: at(), pid, signal, match: matches(pid) });
        props.orphans.signal(pid, signal);
      },
    },
  };
}

/** Installs the ledger, appending its lines to `file`. Called once per test file, before the file's imports run. */
export function installPlanLedger(file: string): void {
  const note = (line: LedgerLine): void => {
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  };

  const proto = RecordingLogger.prototype;
  (['info', 'warn', 'error'] as const).forEach((level) => {
    const original = Reflect.get(proto, level) as (
      this: RecordingLogger,
      event: string,
      fields?: Record<string, unknown>,
    ) => void;
    Object.defineProperty(proto, level, {
      configurable: true,
      value(this: RecordingLogger, event: string, fields: Record<string, unknown> = {}): void {
        const keys = Object.keys(fields)
          .filter((key) => fields[key] !== undefined)
          .sort(byCodeUnit);
        const to = event === 'job.state' && typeof fields['to'] === 'string' ? { to: fields['to'] } : {};
        note({ k: 'log', at: at(), level, event, keys, ...to });
        original.call(this, event, fields);
      },
    });
  });

  const launch: (this: FakeLauncher, ...args: Parameters<FakeLauncher['launch']>) => LaunchedProcess = Reflect.get(
    FakeLauncher.prototype,
    'launch',
  );
  FakeLauncher.prototype.launch = function (this: FakeLauncher, ...args: Parameters<FakeLauncher['launch']>) {
    const process = launch.apply(this, args);
    note({ k: 'launched', at: at(), pid: process.pid ?? null, by: 'fake' });
    return watched(process, note);
  };

  // The runner's props are its constructor's own field; each runner's are replaced once, on its first launch or
  // sweep, by the same props with their launcher, identify, signal and store reading recorded.
  const runner = JobRunner.prototype as unknown as {
    launch(this: { props: JobRunnerProps }, ...args: unknown[]): unknown;
    sweep(this: { props: JobRunnerProps }): Promise<void>;
  };
  const wrapped = new WeakSet<object>();
  const ensure = (self: { props: JobRunnerProps }): void => {
    if (wrapped.has(self)) return;
    wrapped.add(self);
    Reflect.set(self, 'props', recorded(self.props, note));
  };
  const privateLaunch: (this: { props: JobRunnerProps }, ...a: unknown[]) => unknown = Reflect.get(runner, 'launch');
  runner.launch = function (this: { props: JobRunnerProps }, ...args: unknown[]) {
    ensure(this);
    return privateLaunch.apply(this, args);
  };
  const sweep: (this: { props: JobRunnerProps }) => Promise<void> = Reflect.get(runner, 'sweep');
  runner.sweep = function (this: { props: JobRunnerProps }) {
    ensure(this);
    return sweep.apply(this);
  };

  const kill = process.kill.bind(process);
  process.kill = (pid: number, signal?: string | number): true => {
    note({ k: 'process.kill', at: at(), pid, signal: String(signal ?? 'SIGTERM') });
    return kill(pid, signal);
  };
}

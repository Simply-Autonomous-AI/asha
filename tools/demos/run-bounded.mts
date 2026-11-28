// A child process run to its end or its bound, its output kept (tools/demos/record.mts runs a demo's suite with it;
// the code review's round 4 on demo-scene-refresh, R4-DESIGN-004, and the 3d-modeler code review's R1-RELIABILITY-003):
// killed with SIGKILL at the bound, and — whenever the process has ended, at its bound or before — the wait for its
// output to end is itself bounded, since a process of its own (a worker, a grandchild) may hold the pipes open.

import { spawn } from 'node:child_process';

export interface Bounded {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** The run, at most: past it the process is killed and the result says so. */
  readonly boundMs: number;
  /** After the process ends, how long to wait for its output to end before the result is given. */
  readonly closeWaitMs: number;
}

export interface BoundedResult {
  /** The exit code; null when a signal ended it. */
  readonly code: number | null;
  /** Whether the bound killed it. */
  readonly timedOut: boolean;
  /** stdout and stderr, interleaved as they came. */
  readonly output: string;
}

/** Runs `file` with `args` to its end or `boundMs`; rejects only when it cannot start. */
export function runBounded(file: string, args: readonly string[], options: Bounded): Promise<BoundedResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    let exited = false;
    let closeWait: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeWait);
      resolveRun({ code, timedOut, output });
    };
    // At the bound, a process still running is killed; one that has ended is already in its close wait.
    const timer = setTimeout(() => {
      if (exited) return;
      timedOut = true;
      child.kill('SIGKILL');
    }, options.boundMs);
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // Ended, at its bound or before: a process of its own may hold the output a while longer — waited for, at most
    // closeWaitMs.
    child.on('exit', (code) => {
      exited = true;
      closeWait = setTimeout(() => {
        finish(code);
      }, options.closeWaitMs);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

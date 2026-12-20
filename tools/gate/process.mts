// The gate runner's real child process and file read (docs/plans/archive/gate-modes.md R12), split from run.mts so a test can
// import them: run.mts ends in a top-level `await runGate(...)` and cannot be imported.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { KillSignal, StepProcess, StepSpawn } from './gate.mjs';
import { PROGRESS_VARIABLE } from './reporter.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');

// R12: stdin ignored, stdout and stderr piped, a process group of its own, the environment unchanged but for R11's variable.
export function spawnStep(spec: StepSpawn, onOutput: (text: string) => void): StepProcess {
  const env = spec.progressPath === null ? process.env : { ...process.env, [PROGRESS_VARIABLE]: spec.progressPath };
  const child = spawn(spec.file, spec.args, { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
  child.stdout.setEncoding('utf8').on('data', onOutput);
  child.stderr.setEncoding('utf8').on('data', onOutput);
  const done = new Promise<number>((resolveDone) => {
    child.on('error', (error) => {
      onOutput(`gate: could not start ${spec.file}: ${error.message}\n`);
      resolveDone(127);
    });
    child.on('close', (code) => {
      resolveDone(code ?? 1);
    });
  });
  const kill = (signal: KillSignal): void => {
    // A child that never started has no pid and no group to signal: pid 0 would signal the runner's own group.
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch (error) {
      // The group is already gone, nothing left to signal: ESRCH, no such group; or EPERM, on macOS, a group left with
      // only exited processes not yet reaped, which a group signal skips (src/daemon/process/launcher.ts's signalGroup
      // cites xnu's killpg1). Every process of the group runs as this user, so EPERM means nothing else.
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    }
  };
  return { done, kill };
}

export function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

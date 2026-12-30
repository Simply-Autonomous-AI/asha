// The composition root of the gate runner (docs/plans/archive/gate-modes.md R12): the real processes, clock, timers, files,
// signals, `open` and git handed to runGate (gate.mts), for whichever step list its entry point names. Nothing is
// decided here. The entry points are run.mts — `npm run check`, `check:quiet` and `check:report` — and quick.mts —
// `npm run check:quick`, the film crew's lanes 1 and 2 (docs/plans/archive/film-crew-v2.md R3).
//
// Runs with Node's TypeScript support and the resolve hook (package.json `check`).

import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { readParked } from '../parked-apps.mjs';
import { runGate, type GateDeps, type GateSignal } from './gate.mjs';
import { readIfPresent, spawnStep } from './process.mjs';
import type { GateStep } from './steps.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');
// R6: the git calls and `open` are bounded.
const EXTERNAL_BOUND_MS = 10_000;
const SIGNALS: readonly GateSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const run = promisify(execFile);

/** Runs one step list through the gate runner, and sets the process's exit code from it. */
export async function main(steps: readonly GateStep[]): Promise<void> {
  process.exitCode = await runGate(deps(steps));
}

const deps = (steps: readonly GateStep[]): GateDeps => ({
  argv: process.argv.slice(2),
  platform: process.platform,
  nodeVersion: process.version,
  nvmrc: readIfPresent(resolve(ROOT, '.nvmrc')),
  pid: process.pid,
  root: ROOT,
  steps,
  parked: readParked(ROOT),
  env: process.env,
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => {
    clearInterval(handle as NodeJS.Timeout);
  },
  spawn: spawnStep,
  files: {
    mkdir: (path) => {
      mkdirSync(path, { recursive: true });
    },
    writeFile: (path, text) => {
      writeFileSync(path, text);
    },
    appendFile: (path, text) => {
      appendFileSync(path, text);
    },
    rename: renameSync,
    readFile: readIfPresent,
    readdir: (path) => readdirSync(path),
    rm: (path) => {
      rmSync(path, { recursive: true, force: true });
    },
  },
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  onSignal: (handler) => {
    const listeners = SIGNALS.map((signal) => {
      const listener = (): void => {
        handler(signal);
      };
      process.on(signal, listener);
      return () => process.off(signal, listener);
    });
    return () => {
      for (const off of listeners) off();
    };
  },
  open: async (path) => {
    await run('open', [path], { timeout: EXTERNAL_BOUND_MS });
  },
  git: async (args) => (await run('git', [...args], { cwd: ROOT, timeout: EXTERNAL_BOUND_MS })).stdout,
});

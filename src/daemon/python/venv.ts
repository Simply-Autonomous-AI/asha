// A host Python venv, from a hash-pinned lock (docs/plans/archive/nonneural-3d-modeler.md R7; docs/plans/archive/decider-tool.md R2): the one
// code the harness runs `python -m venv` and `pip install` with, used by the decider's install and by every `host`
// environment's venv. It runs in the CLI's process, never the daemon's; every part is written to a staging folder and
// promoted by one rename (the caller's), holding the model cache's lock only around the rename.

import { join } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { tail, type CommandRunner } from '../process/index.js';

/** The Homebrew interpreters a `host` environment's venv is made from, named by path (3d-modeler R7). */
const PYTHON_313_BIN = '/opt/homebrew/bin/python3.13';
const PYTHON_314_BIN = '/opt/homebrew/bin/python3.14';
export const HOST_PYTHONS = { '3.13': PYTHON_313_BIN, '3.14': PYTHON_314_BIN } as const;

/** Bound on `-m venv` (decider R2). */
export const VENV_TIMEOUT_MS = 60_000;
/** Bound on pip (decider R2): 958 MB at 5 Mbit/s is about 26 minutes. */
export const PIP_TIMEOUT_MS = 1_800_000;

/** The packages the lock pins: its lines `<name>==<version> …` (a lock parse shared with the pack environments'). */
export function lockedPackages(lock: string): string[] {
  return lock.split('\n').flatMap((l) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+?)\s*\\?$/.exec(l);
    if (m === null) return [];
    const name = present(m[1], 'the locked package name');
    const version = present(m[2], 'the locked package version');
    return [`${name}==${version}`];
  });
}

/** Runs one install command; a non-zero exit fails with its exit code and the tail of its output. */
async function runBounded(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const result = await runner.run(command, args, { timeoutMs, ...(signal === undefined ? {} : { signal }) });
  if (result.code !== 0) {
    const output = `${result.stdout}\n${result.stderr}`;
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.code)}:\n${tail(output)}`);
  }
}

/**
 * The venv at `staging`, and the lock's distributions installed into it by hash (decider R2's steps; R7's venv): the
 * interpreter named by path, `--require-hashes --no-deps`, each step bounded, and killed when `signal` aborts
 * (host-pack-auto-install R8). The caller stages and promotes.
 */
export async function createVenvWithLock(
  runner: CommandRunner,
  python: string,
  staging: string,
  lockFile: string,
  signal?: AbortSignal,
): Promise<void> {
  await runBounded(runner, python, ['-m', 'venv', staging], VENV_TIMEOUT_MS, signal);
  await runBounded(
    runner,
    join(staging, 'bin', 'pip'),
    ['install', '--isolated', '--disable-pip-version-check', '--require-hashes', '--no-deps', '-r', lockFile],
    PIP_TIMEOUT_MS,
    signal,
  );
}

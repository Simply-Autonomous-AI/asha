// Every test run's temporary files in one folder of its own, removed when the run ends. Tests make their homes, fixture
// roots and work folders with mkdtemp(join(tmpdir(), …)) and, by design, rarely remove them: 844,000 of them, 214 GB,
// had piled up in this Mac's temporary folder by 2026-10-15. Each vitest config's first global setup points TMPDIR —
// which os.tmpdir() reads on every call, in vitest's own process and in every worker it starts after — at a folder made
// for the run, and its teardown removes that folder. A run killed before its teardown leaves its folder; the next run's
// setup removes every run folder whose vitest process has ended.
//
// Runs start side by side, so two setups can find the same dead run's folder. Each claims it first, by renaming it to a run
// folder of its own pid: one rename wins and that run removes it, the other finds it gone and leaves it. To every other run
// a claimed folder is a live run's, and once its claimer has died it is a dead run's, which the next setup sweeps.

import { mkdtempSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { removeStagedTree } from '../../src/daemon/images/index.js';

/** A run folder's name: this prefix, the pid of the vitest process that made it, a dash, and mkdtemp's six characters. */
export const RUN_TEMP_PREFIX = 'asha-run-';
const RUN_TEMP_NAME = /^asha-run-(\d+)-([A-Za-z0-9]{6})$/;

export interface RunTempProps {
  /** The temporary folder the run folders are made in: os.tmpdir() before the run points TMPDIR anywhere. */
  readonly base: string;
  /** The vitest process's pid, named in its folder's name. */
  readonly pid: number;
  /** Whether a run's vitest process still runs. */
  readonly isAlive: (pid: number) => boolean;
  /** The environment whose TMPDIR the run's processes read: process.env. */
  readonly env: NodeJS.ProcessEnv;
}

/** Renames a dead run's folder to `claimed`, or false when another run renamed it first. Any other failure is thrown. */
function claim(folder: string, claimed: string): boolean {
  try {
    renameSync(folder, claimed);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Removes the run folders under `base` whose vitest process has ended, each claimed first ({@link claim}), makes this
 * run's, and points TMPDIR at it. Returns the teardown, which puts TMPDIR back and removes the folder with everything in it. Returns the folder too.
 * Each removal is the daemon's removeStagedTree, so the immutable staged build contexts a run's daemons leave go too
 * (debt D322).
 */
export async function runTempSetup(
  props: RunTempProps,
): Promise<{ readonly dir: string; readonly teardown: () => Promise<void> }> {
  for (const name of readdirSync(props.base)) {
    const match = RUN_TEMP_NAME.exec(name);
    if (match?.[1] === undefined || match[2] === undefined || props.isAlive(Number(match[1]))) continue;
    const claimed = join(props.base, `${RUN_TEMP_PREFIX}${String(props.pid)}-${match[2]}`);
    if (claim(join(props.base, name), claimed)) await removeStagedTree(claimed);
  }
  const dir = mkdtempSync(join(props.base, `${RUN_TEMP_PREFIX}${String(props.pid)}-`));
  const before = props.env['TMPDIR'];
  props.env['TMPDIR'] = dir;
  return {
    dir,
    teardown: async () => {
      if (before === undefined) Reflect.deleteProperty(props.env, 'TMPDIR');
      else props.env['TMPDIR'] = before;
      await removeStagedTree(dir);
    },
  };
}

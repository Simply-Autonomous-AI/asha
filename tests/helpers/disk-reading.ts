// The agent suite's disk reading (docs/plans/archive/film-crew.md R32, decision 63): what a channel's `space` answer says of
// colima's data disk, read from a file in the suite's home, so fx-k can fill the disk under R32's 10 % without filling
// it. Only tests/agents/disk-reading-daemon.ts composes it into a daemon (DaemonDependencies.diskReading); production
// composes none (src/daemon/compose.ts, productionDependencies), and nothing here is compiled into dist.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { DiskFigures, DiskReading } from '../../src/daemon/files/index.js';
import { byCodeUnit } from '../../src/shared/order.js';

/** The file in the suite's home the reading answers from: absent, the listing's own figures stand. */
export const DISK_READING_FILE = 'disk-reading.json';

/** An agent suite's home's folder name begins so (tests/agents/support.ts, agentSuite's mkdtemp). */
const SUITE_HOME = 'asha-agents-';

/**
 * Whether `home` is an agent suite's own: a folder `asha-agents-*` directly in `temp`, the temp folder, both given
 * resolved (realpath) by the caller, so a home elsewhere — a user's `~/asha-agents-x` — is refused
 * (tests/agents/disk-reading-daemon.ts).
 */
export const onSuiteHome = (home: string, temp: string): boolean =>
  dirname(home) === temp && basename(home).startsWith(SUITE_HOME) && basename(home).length > SUITE_HOME.length;

/** Why `value` is not the two figures the file must hold: undefined when it is. */
function figuresProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'is not a JSON object';
  const keys = Object.keys(value).sort(byCodeUnit);
  if (keys.join(',') !== 'free,volumeBytes') return `holds ${JSON.stringify(keys)}, not exactly free and volumeBytes`;
  const { free, volumeBytes } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(free) || !Number.isSafeInteger(volumeBytes))
    return `free ${JSON.stringify(free)} and volumeBytes ${JSON.stringify(volumeBytes)} must be safe integers`;
  if ((volumeBytes as number) <= 0) return `volumeBytes ${String(volumeBytes)} must be above 0`;
  if ((free as number) < 0 || (free as number) > (volumeBytes as number))
    return `free ${String(free)} must be from 0 to volumeBytes ${String(volumeBytes)}`;
  return undefined;
}

/**
 * The disk reading that answers from `path`, read again at every `usage`: no file, the listing's figures unchanged;
 * a file, exactly its `{free, volumeBytes}`. A file that is not that — not JSON, another key, a figure out of range —
 * rejects naming the path and the problem, so a mistyped reading never passes as the real disk (PRINCIPLES §9).
 */
export function fileDiskReading(path: string): DiskReading {
  return (request) => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return Promise.resolve({ free: request.free, volumeBytes: request.volumeBytes });
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      return Promise.reject(new Error(`${path} is not JSON: ${(error as Error).message}`));
    }
    const problem = figuresProblem(value);
    if (problem !== undefined) return Promise.reject(new Error(`${path} ${problem}`));
    const { free, volumeBytes } = value as DiskFigures;
    return Promise.resolve({ free, volumeBytes });
  };
}

/**
 * Sets the reading `home`'s daemon answers from its next `usage` on: the figures, written whole (temp, then rename,
 * so a read never sees half a file), or undefined to remove the file and give the listing's own figures back.
 * Figures that could not stand are refused here, before any daemon reads them.
 */
export function writeDiskReading(home: string, figures: DiskFigures | undefined): void {
  const path = join(home, DISK_READING_FILE);
  if (figures === undefined) {
    rmSync(path, { force: true });
    return;
  }
  const problem = figuresProblem(figures);
  if (problem !== undefined) throw new Error(`the disk reading ${JSON.stringify(figures)} ${problem}`);
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ free: figures.free, volumeBytes: figures.volumeBytes })}\n`);
  renameSync(temp, path);
}

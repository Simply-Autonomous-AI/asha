// Starting tests/agents/disk-reading-daemon.ts, the test-only daemon entry, on an agent suite's home (docs/plans/archive/film-crew.md
// R52's fx-k, decision 63; docs/plans/archive/model-training-team.md A31's preparation, D307): shared by the film crew's
// fixture suite and the model training twin's, apart from the crew's support so that the twin's ships with the public
// export, which leaves the crew out (docs/plans/archive/oss-release.md R2, R12). Every wait is bounded and fails naming what it
// waited for (PRINCIPLES §9, §11).

import { spawn } from 'node:child_process';
import { openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { TEST_DAEMON_ENV } from '../helpers/test-daemon-env.js';
import { REPO } from './support.js';
import { daemonLog } from './team-support.js';

/** How often the daemon's log is read for its start. */
const POLL_MS = 2_000;
/** The disk-reading daemon's start, to its `daemon.started`. */
export const DAEMON_START_MS = 60_000;

/** The suite's environment, as agentSuite builds it, for a process the suite starts itself. */
function suiteEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...TEST_DAEMON_ENV,
    ASHA_HOME: home,
    ASHA_MODELS_DIR: harnessPaths({ ASHA_MODELS_DIR: process.env['ASHA_MODELS_DIR'] }).modelsDir,
  };
}

/**
 * Starts tests/agents/disk-reading-daemon.ts on the suite's home (no daemon may answer for it), detached, its output
 * appended to `logs/disk-reading-daemon.log`, and waits for its `daemon.started` naming its pid. Returns the pid.
 */
export async function startDiskReadingDaemon(home: string): Promise<number> {
  const before = daemonLog(home).filter((r) => r['event'] === 'daemon.started').length;
  const out = openSync(join(home, 'logs', 'disk-reading-daemon.log'), 'a');
  const child = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      './tools/demos/register.mjs',
      'tests/agents/disk-reading-daemon.ts',
    ],
    { cwd: REPO, env: suiteEnv(home), detached: true, stdio: ['ignore', out, out] },
  );
  child.unref();
  const pid = present(child.pid, 'the disk-reading daemon’s pid');
  const deadline = Date.now() + DAEMON_START_MS;
  for (;;) {
    const started = daemonLog(home).filter((r) => r['event'] === 'daemon.started');
    if (started.length > before) {
      expect(started.at(-1)?.['pid'], 'the daemon that started is the disk-reading one').toBe(pid);
      return pid;
    }
    if (Date.now() > deadline || child.exitCode !== null)
      throw new Error(
        `the disk-reading daemon did not log daemon.started within ${String(DAEMON_START_MS)} ms (exit ${String(child.exitCode)}): ${readFileSync(join(home, 'logs', 'disk-reading-daemon.log'), 'utf8')}`,
      );
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

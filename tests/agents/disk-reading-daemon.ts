// TEST-ONLY DAEMON ENTRY — docs/plans/film-crew.md R52's fx-k, decision 63. Never compiled into dist (tsconfig.build.json
// takes no tests/), never shipped, never run by ./asha.
//
// The tree's own `asha --server`: the same command (runCli), the same context (cliContext) and every production
// adapter (productionDependencies), with one addition at the composition root (PRINCIPLES §10): `diskReading`, which
// makes a channel's `space` answer say of colima's disk what `<home>/disk-reading.json` says, and the listing's own
// figures while that file is absent (tests/helpers/disk-reading.ts). Every space, image, model and agent is the real
// one; only the two disk figures the crew reads before each unit (R32) are the suite's. Each read through it is logged
// `files.disk_reading` with the listing's figures and the ones reported, so a run that used it says so.
//
// It refuses any home but an agent suite's own (a folder `asha-agents-*` directly in the temp folder, both resolved,
// tests/agents/support.ts; onSuiteHome), so it can never be pointed at a user's home. It runs the tree's source, but the
// build fingerprint its context reports is dist's (cliContext): the gate builds first, and a hand run on a stale dist
// reports code it is not running. Started by tests/agents/film-crew-fixture-support.ts, from the repo root:
//   ASHA_HOME=<suite home> node --experimental-transform-types --disable-warning=ExperimentalWarning \
//     --import ./tools/demos/register.mjs tests/agents/disk-reading-daemon.ts

import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../src/cli/commands.js';
import { cliContext } from '../../src/cli/process-context.js';
import { productionDependencies, type DaemonDependencies } from '../../src/daemon/compose.js';
import type { Logger } from '../../src/daemon/log.js';
import { harnessPaths, type HarnessPaths } from '../../src/shared/paths.js';
import { DISK_READING_FILE, fileDiskReading, onSuiteHome } from '../helpers/disk-reading.js';

/** Production's adapters and the suite's disk reading. */
function suiteDependencies(paths: HarnessPaths, logger: Logger): DaemonDependencies {
  return {
    ...productionDependencies(paths, logger),
    diskReading: fileDiskReading(join(paths.home, DISK_READING_FILE)),
  };
}

// This file runs from source as tests/agents/disk-reading-daemon.ts: the repo root is two levels up. `self` is the
// tree's own built CLI, which an auto-start would re-run; this process starts none.
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const self = join(root, 'dist', 'src', 'cli', 'main.js');

const { home } = harnessPaths(process.env);
// A home that does not exist throws here, naming it: the suite makes its home before it starts this daemon.
if (process.env['ASHA_HOME'] === undefined || !onSuiteHome(realpathSync(home), realpathSync(tmpdir()))) {
  process.stderr.write(
    `✗ the disk-reading daemon runs only on an agent suite's home (asha-agents-* in ${tmpdir()}), and ASHA_HOME is ${JSON.stringify(process.env['ASHA_HOME'] ?? null)}\n`,
  );
  process.exitCode = 1;
} else {
  process.exitCode = await runCli(['--server'], {
    ...cliContext(process, { self, root }, { spawn, execFile, isatty }),
    dependencies: suiteDependencies,
  });
}

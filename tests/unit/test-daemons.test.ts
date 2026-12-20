// The daemons a test run starts end with it (docs/plans/archive/idle-shutdown.md R6, A6): TEST_DAEMON_ENV holds R6's values,
// which the CLI accepts, and every agent-suite and eval file that gives ./asha a home of its own spreads it into that
// command's environment — so a new suite or eval cannot forget it. The files the public export leaves out, the film
// crew's suite support, are tests/unit/test-daemons-tree.test.ts's (docs/plans/archive/oss-release.md R12; the owner's answer to
// oss-0-2-8-film-crew).

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { lifetimeFrom } from '../../src/cli/commands.js';
import { processRunning } from '../../src/daemon/lifetime.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { TEST_DAEMON_ENV } from '../helpers/test-daemon-env.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** Every .ts file under `dir`, but the agent suite's results. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'results' ? [] : sources(path);
    return e.name.endsWith('.ts') ? [path] : [];
  });
}

describe("a test run's daemons (idle-shutdown R6)", () => {
  it('TEST_DAEMON_ENV: this process and a model kept a day, no idle bound (removed 2026-12-05) — and asha --server accepts it', () => {
    expect(TEST_DAEMON_ENV).toEqual({
      ASHA_EXIT_WITH_PID: String(process.pid),
      ASHA_MODEL_IDLE_MS: '86400000',
    });
    expect(lifetimeFrom(TEST_DAEMON_ENV, processRunning)).toEqual({
      modelIdleMs: 86_400_000,
      exitWithPid: process.pid,
    });
  });

  it('every agent-suite and eval file that sets ASHA_HOME for a command spreads TEST_DAEMON_ENV into it', () => {
    const setsHome: string[] = [];
    const missing: string[] = [];
    for (const file of [...sources(join(ROOT, 'tests', 'agents')), ...sources(join(ROOT, 'tests', 'eval'))].filter(
      (f) => shipsPublicly(relative(ROOT, f).split(sep).join('/')),
    )) {
      // A command's environment names ASHA_HOME as a key; harnessPaths({ ASHA_HOME: … }) only computes a home's paths.
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /\bASHA_HOME:/.test(line) && !line.includes('harnessPaths('));
      if (lines.length === 0) continue;
      setsHome.push(relative(ROOT, file));
      if (!readFileSync(file, 'utf8').includes('...TEST_DAEMON_ENV')) missing.push(relative(ROOT, file));
    }
    expect(setsHome.toSorted(byCodeUnit)).toEqual([
      'tests/agents/disk-reading-daemon-start.ts',
      'tests/agents/patterns/recorder.ts',
      'tests/agents/persistence-support.ts',
      'tests/agents/support.ts',
      'tests/eval/agent-files.eval.test.ts',
      'tests/eval/hello-world.eval.test.ts',
      'tests/eval/image-prune.eval.test.ts',
      'tests/eval/isolation.eval.test.ts',
      'tests/eval/lifecycle.eval.test.ts',
      'tests/eval/portal.eval.test.ts',
    ]);
    expect(missing).toEqual([]);
  });
});

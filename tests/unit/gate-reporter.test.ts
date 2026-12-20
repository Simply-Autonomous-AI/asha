// The gate's vitest reporter on a real vitest run (docs/plans/archive/gate-modes.md R11, A7): two fixture files, one passing
// test and one failing, and the progress file the reporter leaves.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../..', import.meta.url).pathname;
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'gate-vitest');
const REPORTER = join(ROOT, 'tools', 'gate', 'reporter.mts');
const BOUND_MS = 60_000;

// An explicit environment for the child vitest: only what it needs to run (PATH, HOME, TMPDIR, LANG), NO_COLOR=1 so
// the failure message is plain text, and the caller's variables. Nothing else the parent has set (FORCE_COLOR,
// NO_COLOR, CI, TERM, VITEST_*, ASHA_*) can reach the output the test asserts on.
const CHILD_ENV_NAMES = ['PATH', 'HOME', 'TMPDIR', 'LANG'];

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1' };
  for (const name of CHILD_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

function runFixture(env: Record<string, string>): ReturnType<typeof spawnSync> {
  return spawnSync(
    join(ROOT, 'node_modules', '.bin', 'vitest'),
    ['run', '--root', FIXTURE, '--config', join(FIXTURE, 'vitest.config.ts'), `--reporter=${REPORTER}`],
    { encoding: 'utf8', timeout: BOUND_MS, env: cleanEnv(env) },
  );
}

describe('the gate reporter on a real vitest run (gate-modes R11, A7)', () => {
  it('leaves the files, counts and the failure of the two fixture files', () => {
    const progress = join(mkdtempSync(join(tmpdir(), 'asha-gate-reporter-')), 'test.progress.json');
    const result = runFixture({ ASHA_GATE_PROGRESS: progress });
    expect(result.status).toBe(1);
    expect(JSON.parse(readFileSync(progress, 'utf8'))).toEqual({
      files: ['failing.test.ts', 'passing.test.ts'],
      filesDone: 2,
      running: [],
      passed: 1,
      failed: 1,
      skipped: 0,
      failures: [
        {
          file: 'failing.test.ts',
          name: 'a suite > fails',
          message: 'expected 1 to be 2 // Object.is equality\n- Expected\n+ Received\n\n- 2\n+ 1',
        },
      ],
      errors: [],
    });
  });

  it('refuses to start, naming the variable, when ASHA_GATE_PROGRESS is unset', () => {
    const result = runFixture({});
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    // The stack lines around the message carry absolute paths and vitest's internal line numbers, so the exact line is
    // asserted, on stderr, where vitest prints a reporter's construction error.
    expect(String(result.stderr).split('\n')).toContain(
      "Error: ASHA_GATE_PROGRESS is not set: tools/gate/reporter.mts is the gate runner's reporter",
    );
  });
});

// A child process run to its end or its bound (tools/demos/run-bounded.mts; the 3d-modeler code review's
// R1-RELIABILITY-003): the exit code and the output of a process that ends; a process killed at its bound; one that
// ends before its bound while a grandchild holds its output open, given back once the close wait has passed, not
// held to the grandchild's end and not called timed out; and a file that cannot start, a rejection. Real `sh`
// processes, each ended by the test.

import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { runBounded } from '../../tools/demos/run-bounded.mjs';

const OPTIONS = { cwd: tmpdir(), env: { PATH: '/usr/bin:/bin' } };

describe('runBounded: a child process to its end or its bound, and the wait for its output bounded', () => {
  it('gives back the exit code and the output of a process that ends', async () => {
    const run = await runBounded('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], {
      ...OPTIONS,
      boundMs: 60_000,
      closeWaitMs: 60_000,
    });
    expect(run.code).toBe(3);
    expect(run.timedOut).toBe(false);
    expect(run.output.split('\n').sort(byCodeUnit)).toEqual(['', 'err', 'out']);
  });

  it('kills a process at its bound and says so', async () => {
    const run = await runBounded('/bin/sh', ['-c', 'echo started; exec sleep 60'], {
      ...OPTIONS,
      boundMs: 300,
      closeWaitMs: 60_000,
    });
    expect(run).toEqual({ code: null, timedOut: true, output: 'started\n' });
  });

  it('gives back a process that ended while a grandchild holds its output, after the close wait, not timed out', async () => {
    const run = await runBounded('/bin/sh', ['-c', 'sleep 60 & echo $!; exit 0'], {
      ...OPTIONS,
      boundMs: 60_000,
      closeWaitMs: 200,
    });
    const grandchild = Number(run.output.trim());
    process.kill(grandchild, 'SIGKILL');
    expect([run.code, run.timedOut]).toEqual([0, false]);
    expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
    // Given back within the test's own timeout: neither the grandchild's 60 s nor the bound's, the close wait's 200 ms.
  });

  it('never calls a process that ended before its bound timed out, though the bound passes in its close wait', async () => {
    const run = await runBounded('/bin/sh', ['-c', 'sleep 60 & echo $!; exit 0'], {
      ...OPTIONS,
      boundMs: 300,
      closeWaitMs: 1_000,
    });
    process.kill(Number(run.output.trim()), 'SIGKILL');
    expect([run.code, run.timedOut]).toEqual([0, false]);
  });

  it('rejects when the file cannot start', async () => {
    await expect(
      runBounded('/nonexistent/asha-no-such-file', [], { ...OPTIONS, boundMs: 60_000, closeWaitMs: 60_000 }),
    ).rejects.toThrow('spawn /nonexistent/asha-no-such-file ENOENT');
  });
});

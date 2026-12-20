// The integration suites' process adapters (tests/helpers/daemon-fakes.ts REAL_PROCESSES): real commands, but a fixed
// machine, so no launch in them is refused for what else runs on the Mac (the studio, 2026-12-11).

import { describe, expect, it } from 'vitest';

import { IDLE_MACHINE_READS, REAL_PROCESSES } from '../helpers/daemon-fakes.js';

describe("REAL_PROCESSES' command runner", () => {
  it.each(Object.keys(IDLE_MACHINE_READS))('answers %s from the idle machine, never from this one', async (line) => {
    const [command = '', ...args] = line.split(' ');
    expect(await REAL_PROCESSES.commandRunner.run(command, args, { timeoutMs: 5_000 })).toEqual({
      ...IDLE_MACHINE_READS[line],
      stderr: '',
    });
  });

  it('runs any other command for real', async () => {
    const run = await REAL_PROCESSES.commandRunner.run(process.execPath, ['-p', '6 * 7'], { timeoutMs: 20_000 });
    expect([run.code, run.stdout]).toEqual([0, '42\n']);
  });
});

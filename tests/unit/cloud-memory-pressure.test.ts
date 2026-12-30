// The memory pressure reader and its state (plan server, Fleet Readings, R17 and R18, A17; FM-E05-S01-T01). The runner is
// scripted: `sysctl` is never run.

import { describe, expect, it } from 'vitest';

import {
  MemoryPressure,
  PRESSURE_TIMEOUT_MS,
  SYSCTL,
  SYSCTL_ARGS,
  type PressureState,
} from '../../src/daemon/cloud/memory-pressure.js';
import { CommandTimedOut, type CommandResult, type CommandRunner } from '../../src/daemon/process/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

const WINDOW_MS = 15_000;
const HOUR_MS = 3_600_000;

type Step = CommandResult | Error;

const out = (stdout: string, code = 0): CommandResult => ({ code, stdout, stderr: '' });

function world(options: { readonly mac?: boolean } = {}) {
  const calls: [string, readonly string[], number][] = [];
  const script: Step[] = [];
  let at = 1_000;
  const logger = new RecordingLogger();
  const runner: CommandRunner = {
    run: (command, args, runOptions) => {
      calls.push([command, args, runOptions.timeoutMs]);
      const step = script.shift();
      if (step === undefined) return Promise.reject(new Error('no scripted reading'));
      return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
    },
    stream: () => Promise.reject(new Error('a reading never streams')),
  };
  const pressure = new MemoryPressure({
    runner,
    mac: options.mac ?? true,
    clock: { elapsed: () => at },
    logger,
  });
  return {
    calls,
    logger,
    /** The state after each of `steps`, one window apart. */
    windows: async (...steps: Step[]): Promise<PressureState[]> => {
      const states: PressureState[] = [];
      for (const step of steps) {
        script.push(step);
        states.push(await pressure.read());
        at += WINDOW_MS;
      }
      return states;
    },
    advance: (ms: number): void => {
      at += ms;
    },
    logged: () => logger.entries.map((each) => [each.level, each.event, each.fields]),
  };
}

const normal: PressureState = { state: 'normal', level: 'normal' };
const unknown: PressureState = { state: 'unknown' };
const warning: PressureState = { state: 'pressured', level: 'warning' };
const critical: PressureState = { state: 'pressured', level: 'critical' };
/** Still pressured: the first normal reading of the recovery hold. */
const holding: PressureState = { state: 'pressured', level: 'normal' };

describe('the kernel level (R17)', () => {
  it('runs the one command, by its whole path, bounded at 5,000 ms, and reads 1, 2 and 4 with the line end', async () => {
    const { calls, windows, logged } = world();
    expect(await windows(out('1\n'), out('2\n'), out('4\n'), out('1'))).toEqual([normal, warning, critical, holding]);
    expect(calls).toEqual(
      Array.from({ length: 4 }, () => ['/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], 5_000]),
    );
    expect([SYSCTL, SYSCTL_ARGS, PRESSURE_TIMEOUT_MS]).toEqual([
      '/usr/sbin/sysctl',
      ['-n', 'kern.memorystatus_vm_pressure_level'],
      5_000,
    ]);
    expect(logged()).toEqual([]);
  });

  it.each([
    ['3', '3\n'],
    ['0', '0\n'],
    ['empty', ''],
    ['two lines', '2\n2\n'],
    ['a second digit', '12\n'],
    ['a word', 'normal\n'],
    ['a padded digit', ' 1\n'],
  ])('reads %s as unavailable, from normal, and logs the reason alone', async (_name, text) => {
    const { windows, logged } = world();
    expect(await windows(out('1\n'), out(text))).toEqual([normal, unknown]);
    expect(logged()).toEqual([['warn', 'cloud.pressure_unread', { reason: 'output' }]]);
  });

  it('reads a non-zero exit as unavailable and logs neither its output nor its stderr', async () => {
    const { windows, logged } = world();
    const step: CommandResult = { code: 1, stdout: '2\n', stderr: 'sysctl: unknown oid secret-process' };
    expect(await windows(step)).toEqual([unknown]);
    expect(logged()).toEqual([['warn', 'cloud.pressure_unread', { reason: 'exit' }]]);
  });

  it('reads the bound as unavailable, logged as a timeout, and any other failure to run as failed', async () => {
    const { windows, logged } = world();
    const bound = new CommandTimedOut(SYSCTL, SYSCTL_ARGS, PRESSURE_TIMEOUT_MS);
    expect(await windows(bound, new Error('spawn /usr/sbin/sysctl ENOENT'))).toEqual([unknown, unknown]);
    expect(logged()).toEqual([
      ['warn', 'cloud.pressure_unread', { reason: 'timeout' }],
      ['warn', 'cloud.pressure_unread', { reason: 'failed' }],
    ]);
  });

  it('logs each reason at most once an hour', async () => {
    const { windows, advance, logged } = world();
    await windows(out('9'), out('9'), out('9'), out('1'), out('', 1));
    expect(logged()).toEqual([
      ['warn', 'cloud.pressure_unread', { reason: 'output' }],
      ['warn', 'cloud.pressure_unread', { reason: 'exit' }],
    ]);
    // The first `output` line was logged at 1,000 ms. A read one ms short of an hour after it is withheld.
    advance(HOUR_MS - 5 * WINDOW_MS - 1);
    await windows(out('9'));
    expect(logged()).toHaveLength(2);
    // `windows` leaves the clock a window on; step back so the next read is exactly an hour after the first line: logged.
    advance(1 - WINDOW_MS);
    await windows(out('9'));
    expect(logged()).toEqual([
      ['warn', 'cloud.pressure_unread', { reason: 'output' }],
      ['warn', 'cloud.pressure_unread', { reason: 'exit' }],
      ['warn', 'cloud.pressure_unread', { reason: 'output' }],
    ]);
  });

  it('runs nothing on any other platform and reads unavailable', async () => {
    const { calls, windows, logger } = world({ mac: false });
    expect(await windows(out('1\n'), out('4\n'))).toEqual([unknown, unknown]);
    expect(calls).toEqual([]);
    expect(logger.entries).toEqual([]);
  });
});

describe('the state (R18)', () => {
  it('is pressured at once at the first warning or critical reading, from normal and from unknown', async () => {
    const a = world();
    expect(await a.windows(out('1'), out('2'))).toEqual([normal, warning]);
    const b = world();
    expect(await b.windows(out('1'), out('4'))).toEqual([normal, critical]);
    const c = world();
    expect(await c.windows(out('7'), out('2'))).toEqual([unknown, warning]);
  });

  it('is normal again at the second normal reading in a row, and not at the first', async () => {
    const { windows } = world();
    expect(await windows(out('2'), out('1'), out('1'), out('1'))).toEqual([warning, holding, normal, normal]);
  });

  /** The states at the closes 15 s apart from 15 s on, for a kernel whose level was 2 until `returnedAt` ms, then 1. */
  async function closesWithReturnAt(returnedAt: number, closes: number): Promise<PressureState[]> {
    const { windows } = world();
    const readings = Array.from({ length: closes }, (_each, at) => out((at + 1) * WINDOW_MS < returnedAt ? '2' : '1'));
    return windows(...readings);
  }

  it('recovers 15 s after the level returned when it returned just before a close (the first normal reading is that close)', async () => {
    // Returned at 29,999 ms, a close at 30,000 reads it first and the close at 45,000, 15,001 ms after the return, second.
    expect(await closesWithReturnAt(29_999, 4)).toEqual([warning, holding, normal, normal]);
  });

  it('recovers 30 s after the level returned when it returned just after a close (the next close is the first)', async () => {
    // Returned at 30,001 ms: the close at 30,000 still reads 2, 45,000 is the first normal reading and 60,000, 29,999 ms
    // after the return, the second.
    expect(await closesWithReturnAt(30_001, 5)).toEqual([warning, warning, holding, normal, normal]);
  });

  it('starts the hold again when a warning or critical reading comes between the two normal ones', async () => {
    const { windows } = world();
    expect(await windows(out('4'), out('1'), out('2'), out('1'), out('1'))).toEqual([
      critical,
      holding,
      warning,
      holding,
      normal,
    ]);
  });

  it('is unknown at an unavailable reading, from either state, never normal or pressured', async () => {
    const fromNormal = world();
    expect(await fromNormal.windows(out('1'), out('3'))).toEqual([normal, unknown]);
    const fromPressured = world();
    expect(await fromPressured.windows(out('2'), out('', 1))).toEqual([warning, unknown]);
    const fromHold = world();
    expect(await fromHold.windows(out('2'), out('1'), out('0'))).toEqual([warning, holding, unknown]);
  });

  it('forgets the recovery in progress at an unavailable reading: the reading after it starts afresh', async () => {
    const { windows } = world();
    expect(await windows(out('2'), out('1'), out('x'), out('1'), out('4'), out('x'), out('2'))).toEqual([
      warning,
      holding,
      unknown,
      normal,
      critical,
      unknown,
      warning,
    ]);
  });

  it('holds nothing across an unavailable reading: a normal one after it is normal, never the first of a hold', async () => {
    const { windows } = world();
    expect(await windows(out('2'), out('x'), out('1'), out('2'), out('1'), out('x'), out('1'))).toEqual([
      warning,
      unknown,
      normal,
      warning,
      holding,
      unknown,
      normal,
    ]);
  });

  it('does not take the share of memory used into account: a host 85% used at level 1 is normal', async () => {
    // The reader is given no memory figure at all; only the kernel's level reaches it.
    const { windows, calls } = world();
    expect(await windows(out('1\n'), out('1\n'))).toEqual([normal, normal]);
    expect(calls.map((call) => call[1])).toEqual([SYSCTL_ARGS, SYSCTL_ARGS]);
  });
});

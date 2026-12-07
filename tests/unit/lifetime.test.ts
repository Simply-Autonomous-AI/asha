// The daemon's lifetime watch (docs/plans/archive/idle-shutdown.md R1, R3, R4, R6; A1, A3, A6) on a manual schedule and a
// clock the test moves: the model check, no idle stop (R3 and R4 as amended 2026-12-05) and the watched process.

import { describe, expect, it } from 'vitest';

import {
  DaemonLifetime,
  LIFETIME_CHECK_MS,
  PARENT_WATCH_MS,
  processRunning,
  type LifetimeOptions,
  type LifetimeStop,
} from '../../src/daemon/lifetime.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';

const MODEL_IDLE_MS = 900_000;

/** A watch over `options`, its clock at 1,000,000, nothing busy, every unload resolving at once. */
function watch(options: Partial<LifetimeOptions> = {}) {
  const schedule = new ManualSchedule();
  const clock = { now: 1_000_000 };
  const state = { busy: false, running: true };
  const unloads: number[] = [];
  const stops: LifetimeStop[] = [];
  const logger = new RecordingLogger();
  let unload: (idleMs: number) => Promise<string[]> = (idleMs) => {
    unloads.push(idleMs);
    return Promise.resolve([]);
  };
  const lifetime = new DaemonLifetime({
    options: { modelIdleMs: MODEL_IDLE_MS, ...options },
    schedule: schedule.schedule,
    now: () => clock.now,
    busy: () => state.busy,
    unloadIdle: (idleMs) => unload(idleMs),
    running: () => state.running,
    requestStop: (stop) => stops.push(stop),
    logger,
  });
  return {
    lifetime,
    schedule,
    clock,
    state,
    unloads,
    stops,
    logger,
    setUnload(f: (idleMs: number) => Promise<string[]>) {
      unload = f;
    },
    /** Moves the clock by `ms`, then runs every check due. */
    tick(ms: number) {
      clock.now += ms;
      schedule.fire();
    },
  };
}

describe('the model check (idle-shutdown R1)', () => {
  it('runs every LIFETIME_CHECK_MS with the model idle bound, from start() on', async () => {
    const w = watch();
    expect(w.schedule.pending()).toEqual([]);
    w.lifetime.start();
    expect(w.schedule.pending()).toEqual([LIFETIME_CHECK_MS]);
    w.tick(LIFETIME_CHECK_MS);
    // The first unload settles before the next check: one still running is never started again.
    await new Promise((resolve) => setImmediate(resolve));
    w.tick(LIFETIME_CHECK_MS);
    expect(w.unloads).toEqual([MODEL_IDLE_MS, MODEL_IDLE_MS]);
    expect(w.schedule.pending()).toEqual([LIFETIME_CHECK_MS]);
  });

  it('checks a bound shorter than LIFETIME_CHECK_MS as often as it is long', () => {
    const w = watch({ modelIdleMs: 5_000 });
    w.lifetime.start();
    expect(w.schedule.pending()).toEqual([5_000]);
  });

  it('starts no second unload while one is still running, and logs one that fails', async () => {
    const w = watch();
    let finish!: (error: Error) => void;
    w.setUnload((idleMs) => {
      w.unloads.push(idleMs);
      return new Promise<string[]>((_resolve, reject) => {
        finish = reject;
      });
    });
    w.lifetime.start();
    w.tick(LIFETIME_CHECK_MS);
    w.tick(LIFETIME_CHECK_MS);
    expect(w.unloads).toEqual([MODEL_IDLE_MS]);
    const failure = new Error('kill EPERM');
    finish(failure);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.logger.entries).toEqual([
      { level: 'error', event: 'model_server.unload_failed', fields: { idleMs: MODEL_IDLE_MS, error: failure } },
    ]);
    w.tick(LIFETIME_CHECK_MS);
    expect(w.unloads).toEqual([MODEL_IDLE_MS, MODEL_IDLE_MS]);
  });
});

describe('no idle stop (idle-shutdown R3, R4 as amended 2026-12-05: "The server should never stop itself because it is idle")', () => {
  it('a year with nothing to do, checked every LIFETIME_CHECK_MS, never stops the daemon: only the model check stays armed', () => {
    const w = watch();
    w.lifetime.start();
    const checks = (365 * 86_400_000) / LIFETIME_CHECK_MS;
    for (let i = 0; i < checks; i += 1) w.tick(LIFETIME_CHECK_MS);
    expect([w.stops, w.schedule.pending(), w.clock.now]).toEqual([[], [LIFETIME_CHECK_MS], 1_000_000 + 31_536_000_000]);
    // Nothing was ever busy or open: the last activity is still the start.
    expect(w.lifetime.lastActivity()).toBe(1_000_000);
  });

  it('a single jump of thirty days past one check stops nothing either', () => {
    const w = watch({ modelIdleMs: 5_000 });
    w.lifetime.start();
    w.tick(30 * 86_400_000);
    expect([w.stops, w.schedule.pending()]).toEqual([[], [5_000]]);
  });

  it('the model check notes open requests and busy agents as activity, which an ended request also sets', () => {
    const w = watch();
    w.lifetime.start();
    w.tick(LIFETIME_CHECK_MS);
    expect(w.lifetime.lastActivity()).toBe(1_000_000);
    const end = w.lifetime.begin();
    w.tick(LIFETIME_CHECK_MS);
    expect(w.lifetime.lastActivity()).toBe(1_120_000);
    w.clock.now += 7;
    end();
    end(); // a second end changes nothing
    expect(w.lifetime.lastActivity()).toBe(1_120_007);
    w.tick(LIFETIME_CHECK_MS);
    expect(w.lifetime.lastActivity()).toBe(1_120_007);
    w.state.busy = true;
    w.tick(LIFETIME_CHECK_MS);
    expect(w.lifetime.lastActivity()).toBe(1_240_007);
    w.state.busy = false;
    w.tick(LIFETIME_CHECK_MS);
    expect([w.lifetime.lastActivity(), w.stops]).toEqual([1_240_007, []]);
  });

  it('end() clears every check, whoever began the stop; start() twice throws', () => {
    const w = watch({ exitWithPid: 4242 });
    w.lifetime.start();
    expect(w.schedule.pending()).toEqual([LIFETIME_CHECK_MS, PARENT_WATCH_MS]);
    w.lifetime.end();
    expect(w.schedule.pending()).toEqual([]);
    w.state.running = false;
    w.tick(10 * LIFETIME_CHECK_MS);
    expect([w.stops, w.unloads]).toEqual([[], []]);
    expect(() => {
      w.lifetime.start();
    }).toThrow('the daemon lifetime was started twice');
  });
});

describe('the watched process (idle-shutdown R6)', () => {
  it('stops with source parent_exited at the first check after the process has ended, and checks no more', () => {
    const w = watch({ exitWithPid: 4242 });
    w.lifetime.start();
    expect(w.schedule.pending()).toEqual([LIFETIME_CHECK_MS, PARENT_WATCH_MS]);
    w.tick(PARENT_WATCH_MS);
    expect(w.stops).toEqual([]);
    w.state.running = false;
    w.tick(PARENT_WATCH_MS);
    expect(w.stops).toEqual([{ source: 'parent_exited', pid: 4242 }]);
    expect(w.schedule.pending()).toEqual([]);
  });

  it('processRunning: true for a live process of this user, false for no process (ESRCH)', async () => {
    expect(processRunning(process.pid)).toBe(true);
    const { spawn } = await import('node:child_process');
    const child = spawn('true');
    const pid = child.pid ?? 0;
    await new Promise((resolve) => child.once('exit', resolve));
    expect(processRunning(pid)).toBe(false);
  });

  it("processRunning: false for a pid that is another user's (EPERM) — launchd's, pid 1", () => {
    expect(processRunning(1)).toBe(false);
  });
});

// A9 (docs/plans/archive/resource-scheduler.md R9): a launch asks the one scheduler, after the memory rule and before anything
// starts, for what it would newly hold, holding nothing; each server is then admitted by itself as it starts. The
// supervisor's `resources` is the daemon's real Scheduler and its model server a real LlamaCppServer admitted by that
// same scheduler (tests/helpers/admitted-supervisor.ts), over a scripted 168 GiB machine with 100 GiB free.

import { afterEach, describe, expect, it } from 'vitest';

import { InsufficientResources, classify } from '../../src/daemon/agents/index.js';
import { ModelServerRefused } from '../../src/daemon/model-server/index.js';
import { admittedSupervisor, foreignReading, type AdmittedSupervisor } from '../helpers/admitted-supervisor.js';
import { machineScheduler, type RealScheduler } from '../helpers/scheduler.js';

const made: AdmittedSupervisor[] = [];
afterEach(async () => {
  for (const t of made.splice(0)) await t.close();
});

async function setup(real: RealScheduler): Promise<AdmittedSupervisor> {
  const t = await admittedSupervisor(real);
  made.push(t);
  return t;
}

/** Each holder the scheduler counts, from a reading taken now. */
async function holders(real: RealScheduler): Promise<unknown> {
  return (await real.scheduler.free()).terms.holders;
}

describe("a launch's question to the scheduler, through the real Scheduler and model server (R9; A9)", () => {
  it("a team launch that fits the machine but not the free memory is refused with R7's detail before the runtime is called, and nothing is held", async () => {
    // A foreign process of 95 GiB in every reading: 100 less 95 leaves 5 GiB free, and the 60 GiB model does not fit.
    const real = machineScheduler({ read: () => Promise.resolve(foreignReading(95)) });
    const t = await setup(real);
    const error = await t.supervisor.launchTeam('crew', t.main, t.teamSink).catch((e: unknown) => e);
    const detail =
      "insufficient resources: team crew needs 60 GiB and 5.0 GiB is free (168 GiB less the system's 4, colima's 64, other-server 95.0 GiB; 168.0 GiB measured available)";
    expect([error, classify(error)]).toEqual([new InsufficientResources(detail), 'insufficient_resources']);
    expect([t.runtime.calls, t.launcher.launched, t.admissions]).toEqual([[], [], []]);
    expect(await holders(real)).toEqual([]);
    expect(real.logger.entries.filter((e) => e.event.startsWith('resources.'))).toEqual([
      {
        level: 'warn',
        event: 'resources.refused',
        fields: { what: 'team crew', needGiB: 60, freeGiB: 5, detail },
      },
    ]);
  });

  it('a launch of one 60 GiB model with 100 GiB free leaves exactly one holder, the model at 60 GiB, idle once launched', async () => {
    const real = machineScheduler();
    const t = await setup(real);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([t.launcher.launched.length, t.admissions]).toEqual([1, ['tiny-model']]);
    expect(await holders(real)).toEqual([{ kind: 'model', name: 'tiny-model', GiB: 60, state: 'idle' }]);
  });

  it("a launch whose model start is refused after its question passed fails insufficient_resources with R7's detail", async () => {
    // The launch's question reads 100 GiB free; by the model's own admission a 95 GiB process has come.
    const real = machineScheduler({ read: (index) => (index === 0 ? undefined : Promise.resolve(foreignReading(95))) });
    const t = await setup(real);
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    const detail =
      "insufficient resources: tiny-model needs 60 GiB and 5.0 GiB is free (168 GiB less the system's 4, colima's 64, other-server 95.0 GiB; 168.0 GiB measured available)";
    expect([classify(error), (error as Error).message]).toEqual(['insufficient_resources', detail]);
    expect(error).toEqual(new ModelServerRefused('tiny-model', detail));
    expect([t.launcher.launched, t.admissions, await holders(real)]).toEqual([[], ['tiny-model'], []]);
  });
});

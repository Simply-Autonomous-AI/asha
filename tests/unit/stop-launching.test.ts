// The daemon's stop and a launch still being prepared (chat plan, leftover 17). A launch that is staging its image has no
// record yet, and `stopAll` stopped records only: it returned while `materialize` went on writing under the home, and a
// home removed after it was removed from under that copy (ENOTEMPTY, 5 of 8 forced runs). The stop now tells such a launch
// to give up, and waits for it. A real supervisor on the persistence harness, its staging real; the one thing held is a
// copy of the staging's, by a hold this file puts on `cp` for a path under a staged folder.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AgentStartFailed } from '../../src/daemon/agents/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harness, type Harness } from '../helpers/persistence.js';

/** The staging's copies, held and counted: a case arms it for one copy, and every copy into a staged folder is recorded. */
const hold = vi.hoisted(() => ({
  /** Which copy to take: the destination it is made to. */
  takes: undefined as ((destination: string) => boolean) | undefined,
  holding: false,
  copied: [] as string[],
  reached: undefined as (() => void) | undefined,
  gate: undefined as Promise<void> | undefined,
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    cp: async (...args: Parameters<typeof real.cp>): Promise<void> => {
      const destination = String(args[1]);
      // A temporary staged folder is `.ctx-<image>-<pid>-<hex>`; no other copy is held or counted.
      if (!destination.includes('/.ctx-')) return real.cp(...args);
      hold.copied.push(destination);
      if (hold.takes?.(destination) === true) {
        hold.takes = undefined;
        hold.holding = true;
        hold.reached?.();
        await hold.gate;
        hold.holding = false;
      }
      return real.cp(...args);
    },
  };
});

/** Arms the hold for the copy whose destination `takes`: `reached` settles when it is held, `release` lets it go on. */
function holdStagingCopy(takes: (destination: string) => boolean): {
  readonly reached: Promise<void>;
  readonly release: () => void;
} {
  const reached = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  hold.copied = [];
  hold.reached = () => {
    reached.resolve(undefined);
  };
  hold.gate = gate.promise;
  hold.takes = takes;
  return {
    reached: reached.promise,
    release: () => {
      gate.resolve(undefined);
    },
  };
}

/** Every file and folder under `dir`, by path below it, sorted. */
async function listing(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).toSorted(byCodeUnit);
}

/** Event-loop turns a stop that does not wait for the launch ends in, and a launch's last writes would be seen in. */
const TURNS_TO_END = 3;
const TURNS_TO_SETTLE = 5;
async function turns(count: number): Promise<void> {
  if (count <= 0) return;
  await new Promise((resolve) => setImmediate(resolve));
  await turns(count - 1);
}

describe('AgentSupervisor.stopAll and a launch that is staging its image', () => {
  /** The launch of a greeter on `main`, settled: what it was refused with, or undefined when it came online. */
  const launchOnMain = async (h: Harness): Promise<unknown> => {
    try {
      await h.supervisor.launchNew('greeter', h.channels.get('main'), h.sink);
      return undefined;
    } catch (error) {
      return error;
    }
  };

  // The first of the image's own files is copied, and the last of them: after either, the agent packages are still to come.
  it.each([
    ['the first of its own files', /\/Dockerfile$/u],
    ['the last of its own files', /\/image\.json$/u],
  ])(
    'waits for a launch held at %s, which gives up before its next copy and removes what it wrote: nothing is written after the stop resolves',
    async (_, copy) => {
      const h = await harness({ base: 'greeter' });
      const held = holdStagingCopy((destination) => copy.test(destination));
      const launching = launchOnMain(h);
      await held.reached;
      const copiedWhenHeld = hold.copied.length;

      let heldWhenStopped: boolean | undefined;
      const stopping = (async () => {
        await h.supervisor.stopAll('daemon stopping');
        heldWhenStopped = hold.holding;
      })();
      // A stop that did not wait for the launch has ended by now, with the copy still held.
      await turns(TURNS_TO_END);
      held.release();
      await stopping;

      expect(heldWhenStopped).toBe(false);
      // No copy was begun after the one in hand, and the launch ended refused, with the daemon's stop its reason.
      expect(hold.copied).toHaveLength(copiedWhenHeld);
      const refused = await launching;
      expect(refused).toBeInstanceOf(AgentStartFailed);
      expect((refused as AgentStartFailed).message).toContain('the daemon is stopping');
      // The copy it made and its folder are gone, and nothing appears after.
      const staging = join(h.home, 'staging');
      const written = await listing(staging);
      await turns(TURNS_TO_SETTLE);
      expect([written, await listing(staging)]).toEqual([[], []]);
      expect(h.runtime.starts).toEqual([]);
    },
  );

  // Each staging in hand is forgotten once it settles (review of the Part 1 fix wave, Minor 1): left in the set, every
  // launch would add one resolved promise to it for the life of the daemon, and no other test sees it.
  it('holds a staging in hand only until it settles: one while a copy is held, none once the launch is online', async () => {
    const h = await harness({ base: 'greeter' });
    expect(h.supervisor.stagingsInHand()).toBe(0);
    const held = holdStagingCopy((destination) => /\/Dockerfile$/u.test(destination));
    const launching = launchOnMain(h);
    await held.reached;
    expect(h.supervisor.stagingsInHand()).toBe(1);
    held.release();
    expect(await launching).toBeUndefined();
    await turns(TURNS_TO_SETTLE);
    expect(h.supervisor.stagingsInHand()).toBe(0);
    expect(h.runtime.starts).toHaveLength(1);
    // A second launch (the folder for its digest is made already, so nothing is staged) leaves none either.
    expect(await launchOnMain(h)).toBeUndefined();
    await turns(TURNS_TO_SETTLE);
    expect(h.supervisor.stagingsInHand()).toBe(0);
  });

  it('holds no staging in hand once the stop has resolved, the launch it ended included', async () => {
    const h = await harness({ base: 'greeter' });
    const held = holdStagingCopy((destination) => /\/Dockerfile$/u.test(destination));
    const launching = launchOnMain(h);
    await held.reached;
    expect(h.supervisor.stagingsInHand()).toBe(1);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await turns(TURNS_TO_END);
    held.release();
    await stopping;
    expect(h.supervisor.stagingsInHand()).toBe(0);
    expect(await launching).toBeInstanceOf(AgentStartFailed);
  });
});

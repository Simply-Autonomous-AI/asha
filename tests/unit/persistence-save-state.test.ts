// `saveState` of a persisted agent (docs/plans/chat.md, step 11; design 5.12; R12, R51, R52): a change an agent makes
// outside a message is on disk before it answers. Its request is answered by a checkpoint that BEGINS after it, and by
// none that began before: the first request with nothing of its own in the last 2,000 ms starts one at once, every
// request while one runs or within those 2,000 ms shares the next, and a delivery's own checkpoint that begins after a
// request answers it too. FakeRuntime as the container, the real state store on MemoryStateFs, fake timers: fake time
// alone drives each case (the harness of tests/helpers/persistence.ts, as persistence.test.ts uses it).
//
// What a stop, a failed save, a checkpoint already running for a delivery, the container's exit and the daemon's own
// stop do to a save that waits is each a case below: every one settles, and none leaves a timer.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, boundedStopDeadlines } from '../../src/daemon/agents/index.js';
import {
  StateSaveEnded,
  StateSaveFailed,
  STATE_CHECKPOINT_MS,
  fullStopDeadlines,
} from '../../src/daemon/agents/persisted.js';
import { PendingRecord, PENDING_MAX_ENTRIES } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import {
  RETRY_LINE,
  STATE_SAVE_COALESCE_MS,
  STATE_STOP_CHECKPOINT_MS,
  type Delivery,
} from '../../src/shared/protocol.js';
import { describeMessage } from '../../src/agent-sdk/channel.js';
import { assetTar, harness, DISK_LOAD_TIMEOUT_MS, type Harness } from '../helpers/persistence.js';
import { MemoryStateFs, SpyFs } from '../helpers/state-fakes.js';

vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const IDENTITY = { channel: 'main', team: null, name: 'keeper' };
const NOW = Date.parse('2026-12-16T00:00:00.000Z');
/** How long a held copy of /memory takes, in fake ms: a checkpoint in progress while a request comes. */
const SLOW_COPY_MS = 5_000;
/** A copy that takes long enough to be running when a request or a stop comes, and well inside a checkpoint's bound. */
const BRIEF_COPY_MS = 1_000;

let fs: MemoryStateFs;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  fs = new MemoryStateFs();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Moves fake time on by `ms`, running everything that falls due. */
const after = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

/** The keeper online on main, its container holding `memory` as /memory and nothing in /workspace. */
async function keeper(h: Harness, memory: Record<string, string> = { 'u/f.json': 'one' }): Promise<string> {
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  const c = h.container();
  holds(h, c, memory);
  return c;
}

/** What the container holds now: the agent's own change, as a handler makes it before it asks to save. */
function holds(h: Harness, container: string, memory: Record<string, string>): void {
  const contents = present(h.runtime.contents.get(container), `runtime contents for ${container}`);
  contents.set('/memory', assetTar('memory', memory));
  contents.set('/workspace', assetTar('workspace', {}));
}

const memoryTar = (memory: Record<string, string>): Buffer => assetTar('memory', memory);

const tokenOf = (h: Harness, container: string): string =>
  present(h.tokens.get(container), `the token of ${container}`);

/** A save asked for now, and what it came to: pending until it is settled. */
interface Asked {
  readonly state: { settled: 'pending' | 'saved' | Error };
}
function ask(h: Harness, container: string): Asked {
  const state: Asked['state'] = { settled: 'pending' };
  h.supervisor.saveState(tokenOf(h, container)).then(
    () => {
      state.settled = 'saved';
    },
    (error: unknown) => {
      state.settled = error as Error;
    },
  );
  return { state };
}

/** A save refused `stopping`. */
function expectStopping(asked: Asked): void {
  expect(asked.state.settled).toBeInstanceOf(StateSaveEnded);
  expect((asked.state.settled as StateSaveEnded).reason).toBe('stopping');
}

/** The checkpoints promoted so far. */
const promoted = (h: Harness): number => h.logger.entries.filter((e) => e.event === 'state.promoted').length;
const pointerOf = async (h: Harness) => present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer");
/** What the newest promoted generation holds of /memory. */
async function savedMemory(h: Harness): Promise<Buffer | undefined> {
  const { generation } = await pointerOf(h);
  return fs.files.get(`${h.state.agentDir(IDENTITY)}/gen-${String(generation)}/memory.tar`);
}
const record = (h: Harness) => PendingRecord.load({ fs: h.fs, dir: h.state.agentDir(IDENTITY) });

/** A delivery to the keeper, in hand and unacknowledged. */
async function inHand(h: Harness, container: string, text = 'task'): Promise<Delivery> {
  h.input(text);
  await after(0);
  return present(present(h.inbox.get(container), `inbox for ${container}`).at(-1), 'the delivery in hand');
}

/** Holds each copy of /memory out of `container` for `ms` of fake time (SLOW_COPY_MS by default). */
function slowCopies(h: Harness, ms = SLOW_COPY_MS): void {
  h.runtime.onCopy = async (_name, path) => {
    if (path === '/memory') await new Promise((resolve) => setTimeout(resolve, ms));
    return undefined;
  };
}

describe('a save with nothing running (R51)', () => {
  it('starts one checkpoint at once and is answered when it is promoted, with no timer left behind', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    const baseline = vi.getTimerCount();
    const saved = ask(h, c);
    expect(saved.state.settled).toBe('pending');
    await after(0);
    expect(saved.state.settled).toBe('saved');
    expect(Date.now()).toBe(NOW);
    expect([promoted(h), (await pointerOf(h)).generation]).toEqual([1, 1]);
    expect(await savedMemory(h)).toEqual(memoryTar({ 'u/f.json': 'one' }));
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('makes two checkpoints of a burst, not one each: a request while one runs or within 2,000 ms shares the next, which copies what the agent changed after the first', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    const baseline = vi.getTimerCount();
    const first = ask(h, c);
    await after(0);
    expect([first.state.settled, await savedMemory(h)]).toEqual(['saved', memoryTar({ 'u/f.json': 'one' })]);
    await after(100);
    holds(h, c, { 'u/f.json': 'two' });
    const second = ask(h, c);
    await after(100);
    holds(h, c, { 'u/f.json': 'three' });
    const third = ask(h, c);
    // 1,999 ms after the first began: the window is not over, so neither request is answered.
    await after(STATE_SAVE_COALESCE_MS - 201);
    expect([second.state.settled, third.state.settled, promoted(h)]).toEqual(['pending', 'pending', 1]);
    await after(1);
    expect([second.state.settled, third.state.settled, promoted(h)]).toEqual(['saved', 'saved', 2]);
    // The second checkpoint began after both requests, so it holds what the agent had then.
    expect(await savedMemory(h)).toEqual(memoryTar({ 'u/f.json': 'three' }));
    await after(10 * STATE_SAVE_COALESCE_MS);
    expect(promoted(h)).toBe(2);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('begins a request made after the window at once again: 2,000 ms after the last own checkpoint began is a fresh save', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    ask(h, c);
    await after(STATE_SAVE_COALESCE_MS);
    const later = ask(h, c);
    await after(0);
    expect([later.state.settled, promoted(h)]).toEqual(['saved', 2]);
  });
});

describe('a save beside a delivery (R51)', () => {
  it("while a delivery's own checkpoint copies makes one more after it, never two at once, and is answered by that one alone", async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    let active = 0;
    let most = 0;
    h.runtime.onCopy = async (_name, path) => {
      if (path !== '/memory') return undefined;
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, SLOW_COPY_MS));
      active -= 1;
      return undefined;
    };
    const delivery = await inHand(h, c);
    h.ack(c, delivery);
    await after(1_000);
    // The delivery's checkpoint began at 0 and copies until 5,000: it began before this request, so it is not its answer.
    holds(h, c, { 'u/f.json': 'changed after it began' });
    const saved = ask(h, c);
    await after(SLOW_COPY_MS - 1_001);
    expect([saved.state.settled, promoted(h)]).toEqual(['pending', 0]);
    await after(1);
    expect([saved.state.settled, promoted(h)]).toEqual(['pending', 1]);
    await after(SLOW_COPY_MS);
    expect([saved.state.settled, promoted(h), most]).toEqual(['saved', 2, 1]);
    expect(await savedMemory(h)).toEqual(memoryTar({ 'u/f.json': 'changed after it began' }));
  });

  it("is answered by a delivery's checkpoint that begins after it: no checkpoint of its own runs, and its window's timer is gone at once", async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    const delivery = await inHand(h, c);
    ask(h, c);
    await after(0);
    expect(promoted(h)).toBe(1);
    await after(100);
    const waiting = ask(h, c);
    await after(400);
    holds(h, c, { 'u/f.json': 'two' });
    h.ack(c, delivery);
    await after(0);
    expect([waiting.state.settled, promoted(h)]).toEqual(['saved', 2]);
    expect(await savedMemory(h)).toEqual(memoryTar({ 'u/f.json': 'two' }));
    await after(10 * STATE_SAVE_COALESCE_MS);
    expect(promoted(h)).toBe(2);
  });

  it("leaves the timers of a run it answered as they are in one with no request at all: the window's timer is cancelled when its request is answered, not left to fire", async () => {
    /** Timers (above those the run began with) 500 ms after the first save, the delivery acked at 500 ms. */
    async function timersAtTheAnswer(request: boolean): Promise<number> {
      const base = vi.getTimerCount();
      const h = await harness({ fs: new MemoryStateFs() });
      const c = await keeper(h);
      const delivery = await inHand(h, c);
      ask(h, c);
      await after(100);
      if (request) ask(h, c);
      await after(400);
      h.ack(c, delivery);
      await after(0);
      return vi.getTimerCount() - base;
    }
    const without = await timersAtTheAnswer(false);
    expect(await timersAtTheAnswer(true)).toBe(without);
  });

  it('a request made while a delivery checkpoint copies is answered by the checkpoint of its own that follows it, once', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    slowCopies(h);
    const one = await inHand(h, c, 'one');
    h.ack(c, one);
    await after(1_000);
    const saved = ask(h, c);
    await after(4 * SLOW_COPY_MS);
    expect(saved.state.settled).toBe('saved');
    // One checkpoint for the delivery, which began before the request, and the request's own.
    expect(promoted(h)).toBe(2);
  });

  it('records the newest acknowledged delivery, never the one in hand: a restart after the save re-sends the delivery in hand', async () => {
    const first = await harness({ fs, daemonStartedAt: '2026-12-16T00:00:00.000Z' });
    const c = await keeper(first);
    const delivery = await inHand(first, c, 'in hand at the save');
    const saved = ask(first, c);
    await after(0);
    expect(saved.state.settled).toBe('saved');
    expect((await pointerOf(first)).lastDelivery).toBeNull();
    expect((await record(first)).entries.map((e) => e.deliveryId)).toEqual([delivery.deliveryId]);
    // The next run: the delivery was never acknowledged, so it comes again, as a retry.
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-12-17T00:00:00.000Z' });
    await h.supervisor.launchNew('keeper', h.main, h.sink);
    await after(0);
    const resent = present(h.inbox.get(h.container()), 'the second run inbox');
    expect(resent.map((d) => d.message.text)).toEqual(['in hand at the save']);
    expect(describeMessage(present(resent[0], 'the resent delivery').message, 'keep-1').split('\n')[0]).toBe(
      RETRY_LINE,
    );
  });

  it('after an acknowledged delivery a save re-sends nothing at the next run', async () => {
    const first = await harness({ fs, daemonStartedAt: '2026-12-16T00:00:00.000Z' });
    const c = await keeper(first);
    const delivery = await inHand(first, c, 'answered');
    first.ack(c, delivery);
    await after(0);
    expect((await pointerOf(first)).lastDelivery).toBe(delivery.deliveryId);
    holds(first, c, { 'u/f.json': 'after the answer' });
    const saved = ask(first, c);
    await after(STATE_SAVE_COALESCE_MS);
    expect(saved.state.settled).toBe('saved');
    expect(await savedMemory(first)).toEqual(memoryTar({ 'u/f.json': 'after the answer' }));
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-12-17T00:00:00.000Z' });
    await h.supervisor.launchNew('keeper', h.main, h.sink);
    await after(0);
    expect(present(h.inbox.get(h.container()), 'the second run inbox')).toEqual([]);
  });

  it('never loses the delivery the last generation names: its entry could not be removed from the file, and a save that follows no delivery names it again', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-save-'));
    const spy = new SpyFs(home, fs);
    const first = await harness({ home, fs: spy, daemonStartedAt: '2026-12-16T00:00:00.000Z' });
    const c = await keeper(first);
    const delivery = await inHand(first, c, 'answered');
    // The ack's checkpoint is promoted and names the delivery, but removing the emptied record's file fails: the file
    // still holds the entry, the record in memory does not.
    spy.faults.push({ op: 'remove', path: 'pending.json' });
    first.ack(c, delivery);
    await after(0);
    expect((await pointerOf(first)).lastDelivery).toBe(delivery.deliveryId);
    expect((await record(first)).entries).toHaveLength(1);
    const saved = ask(first, c);
    await after(STATE_SAVE_COALESCE_MS);
    expect(saved.state.settled).toBe('saved');
    expect((await pointerOf(first)).lastDelivery).toBe(delivery.deliveryId);
    spy.faults.splice(0);
    const h = await harness({ root: first.root, home, fs, daemonStartedAt: '2026-12-17T00:00:00.000Z' });
    await h.supervisor.launchNew('keeper', h.main, h.sink);
    await after(0);
    expect(present(h.inbox.get(h.container()), 'the second run inbox')).toEqual([]);
  });
});

describe('what a save is told when its checkpoint fails (R51)', () => {
  it('rejects every request that checkpoint answers with a retryable error naming why, and the next request tries again', async () => {
    const h = await harness({ fs });
    const c = await keeper(h, { 'u/f.json': 'x'.repeat(64 * 1024 * 1024 + 1) });
    const first = ask(h, c);
    await after(0);
    expect(first.state.settled).toBeInstanceOf(StateSaveFailed);
    const failure = first.state.settled as StateSaveFailed;
    expect([failure.retryable, failure.reason]).toEqual([true, 'over_bound']);
    expect(failure.message).not.toContain('f.json');
    expect(h.logger.entries.filter((e) => e.event === 'state.save_failed')).toHaveLength(1);
    // Two that share the next one are told the same.
    const second = ask(h, c);
    const third = ask(h, c);
    await after(STATE_SAVE_COALESCE_MS);
    expect([second.state.settled, third.state.settled].map((s) => s instanceof StateSaveFailed)).toEqual([true, true]);
    // Back under the bound: a later request is promoted.
    holds(h, c, { 'u/f.json': 'ok' });
    const fixed = ask(h, c);
    await after(STATE_SAVE_COALESCE_MS);
    expect(fixed.state.settled).toBe('saved');
  });

  it('a checkpoint past its bound is the failure `timeout`, and a request is told so rather than left waiting', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    h.runtime.onCopy = (_name, path) =>
      path === '/memory' ? new Promise(() => undefined) : Promise.resolve(undefined);
    const waiting = ask(h, c);
    await after(59_999);
    expect(waiting.state.settled).toBe('pending');
    await after(1);
    expect(waiting.state.settled).toBeInstanceOf(StateSaveFailed);
    expect((waiting.state.settled as StateSaveFailed).reason).toBe('timeout');
  });

  it('a full record of unsaved deliveries is no reason to refuse: a save adds no entry, so it is promoted, and the record is as it was', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    for (let i = 0; i < PENDING_MAX_ENTRIES; i += 1) h.input(`m${String(i)}`);
    await after(0);
    const before = (await record(h)).entries.map((e) => e.deliveryId);
    expect(before).toHaveLength(PENDING_MAX_ENTRIES);
    const saved = ask(h, c);
    await after(0);
    expect(saved.state.settled).toBe('saved');
    expect((await record(h)).entries.map((e) => e.deliveryId)).toEqual(before);
  });

  it('a full record whose checkpoint fails is told the failure too, and the record is still as it was', async () => {
    const h = await harness({ fs });
    const c = await keeper(h, { 'u/f.json': 'x'.repeat(64 * 1024 * 1024 + 1) });
    for (let i = 0; i < PENDING_MAX_ENTRIES; i += 1) h.input(`m${String(i)}`);
    await after(0);
    const saved = ask(h, c);
    await after(0);
    expect(saved.state.settled).toBeInstanceOf(StateSaveFailed);
    expect((await record(h)).entries).toHaveLength(PENDING_MAX_ENTRIES);
  });
});

describe('an agent that persists nothing', () => {
  it('is refused, loudly, and nothing is saved', async () => {
    const h = await harness({ fs });
    await h.supervisor.launchNew('greeter', h.main, h.sink);
    const token = tokenOf(h, h.container());
    expect(() => h.supervisor.saveState(token)).toThrow(AgentRequestInvalid);
    expect(() => h.supervisor.saveState(token)).toThrow(/persists nothing/u);
    expect(promoted(h)).toBe(0);
    const refused = {
      level: 'warn',
      event: 'state.save_refused',
      fields: { handle: 'keep-1', channel: 'main', reason: 'not_persisted' },
    };
    expect(h.logger.entries.filter((e) => e.event === 'state.save_refused')).toEqual([refused, refused]);
  });
});

describe('a save that waits when the agent stops or ends (R51)', () => {
  /** A save waiting for its window: the first has been answered, the second asked 100 ms later. */
  async function waitingForItsWindow(h: Harness, c: string): Promise<Asked> {
    ask(h, c);
    await after(0);
    await after(100);
    return ask(h, c);
  }

  it("the daemon's stop refuses a save waiting for its window at once, `stopping` (R240), and still takes its own checkpoint: nothing runs beside it afterwards, and no timer is left", async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    const waiting = await waitingForItsWindow(h, c);
    expect(promoted(h)).toBe(1);
    holds(h, c, { 'u/f.json': 'at the stop' });
    await after(100);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await after(0);
    // Refused as the stop begins, not answered by the stop's checkpoint: a reply waiting on its save would otherwise hold
    // its post, and so the ack the stop waits for (R240). The ack's checkpoint keeps what the agent goes on to finish.
    expectStopping(waiting);
    await stopping;
    expect(promoted(h)).toBe(2);
    expect(await savedMemory(h)).toEqual(memoryTar({ 'u/f.json': 'at the stop' }));
    await after(10 * STATE_SAVE_COALESCE_MS);
    expect(promoted(h)).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a stop whose checkpoint began before the request does not claim it saved: a request made during the stop is refused at once, the one waiting is told `stopping` as the stop begins (R240), and no timer is left', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    ask(h, c);
    await after(0);
    slowCopies(h);
    const delivery = await inHand(h, c);
    h.ack(c, delivery);
    await after(50);
    // The delivery's checkpoint copies (it began before the request); the request, 100 ms after the first, waits for its window.
    const waiting = ask(h, c);
    await after(50);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await after(100);
    // The stop is waiting for the delivery's checkpoint: a request now is refused at once, and so is the one waiting (R240).
    await expect(h.supervisor.saveState(tokenOf(h, c))).rejects.toBeInstanceOf(StateSaveEnded);
    expectStopping(waiting);
    await after(2 * SLOW_COPY_MS);
    await stopping;
    expectStopping(waiting);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** The copies of /memory the runtime has made of `container`: one for each checkpoint that ran. */
  const memoryCopies = (h: Harness, container: string): number =>
    h.runtime.calls.filter((call) => call === `copyOut ${container} /memory`).length;

  it('a stop that finds a checkpoint of a save running takes its own after it (R62); the save that waited for the next is refused `stopping` as the stop begins (R240)', async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    slowCopies(h, BRIEF_COPY_MS);
    const first = ask(h, c);
    await after(100);
    // The first's checkpoint is copying; this one waits for the next, which the window would begin later.
    const waiting = ask(h, c);
    await after(100);
    const copiesBefore = memoryCopies(h, c);
    expect(copiesBefore).toBe(1);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await after(4 * BRIEF_COPY_MS);
    await stopping;
    expect(first.state.settled).toBe('saved');
    expectStopping(waiting);
    // Its own: the stop did not take the running checkpoint for its final one, which began before the stop.
    expect([memoryCopies(h, c), promoted(h)]).toEqual([2, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a stop that finds a checkpoint of a save queued behind a delivery's takes its own too (R62): the queued one runs nothing once a stop has begun, and its request is refused `stopping` (R240)", async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    slowCopies(h, BRIEF_COPY_MS);
    const delivery = await inHand(h, c);
    h.ack(c, delivery);
    await after(50);
    // The delivery's checkpoint is copying; the save's own is chained behind it, not begun.
    const queued = ask(h, c);
    await after(50);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await after(4 * BRIEF_COPY_MS);
    await stopping;
    expectStopping(queued);
    // The delivery's checkpoint and the stop's own: two copies, two generations.
    expect([memoryCopies(h, c), promoted(h)]).toEqual([2, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['full', fullStopDeadlines],
    ['bounded', boundedStopDeadlines],
  ])(
    "a %s stop bounds every checkpoint chained, not the newest alone (R62): a delivery's checkpoint hanging with a save's queued behind it ends in the bound of two, whatever the copy takes",
    async (_name, deadlinesAt) => {
      const h = await harness({ fs });
      const c = await keeper(h);
      // A copy that outlasts a checkpoint's own bound many times over: only the stop's bound ends the hung checkpoint.
      slowCopies(h, 10 * STATE_CHECKPOINT_MS);
      const delivery = await inHand(h, c);
      h.ack(c, delivery);
      await after(50);
      const queued = ask(h, c);
      await after(50);
      let ended = false;
      const stopping = h.supervisor.stopAll('daemon stopping', deadlinesAt(Date.now())).then(() => {
        ended = true;
      });
      // The hung one ends at the stop's bound, the queued one runs nothing, and the stop's own is bound too: two bounds.
      await after(2 * STATE_STOP_CHECKPOINT_MS + 1_000);
      expect(ended).toBe(true);
      await stopping;
      // Its request was refused as the stop began (R240): the queued checkpoint answers nobody.
      expectStopping(queued);
    },
  );

  it("the container's exit tells a waiting save the agent has left, and no timer is left for it", async () => {
    const h = await harness({ fs });
    const c = await keeper(h);
    const waiting = await waitingForItsWindow(h, c);
    expect(waiting.state.settled).toBe('pending');
    const timersWithWaiting = vi.getTimerCount();
    h.runtime.exit(c, 1);
    await after(0);
    expect(waiting.state.settled).toBeInstanceOf(StateSaveEnded);
    expect((waiting.state.settled as StateSaveEnded).reason).toBe('left');
    expect(vi.getTimerCount()).toBeLessThan(timersWithWaiting);
    const promotedAtExit = promoted(h);
    await after(10 * STATE_SAVE_COALESCE_MS);
    expect(promoted(h)).toBe(promotedAtExit);
  });
});

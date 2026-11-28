// One channel's stop (docs/plans/archive/portal-demo-stop.md R2, R3): AgentSupervisor.stopChannel on the persistence harness —
// a real supervisor, FakeRuntime containers that connect and announce themselves, the real channel file spaces over
// the fake runtime, and FakeModelServer. A case that launches onto a second channel checks it is left alone. Each step a
// case waits for is one the fakes signal (a held ensureReady, a stop sent, a handle told): no wait polls a clock.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentStartFailed, ChannelStopFailed } from '../../src/daemon/agents/index.js';
import type { Definitions } from '../../src/daemon/definitions/index.js';
import { ABANDONED } from '../../src/daemon/model-gateway/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { FakeFetch, hangUntilAborted } from '../helpers/fakes.js';
import { harness, persistenceRoot, type Harness } from '../helpers/persistence.js';

/** A restartable recipe (patterns-phase-3 R12): one restart within a minute. */
const PHOENIX = { ...FIXTURE_RECIPE, id: 'phoenix', restart: { max: 3, withinMs: 60_000 } };

/** The file space's holder and volume of `channel`, as the harness's home and run name them (agent-files R10). */
const holderOf = (channel: string) => `asha-abcd1234-0123abcd-${channel}-files`;
const volumeOf = (channel: string) => `asha-abcd1234-0123abcd-${channel}`;

/** The span id an agent's post names as its parent. */
const SPAN = 'b'.repeat(16);

afterEach(() => {
  vi.useRealTimers();
});

/** The supervisor's recipe loader, for a case that holds or counts a recipe's load. */
function definitionsOf(h: Harness): Definitions {
  return (h.supervisor as unknown as { readonly props: { readonly definitions: Definitions } }).props.definitions;
}

/** Holds every ensureReady from here until released; `reached` settles once the first is held. */
function holdEnsureReady(h: Harness): { readonly reached: Promise<void>; release(): void } {
  const reached = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();
  h.runtime.onEnsureReady = () => {
    reached.resolve(undefined);
    return held.promise;
  };
  return {
    reached: reached.promise,
    release: () => {
      held.resolve(undefined);
    },
  };
}

/** Holds each container's stop until released, then exits it 143; `sent` settles once the first stop is sent. */
function holdStops(h: Harness): { readonly sent: Promise<void>; exit(): void } {
  const sent = Promise.withResolvers<undefined>();
  const exited = Promise.withResolvers<undefined>();
  h.runtime.onStop = async (name) => {
    sent.resolve(undefined);
    await exited.promise;
    h.runtime.exit(name, 143);
  };
  return {
    sent: sent.promise,
    exit: () => {
      exited.resolve(undefined);
    },
  };
}

describe('AgentSupervisor.stopChannel', () => {
  it('stops every agent on the channel and none on another, tells each handle as it goes, logs agent.channel_stopped, and leaves the other channel answering', async () => {
    const h = await harness({ base: 'greeter' });
    const demo = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    const other = await h.supervisor.launchNew('greeter', h.channels.get('other'), h.sink);
    const told: string[] = [];
    // The stop's `ms`, exact: the clock stands still from here.
    vi.useFakeTimers({ toFake: ['Date'] });
    const calls = h.runtime.calls.length;
    const logged = h.logger.entries.length;

    const handles = await h.supervisor.stopChannel('p05-1', 'portal', (handle) => told.push(handle));

    expect([handles, told]).toEqual([[demo.handle], [demo.handle]]);
    // Every runtime call of the stop: the agent drained, then its space's holder and volume removed. No model server is
    // stopped: that is the server's step after the stop (R3).
    expect(h.runtime.calls.slice(calls)).toEqual([
      `stop ${demo.container} drain 2230`,
      `removeContainer ${holderOf('p05-1')}`,
      `removeVolume ${volumeOf('p05-1')}`,
    ]);
    expect([h.modelServer.stopped, h.modelServer.stoppedIdle]).toEqual([0, []]);
    // Every record of the stop, whole: the drain, the agent gone, its space removed, then the stop itself, with its ms.
    expect(h.logger.entries.slice(logged)).toEqual([
      {
        level: 'info',
        event: 'agent.stopping',
        fields: { handle: demo.handle, container: demo.container, reason: 'channel p05-1 stopping', mode: 'drain' },
      },
      {
        level: 'info',
        event: 'channel.left',
        fields: { channel: 'p05-1', handle: demo.handle, detail: 'container exited with code 143', abandoned: [] },
      },
      { level: 'info', event: 'agent.exited', fields: { handle: demo.handle, container: demo.container, code: 143 } },
      { level: 'info', event: 'files.space_removed', fields: { channel: 'p05-1', volume: volumeOf('p05-1') } },
      {
        level: 'info',
        event: 'agent.channel_stopped',
        fields: { channel: 'p05-1', handles: [demo.handle], source: 'portal', ms: 0 },
      },
    ]);
    expect(h.supervisor.list().map((a) => [a.channel, a.handle])).toEqual([['other', other.handle]]);
    expect([h.supervisor.hasAgentsOn('p05-1'), h.supervisor.hasAgentsOn('other')]).toEqual([false, true]);
    // The other channel still answers: a user's input there is delivered to its agent, and its reply is taken.
    const channel = h.channels.get('other');
    const input = channel.postToConversation({
      from: channel.claimUser('ivy').id,
      kind: 'input',
      text: 'still there?',
    });
    expect(present(h.inbox.get(other.container), "the other agent's inbox").map((d) => d.message)).toEqual([input]);
    h.supervisor.post(
      present(h.tokens.get(other.container), "the other agent's token"),
      { conversation: input.conversation, kind: 'output', text: 'yes' },
      SPAN,
    );
    expect(channel.agentReplied(input.conversation)).toBe(true);
  });

  it("removes the channel's file space and keeps another channel's", async () => {
    const h = await harness({ base: 'greeter' });
    await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    await h.supervisor.launchNew('greeter', h.channels.get('other'), h.sink);
    expect([h.files.exists('p05-1'), h.files.exists('other')]).toEqual([true, true]);
    const logged = h.logger.entries.length;

    await h.supervisor.stopChannel('p05-1', 'cli', () => undefined);

    expect([h.files.exists('p05-1'), h.files.exists('other')]).toEqual([false, true]);
    // What Docker holds: the other channel's holder and volume, and nothing of p05-1's.
    expect([[...h.runtime.holders.keys()], [...h.runtime.volumes.keys()]]).toEqual([
      [holderOf('other')],
      [volumeOf('other')],
    ]);
    expect(h.logger.entries.slice(logged).filter((e) => e.event === 'files.space_removed')).toEqual([
      { level: 'info', event: 'files.space_removed', fields: { channel: 'p05-1', volume: volumeOf('p05-1') } },
    ]);
  });

  it('counts the models every agent needs, by channel: one stopped channel frees only what no other agent uses', async () => {
    const h = await harness({ base: 'greeter' });
    const a = await h.supervisor.launchNew('greeter', h.channels.get('a'), h.sink);
    const b = await h.supervisor.launchNew('rememberer', h.channels.get('b'), h.sink);
    expect([...h.supervisor.modelsInUse()].sort(byCodeUnit)).toEqual(['tiny-embed', 'tiny-model']);
    const calls = h.runtime.calls.length;

    await h.supervisor.stopChannel('b', 'cli', () => undefined);
    expect([...h.supervisor.modelsInUse()]).toEqual(['tiny-model']);
    await h.supervisor.stopChannel('a', 'cli', () => undefined);
    expect([...h.supervisor.modelsInUse()]).toEqual([]);
    // Each stop drained its own channel's agent and removed its own space, and stopped no model server.
    expect(h.runtime.calls.slice(calls)).toEqual([
      `stop ${b.container} drain 2230`,
      `removeContainer ${holderOf('b')}`,
      `removeVolume ${volumeOf('b')}`,
      `stop ${a.container} drain 2230`,
      `removeContainer ${holderOf('a')}`,
      `removeVolume ${volumeOf('a')}`,
    ]);
    expect([h.modelServer.stopped, h.modelServer.stoppedIdle]).toEqual([0, []]);
  });

  it('counts a launch in progress as needing its models before it has a record, and as on its channel', async () => {
    const h = await harness({ base: 'greeter' });
    const ready = holdEnsureReady(h);

    const launching = h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    // On its channel from its entry (the cleanup review's R1-DESIGN-003), before its start has begun.
    expect(h.supervisor.hasAgentsOn('p05-1')).toBe(true);
    await ready.reached;
    expect(h.runtime.calls).toEqual(['ensureReady 4321']);
    expect([[...h.supervisor.modelsInUse()], h.supervisor.hasAgentsOn('p05-1')]).toEqual([['tiny-model'], true]);
    ready.release();
    await launching;
  });

  it('refuses a launch onto the channel while it stops, and lets one in once it has stopped', async () => {
    const h = await harness({ base: 'greeter' });
    const first = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    const stops = holdStops(h);

    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined);
    await stops.sent;
    expect(
      await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e),
    ).toStrictEqual(new AgentStartFailed('greeter', 'channel p05-1 is stopping'));
    stops.exit();
    await stopping;

    h.runtime.onStop = (name) => {
      h.runtime.exit(name, 143);
      return Promise.resolve();
    };
    const again = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    // A new agent on the channel, under a new handle, in a container of its own.
    expect([again.channel, first.handle, again.handle, h.runtime.starts.map((s) => s.name)]).toEqual([
      'p05-1',
      'greeter-1',
      'greeter-2',
      [first.container, again.container],
    ]);
  });

  it('refuses a launch begun while the channel stops, though the stop ends before its recipe is loaded (the cleanup review R1-DESIGN-003)', async () => {
    const h = await harness({ base: 'greeter' });
    await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    const stops = holdStops(h);
    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined);
    await stops.sent;
    // Were its recipe loaded, the load would end only after the stop: a launch going on would then find it over.
    const definitions = definitionsOf(h);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const load = definitions.recipe.bind(definitions);
    const recipe = vi.spyOn(definitions, 'recipe').mockImplementationOnce(async (name) => {
      await held;
      return load(name);
    });
    const launching = h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e);
    stops.exit();
    await stopping;
    release();
    // Refused as it began: its recipe never loaded, nothing started after the stop.
    expect(await launching).toStrictEqual(new AgentStartFailed('greeter', 'channel p05-1 is stopping'));
    expect([recipe.mock.calls, h.runtime.starts.length]).toEqual([[], 1]);
  });

  it('joins a second stop of the same channel to the first, telling it the handles already stopped and then the rest', async () => {
    const h = await harness({ base: 'greeter' });
    const quick = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    const slow = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    let exitSlow!: () => void;
    h.runtime.onStop = async (name) => {
      if (name === slow.container) await new Promise<void>((resolve) => (exitSlow = resolve));
      h.runtime.exit(name, 143);
    };
    const toldFirst: string[] = [];
    const toldSecond: string[] = [];
    const firstTold = Promise.withResolvers<undefined>();

    const first = h.supervisor.stopChannel('p05-1', 'portal', (handle) => {
      toldFirst.push(handle);
      firstTold.resolve(undefined);
    });
    await firstTold.promise;
    expect(toldFirst).toEqual([quick.handle]);
    const second = h.supervisor.stopChannel('p05-1', 'cli', (handle) => toldSecond.push(handle));
    expect(toldSecond).toEqual([quick.handle]);
    exitSlow();

    await expect(first).resolves.toEqual([quick.handle, slow.handle]);
    await expect(second).resolves.toEqual([quick.handle, slow.handle]);
    expect(toldFirst).toEqual([quick.handle, slow.handle]);
    expect(toldSecond).toEqual([quick.handle, slow.handle]);
    expect(h.runtime.stops).toEqual([quick.container, slow.container]);
    expect(h.logger.events().filter((e) => e === 'agent.channel_stopped')).toHaveLength(1);
  });

  it('waits for a launch in progress on the channel, refuses its record, and leaves no agent, container or space behind', async () => {
    const h = await harness({ base: 'greeter' });
    const online = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    const ready = holdEnsureReady(h);
    const launching = h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e);
    await ready.reached;
    expect(h.runtime.calls.filter((c) => c.startsWith('ensureReady'))).toEqual([
      'ensureReady 4321',
      'ensureReady 4321',
    ]);
    const sent = Promise.withResolvers<undefined>();
    h.runtime.onStop = (name) => {
      h.runtime.exit(name, 143);
      sent.resolve(undefined);
      return Promise.resolve();
    };
    let done = false;

    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined);
    void stopping.then(() => (done = true));
    await sent.promise;
    expect(h.runtime.stops).toEqual([online.container]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    ready.release();

    expect(await launching).toStrictEqual(new AgentStartFailed('greeter', 'channel p05-1 is stopping'));
    await expect(stopping).resolves.toEqual([online.handle]);
    expect(h.supervisor.hasAgentsOn('p05-1')).toBe(false);
    expect(h.files.exists('p05-1')).toBe(false);
    expect(h.runtime.starts.map((s) => s.name)).toEqual([online.container]);
  });

  it('waits for a launch still loading its recipe, from its entry, and refuses it when it reaches its start (the cleanup review R1-DESIGN-003)', async () => {
    const h = await harness({ base: 'greeter' });
    const definitions = definitionsOf(h);
    let reached!: () => void;
    const loading = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const load = definitions.recipe.bind(definitions);
    const recipe = vi.spyOn(definitions, 'recipe').mockImplementationOnce(async (name) => {
      reached();
      await held;
      return load(name);
    });
    const order: string[] = [];
    const launching = h.supervisor
      .launchNew('greeter', h.channels.get('p05-1'), h.sink)
      .catch((e: unknown) => e)
      .finally(() => order.push('launch settled'));
    await loading;
    expect(h.supervisor.hasAgentsOn('p05-1')).toBe(true);
    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined).finally(() => order.push('stopped'));
    // Every step the stop can take without the launch has been taken: it waits for the launch.
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    release();
    expect(await launching).toStrictEqual(new AgentStartFailed('greeter', 'channel p05-1 is stopping'));
    expect(await stopping).toEqual([]);
    expect(order).toEqual(['launch settled', 'stopped']);
    // The one recipe read, the launch's own; no runtime call, and no model server stopped.
    expect(recipe.mock.calls).toEqual([['greeter']]);
    expect([h.runtime.calls, h.supervisor.hasAgentsOn('p05-1')]).toEqual([[], false]);
    expect([h.modelServer.stopped, h.modelServer.stoppedIdle]).toEqual([0, []]);
  });

  it('refuses once the daemon is stopping, its stop stopping every channel: ChannelStopFailed, logged agent.channel_stop_failed at error, nothing stopped (the cleanup review R2-SEM-045)', async () => {
    const h = await harness({ base: 'greeter' });
    const agent = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    await h.supervisor.stopAll('daemon stopping');
    // The daemon's stop stopped the channel's agent: the channel stop has nothing left to do.
    expect([h.runtime.stops, h.supervisor.hasAgentsOn('p05-1')]).toEqual([[agent.container], false]);
    const before = h.logger.entries.length;
    const stopsBefore = h.runtime.stops.length;
    const told: string[] = [];

    const error = await h.supervisor
      .stopChannel('p05-1', 'portal', (handle) => told.push(handle))
      .catch((e: unknown) => e);

    const cause = new Error('the daemon is stopping');
    expect(error).toStrictEqual(new ChannelStopFailed('p05-1', 'the daemon is stopping', { cause }));
    expect((error as Error).message).toBe('the stop of channel p05-1 failed: the daemon is stopping');
    // The one record the refusal writes: the failure, at error, as every channel stop's failure (PRINCIPLES §11).
    expect(h.logger.entries.slice(before)).toEqual([
      {
        level: 'error',
        event: 'agent.channel_stop_failed',
        fields: { channel: 'p05-1', handles: [], source: 'portal', error: cause },
      },
    ]);
    expect([told, h.runtime.stops.length]).toEqual([[], stopsBefore]);
  });

  it('ends a restart in progress on the channel: its start is refused, the stop waits for it, and nothing is brought back', async () => {
    const root = await persistenceRoot({ 'recipes/phoenix.json': JSON.stringify(PHOENIX) });
    const h = await harness({ root, base: 'phoenix' });
    const agent = await h.supervisor.launchNew('phoenix', h.channels.get('p05-1'), h.sink);
    const ready = holdEnsureReady(h);
    // It crashes on its own: its restart begins, and is held in its start.
    h.runtime.exit(agent.container, 1);
    await ready.reached;
    expect(h.runtime.calls.filter((c) => c.startsWith('ensureReady'))).toEqual([
      'ensureReady 4321',
      'ensureReady 4321',
    ]);
    expect(h.logger.entries.filter((e) => e.event === 'agent.restarting')).toEqual([
      {
        level: 'warn',
        event: 'agent.restarting',
        fields: { handle: agent.handle, attempt: 1, max: 3, withinMs: 60_000, code: 1 },
      },
    ]);
    expect(h.supervisor.hasAgentsOn('p05-1')).toBe(true);
    // The stop's `ms`, exact: the clock stands still from here.
    vi.useFakeTimers({ toFake: ['Date'] });
    const logged = h.logger.entries.length;

    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined);
    ready.release();
    await expect(stopping).resolves.toEqual([]);
    // The restart is over by the time the stop is: nothing of it goes on (busy() counts each restart until its end).
    expect(h.supervisor.busy()).toBe(false);

    // In order: the restart's end — its suspended member let go at its loop's top, the channel still stopping — then
    // the space's removal and the stop's own record. No agent.restarting again, no agent.restarted.
    expect(h.logger.entries.slice(logged)).toEqual([
      {
        level: 'info',
        event: 'channel.left',
        fields: { channel: 'p05-1', handle: agent.handle, detail: 'channel p05-1 is stopping', abandoned: [] },
      },
      { level: 'info', event: 'files.space_removed', fields: { channel: 'p05-1', volume: volumeOf('p05-1') } },
      {
        level: 'info',
        event: 'agent.channel_stopped',
        fields: { channel: 'p05-1', handles: [], source: 'portal', ms: 0 },
      },
    ]);
    expect(h.runtime.starts.map((s) => s.name)).toEqual([agent.container]);
    expect(h.supervisor.hasAgentsOn('p05-1')).toBe(false);
  });

  it('checkpoints a persisted agent before its container is drained', async () => {
    const h = await harness({ base: 'keep' });
    const keeper = await h.supervisor.launchNew('keeper', h.channels.get('p05-1'), h.sink);
    // The drain's grace, exact: the clock stands still from here.
    vi.useFakeTimers({ toFake: ['Date'] });
    const calls = h.runtime.calls.length;
    const logged = h.logger.entries.length;

    await h.supervisor.stopChannel('p05-1', 'portal', () => undefined);

    // The runtime's own order: both assets copied out of the container, and only then the container drained.
    expect(h.runtime.calls.slice(calls)).toEqual([
      `copyOut ${keeper.container} /memory`,
      `copyOut ${keeper.container} /workspace`,
      `stop ${keeper.container} drain 70`,
      `removeContainer ${holderOf('p05-1')}`,
      `removeVolume ${volumeOf('p05-1')}`,
    ]);
    // Every record, whole: the drain begun, the checkpoint promoted, and only then the container's exit.
    expect(h.logger.entries.slice(logged)).toEqual([
      {
        level: 'info',
        event: 'agent.stopping',
        fields: {
          handle: keeper.handle,
          container: keeper.container,
          reason: 'channel p05-1 stopping',
          mode: 'drain',
          persisted: true,
        },
      },
      {
        level: 'info',
        event: 'state.promoted',
        fields: { identity: 'p05-1/-/keeper', generation: 1, files: 0, bytes: 3072 },
      },
      {
        level: 'info',
        event: 'channel.left',
        fields: { channel: 'p05-1', handle: keeper.handle, detail: 'container exited with code 143', abandoned: [] },
      },
      {
        level: 'info',
        event: 'agent.exited',
        fields: { handle: keeper.handle, container: keeper.container, code: 143 },
      },
      { level: 'info', event: 'files.space_removed', fields: { channel: 'p05-1', volume: volumeOf('p05-1') } },
      {
        level: 'info',
        event: 'agent.channel_stopped',
        fields: { channel: 'p05-1', handles: [keeper.handle], source: 'portal', ms: 0 },
      },
    ]);
  });

  it("fails naming an agent whose exit is never seen, abandons its calls, and leaves the channel's space for the reclaim", async () => {
    const h = await harness({ base: 'greeter' });
    const demo = await h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink);
    // A chat of the agent's in flight: the model server never answers, so only its abandonment ends it.
    const fetched = Promise.withResolvers<undefined>();
    const model = new FakeFetch((_url, init) => {
      fetched.resolve(undefined);
      return hangUntilAborted(init);
    });
    (h.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = model.fetch;
    const channel = h.channels.get('p05-1');
    const input = channel.postToConversation({ from: channel.claimUser('ivy').id, kind: 'input', text: 'hi' });
    // The stop is sent, but the container never exits.
    h.runtime.onStop = () => Promise.resolve(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const call = h.supervisor.chat(
      present(h.tokens.get(demo.container), "the agent's token"),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) },
      new AbortController().signal,
    );
    await fetched.promise;
    const logged = h.logger.entries.length;

    const stopping = h.supervisor.stopChannel('p05-1', 'portal', () => undefined).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);

    const detail = `${demo.handle} still running after the stop`;
    const cause = new Error(detail);
    expect(await stopping).toStrictEqual(new ChannelStopFailed('p05-1', detail, { cause }));
    // Its call abandoned as the stop failed: the model server's request aborted, and the call ended as the calling
    // agent's exit ends it.
    expect(present(present(model.requests[0], 'the chat request').init?.signal, "the request's signal").aborted).toBe(
      true,
    );
    expect(await call).toEqual({ ok: false, reason: 'unavailable', detail: ABANDONED });
    // Every record, whole: the drain, its exit not seen, the stop's failure, then the call it abandoned (a warning: the
    // agent's own exit, never a model failure). Nothing removed the space: it is the reclaim's.
    expect(h.logger.entries.slice(logged)).toEqual([
      {
        level: 'info',
        event: 'agent.stopping',
        fields: { handle: demo.handle, container: demo.container, reason: 'channel p05-1 stopping', mode: 'drain' },
      },
      {
        level: 'error',
        event: 'agent.stop_failed',
        fields: {
          container: demo.container,
          error: new Error('container still running 30000 ms after it was stopped'),
        },
      },
      {
        level: 'error',
        event: 'agent.channel_stop_failed',
        fields: { channel: 'p05-1', handles: [demo.handle], source: 'portal', error: cause },
      },
      {
        level: 'warn',
        event: 'model.call_abandoned',
        fields: {
          handle: demo.handle,
          channel: 'p05-1',
          model: 'tiny-model',
          ms: 30_000,
          ttfcMs: null,
          chunks: 0,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          call: 'chat',
          detail: ABANDONED,
        },
      },
    ]);
    expect(h.files.exists('p05-1')).toBe(true);
  });
});

describe("a launch still downloading its model when a stop begins serves no model (the cleanup review's R2-DESIGN-010)", () => {
  /** Holds the model store's `ensure` of `model` — its download — until released; every other model passes. */
  function holdDownload(h: Harness, model: string): { readonly reached: Promise<void>; release(): void } {
    const ensure = h.store.ensure.bind(h.store);
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.store.ensure = async (entry) => {
      if (entry.id !== model) return ensure(entry);
      reach();
      await gate;
      return ensure(entry);
    };
    return { reached, release };
  }

  it("the daemon's stop, finished during the chat model's download: the launch is refused before its model is served", async () => {
    const h = await harness({ base: 'greeter' });
    const download = holdDownload(h, 'tiny-model');
    const launching = h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e);
    await download.reached;
    await h.supervisor.stopAll('daemon stopping');

    download.release();

    expect(await launching).toStrictEqual(new AgentStartFailed('greeter', 'the daemon is stopping'));
    expect([h.store.ensured, h.modelServer.served, h.runtime.starts]).toEqual([['tiny-model'], [], []]);
  });

  it("the daemon's stop, finished during the embedding model's download: its chat model served before the stop, its embedding model never", async () => {
    const h = await harness({ base: 'greeter' });
    const download = holdDownload(h, 'tiny-embed');
    const launching = h.supervisor.launchNew('rememberer', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e);
    await download.reached;
    expect(h.modelServer.served).toEqual(['tiny-model']);
    await h.supervisor.stopAll('daemon stopping');

    download.release();

    expect(await launching).toStrictEqual(new AgentStartFailed('rememberer', 'the daemon is stopping'));
    expect([h.store.ensured, h.modelServer.served, h.runtime.starts]).toEqual([
      ['tiny-model', 'tiny-embed'],
      ['tiny-model'],
      [],
    ]);
  });

  it("the channel's stop, which waits for the launch: the launch is refused before its model is served", async () => {
    const h = await harness({ base: 'greeter' });
    const download = holdDownload(h, 'tiny-model');
    const launching = h.supervisor.launchNew('greeter', h.channels.get('p05-1'), h.sink).catch((e: unknown) => e);
    await download.reached;
    const stopping = h.supervisor.stopChannel('p05-1', 'cli', () => undefined);

    download.release();

    expect(await launching).toStrictEqual(new AgentStartFailed('greeter', 'channel p05-1 is stopping'));
    expect(await stopping).toEqual([]);
    expect([h.store.ensured, h.modelServer.served, h.runtime.starts]).toEqual([['tiny-model'], [], []]);
  });
});

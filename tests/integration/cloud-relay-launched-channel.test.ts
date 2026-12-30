// A channel launched or stopped a moment before a website action (R30; the web repository's stage suite, run 14 against
// Beta, 2026-12-08: S8's Generate, 1.2 s after its application's launch, was refused `unknown_channel` and no job ran,
// because the relay decided the action on a list it had read up to 5 s before the launch). The channel relay over its
// own loopback client, reading the daemon server's real `GET /v1/health` and `GET /v1/telemetry` and posting to its real
// `POST /v1/conversations`, with real Channels. Only the supervisor's agent list is stood in for, since no agent runs:
// a launch adds the agent to it and joins its member to the channel, a stop takes both away. No model, no network.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { ChannelRelay } from '../../src/daemon/cloud/channel-relay.js';
import { type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import type { HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { AgentSummary } from '../../src/shared/protocol.js';
import { MemoryStarted } from '../helpers/channel-relay-world.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const LAUNCHED = 'app-image-generation';
const OTHER = 'chat';
const SETTINGS: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-12-08T10:00:00.000Z', how: 'terminal' },
  user: 'alice',
};
/** How long the test waits for a reply to cross the real routes: far over a loopback request's milliseconds. */
const WAIT_MS = 3_000;
const POLL_MS = 10;
const DELIVERY_TIMEOUT_MS = 60_000;
/** How old a list may be when an action is decided on it, before this fix: the window the defect lived in. */
const LIST_EVERY_MS = 5_000;
/** The three actions, by their ids. */
const SUBSCRIBED = 1;
const SAID = 2;
const REFUSED = 3;

let h: ServerHarness;
let relay: ChannelRelay;
let logger: RecordingLogger;
/** The supervisor's agents, as `GET /v1/health` lists them: a launch adds one, a stop takes it away. */
let agents: AgentSummary[];
const sent: Record<string, unknown>[] = [];
const delivered: string[] = [];

/** Waits, on the wall clock and bounded, until `ready` gives a value. */
async function until<T>(what: string, ready: () => T | undefined, deadline = Date.now() + WAIT_MS): Promise<T> {
  const value = ready();
  if (value !== undefined) return value;
  if (Date.now() > deadline) throw new Error(`${what} did not happen within ${String(WAIT_MS)} ms`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  return until(what, ready, deadline);
}

/** A `ch_action` on the one session, then its `ch_reply`. */
async function act(id: number, action: ChannelAction): Promise<Record<string, unknown>> {
  relay.heard('s1');
  relay.frame('s1', { kind: 'ch_action', id, action }, id);
  return until(`the ch_reply to action ${String(id)}`, () =>
    sent.find((frame) => frame['k'] === 'ch_reply' && frame['id'] === id),
  );
}

/** The launch as the daemon makes it: the agent in the supervisor's list and its member on the channel. */
function launch(): string {
  const handle = h.channels.get(LAUNCHED).join('artist', {
    deliver: (delivery) => {
      delivered.push(delivery.message.text);
    },
    deliveryTimeoutMs: DELIVERY_TIMEOUT_MS,
  });
  agents.push({ handle, channel: LAUNCHED, recipe: 'artist', image: 'i' });
  return handle;
}

beforeEach(async () => {
  sent.length = 0;
  delivered.length = 0;
  agents = [{ handle: 'hewo-1', channel: OTHER, recipe: 'hello-world', image: 'i' }];
  const supervisor: Partial<AgentSupervisor> = { list: () => [...agents], spend: () => [] };
  h = await serverHarness(supervisor, { telemetry: (channel) => ({ channel, agents: [] }) });
  h.channels.get(OTHER).join('hewo', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_TIMEOUT_MS });
  const loopback = new LoopbackControl({
    port: () => Number(new URL(h.base).port),
    credential: h.credential,
    fetch: globalThis.fetch,
  });
  logger = new RecordingLogger();
  relay = new ChannelRelay({
    clock: {
      now: () => Date.now(),
      elapsed: () => performance.now(),
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => {
          clearTimeout(timer);
        };
      },
    },
    logger,
    api: loopback,
    readSettings: () => Promise.resolve(SETTINGS),
    stageAllows: () => true,
    grants: () => [],
    history: () => Promise.resolve([]),
    secrets: () => [],
    consequential: () => false,
    access: {
      loginUser: 'local-user',
      hasApi: () => false,
      minted: () => [],
      changed: () => undefined,
      left: () => undefined,
      sharing: () => true,
      writes: () => undefined,
    },
    started: new MemoryStarted(),
    lastAt: () => null,
    telemetry: () => true,
    apps: { list: () => [], jobs: () => () => undefined },
  });
  await relay.start();
  relay.opened({
    sid: 's1',
    cal: 'cal-s1',
    role: 'owner',
    waiting: () => 0,
    reads: () => new Set(),
    send: (frame: HostFrame) => {
      if (!('body' in frame)) throw new Error('not a channel frame');
      sent.push({ k: frame.kind, ...frame.body });
      return true;
    },
  });
});

afterEach(async () => {
  relay.stop();
  await h.close();
});

describe('a channel launched or stopped a moment before the action (R30; the stage suite run 14, S8)', () => {
  it('posts a say to a channel launched just after the list was read, and refuses one to a channel stopped just after', async () => {
    // The list is read, the launched channel not yet on it: the page's subscription to another channel.
    expect(await act(SUBSCRIBED, { a: 'subscribe', channel: OTHER, details: false })).toEqual({
      k: 'ch_reply',
      id: SUBSCRIBED,
      ok: true,
    });
    const startedAt = Date.now();
    const handle = launch();
    // Generate, well inside the list's 5 s: the say reaches the new channel's agent.
    const said = await act(SAID, { a: 'say', channel: LAUNCHED, text: 'a red kite' });
    expect(Date.now() - startedAt).toBeLessThan(LIST_EVERY_MS);
    expect(said).toEqual({ k: 'ch_reply', id: SAID, ok: true, conversation: expect.any(String) as unknown });
    await until('the delivery', () => (delivered.length === 1 ? true : undefined));
    expect(delivered).toEqual(['a red kite']);
    // The team stops; a say a moment later is refused by the relay, and nothing reaches the daemon's channel.
    agents = agents.filter((each) => each.handle !== handle);
    h.channels.get(LAUNCHED).leave(handle, 'stopped');
    const stoppedAt = Date.now();
    expect(await act(REFUSED, { a: 'say', channel: LAUNCHED, text: 'a blue kite' })).toEqual({
      k: 'ch_reply',
      id: REFUSED,
      ok: false,
      why: 'unknown_channel',
    });
    expect(Date.now() - stoppedAt).toBeLessThan(LIST_EVERY_MS);
    expect(delivered).toEqual(['a red kite']);
    expect(
      logger.entries
        .filter((entry) => entry.event === 'cloud.channel_action')
        .map((entry) => [entry.fields['channel'], entry.fields['outcome']]),
    ).toEqual([
      [LAUNCHED, 'posted'],
      [LAUNCHED, 'unknown_channel'],
    ]);
  });
});

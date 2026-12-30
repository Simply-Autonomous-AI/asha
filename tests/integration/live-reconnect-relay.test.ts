// A page that comes back while a module tool call runs (the web plan live-reconnect.md R7; the owner, 2026-12-07: "the
// website when focus comes back to the page, doesn't automatically reconnect and update state"): the channel relay over
// its own loopback client, watching the daemon server's real `GET /v1/channel` route over HTTP, with real Channels.
// The tab's first session watches a call start; the tab goes away (its subscription ends, the watch with it) while the
// call goes on; the tab's next session is sent the call's start and its newest step right after the history, from the
// daemon's replay to a new watcher; and a third session that subscribes while the watch is open has them from the
// relay's own record of the stream. Only the daemon's agent list and telemetry are stood in for, since no agent runs.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { LoopbackControl, type ControlApi } from '../../src/daemon/cloud/channel-control.js';
import { ChannelRelay } from '../../src/daemon/cloud/channel-relay.js';
import { type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import type { HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { Channel } from '../../src/daemon/channel/index.js';
import { MemoryStarted } from '../helpers/channel-relay-world.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const CHANNEL = 'app-image-generation';
const AGENT = 'artist-1';
const SETTINGS: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-12-07T10:00:00.000Z', how: 'terminal' },
  user: 'alice',
};
/** How long the test waits for a frame to cross the real route: far over a loopback stream's milliseconds. */
const WAIT_MS = 3_000;
const POLL_MS = 10;
const DELIVERY_TIMEOUT_MS = 60_000;
const STEPS = 16;
const MS_PER_STEP = 1_000;
const DURATION_MS = 8_000;
/** The step the call is at when the page comes back, and the next. */
const BACK_AT = 5;
const NEXT = 6;
/** A session's history (one message), and with the running call's start and step. */
const HISTORY = 1;
const WITH_CALL = 3;

let h: ServerHarness;
let relay: ChannelRelay;
let channel: Channel;
let conversation: string;
const sent = new Map<string, Record<string, unknown>[]>();
const ids = { handle: AGENT, module: 'image_generation', tool: 'generate' };

/** The `ch_event`s a session was sent, each its body read, in order. */
function events(sid: string): Record<string, unknown>[] {
  return (sent.get(sid) ?? [])
    .filter((each) => each['k'] === 'ch_event')
    .map((each) => ({ history: each['history'], ...(JSON.parse(String(each['body'])) as Record<string, unknown>) }));
}

/** Waits, on the wall clock and bounded, until `ready` holds. */
async function until(ready: () => boolean, what: string, deadline = Date.now() + WAIT_MS): Promise<void> {
  if (ready()) return;
  if (Date.now() > deadline) throw new Error(`${what} did not happen within ${String(WAIT_MS)} ms`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await until(ready, what, deadline);
}

function open(sid: string): void {
  sent.set(sid, []);
  relay.opened({
    sid,
    cal: `cal-${sid}`,
    role: 'owner',
    waiting: () => 0,
    reads: () => new Set(),
    send: (frame: HostFrame) => {
      if (!('body' in frame)) throw new Error('not a channel frame');
      sent.get(sid)?.push({ k: frame.kind, ...frame.body });
      return true;
    },
  });
}

function act(sid: string, id: number, action: ChannelAction): void {
  relay.heard(sid);
  relay.frame(sid, { kind: 'ch_action', id, action }, id);
}

const kinds = (sid: string): unknown[][] =>
  events(sid).map((each) => [each['type'], each['call'] ?? null, each['step'] ?? null, each['history']]);

beforeEach(async () => {
  sent.clear();
  h = await serverHarness({});
  channel = h.channels.get(CHANNEL);
  channel.join('artist', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_TIMEOUT_MS });
  channel.claimUser('alice');
  conversation = channel.postToConversation({ from: 'alice', kind: 'input', text: 'a cat', to: AGENT }).conversation;
  const loopback = new LoopbackControl({
    port: () => Number(new URL(h.base).port),
    credential: h.credential,
    fetch: globalThis.fetch,
  });
  const api: ControlApi = {
    health: () => Promise.resolve([{ handle: AGENT, channel: CHANNEL, recipe: 'artist', image: 'i' }]),
    online: () => Promise.resolve({ working: new Set([AGENT]), entry: AGENT }),
    watch: (name, onEvent, onEnd) => loopback.watch(name, onEvent, onEnd),
    post: () => {
      throw new Error('this test posts nothing');
    },
    stop: () => Promise.reject(new Error('this test stops nothing')),
  };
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
    logger: new RecordingLogger(),
    api,
    readSettings: () => Promise.resolve(SETTINGS),
    stageAllows: () => true,
    grants: () => [],
    access: {
      loginUser: 'local-user',
      hasApi: () => false,
      minted: () => [],
      changed: () => undefined,
      left: () => undefined,
      sharing: () => true,
      writes: () => undefined,
    },
    history: () =>
      Promise.resolve([
        {
          type: 'message',
          id: conversation,
          channel: CHANNEL,
          conversation,
          user: 'alice',
          from: 'alice',
          to: AGENT,
          kind: 'input',
          text: 'a cat',
          at: '2026-12-07T10:00:00.000Z',
        },
      ]),
    secrets: () => [],
    consequential: () => false,
    started: new MemoryStarted(),
    lastAt: () => null,
    telemetry: () => true,
    apps: { list: () => [], jobs: () => () => undefined },
  });
  await relay.start();
});

afterEach(async () => {
  relay.stop();
  await h.close();
});

describe('a page that comes back while a tool call runs (live-reconnect R7)', () => {
  it("is sent the call's start and newest step after the history, by the daemon's replay and by the relay's record", async () => {
    const start = {
      type: 'tool_start',
      ...ids,
      conversation,
      call: 'g1',
      summary: 'a cat',
      at: '2026-12-07T10:00:01.000Z',
    } as const;
    const step = (n: number) =>
      ({
        type: 'tool_progress',
        ...ids,
        conversation,
        call: 'g1',
        step: n,
        total: STEPS,
        elapsedMs: n * MS_PER_STEP,
        at: '2026-12-07T10:00:02.000Z',
      }) as const;
    open('s1');
    act('s1', 1, { a: 'subscribe', channel: CHANNEL, details: false });
    await until(() => events('s1').length === HISTORY, 'the first session’s history');
    channel.publishTool(start);
    channel.publishTool(step(1));
    await until(() => events('s1').length === WITH_CALL, 'the call reaching the first session');
    // The page goes away: its subscription ends, and the watch with it. The call goes on.
    act('s1', HISTORY + 1, { a: 'unsubscribe', channel: CHANNEL });
    relay.closed('s1');
    channel.publishTool(step(BACK_AT));
    // The page comes back on a new session: a new watch, whose first events are the daemon's replay.
    open('s2');
    act('s2', 1, { a: 'subscribe', channel: CHANNEL, details: false });
    await until(() => events('s2').length === WITH_CALL, 'the second session’s history and the running call');
    expect(kinds('s2')).toEqual([
      ['message', null, null, true],
      ['tool_start', 'g1', null, false],
      ['tool_progress', 'g1', BACK_AT, false],
    ]);
    // Each sent whole, as the daemon published it.
    expect(events('s2').slice(1)).toEqual([
      { ...start, history: false },
      { ...step(BACK_AT), history: false },
    ]);
    // Another session while the watch is open: the relay's own record of the stream.
    channel.publishTool(step(NEXT));
    await until(() => events('s2').length === WITH_CALL + 1, 'the next step');
    open('s3');
    act('s3', 1, { a: 'subscribe', channel: CHANNEL, details: false });
    await until(() => events('s3').length === WITH_CALL, 'the third session’s history and the running call');
    expect(kinds('s3')).toEqual([
      ['message', null, null, true],
      ['tool_start', 'g1', null, false],
      ['tool_progress', 'g1', NEXT, false],
    ]);
    // Done: a session after it is sent the history alone.
    channel.publishTool({
      type: 'tool_done',
      ...ids,
      conversation,
      call: 'g1',
      at: '2026-12-07T10:00:09.000Z',
      durationMs: DURATION_MS,
      outcome: 'ok',
    });
    await until(() => events('s3').length === WITH_CALL + 1, 'the end reaching the third session');
    open('s4');
    act('s4', 1, { a: 'subscribe', channel: CHANNEL, details: false });
    await until(() => events('s4').length === HISTORY, 'the fourth session’s history');
    // A replay comes before any live event: a call started now, once it arrives, shows none came.
    channel.publishTool({ ...start, call: 'g2' });
    await until(() => events('s4').length === HISTORY + 1, 'the next call reaching the fourth session');
    expect(kinds('s4')).toEqual([
      ['message', null, null, true],
      ['tool_start', 'g2', null, false],
    ]);
  });
});

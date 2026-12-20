// A send's `thread` and `key` through a re-send (docs/plans/chat.md step 9; R17, R42): an input from before a daemon restart,
// written to a persisted agent's record of unsaved deliveries with both and re-sent from it, is given again with both, in
// its new conversation, with the thread on what the watchers are told of that conversation and the key on nothing but the
// delivery; a record written before they existed re-sends as it always did; and a delivery re-sent after the agent's
// container restarted (patterns-phase-3 R12) carries both. The daemon's restart runs on the in-memory store under fake
// timers, as tests/unit/persistence.test.ts's does.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Channel } from '../../src/daemon/channel/index.js';
import { PendingRecord } from '../../src/daemon/state/index.js';
import { DaemonTracer } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { Delivery, WatchEvent } from '../../src/shared/protocol.js';
import { MemoryUserLedger, RecordingLogger } from '../helpers/fakes.js';
import { DISK_LOAD_TIMEOUT_MS, assetTar, harness, type Harness } from '../helpers/persistence.js';
import { MemoryStateFs } from '../helpers/state-fakes.js';

vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const IDENTITY = { channel: 'main', team: null, name: 'keeper' };
const NOW = Date.parse('2026-09-28T00:00:00.000Z');
const THREAD = 'week-42';
const KEY = 'send-7';
/** The deliveries a keeper holds once its unsaved input is posted after the one it saved. */
const DELIVERIES_BEFORE_THE_CRASH = 2;
/** A channel's bound of agent posts to a conversation, and the width of a span id, as the channel tests give them. */
const POSTS_PER_CONVERSATION = 3;
const SPAN_ID_WIDTH = 16;
/** An agent's bound to acknowledge a delivery, longer than anything these cases wait. */
const DELIVERY_BOUND_MS = 60_000;

let fs: MemoryStateFs;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  fs = new MemoryStateFs();
});
afterEach(() => {
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** The deliveries a container has received once everything due has run: exactly `n`. */
async function received(h: Harness, container: string, n: number): Promise<Delivery[]> {
  await flush();
  const inbox = present(h.inbox.get(container), `inbox for ${container}`);
  expect(inbox).toHaveLength(n);
  return inbox;
}

/** What the keeper's container holds, as the test sets it: its /memory and /workspace. */
function holds(h: Harness, container: string): void {
  const contents = present(h.runtime.contents.get(container), `runtime contents for ${container}`);
  contents.set('/memory', assetTar('memory', { 'u1/facts.json': '{"fact":"blue"}' }));
  contents.set('/workspace', assetTar('workspace', { 'notes.md': 'kept' }));
}

/** The record of unsaved deliveries in the store. */
const record = (h: Harness) => PendingRecord.load({ fs: h.fs, dir: h.state.agentDir(IDENTITY) });

/**
 * A keeper saved once, and then one input from `ivy` that no checkpoint follows: a daemon that ends there. `labels` are the
 * unsaved input's own thread and key, as the page's send gave them.
 */
async function earlierRun(labels: { readonly thread?: string; readonly key?: string }) {
  const h = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  const c = h.container();
  holds(h, c);
  h.input('saved one', 'ivy');
  const [savedOne] = await received(h, c, 1);
  h.ack(c, present(savedOne, 'the first delivery'));
  await flush();
  const claimed = h.main.claimUser('ivy');
  const original = h.main.postToConversation({ from: claimed.id, kind: 'input', text: 'do task 3', ...labels });
  await received(h, c, DELIVERIES_BEFORE_THE_CRASH);
  return { first: h, original };
}

/** A second daemon on the first's store, its keeper resumed and the unsaved input re-sent to it. */
async function secondRun(first: Harness) {
  const h = await harness({
    root: first.root,
    home: first.home,
    fs,
    daemonStartedAt: '2026-09-29T00:00:00.000Z',
    idPrefix: 'run2-',
  });
  const watched: WatchEvent[] = [];
  h.main.watchAll((e) => watched.push(e));
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  const c = h.container();
  const [resent] = await received(h, c, 1);
  return { h, watched, resent: present(resent, 'the re-sent delivery') };
}

describe('an input re-sent after the daemon restarted (R9 (e); chat step 9, R17)', () => {
  it('is recorded with its thread and key, and given again with both, in a new conversation that has the thread', async () => {
    const { first, original } = await earlierRun({ thread: THREAD, key: KEY });
    // Written to the record before it was made: both, with the user and the text the re-send needs.
    const [written] = (await record(first)).entries;
    expect([written?.text, written?.thread, written?.key]).toEqual(['do task 3', THREAD, KEY]);
    const { h, watched, resent } = await secondRun(first);
    expect([resent.message.text, resent.message.thread, resent.message.key]).toEqual(['do task 3', THREAD, KEY]);
    expect(resent.message.redelivered?.originalMessage).toBe(original.id);
    // The record keeps both through the re-send (its attempts counted), so a second restart could not lose them.
    expect((await record(h)).entries.map((e) => [e.attempts, e.thread, e.key])).toEqual([[1, THREAD, KEY]]);
    // What the watchers are told of the new conversation has the thread and never the key.
    const told = watched.flatMap((e) => (e.type === 'message' && e.message.kind === 'input' ? [e.message] : []));
    expect(told.map((m) => [m.text, m.thread])).toEqual([['do task 3', THREAD]]);
    expect(JSON.stringify(watched)).not.toContain(KEY);
    expect(JSON.stringify(h.logger.entries)).not.toContain(KEY);
    // A reply of the agent in that conversation says the thread too.
    const reply = h.main.postToConversation({
      from: 'keep-1',
      kind: 'output',
      text: 'done',
      conversation: resent.message.conversation,
      parentSpanId: 'feedfeedfeedfeed',
    });
    expect(reply.thread).toBe(THREAD);
  });

  it('re-sends a record written before thread and key existed as it always did: neither on the message, none made up', async () => {
    const { first } = await earlierRun({});
    const [written] = (await record(first)).entries;
    expect(written !== undefined && ('thread' in written || 'key' in written)).toBe(false);
    const { resent, watched } = await secondRun(first);
    expect(resent.message.text).toBe('do task 3');
    expect('thread' in resent.message || 'key' in resent.message).toBe(false);
    expect(JSON.stringify(watched)).not.toContain('thread');
  });

  it.each([
    ['only the thread when a send had no key', { thread: THREAD }],
    ['only the key when a send had no thread', { key: KEY }],
  ])('keeps %s', async (_what, labels: { readonly thread?: string; readonly key?: string }) => {
    const { first } = await earlierRun(labels);
    const { resent } = await secondRun(first);
    expect([resent.message.thread, resent.message.key]).toEqual([labels.thread, labels.key]);
  });
});

describe('a delivery re-sent after its agent’s container restarted (patterns-phase-3 R12; chat step 9, R17)', () => {
  it('carries the thread and the key it was first sent with, and the restart mark', () => {
    const inbox: Delivery[] = [];
    let n = 0;
    const channel = new Channel({
      name: 'main',
      logger: new RecordingLogger(),
      clock: () => new Date(NOW),
      newId: () => `id${String(++n)}`,
      onDeliveryTimeout: () => undefined,
      maxAgentPostsPerConversation: POSTS_PER_CONVERSATION,
      users: new MemoryUserLedger(),
      tracer: new DaemonTracer({
        clock: () => new Date(NOW),
        newSpanId: () => (++n).toString(16).padStart(SPAN_ID_WIDTH, '0'),
        record: () => undefined,
      }),
    });
    const handle = channel.join('a', { deliver: (d) => inbox.push(d), deliveryTimeoutMs: DELIVERY_BOUND_MS });
    const user = channel.claimUser('ivy');
    channel.postToConversation({ from: user.id, kind: 'input', text: 'go', to: handle, thread: THREAD, key: KEY });
    expect(inbox.map((d) => [d.message.thread, d.message.key, d.message.restarted])).toEqual([
      [THREAD, KEY, undefined],
    ]);
    channel.suspend(handle);
    expect(channel.resume(handle, 1)).toBe(1);
    expect(inbox.map((d) => [d.message.thread, d.message.key, d.message.restarted])).toEqual([
      [THREAD, KEY, undefined],
      [THREAD, KEY, { attempt: 1 }],
    ]);
  });
});

describe('the input a re-send began is forgotten with its thread (chat step 11, R61)', () => {
  /** A channel with two persisted members whose journals take everything, and what each is delivered. */
  function twoMembers() {
    const inboxes = [[], []] as [Delivery[], Delivery[]];
    let n = 0;
    const channel = new Channel({
      name: 'main',
      logger: new RecordingLogger(),
      clock: () => new Date(NOW),
      newId: () => `id${String(++n)}`,
      onDeliveryTimeout: () => undefined,
      maxAgentPostsPerConversation: POSTS_PER_CONVERSATION,
      users: new MemoryUserLedger(),
      tracer: new DaemonTracer({
        clock: () => new Date(NOW),
        newSpanId: () => (++n).toString(16).padStart(SPAN_ID_WIDTH, '0'),
        record: () => undefined,
      }),
    });
    const journal = {
      fits: () => undefined,
      record: () => Promise.resolve(),
      resending: () => Promise.resolve(),
      acknowledged: () => Promise.resolve(),
      unacknowledged: () => undefined,
      left: () => undefined,
    };
    const handles = inboxes.map((inbox, i) =>
      channel.join(`m${String(i)}`, {
        deliver: (d) => inbox.push(d),
        deliveryTimeoutMs: DELIVERY_BOUND_MS,
        journal,
      }),
    ) as [string, string];
    const resend = (originalMessage: string, thread: string | undefined) => ({
      originalMessage,
      originalConversation: `${originalMessage}-conversation`,
      user: 'ivy',
      text: 'a private plan',
      savedAt: '2026-09-27T00:00:00.000Z',
      addressed: false,
      ...(thread === undefined ? {} : { thread }),
    });
    return { channel, handles, inboxes, resend };
  }

  it('a later member’s re-send of the same original joins the first’s conversation, unless its thread was erased between', async () => {
    const { channel, handles, inboxes, resend } = twoMembers();
    const [first, firstOther] = channel.redeliver(handles[0], [resend('orig-1', THREAD), resend('orig-2', 'week-43')]);
    expect(channel.forgetThread('ivy', THREAD)).toBe(1);
    // The other thread's input is still joined by the second member's re-send of it, and the erased one is not.
    const [again, other] = channel.redeliver(handles[1], [resend('orig-1', THREAD), resend('orig-2', 'week-43')]);
    await flush();
    expect(again?.conversation).not.toBe(first?.conversation);
    expect(other?.conversation).toBe(firstOther?.conversation);
    expect(inboxes[1].map((d) => d.message.conversation)).toEqual([again?.conversation]);
    expect(channel.forgetThread('ivy', THREAD)).toBe(1);
    expect(channel.forgetThread('ivy', THREAD)).toBe(0);
    expect(channel.forgetThread('ann', 'week-43')).toBe(0);
  });

  it('forgets the one a user of another name has under the same thread as nothing', () => {
    const { channel, handles, resend } = twoMembers();
    channel.redeliver(handles[0], [resend('orig-1', THREAD)]);
    expect(channel.forgetThread('ann', THREAD)).toBe(0);
    expect(channel.forgetThread('ivy', 'week-43')).toBe(0);
    expect(channel.forgetThread('ivy', THREAD)).toBe(1);
  });
});

// `Channel`, user identity (a `user-` past `Number.MAX_SAFE_INTEGER` refused with `users.json` unchanged, and no number
// issued past it: the s1 review's R1-DESIGN-026), the harness reply when no agent answers, `Channels` (and `existing`,
// which creates none); the `asha.conversation` and `asha.delivery` spans (otel-traces A8); a pass only `pass` or `pass:
// `, never a status like `passing it to b-1`; agents listed in the order they got the message; an agent holding two
// deliveries working on after acking one; a refused address or post leaving inbox, log and spans as they were and using
// no id; `publishTool` to the conversation's watchers and the channel's, no agent and no log
// (`docs/plans/archive/portal-agent-activity.md` A3); the transcript given every event the watchers get and the conversation
// the harness ended (inspectable-logs R1; A1). `postResume` (film-crew R29a): the message, its one delivery, its log
// record and watcher event, the default budget, no user claimed; the head of a held persisted member's queue;
// `UnknownHandle`

import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CallRefused,
  Channel,
  ChannelNameInvalid,
  ChannelRequestInvalid,
  Channels,
  FileUserLedger,
  UnknownHandle,
  UserIdInvalid,
  noReplyText,
  type ChannelProps,
} from '../../src/daemon/channel/index.js';
import type { ConversationEvent, Delivery, WatchEvent } from '../../src/shared/protocol.js';
import { USER_ID_REASONS } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { DaemonTracer, type TraceRecord } from '../../src/daemon/traces/index.js';
import type { TranscriptSink } from '../../src/daemon/transcripts/index.js';
import { MemoryUserLedger, RecordingLogger, type LogEntry } from '../helpers/fakes.js';

const AT = '2026-09-26T12:00:00.000Z';
/** The sending agent's post span, as its traceparent names it. */
const POST_SPAN = 'feedfeedfeedfeed';
/** The rule a refused self-address names (docs/plans/archive/film-crew.md R3a). */
const SELF_RULE =
  'only an internal message from an agent whose recipe names selfDelivery: true, in a conversation it holds a delivery in, hands its next unit to itself';
/** NAME_PATTERN as an agent-name or channel-name refusal prints it. */
const NAME_RULE = '/^[a-z][a-z0-9-]{0,31}$/';

/** The n-th span id setup's tracer gives out: 16 hex digits. */
const span = (n: number): string => n.toString(16).padStart(16, '0');

/** The traceparent a delivery carries: its own asha.delivery span, setup's n-th, in `conversation`'s trace. */
const traceparent = (conversation: string, n: number): string => `00-${traceIdFor(conversation)}-${span(n)}-01`;

/**
 * What `act` throws, or undefined when it returns: compared with toStrictEqual against an expected error, which checks
 * its class, its message and every own field (a subclass's `name`, a CallRefused's `reason`) at once.
 */
function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** channel.user_online for `user` on channel main. */
const userOnline = (user: string): LogEntry => ({
  level: 'info',
  event: 'channel.user_online',
  fields: { channel: 'main', user },
});

/** The info line setup's own claim of user-1 logs: always the first entry. */
const USER_ONLINE: LogEntry = userOnline('user-1');

/** channel.joined for `handle` on channel main. */
const joined = (handle: string): LogEntry => ({
  level: 'info',
  event: 'channel.joined',
  fields: { channel: 'main', handle },
});

/** channel.posted on channel main: the post's length, never its text. */
const posted = (fields: {
  readonly id: string;
  readonly conversation: string;
  readonly from: string;
  readonly to: string | null;
  readonly kind: string;
  readonly length: number;
}): LogEntry => ({
  level: 'info',
  event: 'channel.posted',
  fields: {
    channel: 'main',
    id: fields.id,
    conversation: fields.conversation,
    from: fields.from,
    to: fields.to,
    kind: fields.kind,
    length: fields.length,
  },
});

/** channel.status on channel main: its sender, its conversation (null for a presence) and its text. */
const statusLogged = (from: string, conversation: string | null, text: string): LogEntry => ({
  level: 'info',
  event: 'channel.status',
  fields: { channel: 'main', from, conversation, text },
});

/** channel.left on channel main: the agent, why, and the conversations it left holding a delivery in. */
const left = (handle: string, detail: string, abandoned: readonly string[]): LogEntry => ({
  level: 'info',
  event: 'channel.left',
  fields: { channel: 'main', handle, detail, abandoned },
});

/** channel.no_reply on channel main: the harness's reply to user-1, with each agent's last status or fate. */
const noReply = (conversation: string, agents: Readonly<Record<string, string>>): LogEntry => ({
  level: 'info',
  event: 'channel.no_reply',
  fields: { channel: 'main', conversation, to: 'user-1', agents },
});

/** A whole asha.delivery record on channel main, at AT: setup's n-th span, in `conversation`'s trace. */
const deliverySpan = (
  conversation: string,
  n: number,
  parentSpanId: string,
  handle: string,
  status: TraceRecord['status'],
  reason: TraceRecord['reason'],
): TraceRecord => ({
  traceId: traceIdFor(conversation),
  spanId: span(n),
  parentSpanId,
  name: 'asha.delivery',
  kind: 'delivery',
  channel: 'main',
  handle,
  start: AT,
  end: AT,
  status,
  reason,
});

/** A whole asha.conversation record on channel main, at AT: setup's n-th span, the root of `conversation`'s trace. */
const conversationSpan = (
  conversation: string,
  n: number,
  status: TraceRecord['status'],
  reason: TraceRecord['reason'],
): TraceRecord => ({
  traceId: traceIdFor(conversation),
  spanId: span(n),
  parentSpanId: null,
  name: 'asha.conversation',
  kind: 'conversation',
  channel: 'main',
  handle: 'asha',
  start: AT,
  end: AT,
  status,
  reason,
});

/** `inbox`'s box for `handle`, which setup's `join` always creates: missing would be the test's own bug. */
function box(inbox: Map<string, Delivery[]>, handle: string): Delivery[] {
  return present(inbox.get(handle), `inbox.get(${JSON.stringify(handle)})`);
}

/** The first (often only) delivery in `inbox`'s box for `handle`. */
function firstDelivery(inbox: Map<string, Delivery[]>, handle: string): Delivery {
  return present(box(inbox, handle)[0], `inbox.get(${JSON.stringify(handle)})[0]`);
}

/** A transcript sink that keeps every call it is given, in order (docs/plans/archive/inspectable-logs.md R1). */
function recordingTranscript() {
  const calls: unknown[][] = [];
  const sink: TranscriptSink = {
    channelEvent: (channel, event) => calls.push(['channelEvent', channel, event]),
    conversationEnded: (ended) => calls.push(['conversationEnded', ended]),
    modelExchange: (exchange) => calls.push(['modelExchange', exchange]),
    moduleCall: (call) => calls.push(['moduleCall', call]),
  };
  return { sink, calls };
}

function setup(name = 'main', users: ChannelProps['users'] = new MemoryUserLedger(), transcript?: TranscriptSink) {
  const logger = new RecordingLogger();
  const timeouts: { channel: string; handle: string; delivery: Delivery }[] = [];
  let n = 0;
  const spans: TraceRecord[] = [];
  let spanIds = 0;
  const tracer = new DaemonTracer({
    clock: () => new Date(AT),
    newSpanId: () => (++spanIds).toString(16).padStart(16, '0'),
    record: (r) => spans.push(r),
  });
  const channel = new Channel({
    name,
    logger,
    clock: () => new Date(AT),
    newId: () => `id${String(++n)}`,
    onDeliveryTimeout: (c, handle, delivery) => timeouts.push({ channel: c, handle, delivery }),
    maxAgentPostsPerConversation: 3,
    users,
    tracer,
    transcript,
  });
  const inbox = new Map<string, Delivery[]>();
  const join = (base: string, deliveryTimeoutMs = 1_000): string => {
    const box: Delivery[] = [];
    const handle = channel.join(base, { deliver: (d) => box.push(d), deliveryTimeoutMs });
    inbox.set(handle, box);
    return handle;
  };
  const events: ConversationEvent[] = [];
  /** The first user online on the channel: user-1. */
  const user = channel.claimUser();
  return { channel, logger, timeouts, inbox, join, events, user, spans };
}

// Every describe runs on fake timers: each delivery arms its bound with setTimeout, and a real one would outlive the
// test that armed it, to fire into a later one (R2-LAT-005).
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Channel', () => {
  it('numbers each base name, and never reuses a number after an agent leaves', () => {
    const { channel, join, logger } = setup();
    expect(join('hewo')).toBe('hewo-1');
    expect(join('hewo')).toBe('hewo-2');
    expect(join('scout')).toBe('scout-1');
    channel.leave('hewo-2', 'bye');
    expect(join('hewo')).toBe('hewo-3');
    expect(channel.handles()).toEqual(['hewo-1', 'hewo-3', 'scout-1']);
    // hewo-2 left holding nothing: it abandoned no conversation.
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('hewo-1'),
      joined('hewo-2'),
      joined('scout-1'),
      left('hewo-2', 'bye', []),
      joined('hewo-3'),
    ]);
  });

  it.each([
    ['user', `"user" is not a usable agent name (${NAME_RULE}, not "user")`],
    ['Hewo', `"Hewo" is not a usable agent name (${NAME_RULE}, not "user")`],
    ['1abc', `"1abc" is not a usable agent name (${NAME_RULE}, not "user")`],
    ['a b', `"a b" is not a usable agent name (${NAME_RULE}, not "user")`],
    ['', `"" is not a usable agent name (${NAME_RULE}, not "user")`],
    ['x'.repeat(33), `"${'x'.repeat(33)}" is not a usable agent name (${NAME_RULE}, not "user")`],
  ])('refuses the agent name %j as a bad request naming the rule, and nothing joins', (base, message) => {
    const { channel, logger } = setup();
    const deliver = vi.fn();
    expect(thrownBy(() => channel.join(base, { deliver, deliveryTimeoutMs: 1 }))).toStrictEqual(
      new ChannelRequestInvalid(message),
    );
    expect(channel.handles()).toEqual([]);
    expect(deliver.mock.calls).toEqual([]);
    expect(logger.entries).toEqual([USER_ONLINE]);
  });

  it("delivers a user message to every member and starts a conversation named by its id, logging the post's length and never its text", () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');

    const message = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });

    expect(message).toEqual({
      id: 'id1',
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from: 'user-1',
      to: null,
      kind: 'input',
      text: 'hi',
      at: AT,
    });
    // Span 1 is the conversation's; each delivery names its own asha.delivery span, in the conversation's trace.
    expect(inbox.get('a-1')).toEqual([
      { deliveryId: 'id2', message, traceparent: `00-${traceIdFor('id1')}-0000000000000002-01` },
    ]);
    expect(inbox.get('b-1')).toEqual([
      { deliveryId: 'id3', message, traceparent: `00-${traceIdFor('id1')}-0000000000000003-01` },
    ]);
    expect(channel.working('id1')).toEqual(['a-1', 'b-1']);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
  });

  it('delivers an addressed message to that agent alone, and only it counts as working', () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');

    const message = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'just you', to: 'b-1' });

    expect(message).toEqual({
      id: 'id1',
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from: 'user-1',
      to: 'b-1',
      kind: 'input',
      text: 'just you',
      at: AT,
    });
    expect(inbox.get('a-1')).toEqual([]);
    expect(inbox.get('b-1')).toEqual([{ deliveryId: 'id2', message, traceparent: traceparent('id1', 2) }]);
    expect(channel.working(message.conversation)).toEqual(['b-1']);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'b-1', kind: 'input', length: 8 }),
    ]);
  });

  it('lets an agent address another agent in the conversation', () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');
    join('c');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });

    const handoff = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'b, take this',
      conversation: user.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });

    expect(handoff).toEqual({
      id: 'id5',
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from: 'a-1',
      to: 'b-1',
      kind: 'internal',
      text: 'b, take this',
      at: AT,
    });
    // The input's three deliveries (spans 2-4), then the handoff's one, to b-1 alone: the sender's box stays as it was.
    expect(inbox.get('a-1')).toEqual([{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]);
    expect(inbox.get('b-1')).toEqual([
      { deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) },
      { deliveryId: 'id6', message: handoff, traceparent: traceparent('id1', 5) },
    ]);
    expect(inbox.get('c-1')).toEqual([{ deliveryId: 'id4', message: user, traceparent: traceparent('id1', 4) }]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      joined('c-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id5', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 12 }),
    ]);
  });

  // docs/plans/archive/film-crew.md R32: an allowance's `size` call is the one thing that lifts a conversation's posts budget.
  it("raisePosts lifts a conversation's posts budget past the 32 its input may name, and only that conversation's: the post past the old budget is posted, the one past the new ends it", () => {
    const { channel, join } = setup();
    join('a');
    const one = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const two = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const post = (conversation: string) =>
      channel.post({ from: 'a-1', kind: 'internal', text: 'x', conversation, parentSpanId: POST_SPAN });
    expect([channel.postsUsed(one.conversation), channel.budgetOfConversation(one.conversation)]).toEqual([
      0,
      { posts: 3, tokens: null },
    ]);
    for (let i = 0; i < 3; i += 1) post(one.conversation);
    expect(channel.postsUsed(one.conversation)).toBe(3);
    // A production sized for a 1-minute film: 1,750 posts, far past BUDGET_POSTS_MAX.
    expect(channel.raisePosts(one.conversation, 1_750)).toBe(1_750);
    expect(channel.budgetOfConversation(one.conversation)).toEqual({ posts: 1_750, tokens: null });
    expect(channel.budgetOfConversation(two.conversation)).toEqual({ posts: 3, tokens: null });
    for (let i = 3; i < 1_750; i += 1) post(one.conversation);
    expect([channel.postsUsed(one.conversation), channel.isEnded(one.conversation)]).toEqual([1_750, false]);
    expect(thrownBy(() => post(one.conversation))).toStrictEqual(
      new CallRefused(
        'conversation_ended',
        `conversation ${one.conversation} has ended (budget_exceeded): a-1's internal is not posted`,
      ),
    );
    expect(channel.isEnded(one.conversation)).toBe(true);
    // The other conversation still ends at its own three.
    for (let i = 0; i < 3; i += 1) post(two.conversation);
    expect(thrownBy(() => post(two.conversation))).toStrictEqual(
      new CallRefused(
        'conversation_ended',
        `conversation ${two.conversation} has ended (budget_exceeded): a-1's internal is not posted`,
      ),
    );
  });

  it('raisePosts never lowers a budget, leaves a tokens budget as it is, and throws for a conversation the channel does not hold', () => {
    const { channel } = setup();
    const budgeted = channel.postToConversation({
      from: 'user-1',
      kind: 'input',
      text: 'go',
      budget: { posts: 20, tokens: 5_000 },
    });
    expect(channel.raisePosts(budgeted.conversation, 19)).toBe(20);
    expect(channel.raisePosts(budgeted.conversation, 20)).toBe(20);
    expect(channel.budgetOfConversation(budgeted.conversation)).toEqual({ posts: 20, tokens: 5_000 });
    expect(channel.raisePosts(budgeted.conversation, 21)).toBe(21);
    expect(channel.budgetOfConversation(budgeted.conversation)).toEqual({ posts: 21, tokens: 5_000 });
    expect(() => channel.raisePosts('nope', 40)).toThrow(new Error('raisePosts: unknown conversation nope'));
    expect([channel.postsUsed('nope'), channel.budgetOfConversation('nope')]).toEqual([undefined, undefined]);
  });

  // docs/plans/archive/film-crew.md R29a; the short unit-test review of 80e54c15, R1-SEM-005.
  it("postResume posts one input from the record's user to the one member, in a new conversation with the default budget, carrying redelivered; it is logged, shown to the channel's watchers, and claims no user", () => {
    const { channel, inbox, join, logger } = setup();
    join('lead');
    join('editor');
    const seen: WatchEvent[] = [];
    channel.watchAll((e) => seen.push(e));
    logger.entries.length = 0;
    const message = channel.postResume({
      to: 'lead-1',
      user: 'alice',
      text: 'continue',
      savedAt: '2026-09-26T11:00:00.000Z',
      originalConversation: 'c0',
      originalMessage: 'c0',
    });
    expect(message).toEqual({
      id: 'id1',
      channel: 'main',
      conversation: 'id1',
      user: 'alice',
      from: 'alice',
      to: 'lead-1',
      kind: 'input',
      text: 'continue',
      at: AT,
      redelivered: { savedAt: '2026-09-26T11:00:00.000Z', originalConversation: 'c0', originalMessage: 'c0' },
    });
    // The one member, once, and no other.
    expect([box(inbox, 'lead-1'), box(inbox, 'editor-1')]).toEqual([
      [{ deliveryId: 'id2', message, traceparent: traceparent('id1', 2) }],
      [],
    ]);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'channel.posted',
        fields: {
          channel: 'main',
          id: 'id1',
          conversation: 'id1',
          from: 'alice',
          to: 'lead-1',
          kind: 'input',
          length: 8,
          redelivered: true,
        },
      },
    ]);
    expect(seen).toEqual([{ type: 'message', message }]);
    // Its own conversation, asked by alice, with the default budget; alice is not thereby online.
    expect([channel.askerOf('id1'), channel.budgetOfConversation('id1'), channel.heldConversations('lead-1')]).toEqual([
      'alice',
      { posts: 3, tokens: null },
      ['id1'],
    ]);
    expect(channel.users()).toEqual(['user-1']);
  });

  // The short code review of 80e54c15, R1-DESIGN-002: "before any other message" for a member whose deliveries queue.
  it('postResume to a persisted member held while its team launches goes to the head of its queue: released, it is given the resume input first and the message that waited before it after', async () => {
    const t = setup();
    const box: Delivery[] = [];
    const journalled: string[] = [];
    const lead = t.channel.join(
      'lead',
      {
        deliver: (d) => box.push(d),
        deliveryTimeoutMs: 1_000,
        journal: {
          fits: () => undefined,
          record: (d) => {
            journalled.push(`record ${d.deliveryId}`);
            return Promise.resolve();
          },
          resending: () => Promise.resolve(),
          acknowledged: () => Promise.resolve(),
          unacknowledged: () => undefined,
          left: () => undefined,
        },
      },
      { held: true },
    );
    // A user's message that arrived while the team was launching: recorded, waiting.
    const early = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'are you there?', to: lead });
    await vi.advanceTimersByTimeAsync(0);
    const resumed = t.channel.postResume({
      to: lead,
      user: 'alice',
      text: 'continue',
      savedAt: AT,
      originalConversation: 'c0',
      originalMessage: 'c0',
    });
    await vi.advanceTimersByTimeAsync(0);
    // Both recorded, as any delivery is, and neither given while the member is held.
    expect([journalled, box]).toEqual([['record id2', 'record id4'], []]);
    t.channel.release(lead);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.map((d) => [d.deliveryId, d.message.text])).toEqual([['id4', 'continue']]);
    t.channel.ack(lead, 'id4');
    await vi.advanceTimersByTimeAsync(0);
    expect(box.map((d) => d.message)).toEqual([resumed, early]);
  });

  it('postResume to a handle that is not on the channel throws UnknownHandle and posts nothing', () => {
    const { channel, join, logger, spans } = setup();
    join('lead');
    const seen: WatchEvent[] = [];
    channel.watchAll((e) => seen.push(e));
    logger.entries.length = 0;
    expect(
      thrownBy(() =>
        channel.postResume({
          to: 'nobody-1',
          user: 'alice',
          text: 'continue',
          savedAt: AT,
          originalConversation: 'c0',
          originalMessage: 'c0',
        }),
      ),
    ).toStrictEqual(new UnknownHandle('main', 'nobody-1'));
    expect([logger.entries, seen, spans, channel.askerOf('id1')]).toEqual([[], [], [], undefined]);
  });

  it('refuses an agent post past the per-conversation bound, ending its conversation budget_exceeded, counting each conversation separately (patterns-phase-3 R16)', () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');
    const one = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const two = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const internals = ['a-1', 'b-1', 'a-1'].map((from) =>
      channel.post({ from, kind: 'internal', text: 'x', conversation: one.conversation, parentSpanId: POST_SPAN }),
    );

    const refused = thrownBy(() =>
      channel.post({
        from: 'b-1',
        kind: 'internal',
        text: 'x',
        conversation: one.conversation,
        parentSpanId: POST_SPAN,
      }),
    );
    // A CallRefused, which the server answers 409 with its reason (R16): the reason the agent SDK acts on.
    expect(refused).toStrictEqual(
      new CallRefused(
        'conversation_ended',
        "conversation id1 has ended (budget_exceeded): b-1's internal is not posted",
      ),
    );
    expect([(refused as CallRefused).reason, (refused as CallRefused).message]).toEqual([
      'conversation_ended',
      "conversation_ended: conversation id1 has ended (budget_exceeded): b-1's internal is not posted",
    ]);
    expect(channel.isEnded(one.conversation)).toBe(true);
    expect(channel.isEnded(two.conversation)).toBe(false);
    expect(
      channel.post({ from: 'a-1', kind: 'output', text: 'x', conversation: two.conversation, parentSpanId: POST_SPAN }),
    ).toEqual({
      id: 'id13',
      channel: 'main',
      conversation: 'id4',
      user: 'user-1',
      from: 'a-1',
      to: 'user-1',
      kind: 'output',
      text: 'x',
      at: AT,
    });
    // The end is logged once, at error, with R18's fields (no message text, no user); the refused post is not logged.
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id4', conversation: 'id4', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id7', conversation: 'id1', from: 'a-1', to: null, kind: 'internal', length: 1 }),
      posted({ id: 'id9', conversation: 'id1', from: 'b-1', to: null, kind: 'internal', length: 1 }),
      posted({ id: 'id11', conversation: 'id1', from: 'a-1', to: null, kind: 'internal', length: 1 }),
      {
        level: 'error',
        event: 'channel.conversation_ended',
        fields: {
          channel: 'main',
          conversation: 'id1',
          reason: 'budget_exceeded',
          detail: 'conversation id1 reached its budget of 3 agent posts',
          error: new Error('budget_exceeded: conversation id1 reached its budget of 3 agent posts'),
        },
      },
      posted({ id: 'id13', conversation: 'id4', from: 'a-1', to: 'user-1', kind: 'output', length: 1 }),
    ]);
    // Deliveries made before the end stand (R18); the refused post made none, and the output goes to no agent.
    expect(inbox).toEqual(
      new Map([
        [
          'a-1',
          [
            { deliveryId: 'id2', message: one, traceparent: traceparent('id1', 2) },
            { deliveryId: 'id5', message: two, traceparent: traceparent('id4', 5) },
            { deliveryId: 'id10', message: internals[1], traceparent: traceparent('id1', 8) },
          ],
        ],
        [
          'b-1',
          [
            { deliveryId: 'id3', message: one, traceparent: traceparent('id1', 3) },
            { deliveryId: 'id6', message: two, traceparent: traceparent('id4', 6) },
            { deliveryId: 'id8', message: internals[0], traceparent: traceparent('id1', 7) },
            { deliveryId: 'id12', message: internals[2], traceparent: traceparent('id1', 9) },
          ],
        ],
      ]),
    );
  });

  it("carries a tool call's start and end to its conversation's watchers and the channel's, delivering it to no agent and logging nothing (portal-agent-activity R3)", () => {
    const { channel, join, inbox, events, logger } = setup();
    const a = join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const other = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'and this' });
    const otherEvents: ConversationEvent[] = [];
    const channelEvents: WatchEvent[] = [];
    channel.watch(user.conversation, (e) => events.push(e));
    channel.watch(other.conversation, (e) => otherEvents.push(e));
    channel.watchAll((e) => channelEvents.push(e));
    const delivered = present(inbox.get(a), "a-1's inbox").length;
    const logged = [...logger.entries];
    const ids = { handle: a, conversation: user.conversation, call: '0123456789abcdef', module: 'm', tool: 'generate' };
    const start = { type: 'tool_start', ...ids, summary: 'aspect square', at: AT } as const;
    // Its progress between the two (image-generation R25) goes to the same watchers, by the same path.
    const progress = { type: 'tool_progress', ...ids, step: 1, total: 4, elapsedMs: 900, at: AT } as const;
    const done = { type: 'tool_done', ...ids, at: AT, durationMs: 1_500, outcome: 'ok' } as const;
    channel.publishTool(start);
    channel.publishTool(progress);
    channel.publishTool(done);
    expect([events, channelEvents, otherEvents]).toEqual([[start, progress, done], [start, progress, done], []]);
    expect([present(inbox.get(a), "a-1's inbox").length, logger.entries]).toEqual([delivered, logged]);
  });

  it("keeps each open tool call's start and newest progress for a watcher that comes later, until its end (live-reconnect R7)", () => {
    const { channel, join } = setup();
    const a = join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const ids = { handle: a, conversation: user.conversation, module: 'm', tool: 'generate' };
    const start = (call: string) => ({ type: 'tool_start', ...ids, call, summary: 'aspect square', at: AT }) as const;
    const progress = (call: string, step: number) =>
      ({ type: 'tool_progress', ...ids, call, step, total: 4, elapsedMs: step * 100, at: AT }) as const;
    expect(channel.openTools()).toEqual([]);
    channel.publishTool(start('c1'));
    channel.publishTool(start('c2'));
    channel.publishTool(progress('c1', 1));
    channel.publishTool(progress('c1', 2));
    // A progress of a call never started is no open call.
    channel.publishTool(progress('c9', 1));
    expect(channel.openTools()).toEqual([start('c1'), progress('c1', 2), start('c2')]);
    channel.publishTool({ type: 'tool_done', ...ids, call: 'c1', at: AT, durationMs: 1_500, outcome: 'ok' });
    expect(channel.openTools()).toEqual([start('c2')]);
  });

  it('gives a watcher that comes in the middle of a model call none of its earlier words, only what is written from then on: the daemon keeps no replay buffer (a page reloaded in the middle of a reply)', () => {
    const { channel, join } = setup();
    const a = join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const ids = { handle: a, conversation: user.conversation, call: '0123456789abcdef' };
    channel.publishModelStart({ type: 'model_start', ...ids, model: 'm' });
    channel.publishModel({ type: 'model_delta', ...ids, seq: 0, part: 'text', text: 'Plants need ' });
    // A watcher of the channel and one of the conversation come now, as a page that was loaded again does.
    const channelWatcher: WatchEvent[] = [];
    const conversationWatcher: { readonly type: string }[] = [];
    channel.watchAll((e) => channelWatcher.push(e));
    channel.watch(user.conversation, (e) => conversationWatcher.push(e));
    // The channel keeps the tool calls open now for such a watcher (live-reconnect R7), and no word of a model call.
    expect([channelWatcher, conversationWatcher, channel.openTools()]).toEqual([[], [], []]);
    channel.publishModel({ type: 'model_delta', ...ids, seq: 1, part: 'text', text: 'light.' });
    expect(channelWatcher.map((e) => (e.type === 'model_delta' ? e.text : e.type))).toEqual(['light.']);
    expect(conversationWatcher.map((e) => e.type)).toEqual(['model_delta']);
  });

  it("carries an agent's status to watchers without delivering it to agents or counting toward the bound", () => {
    const { channel, join, inbox, events, logger } = setup();
    join('a');
    join('b');
    const channelEvents: WatchEvent[] = [];
    channel.watchAll((e) => channelEvents.push(e));
    const online = channel.post({ from: 'a-1', kind: 'status', text: 'Hi' });
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));
    const statuses = [0, 1, 2, 3, 4, 5].map(() =>
      channel.post({ from: 'a-1', kind: 'status', text: 'working', conversation: user.conversation }),
    );
    // Six statuses, and agent messages are still allowed: statuses don't count toward the bound of 3.
    const output = channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'x',
      conversation: user.conversation,
      parentSpanId: POST_SPAN,
    });

    expect(online).toEqual({
      id: 'id1',
      channel: 'main',
      conversation: null,
      from: 'a-1',
      to: null,
      kind: 'status',
      text: 'Hi',
      at: AT,
    });
    /** The status a-1 posted in the conversation with this id. */
    const working = (id: string) => ({
      id,
      channel: 'main',
      conversation: 'id2',
      user: 'user-1',
      from: 'a-1',
      to: null,
      kind: 'status',
      text: 'working',
      at: AT,
    });
    expect(statuses).toEqual(['id5', 'id6', 'id7', 'id8', 'id9', 'id10'].map(working));
    expect(output).toEqual({
      id: 'id11',
      channel: 'main',
      conversation: 'id2',
      user: 'user-1',
      from: 'a-1',
      to: 'user-1',
      kind: 'output',
      text: 'x',
      at: AT,
    });
    // Each agent holds only the input: no status, its sender's or another's, and no output reaches an agent.
    expect(inbox.get('a-1')).toEqual([{ deliveryId: 'id3', message: user, traceparent: traceparent('id2', 2) }]);
    expect(inbox.get('b-1')).toEqual([{ deliveryId: 'id4', message: user, traceparent: traceparent('id2', 3) }]);
    expect(events).toEqual([
      ...statuses.map((message) => ({ type: 'message', message, working: ['a-1', 'b-1'] })),
      { type: 'message', message: output, working: ['a-1', 'b-1'] },
    ]);
    expect(channelEvents).toEqual([
      { type: 'message', message: online },
      { type: 'message', message: user },
      ...statuses.map((message) => ({ type: 'message', message })),
      { type: 'message', message: output },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      statusLogged('a-1', null, 'Hi'),
      posted({ id: 'id2', conversation: 'id2', from: 'user-1', to: null, kind: 'input', length: 2 }),
      ...[1, 2, 3, 4, 5, 6].map(() => statusLogged('a-1', 'id2', 'working')),
      posted({ id: 'id11', conversation: 'id2', from: 'a-1', to: 'user-1', kind: 'output', length: 1 }),
    ]);
  });

  it('refuses a status that is addressed, from a non-member, or for an unknown conversation, posting nothing', () => {
    const { channel, join, logger } = setup();
    join('a');
    const events: WatchEvent[] = [];
    channel.watchAll((e) => events.push(e));
    expect(thrownBy(() => channel.post({ from: 'a-1', kind: 'status', text: 'x', to: 'a-1' }))).toStrictEqual(
      new ChannelRequestInvalid('a status message is not addressed to anyone'),
    );
    expect(thrownBy(() => channel.post({ from: 'ghost-1', kind: 'status', text: 'x' }))).toStrictEqual(
      new ChannelRequestInvalid('ghost-1 is not on channel "main"'),
    );
    expect(
      thrownBy(() => channel.post({ from: 'a-1', kind: 'status', text: 'x', conversation: 'nope' })),
    ).toStrictEqual(new ChannelRequestInvalid('unknown conversation nope'));
    expect(events).toEqual([]);
    expect(logger.entries).toEqual([USER_ONLINE, joined('a-1')]);
  });

  it('refuses to address an agent that is not on the channel, or oneself', () => {
    const { channel, join, inbox, logger, spans } = setup();
    join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const seen: WatchEvent[] = [];
    channel.watchAll((e) => seen.push(e));
    const error = thrownBy(() =>
      channel.postToConversation({ from: 'user-1', kind: 'input', text: 'x', to: 'ghost-1' }),
    );
    expect(error).toStrictEqual(new UnknownHandle('main', 'ghost-1'));
    expect((error as Error).message).toBe('no agent "ghost-1" on channel "main"');
    expect(
      thrownBy(() =>
        channel.post({
          from: 'a-1',
          kind: 'internal',
          text: 'x',
          conversation: user.conversation,
          to: 'a-1',
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toStrictEqual(new ChannelRequestInvalid(`a-1 cannot address a message to itself: ${SELF_RULE}`));
    // Neither refusal posted anything: no delivery, no record, no event, no span.
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
    expect(seen).toEqual([]);
    expect(spans).toEqual([]);
    // Nor took an id, or a post of a-1's budget of 3: its next three posts are id3 to id5, and each is posted.
    const next = [1, 2, 3].map(
      () =>
        channel.post({
          from: 'a-1',
          kind: 'internal',
          text: 'y',
          conversation: user.conversation,
          parentSpanId: POST_SPAN,
        }).id,
    );
    expect(next).toEqual(['id3', 'id4', 'id5']);
  });

  it('does not deliver an agent its own message, and reports it to watchers with the working set', () => {
    const { channel, inbox, join, events, logger } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));

    const reply = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'b, take half',
      conversation: user.conversation,
      parentSpanId: POST_SPAN,
    });

    expect(reply).toEqual({
      id: 'id4',
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from: 'a-1',
      to: null,
      kind: 'internal',
      text: 'b, take half',
      at: AT,
    });
    expect(inbox.get('a-1')).toEqual([{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]);
    expect(inbox.get('b-1')).toEqual([
      { deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) },
      { deliveryId: 'id5', message: reply, traceparent: traceparent('id1', 4) },
    ]);
    expect(events).toEqual([{ type: 'message', message: reply, working: ['a-1', 'b-1'] }]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id4', conversation: 'id1', from: 'a-1', to: null, kind: 'internal', length: 12 }),
    ]);
  });

  it('an agent stops working on a conversation when it acks its last delivery there', () => {
    const { channel, inbox, join, events, logger, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));

    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);

    // Neither replied, so the harness answers the user before the status that shows nobody working.
    expect(events).toEqual([
      { type: 'status', conversation: user.conversation, working: ['b-1'] },
      {
        type: 'message',
        working: [],
        message: {
          id: 'id4',
          channel: 'main',
          conversation: user.conversation,
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 received it but said nothing\n- b-1 received it but said nothing',
          at: AT,
        },
      },
      { type: 'status', conversation: user.conversation, working: [] },
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      noReply('id1', { 'a-1': 'received it but said nothing', 'b-1': 'received it but said nothing' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      deliverySpan('id1', 3, span(1), 'b-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  // Working is holding any pending delivery in the conversation (Channel.working): an agent that acks one of two it
  // holds there works on, and the harness does not answer until it acks the other.
  it('an agent holding two deliveries in a conversation still works on it after acking one, and the harness waits', () => {
    const { channel, inbox, join, events, logger } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    // b-1's internal to everyone reaches a-1, which then holds two deliveries in the conversation.
    const note = channel.post({
      from: 'b-1',
      kind: 'internal',
      text: 'a, look',
      conversation: user.conversation,
      parentSpanId: POST_SPAN,
    });
    channel.watch(user.conversation, (e) => events.push(e));
    expect(inbox).toEqual(
      new Map([
        [
          'a-1',
          [
            { deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) },
            { deliveryId: 'id5', message: note, traceparent: traceparent('id1', 4) },
          ],
        ],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );

    channel.ack('a-1', 'id2');
    expect(channel.working('id1')).toEqual(['a-1', 'b-1']);
    channel.ack('a-1', 'id5');
    expect(channel.working('id1')).toEqual(['b-1']);
    channel.ack('b-1', 'id3');

    expect(events).toEqual([
      { type: 'status', conversation: 'id1', working: ['a-1', 'b-1'] },
      { type: 'status', conversation: 'id1', working: ['b-1'] },
      {
        type: 'message',
        working: [],
        message: {
          id: 'id6',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 received it but said nothing\n- b-1 received it but said nothing',
          at: AT,
        },
      },
      { type: 'status', conversation: 'id1', working: [] },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id4', conversation: 'id1', from: 'b-1', to: null, kind: 'internal', length: 7 }),
      noReply('id1', { 'a-1': 'received it but said nothing', 'b-1': 'received it but said nothing' }),
    ]);
  });

  it('keeps conversations separate: work in one does not count in another', () => {
    const { channel, inbox, join, logger, spans } = setup();
    join('a');
    const one = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'one' });
    const two = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'two' });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);

    expect(channel.working(one.conversation)).toEqual([]);
    expect(channel.working(two.conversation)).toEqual(['a-1']);
    expect(inbox).toEqual(
      new Map([
        [
          'a-1',
          [
            { deliveryId: 'id2', message: one, traceparent: traceparent('id1', 2) },
            { deliveryId: 'id4', message: two, traceparent: traceparent('id3', 4) },
          ],
        ],
      ]),
    );
    // Only conversation one is concluded: its delivery and its own span end, and the harness answers it alone.
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 3 }),
      posted({ id: 'id3', conversation: 'id3', from: 'user-1', to: null, kind: 'input', length: 3 }),
      noReply('id1', { 'a-1': 'received it but said nothing' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('rejects an ack for a delivery the agent does not hold', () => {
    const { channel, inbox, join, logger, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const bDelivery = firstDelivery(inbox, 'b-1').deliveryId;
    expect(bDelivery).toBe('id3');

    expect(
      thrownBy(() => {
        channel.ack('a-1', bDelivery);
      }),
    ).toStrictEqual(new ChannelRequestInvalid('a-1 holds no delivery id3'));
    channel.ack('b-1', bDelivery);
    expect(
      thrownBy(() => {
        channel.ack('b-1', bDelivery);
      }),
    ).toStrictEqual(new ChannelRequestInvalid('b-1 holds no delivery id3'));
    // Neither refusal acked anything: b-1's own ack alone ended a span, and a-1 still holds its delivery.
    expect(channel.working('id1')).toEqual(['a-1']);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
    expect(spans).toEqual([deliverySpan('id1', 3, span(1), 'b-1', 'ok', null)]);
  });

  it.each([
    ['a non-member', 'ghost-1', 'id1', 'ghost-1 is not on channel "main"'],
    ['an unknown conversation', 'a-1', 'nope', 'unknown conversation nope'],
    ['a missing conversation', 'a-1', undefined, 'unknown conversation undefined'],
  ] as const)('rejects a post from %s', (_, from, conversation, message) => {
    const { channel, join, inbox, logger, spans } = setup();
    join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    expect(
      thrownBy(() =>
        channel.post({
          from,
          kind: 'output',
          text: 'x',
          parentSpanId: POST_SPAN,
          ...(conversation === undefined ? {} : { conversation }),
        }),
      ),
    ).toStrictEqual(new ChannelRequestInvalid(message));
    // Nothing posted: no delivery, no record, no span.
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
    expect(spans).toEqual([]);
    // No id taken and no post counted: a-1's three posts the budget allows are id3 to id5, and each is posted.
    const next = [1, 2, 3].map(
      () =>
        channel.post({
          from: 'a-1',
          kind: 'internal',
          text: 'y',
          conversation: user.conversation,
          parentSpanId: POST_SPAN,
        }).id,
    );
    expect(next).toEqual(['id3', 'id4', 'id5']);
  });

  it('a leaving agent stops counting as working, and conversation watchers see it leave', () => {
    const { channel, join, events, logger, inbox, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));

    channel.leave('a-1', 'container exited with code 1');

    expect(events).toEqual([
      {
        type: 'agent_left',
        conversation: user.conversation,
        agent: 'a-1',
        detail: 'container exited with code 1',
        working: ['b-1'],
      },
    ]);
    expect(channel.isMember('a-1')).toBe(false);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      {
        level: 'info',
        event: 'channel.left',
        fields: {
          channel: 'main',
          handle: 'a-1',
          detail: 'container exited with code 1',
          abandoned: ['id1'],
        },
      },
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    // b-1 still works on it: the leaver's delivery ends, the conversation does not.
    expect(spans).toEqual([deliverySpan('id1', 2, span(1), 'a-1', 'error', 'agent_left')]);
  });

  it('expires a delivery held past its bound, logs it as an error, reports the agent, and updates watchers', () => {
    const { channel, join, timeouts, logger, inbox, events, spans } = setup();
    join('slow', 500);
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));

    vi.advanceTimersByTime(499);
    expect(timeouts).toEqual([]);
    vi.advanceTimersByTime(1);

    const delivery = { deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) };
    expect(inbox.get('slow-1')).toEqual([delivery]);
    expect(timeouts).toEqual([{ channel: 'main', handle: 'slow-1', delivery }]);
    expect(channel.working(user.conversation)).toEqual([]);
    expect(events).toEqual([
      {
        type: 'message',
        working: [],
        message: {
          id: 'id3',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- slow-1 did not finish in time',
          at: AT,
        },
      },
      { type: 'status', conversation: 'id1', working: [] },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('slow-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      {
        level: 'error',
        event: 'channel.delivery_timeout',
        fields: {
          channel: 'main',
          handle: 'slow-1',
          deliveryId: 'id2',
          conversation: 'id1',
          error: new Error('slow-1 did not ack delivery id2 within its bound'),
        },
      },
      {
        level: 'info',
        event: 'channel.no_reply',
        fields: { channel: 'main', conversation: 'id1', to: 'user-1', agents: { 'slow-1': 'did not finish in time' } },
      },
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'slow-1', 'error', 'expired'),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('an acked delivery never expires', () => {
    const { channel, join, timeouts, inbox, logger, spans } = setup();
    join('a', 500);
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    // The ack cleared the delivery's bound: no timer is left to fire.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5_000);
    expect(timeouts).toEqual([]);
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    // No delivery_timeout: the ack's no_reply is the last record.
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      noReply('id1', { 'a-1': 'received it but said nothing' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('a channel watcher sees joins, every message of every kind and conversation, and leaves', () => {
    const { channel, join, inbox, logger, spans } = setup();
    const seen: WatchEvent[] = [];
    const unwatch = channel.watchAll((e) => seen.push(e));
    join('a');
    const one = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'one' });
    const note = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'thinking',
      conversation: one.conversation,
      parentSpanId: POST_SPAN,
    });
    const status = channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: one.conversation });
    const two = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'two', to: 'a-1' });
    const reply = channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'done',
      conversation: two.conversation,
      parentSpanId: POST_SPAN,
    });
    channel.leave('a-1', 'bye');
    unwatch();
    join('b');

    // Every kind: an input, an internal, a status, an addressed input and an output, then the harness's output.
    expect(seen).toEqual([
      { type: 'agent_joined', agent: 'a-1' },
      { type: 'message', message: one },
      { type: 'message', message: note },
      { type: 'message', message: status },
      { type: 'message', message: two },
      { type: 'message', message: reply },
      { type: 'agent_left', agent: 'a-1', detail: 'bye' },
      // a-1 left holding conversation one, which nobody had answered: the harness answers it
      // (before conversation watchers hear of the leave; the channel watcher heard it first).
      {
        type: 'message',
        message: {
          id: 'id8',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 left the channel before replying (bye)',
          at: AT,
        },
      },
    ]);
    expect(inbox).toEqual(
      new Map([
        [
          'a-1',
          [
            { deliveryId: 'id2', message: one, traceparent: traceparent('id1', 2) },
            { deliveryId: 'id6', message: two, traceparent: traceparent('id5', 4) },
          ],
        ],
        ['b-1', []],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 3 }),
      posted({ id: 'id3', conversation: 'id1', from: 'a-1', to: null, kind: 'internal', length: 8 }),
      statusLogged('a-1', 'id1', 'ok'),
      posted({ id: 'id5', conversation: 'id5', from: 'user-1', to: 'a-1', kind: 'input', length: 3 }),
      posted({ id: 'id7', conversation: 'id5', from: 'a-1', to: 'user-1', kind: 'output', length: 4 }),
      left('a-1', 'bye', ['id1', 'id5']),
      noReply('id1', { 'a-1': 'left the channel before replying (bye)' }),
      joined('b-1'),
    ]);
    // Both deliveries end with the leave; conversation one unanswered, two answered by a-1's output.
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'error', 'agent_left'),
      deliverySpan('id5', 4, span(3), 'a-1', 'error', 'agent_left'),
      conversationSpan('id1', 1, 'error', 'unanswered'),
      conversationSpan('id5', 3, 'ok', null),
    ]);
  });

  it('stops notifying a conversation watcher after it unsubscribes', () => {
    const { channel, join, events, inbox, logger, spans } = setup();
    join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const unwatch = channel.watch(user.conversation, (e) => events.push(e));
    unwatch();
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    expect(events).toEqual([]);
    // The ack still concluded the conversation: only the unsubscribed watcher heard none of it.
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      noReply('id1', { 'a-1': 'received it but said nothing' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });
});

describe('user identity on every conversation message', () => {
  it('carries the user who started the conversation on every message in it, however many agents it passes through', () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'ask b', to: 'a-1' });
    const status = channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: input.conversation });
    const task = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'Say: hi',
      conversation: input.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });
    const broadcast = channel.post({
      from: 'b-1',
      kind: 'internal',
      text: 'anyone?',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    const reply = channel.post({
      from: 'b-1',
      kind: 'output',
      text: 'hi',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });

    /** A message of conversation id1, whose user is user-1, whoever sent it. */
    const inConversation = (m: { id: string; from: string; to: string | null; kind: string; text: string }) => ({
      ...m,
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      at: AT,
    });
    expect([input, status, task, broadcast, reply]).toEqual([
      inConversation({ id: 'id1', from: 'user-1', to: 'a-1', kind: 'input', text: 'ask b' }),
      inConversation({ id: 'id3', from: 'a-1', to: null, kind: 'status', text: 'ok' }),
      inConversation({ id: 'id4', from: 'a-1', to: 'b-1', kind: 'internal', text: 'Say: hi' }),
      inConversation({ id: 'id6', from: 'b-1', to: null, kind: 'internal', text: 'anyone?' }),
      inConversation({ id: 'id8', from: 'b-1', to: 'user-1', kind: 'output', text: 'hi' }),
    ]);
    // The delegated task reached b-1, and b-1's broadcast a-1, with the user it started with.
    expect(inbox.get('a-1')).toEqual([
      { deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) },
      { deliveryId: 'id7', message: broadcast, traceparent: traceparent('id1', 4) },
    ]);
    expect(inbox.get('b-1')).toEqual([{ deliveryId: 'id5', message: task, traceparent: traceparent('id1', 3) }]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'a-1', kind: 'input', length: 5 }),
      statusLogged('a-1', 'id1', 'ok'),
      posted({ id: 'id4', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 7 }),
      posted({ id: 'id6', conversation: 'id1', from: 'b-1', to: null, kind: 'internal', length: 7 }),
      posted({ id: 'id8', conversation: 'id1', from: 'b-1', to: 'user-1', kind: 'output', length: 2 }),
    ]);
    // The three deliveries are unacked: each one's bound is armed, on the fake clock.
    expect(vi.getTimerCount()).toBe(3);
  });

  it("keeps two users apart when both talk at once: each message carries its own conversation's user", () => {
    const { channel, inbox, join, logger } = setup();
    join('a');
    join('b');
    const alice = channel.claimUser('alice');
    const one = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'mine' });
    const two = channel.postToConversation({ from: alice.id, kind: 'input', text: 'hers' });
    // Interleaved, the later conversation first, so neither the last conversation begun nor the last user claimed is
    // the right user for every message: a status, an internal and an output in each.
    const posts = [
      channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: two.conversation }),
      channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: one.conversation }),
      channel.post({
        from: 'a-1',
        kind: 'internal',
        text: 'b, hers',
        conversation: two.conversation,
        to: 'b-1',
        parentSpanId: POST_SPAN,
      }),
      channel.post({
        from: 'a-1',
        kind: 'internal',
        text: 'b, mine',
        conversation: one.conversation,
        to: 'b-1',
        parentSpanId: POST_SPAN,
      }),
      channel.post({
        from: 'b-1',
        kind: 'output',
        text: 'for you',
        conversation: one.conversation,
        parentSpanId: POST_SPAN,
      }),
      channel.post({
        from: 'b-1',
        kind: 'output',
        text: 'for her',
        conversation: two.conversation,
        parentSpanId: POST_SPAN,
      }),
    ];

    /** A message on channel main, at AT. */
    const message = (m: {
      id: string;
      conversation: string;
      user: string;
      from: string;
      to: string | null;
      kind: string;
      text: string;
    }) => ({ ...m, channel: 'main', at: AT });
    expect([one, two]).toEqual([
      message({
        id: 'id1',
        conversation: 'id1',
        user: 'user-1',
        from: 'user-1',
        to: null,
        kind: 'input',
        text: 'mine',
      }),
      message({ id: 'id4', conversation: 'id4', user: 'alice', from: 'alice', to: null, kind: 'input', text: 'hers' }),
    ]);
    expect(posts).toEqual([
      message({ id: 'id7', conversation: 'id4', user: 'alice', from: 'a-1', to: null, kind: 'status', text: 'ok' }),
      message({ id: 'id8', conversation: 'id1', user: 'user-1', from: 'a-1', to: null, kind: 'status', text: 'ok' }),
      message({
        id: 'id9',
        conversation: 'id4',
        user: 'alice',
        from: 'a-1',
        to: 'b-1',
        kind: 'internal',
        text: 'b, hers',
      }),
      message({
        id: 'id11',
        conversation: 'id1',
        user: 'user-1',
        from: 'a-1',
        to: 'b-1',
        kind: 'internal',
        text: 'b, mine',
      }),
      message({
        id: 'id13',
        conversation: 'id1',
        user: 'user-1',
        from: 'b-1',
        to: 'user-1',
        kind: 'output',
        text: 'for you',
      }),
      message({
        id: 'id14',
        conversation: 'id4',
        user: 'alice',
        from: 'b-1',
        to: 'alice',
        kind: 'output',
        text: 'for her',
      }),
    ]);
    // Each delivery carries its own conversation's message: the inputs to both agents, the internals to b-1 alone.
    expect(inbox.get('a-1')).toEqual([
      { deliveryId: 'id2', message: one, traceparent: traceparent('id1', 2) },
      { deliveryId: 'id5', message: two, traceparent: traceparent('id4', 5) },
    ]);
    expect(inbox.get('b-1')).toEqual([
      { deliveryId: 'id3', message: one, traceparent: traceparent('id1', 3) },
      { deliveryId: 'id6', message: two, traceparent: traceparent('id4', 6) },
      { deliveryId: 'id10', message: posts[2], traceparent: traceparent('id4', 7) },
      { deliveryId: 'id12', message: posts[3], traceparent: traceparent('id1', 8) },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      userOnline('alice'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 4 }),
      posted({ id: 'id4', conversation: 'id4', from: 'alice', to: null, kind: 'input', length: 4 }),
      statusLogged('a-1', 'id4', 'ok'),
      statusLogged('a-1', 'id1', 'ok'),
      posted({ id: 'id9', conversation: 'id4', from: 'a-1', to: 'b-1', kind: 'internal', length: 7 }),
      posted({ id: 'id11', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 7 }),
      posted({ id: 'id13', conversation: 'id1', from: 'b-1', to: 'user-1', kind: 'output', length: 7 }),
      posted({ id: 'id14', conversation: 'id4', from: 'b-1', to: 'alice', kind: 'output', length: 7 }),
    ]);
    // The six deliveries are unacked: each one's bound is armed, on the fake clock.
    expect(vi.getTimerCount()).toBe(6);
  });

  it('a status with no conversation (a presence, like "Hi") carries no user', () => {
    const { channel, join, logger } = setup();
    join('a');
    // Strict: a `user` key, even undefined, would fail.
    expect(channel.post({ from: 'a-1', kind: 'status', text: 'Hi' })).toStrictEqual({
      id: 'id1',
      channel: 'main',
      conversation: null,
      from: 'a-1',
      to: null,
      kind: 'status',
      text: 'Hi',
      at: AT,
    });
    expect(logger.entries).toEqual([USER_ONLINE, joined('a-1'), statusLogged('a-1', null, 'Hi')]);
  });
});

describe('the harness reply when no agent answers', () => {
  it("reports each agent's pass reason, once, and logs it", () => {
    const { channel, inbox, join, events, logger, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'translate this' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.post({ from: 'a-1', kind: 'status', text: 'pass: not my role', conversation: user.conversation });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    channel.post({ from: 'b-1', kind: 'status', text: 'pass', conversation: user.conversation });
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);
    channel.concludeIfUnanswered(user.conversation);

    /** A status of conversation id1 from `from`. */
    const status = (id: string, from: string, text: string) => ({
      id,
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from,
      to: null,
      kind: 'status',
      text,
      at: AT,
    });
    // One reply, after the last ack; the later concludeIfUnanswered adds nothing.
    expect(events).toEqual([
      { type: 'message', message: status('id4', 'a-1', 'pass: not my role'), working: ['a-1', 'b-1'] },
      { type: 'status', conversation: 'id1', working: ['b-1'] },
      { type: 'message', message: status('id5', 'b-1', 'pass'), working: ['b-1'] },
      {
        type: 'message',
        working: [],
        message: {
          id: 'id6',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 passed: not my role\n- b-1 passed',
          at: AT,
        },
      },
      { type: 'status', conversation: 'id1', working: [] },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 14 }),
      {
        level: 'info',
        event: 'channel.status',
        fields: { channel: 'main', from: 'a-1', conversation: 'id1', text: 'pass: not my role' },
      },
      {
        level: 'info',
        event: 'channel.status',
        fields: { channel: 'main', from: 'b-1', conversation: 'id1', text: 'pass' },
      },
      {
        level: 'info',
        event: 'channel.no_reply',
        fields: {
          channel: 'main',
          conversation: 'id1',
          to: 'user-1',
          agents: { 'a-1': 'pass: not my role', 'b-1': 'pass' },
        },
      },
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      deliverySpan('id1', 3, span(1), 'b-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('says an agent worked on it but sent no reply when it said ok and nothing reached the user', () => {
    const { channel, inbox, join, events, logger, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: 'a-1' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: user.conversation });
    const task = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'Say: go',
      conversation: user.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    channel.post({ from: 'b-1', kind: 'status', text: 'pass: cannot', conversation: user.conversation });
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);

    expect(events.filter((e) => e.type === 'message' && e.message.from === 'asha')).toEqual([
      {
        type: 'message',
        working: [],
        message: {
          id: 'id7',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 worked on it but sent you no reply\n- b-1 passed: cannot',
          at: AT,
        },
      },
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id5', message: task, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'a-1', kind: 'input', length: 2 }),
      statusLogged('a-1', 'id1', 'ok'),
      posted({ id: 'id4', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 7 }),
      statusLogged('b-1', 'id1', 'pass: cannot'),
      noReply('id1', { 'a-1': 'worked on it but sent you no reply', 'b-1': 'pass: cannot' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'ok', null),
      deliverySpan('id1', 3, POST_SPAN, 'b-1', 'ok', null),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('stays quiet when an agent replied, even after everyone finishes', () => {
    const { channel, inbox, join, events, logger, spans } = setup();
    join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'done',
      conversation: user.conversation,
      parentSpanId: POST_SPAN,
    });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    channel.concludeIfUnanswered(user.conversation);
    expect(events).toEqual([
      {
        type: 'message',
        message: {
          id: 'id3',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'a-1',
          to: 'user-1',
          kind: 'output',
          text: 'done',
          at: AT,
        },
        working: ['a-1'],
      },
      { type: 'status', conversation: 'id1', working: [] },
    ]);
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    // No channel.no_reply, and the conversation ends ok.
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id3', conversation: 'id1', from: 'a-1', to: 'user-1', kind: 'output', length: 4 }),
    ]);
    expect(spans).toEqual([deliverySpan('id1', 2, span(1), 'a-1', 'ok', null), conversationSpan('id1', 1, 'ok', null)]);
  });

  it('does not answer while an agent is still working', () => {
    const { channel, inbox, join, events, logger, spans } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    channel.concludeIfUnanswered(user.conversation);
    // Only a-1's ack, as a status: no message, the harness's reply least of all.
    expect(events).toEqual([{ type: 'status', conversation: 'id1', working: ['b-1'] }]);
    expect(channel.working(user.conversation)).toEqual(['b-1']);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: user, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
    // a-1's delivery ended; the conversation's span is still open.
    expect(spans).toEqual([deliverySpan('id1', 2, span(1), 'a-1', 'ok', null)]);
    // b-1's delivery is unacked: its bound is armed, on the fake clock.
    expect(vi.getTimerCount()).toBe(1);
  });

  it('answers at once a message that no agent received', () => {
    const { channel, events, logger, spans } = setup('empty');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'anyone?' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.concludeIfUnanswered(user.conversation);
    const expected: ConversationEvent[] = [
      {
        type: 'message',
        working: [],
        message: {
          id: 'id2',
          channel: 'empty',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent on channel "empty" received this, so nobody could answer it.',
          at: AT,
        },
      },
    ];
    expect(events).toEqual(expected);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'channel.user_online', fields: { channel: 'empty', user: 'user-1' } },
      {
        level: 'info',
        event: 'channel.posted',
        fields: {
          channel: 'empty',
          id: 'id1',
          conversation: 'id1',
          from: 'user-1',
          to: null,
          kind: 'input',
          length: 7,
        },
      },
      {
        level: 'info',
        event: 'channel.no_reply',
        fields: { channel: 'empty', conversation: 'id1', to: 'user-1', agents: {} },
      },
    ]);
    expect(spans).toEqual([
      {
        traceId: traceIdFor('id1'),
        spanId: span(1),
        parentSpanId: null,
        name: 'asha.conversation',
        kind: 'conversation',
        channel: 'empty',
        handle: 'asha',
        start: AT,
        end: AT,
        status: 'error',
        reason: 'unanswered',
      },
    ]);
  });

  it('when the last agent leaves unanswered, a conversation watcher gets the harness reply before the leave', () => {
    const { channel, join, events, inbox, logger, spans } = setup();
    join('a');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.watch(user.conversation, (e) => events.push(e));
    channel.leave('a-1', 'container exited with code 1');
    expect(events).toEqual([
      {
        type: 'message',
        working: [],
        message: {
          id: 'id3',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- a-1 left the channel before replying (container exited with code 1)',
          at: AT,
        },
      },
      {
        type: 'agent_left',
        conversation: user.conversation,
        agent: 'a-1',
        detail: 'container exited with code 1',
        working: [],
      },
    ]);
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: user, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      left('a-1', 'container exited with code 1', ['id1']),
      noReply('id1', { 'a-1': 'left the channel before replying (container exited with code 1)' }),
    ]);
    expect(spans).toEqual([
      deliverySpan('id1', 2, span(1), 'a-1', 'error', 'agent_left'),
      conversationSpan('id1', 1, 'error', 'unanswered'),
    ]);
  });

  it('refuses an unknown conversation loudly', () => {
    const { channel, logger } = setup();
    expect(
      thrownBy(() => {
        channel.concludeIfUnanswered('nope');
      }),
    ).toStrictEqual(new Error('concludeIfUnanswered: unknown conversation nope'));
    expect(logger.entries).toEqual([USER_ONLINE]);
  });

  it('noReplyText lists agents in the order they received the message', () => {
    expect(
      noReplyText(
        'main',
        new Map([
          ['b-1', 'pass: busy'],
          ['a-1', 'did not finish in time'],
        ]),
      ),
    ).toBe('No agent could answer this:\n- b-1 passed: busy\n- a-1 did not finish in time');
  });

  // A pass is exactly "pass" or "pass: <reason>" (the SDK's passStatus, the channel's passStatusText). Any other status
  // that only begins with those letters is the agent's own last word, shown as it posted it (R2-SEM-046).
  it.each([
    ['pass', '- a-1 passed'],
    ['pass: busy', '- a-1 passed: busy'],
    ['passing it to b-1', '- a-1 passing it to b-1'],
    ['password reset sent', '- a-1 password reset sent'],
  ])('noReplyText reads the last status %j as the line %j', (last, line) => {
    expect(noReplyText('main', new Map([['a-1', last]]))).toBe(`No agent could answer this:\n${line}`);
  });

  // Receipt order, not code-unit order: b-1 receives the input addressed to it, then a-1 b-1's internal (R2-SEM-049).
  it('the harness reply lists the agents in the order they received the message, not by name', () => {
    const { channel, inbox, join, events, logger } = setup();
    join('a');
    join('b');
    const user = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: 'b-1' });
    channel.watch(user.conversation, (e) => events.push(e));
    const internal = channel.post({
      from: 'b-1',
      kind: 'internal',
      text: 'a, yours',
      conversation: user.conversation,
      to: 'a-1',
      parentSpanId: POST_SPAN,
    });
    const status = channel.post({ from: 'b-1', kind: 'status', text: 'ok', conversation: user.conversation });
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);

    expect(events).toEqual([
      { type: 'message', message: internal, working: ['a-1', 'b-1'] },
      { type: 'message', message: status, working: ['a-1', 'b-1'] },
      { type: 'status', conversation: 'id1', working: ['a-1'] },
      {
        type: 'message',
        working: [],
        message: {
          id: 'id6',
          channel: 'main',
          conversation: 'id1',
          user: 'user-1',
          from: 'asha',
          to: 'user-1',
          kind: 'output',
          text: 'No agent could answer this:\n- b-1 worked on it but sent you no reply\n- a-1 received it but said nothing',
          at: AT,
        },
      },
      { type: 'status', conversation: 'id1', working: [] },
    ]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'b-1', kind: 'input', length: 2 }),
      posted({ id: 'id3', conversation: 'id1', from: 'b-1', to: 'a-1', kind: 'internal', length: 8 }),
      statusLogged('b-1', 'id1', 'ok'),
      noReply('id1', { 'b-1': 'worked on it but sent you no reply', 'a-1': 'received it but said nothing' }),
    ]);
    // toEqual does not compare key order: the record's agents, as the log writes them, are in receipt order too.
    const agents = present(logger.entries.at(-1), 'the no_reply record').fields['agents'] as Record<string, string>;
    expect(Object.keys(agents)).toEqual(['b-1', 'a-1']);
  });

  it("no user may take the harness's handle", () => {
    const { channel, logger } = setup();
    const error = thrownBy(() => channel.claimUser('asha'));
    expect(error).toStrictEqual(new UserIdInvalid('asha', USER_ID_REASONS.harness));
    expect((error as Error).message).toBe('"asha" cannot be a user ID: "asha" is the harness\'s own name');
    expect(channel.users()).toEqual(['user-1']);
    expect(logger.entries).toEqual([USER_ONLINE]);
  });
});

describe('Channel users', () => {
  it('issues a new user-<n> for each unnamed user and never reuses one, even after it goes offline', () => {
    const { channel, user, logger } = setup();
    expect(user.id).toBe('user-1');
    expect(channel.claimUser().id).toBe('user-2');
    user.release();
    expect(channel.users()).toEqual(['user-2']);
    expect(channel.claimUser().id).toBe('user-3');
    // A release logs nothing.
    expect(logger.entries).toEqual([USER_ONLINE, userOnline('user-2'), userOnline('user-3')]);
  });

  it('never issues a number a user named themselves', () => {
    const { channel, logger } = setup();
    expect(channel.claimUser('user-5').id).toBe('user-5');
    expect(channel.claimUser().id).toBe('user-6');
    expect(logger.entries).toEqual([USER_ONLINE, userOnline('user-5'), userOnline('user-6')]);
  });

  it('gives a user the ID they ask for, counting each open conversation', () => {
    const { channel, logger } = setup();
    const a = channel.claimUser('alice');
    const b = channel.claimUser('alice');
    expect([a.id, b.id]).toEqual(['alice', 'alice']);
    a.release();
    expect(channel.users()).toEqual(['alice', 'user-1']);
    b.release();
    b.release();
    expect(channel.users()).toEqual(['user-1']);
    expect(channel.claimUser('user-7').id).toBe('user-7');
    // The typed user-7 reached the ledger: the next number issued is past it.
    expect(channel.claimUser().id).toBe('user-8');
    expect(logger.entries).toEqual([
      USER_ONLINE,
      userOnline('alice'),
      userOnline('alice'),
      userOnline('user-7'),
      userOnline('user-8'),
    ]);
  });

  // The shared user-ID rule (cli-interactive R16): claimUser gives the same reasons as the CLI for rules (1), (3), (4).
  it.each([
    ['hewo-3', 'number'],
    ['Alice', 'pattern'],
    ['a b', 'pattern'],
    ['', 'pattern'],
    ['user-0', 'number'],
    ['asha', 'harness'],
  ] as const)("refuses the user ID %j with the rule's reason (%s), bringing nobody online", (id, rule) => {
    const { channel, logger } = setup();
    const error = thrownBy(() => channel.claimUser(id));
    expect(error).toStrictEqual(new UserIdInvalid(id, USER_ID_REASONS[rule]));
    // The class's own output against text written here: its name, the whole message, and the ID it refused.
    const refused = error as UserIdInvalid;
    expect({ name: refused.name, message: refused.message, id: refused.id }).toEqual({
      name: 'UserIdInvalid',
      message: `"${id}" cannot be a user ID: ${USER_ID_REASONS[rule]}`,
      id,
    });
    expect(channel.users()).toEqual(['user-1']);
    expect(logger.entries).toEqual([USER_ONLINE]);
    // Nor did the ledger see it: the next number issued is user-2.
    expect(channel.claimUser().id).toBe('user-2');
  });

  it('accepts a typed user-3, which only the default may not take', () => {
    const { channel, logger } = setup();
    expect(channel.claimUser('user-3').id).toBe('user-3');
    // The ledger saw it: the next number issued is past it.
    expect(channel.claimUser().id).toBe('user-4');
    expect(logger.entries).toEqual([USER_ONLINE, userOnline('user-3'), userOnline('user-4')]);
  });

  /** A users.json of its own, empty, for a channel whose ledger is the file the daemon keeps. */
  async function ledgerFile(): Promise<string> {
    return joinPath(await mkdtemp(joinPath(tmpdir(), 'asha-channel-ledger-')), 'users.json');
  }

  // s1 review R1-DESIGN-026 and R1-DESIGN-005: a user-<n> whose number is past Number.MAX_SAFE_INTEGER is refused before
  // the ledger sees it. Number() rounds it (user-9007199254740993 reads as 2^53); recorded, it is a users.json the next
  // start refuses (UserLedgerCorrupt), and the daemon could not start without a hand edit.
  it.each(['user-9007199254740993', `user-${'9'.repeat(27)}`])(
    "refuses %j with the rule's reason, the ledger file unchanged and loadable",
    async (id) => {
      const f = await ledgerFile();
      const { channel, logger } = setup('main', new FileUserLedger(f));
      const before = await readFile(f, 'utf8');
      expect(before).toBe('{\n  "main": 1\n}\n');
      expect(() => channel.claimUser(id)).toThrow(new UserIdInvalid(id, USER_ID_REASONS.range));
      expect(await readFile(f, 'utf8')).toBe(before);
      expect(new FileUserLedger(f).issue('main')).toBe(2);
      expect(logger.entries).toEqual([USER_ONLINE]);
    },
  );

  it('accepts user-9007199254740991, the largest safe number, and then refuses to issue past it, writing nothing', async () => {
    const f = await ledgerFile();
    const { channel, logger } = setup('main', new FileUserLedger(f));
    expect(channel.claimUser('user-9007199254740991').id).toBe('user-9007199254740991');
    const recorded = await readFile(f, 'utf8');
    expect(recorded).toBe('{\n  "main": 9007199254740991\n}\n');
    expect(() => channel.claimUser()).toThrow(
      new RangeError(
        'channel "main" has used user number 9007199254740991, the highest the ledger holds: no new user-<n> can be issued on it',
      ),
    );
    expect(await readFile(f, 'utf8')).toBe(recorded);
    expect(channel.users()).toEqual(['user-1', 'user-9007199254740991']);
    expect(logger.entries).toEqual([USER_ONLINE, userOnline('user-9007199254740991')]);
  });

  it('addresses an output to the user who started the conversation and delivers it to no agent', () => {
    const { channel, join, inbox, logger } = setup();
    join('a');
    join('b');
    const alice = channel.claimUser('alice');
    const asked = channel.postToConversation({ from: alice.id, kind: 'input', text: 'go' });

    const reply = channel.postToConversation({
      from: 'a-1',
      kind: 'output',
      text: 'done',
      conversation: asked.conversation,
      parentSpanId: POST_SPAN,
    });

    expect(reply).toEqual({
      id: 'id4',
      channel: 'main',
      conversation: 'id1',
      user: 'alice',
      from: 'a-1',
      to: 'alice',
      kind: 'output',
      text: 'done',
      at: AT,
    });
    expect(
      thrownBy(() =>
        channel.postToConversation({
          from: 'a-1',
          kind: 'output',
          text: 'x',
          conversation: asked.conversation,
          to: 'b-1',
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toStrictEqual(new ChannelRequestInvalid('an output always goes to the user who asked; it takes no "to"'));
    // Neither output reached an agent: each holds only the input.
    expect(inbox.get('a-1')).toEqual([{ deliveryId: 'id2', message: asked, traceparent: traceparent('id1', 2) }]);
    expect(inbox.get('b-1')).toEqual([{ deliveryId: 'id3', message: asked, traceparent: traceparent('id1', 3) }]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      userOnline('alice'),
      posted({ id: 'id1', conversation: 'id1', from: 'alice', to: null, kind: 'input', length: 2 }),
      posted({ id: 'id4', conversation: 'id1', from: 'a-1', to: 'alice', kind: 'output', length: 4 }),
    ]);
    // The input's two deliveries are unacked: each one's bound is armed, on the fake clock.
    expect(vi.getTimerCount()).toBe(2);
  });

  it('refuses an input from anyone but an online user, as a harness defect: the server posts only for a user it claimed', () => {
    const { channel, join, logger } = setup();
    join('a');
    const defect = new Error('an input comes from an online user and starts its own conversation');
    expect(thrownBy(() => channel.postToConversation({ from: 'a-1', kind: 'input', text: 'x' }))).toStrictEqual(defect);
    expect(thrownBy(() => channel.postToConversation({ from: 'user-9', kind: 'input', text: 'x' }))).toStrictEqual(
      defect,
    );
    expect(logger.entries).toEqual([USER_ONLINE, joined('a-1')]);
  });
});

describe('Channels', () => {
  /** Each test's own props: no logger or ledger carries one test's records into another (R2-REL-014). */
  const props = () => ({
    logger: new RecordingLogger(),
    clock: () => new Date(AT),
    newId: () => 'x',
    onDeliveryTimeout: () => undefined,
    maxAgentPostsPerConversation: 3,
    users: new MemoryUserLedger(),
    tracer: new DaemonTracer({ clock: () => new Date(AT), newSpanId: () => 'a'.repeat(16), record: () => undefined }),
  });

  it('creates a channel on first use and returns the same one after', () => {
    const p = props();
    const channels = new Channels(p);
    const lab = channels.get('lab');
    expect(lab.name).toBe('lab');
    expect(channels.get('lab')).toBe(lab);
    expect(channels.get('main')).not.toBe(lab);
    expect(p.logger.entries).toEqual([]);
  });

  it("existing() finds a channel already used and creates none for a name nothing used (the portal's telemetry poll)", () => {
    const p = props();
    const channels = new Channels(p);
    expect(channels.existing('lab')).toBeUndefined();
    expect(channels.existing('lab')).toBeUndefined();
    const lab = channels.get('lab');
    expect(channels.existing('lab')).toBe(lab);
    expect(channels.existing('main')).toBeUndefined();
    expect(p.logger.entries).toEqual([]);
  });

  it('keeps agents on different channels apart, each numbered on its own', () => {
    const p = props();
    const channels = new Channels(p);
    const deliver = { deliver: () => undefined, deliveryTimeoutMs: 1_000 };
    expect(channels.get('main').join('hewo', deliver)).toBe('hewo-1');
    expect(channels.get('lab').join('hewo', deliver)).toBe('hewo-1');
    expect(channels.get('main').handles()).toEqual(['hewo-1']);
    expect(channels.get('lab').handles()).toEqual(['hewo-1']);
    expect(p.logger.entries).toEqual([
      { level: 'info', event: 'channel.joined', fields: { channel: 'main', handle: 'hewo-1' } },
      { level: 'info', event: 'channel.joined', fields: { channel: 'lab', handle: 'hewo-1' } },
    ]);
  });

  it.each([
    ['', `"" is not a valid channel name (${NAME_RULE})`],
    ['Main', `"Main" is not a valid channel name (${NAME_RULE})`],
    ['-x', `"-x" is not a valid channel name (${NAME_RULE})`],
    ['a/b', `"a/b" is not a valid channel name (${NAME_RULE})`],
  ])('refuses the channel name %j as a bad request naming the rule, and creates no channel', (name, message) => {
    const p = props();
    const channels = new Channels(p);
    const error = thrownBy(() => channels.get(name));
    expect(error).toStrictEqual(new ChannelNameInvalid(name));
    expect((error as Error).message).toBe(message);
    expect(channels.existing(name)).toBeUndefined();
    expect(p.logger.entries).toEqual([]);
  });
});

describe('Channel transcript (docs/plans/archive/inspectable-logs.md R1, A1)', () => {
  it("gives the transcript every event the channel's watchers get, in order, and the conversation the harness ended", () => {
    const { sink, calls } = recordingTranscript();
    const { channel, join } = setup('main', new MemoryUserLedger(), sink);
    const watched: WatchEvent[] = [];
    channel.watchAll((event) => watched.push(event));
    join('a');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    for (let i = 0; i < 3; i += 1)
      channel.post({
        from: 'a-1',
        kind: 'internal',
        text: 'x',
        conversation: input.conversation,
        parentSpanId: POST_SPAN,
      });
    expect(() =>
      channel.post({
        from: 'a-1',
        kind: 'internal',
        text: 'x',
        conversation: input.conversation,
        parentSpanId: POST_SPAN,
      }),
    ).toThrow(CallRefused);
    channel.leave('a-1', 'stopped');
    const events = calls.filter((c) => c[0] === 'channelEvent');
    expect(events).toEqual(watched.map((event) => ['channelEvent', 'main', event]));
    expect(watched.map((e) => (e.type === 'message' ? `${e.type}:${e.message.kind}` : e.type))).toEqual([
      'agent_joined',
      'message:input',
      'message:internal',
      'message:internal',
      'message:internal',
      'agent_left',
    ]);
    expect(calls.filter((c) => c[0] === 'conversationEnded')).toEqual([
      [
        'conversationEnded',
        {
          channel: 'main',
          conversation: input.conversation,
          user: 'user-1',
          reason: 'budget_exceeded',
          detail: `conversation ${input.conversation} reached its budget of 3 agent posts`,
        },
      ],
    ]);
    // The end is between the third post and the leave: in the order it happened.
    expect(calls.findIndex((c) => c[0] === 'conversationEnded')).toBe(5);
  });
});

describe("a channel's newest message time (docs/plans/archive/console-live-fields.md R7, R8, A4)", () => {
  it('is null before any message, the second message time after two, and no join, leave or delta changes it', () => {
    let now = '2026-12-02T15:00:00.000Z';
    let n = 0;
    const channel = new Channel({
      name: 'main',
      logger: new RecordingLogger(),
      clock: () => new Date(now),
      newId: () => `id${String(++n)}`,
      onDeliveryTimeout: () => undefined,
      maxAgentPostsPerConversation: 3,
      users: new MemoryUserLedger(),
      tracer: new DaemonTracer({
        clock: () => new Date(now),
        newSpanId: () => (++n).toString(16).padStart(16, '0'),
        record: () => undefined,
      }),
    });
    channel.claimUser();
    const handle = channel.join('a', { deliver: () => undefined, deliveryTimeoutMs: 1_000 });
    expect(channel.lastMessageAt()).toBeNull();
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    now = '2026-12-02T15:00:07.000Z';
    channel.post({
      from: handle,
      kind: 'internal',
      text: 'x',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    now = '2026-12-02T15:01:00.000Z';
    channel.publishModel({
      type: 'model_delta',
      handle,
      conversation: input.conversation,
      call: 'c-1',
      part: 'text',
      seq: 0,
      text: 'hi',
    });
    channel.join('b', { deliver: () => undefined, deliveryTimeoutMs: 1_000 });
    expect(channel.lastMessageAt()).toBe('2026-12-02T15:00:07.000Z');
  });
});

describe('Channel spans (docs/plans/archive/otel-traces.md R5, A8)', () => {
  const summary = (
    spans: readonly {
      name: string;
      spanId: string;
      parentSpanId: string | null;
      handle: string;
      status: string;
      reason: string | null;
    }[],
  ) => spans.map((r) => [r.name, r.spanId, r.parentSpanId, r.handle, r.status, r.reason]);

  it("links conversation → delivery → (the post) → delivery, all in the conversation's trace, ending ok when an agent replied", () => {
    const { channel, join, inbox, spans, logger } = setup();
    join('a');
    join('b');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: 'a-1' });
    expect(spans).toEqual([]);
    const internal = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'b, do it',
      conversation: input.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });
    channel.post({
      from: 'b-1',
      kind: 'output',
      text: 'done',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    expect(summary(spans)).toEqual([['asha.delivery', span(2), span(1), 'a-1', 'ok', null]]);
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);
    expect(summary(spans)).toEqual([
      ['asha.delivery', span(2), span(1), 'a-1', 'ok', null],
      ['asha.delivery', span(3), POST_SPAN, 'b-1', 'ok', null],
      ['asha.conversation', span(1), null, 'asha', 'ok', null],
    ]);
    expect(new Set(spans.map((r) => r.traceId))).toEqual(new Set([traceIdFor(input.conversation)]));
    expect(new Set(spans.map((r) => r.channel))).toEqual(new Set(['main']));
    expect(firstDelivery(inbox, 'b-1').traceparent).toBe(`00-${traceIdFor(input.conversation)}-${span(3)}-01`);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id4', message: internal, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'a-1', kind: 'input', length: 2 }),
      posted({ id: 'id3', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 8 }),
      posted({ id: 'id5', conversation: 'id1', from: 'b-1', to: 'user-1', kind: 'output', length: 4 }),
    ]);
  });

  it('ends a delivery that expires error/expired, and the conversation error/unanswered, before the status that shows nobody working', () => {
    const { channel, join, spans, events, timeouts, inbox, logger } = setup();
    join('a', 1_000);
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const seen: string[] = [];
    channel.watch(input.conversation, (e) => {
      events.push(e);
      // What was on record when each event went out.
      seen.push(`${e.type}:${spans.map((r) => r.name).join(',')}`);
    });
    vi.advanceTimersByTime(1_000);
    expect(summary(spans)).toEqual([
      ['asha.delivery', span(2), span(1), 'a-1', 'error', 'expired'],
      ['asha.conversation', span(1), null, 'asha', 'error', 'unanswered'],
    ]);
    expect(seen).toEqual(['message:asha.delivery,asha.conversation', 'status:asha.delivery,asha.conversation']);
    expect(events.at(-1)).toEqual({ type: 'status', conversation: input.conversation, working: [] });
    // The expiry reported the agent, once, with the delivery it held.
    expect(timeouts).toEqual([
      {
        channel: 'main',
        handle: 'a-1',
        delivery: { deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) },
      },
    ]);
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      {
        level: 'error',
        event: 'channel.delivery_timeout',
        fields: {
          channel: 'main',
          handle: 'a-1',
          deliveryId: 'id2',
          conversation: 'id1',
          error: new Error('a-1 did not ack delivery id2 within its bound'),
        },
      },
      noReply('id1', { 'a-1': 'did not finish in time' }),
    ]);
  });

  it('ends the delivery of an agent that leaves holding it error/agent_left', () => {
    const { channel, join, spans, inbox, logger } = setup();
    join('a');
    join('b');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    channel.leave('a-1', 'container exited with code 137');
    expect(summary(spans)).toEqual([['asha.delivery', span(2), span(1), 'a-1', 'error', 'agent_left']]);
    channel.leave('b-1', 'container exited with code 137');
    expect(summary(spans)).toEqual([
      ['asha.delivery', span(2), span(1), 'a-1', 'error', 'agent_left'],
      ['asha.delivery', span(3), span(1), 'b-1', 'error', 'agent_left'],
      ['asha.conversation', span(1), null, 'asha', 'error', 'unanswered'],
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id3', message: input, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    const exited = 'left the channel before replying (container exited with code 137)';
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      left('a-1', 'container exited with code 137', ['id1']),
      left('b-1', 'container exited with code 137', ['id1']),
      noReply('id1', { 'a-1': exited, 'b-1': exited }),
    ]);
  });

  it('ends a conversation the harness concludes error/unanswered, before its status event', () => {
    const { channel, join, inbox, spans, logger } = setup();
    join('a');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const order: string[] = [];
    channel.watch(input.conversation, (e) => order.push(`${e.type}:${String(spans.length)}`));
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    expect(summary(spans)).toEqual([
      ['asha.delivery', span(2), span(1), 'a-1', 'ok', null],
      ['asha.conversation', span(1), null, 'asha', 'error', 'unanswered'],
    ]);
    // Both records were written before the harness's reply and the status that shows nobody working.
    expect(order).toEqual(['message:2', 'status:2']);
    expect(inbox).toEqual(
      new Map([['a-1', [{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]]]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
      noReply('id1', { 'a-1': 'received it but said nothing' }),
    ]);
  });

  it('ends a conversation no agent received at once, error/unanswered', () => {
    const { channel, spans, logger } = setup();
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'anyone?' });
    channel.concludeIfUnanswered(input.conversation);
    expect(summary(spans)).toEqual([['asha.conversation', span(1), null, 'asha', 'error', 'unanswered']]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 7 }),
      noReply('id1', {}),
    ]);
  });

  it('ends the conversation only the first time its working set empties', () => {
    const { channel, join, inbox, spans, logger } = setup();
    join('a');
    join('b');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: 'a-1' });
    channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'done',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    channel.ack('a-1', firstDelivery(inbox, 'a-1').deliveryId);
    const later = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'b, later',
      conversation: input.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });
    channel.ack('b-1', firstDelivery(inbox, 'b-1').deliveryId);
    // One conversation span, ended ok when a-1 replied; b-1's later delivery ends, and the conversation not again.
    expect(summary(spans)).toEqual([
      ['asha.delivery', span(2), span(1), 'a-1', 'ok', null],
      ['asha.conversation', span(1), null, 'asha', 'ok', null],
      ['asha.delivery', span(3), POST_SPAN, 'b-1', 'ok', null],
    ]);
    expect(inbox).toEqual(
      new Map([
        ['a-1', [{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]],
        ['b-1', [{ deliveryId: 'id5', message: later, traceparent: traceparent('id1', 3) }]],
      ]),
    );
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: 'a-1', kind: 'input', length: 2 }),
      posted({ id: 'id3', conversation: 'id1', from: 'a-1', to: 'user-1', kind: 'output', length: 4 }),
      posted({ id: 'id4', conversation: 'id1', from: 'a-1', to: 'b-1', kind: 'internal', length: 8 }),
    ]);
  });

  it("refuses, as a harness defect, an agent's message with deliveries but no post span", () => {
    const { channel, join, inbox, logger, spans } = setup();
    join('a');
    join('b');
    const input = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go' });
    const error = thrownBy(() =>
      channel.post({ from: 'a-1', kind: 'internal', text: 'x', conversation: input.conversation }),
    );
    // A plain Error, which the server answers 500 and logs http.handler_failed: never a ChannelRequestInvalid, whose
    // 409 would blame the agent for the harness's own missing traceparent check.
    expect(error).toStrictEqual(new Error("an agent's internal message carries its post span"));
    expect(error).not.toBeInstanceOf(ChannelRequestInvalid);
    // Nothing was posted: no delivery beyond the input's, no channel.posted after the input's, no span ended.
    expect(inbox.get('a-1')).toEqual([{ deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) }]);
    expect(inbox.get('b-1')).toEqual([{ deliveryId: 'id3', message: input, traceparent: traceparent('id1', 3) }]);
    expect(logger.entries).toEqual([
      USER_ONLINE,
      joined('a-1'),
      joined('b-1'),
      posted({ id: 'id1', conversation: 'id1', from: 'user-1', to: null, kind: 'input', length: 2 }),
    ]);
    expect(spans).toEqual([]);
    expect(channel.working('id1')).toEqual(['a-1', 'b-1']);
  });
});

describe('a scripted agent hands its next unit to itself (docs/plans/archive/film-crew.md R3a)', () => {
  /** setup() with `lead-1`, whose recipe names selfDelivery or not, holding the user's input (delivery id2) on a 1 s bound. */
  function withLead(selfDelivery: boolean) {
    const t = setup();
    const box: Delivery[] = [];
    const lead = t.channel.join('lead', {
      deliver: (d) => box.push(d),
      deliveryTimeoutMs: 1_000,
      ...(selfDelivery ? { selfDelivery: true } : {}),
    });
    const input = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: lead });
    const toSelf = (text: string) =>
      t.channel.post({
        from: lead,
        kind: 'internal',
        text,
        conversation: input.conversation,
        to: lead,
        parentSpanId: POST_SPAN,
      });
    return { ...t, lead, box, input, toSelf };
  }
  const selfRefused = new ChannelRequestInvalid(`lead-1 cannot address a message to itself: ${SELF_RULE}`);

  it('refuses a self-addressed message from a recipe that does not declare selfDelivery, naming the rule, and posts nothing', () => {
    const t = withLead(false);
    const before = t.logger.entries.length;
    expect(thrownBy(() => t.toSelf('next'))).toStrictEqual(selfRefused);
    expect(t.box).toEqual([{ deliveryId: 'id2', message: t.input, traceparent: traceparent('id1', 2) }]);
    expect(t.logger.entries.slice(before)).toEqual([]);
    // Nothing was counted against the conversation: its three agent posts are all still there.
    for (const text of ['1', '2', '3'])
      t.channel.post({ from: 'lead-1', kind: 'internal', text, conversation: 'id1', parentSpanId: POST_SPAN });
  });

  it('with the declaration, still refuses every other self-address: in a conversation it holds no delivery in, and once its delivery is acked', () => {
    const t = withLead(true);
    // Another conversation of the same user, which lead-1 was sent nothing in.
    const other = t.channel.join('other', { deliver: () => undefined, deliveryTimeoutMs: 1_000 });
    const elsewhere = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'else', to: other });
    expect(
      thrownBy(() =>
        t.channel.post({
          from: 'lead-1',
          kind: 'internal',
          text: 'x',
          conversation: elsewhere.conversation,
          to: 'lead-1',
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toStrictEqual(selfRefused);
    t.channel.ack('lead-1', 'id2');
    expect(thrownBy(() => t.toSelf('after the ack'))).toStrictEqual(selfRefused);
    expect(t.box).toEqual([{ deliveryId: 'id2', message: t.input, traceparent: traceparent('id1', 2) }]);
  });

  it('holds the message with no bound until the sender acks the delivery it was posted from, then delivers it in the same conversation, its bound starting at that ack', () => {
    const t = withLead(true);
    const events: ConversationEvent[] = [];
    t.channel.watch(t.input.conversation, (e) => events.push(e));
    const next = t.toSelf('shoot s1t2');
    expect(next).toEqual({
      id: 'id3',
      channel: 'main',
      conversation: 'id1',
      user: 'user-1',
      from: 'lead-1',
      to: 'lead-1',
      kind: 'internal',
      text: 'shoot s1t2',
      at: AT,
    });
    // Posted and logged, and held: the sender's box holds only the delivery it is still working on.
    expect(t.box).toEqual([{ deliveryId: 'id2', message: t.input, traceparent: traceparent('id1', 2) }]);
    expect(t.logger.entries.slice(-2)).toEqual([
      posted({ id: 'id3', conversation: 'id1', from: 'lead-1', to: 'lead-1', kind: 'internal', length: 10 }),
      {
        level: 'info',
        event: 'channel.self_delivery_held',
        fields: { channel: 'main', handle: 'lead-1', conversation: 'id1', deliveryId: 'id4', until: 'id2' },
      },
    ]);
    // It counts as work: the conversation is not idle while it waits, so the harness posts no reply of its own.
    expect(t.channel.working('id1')).toEqual(['lead-1']);
    // 999 ms on, one short of the first delivery's bound: acked now, and the held one is delivered now.
    vi.advanceTimersByTime(999);
    t.channel.ack('lead-1', 'id2');
    expect(t.box).toEqual([
      { deliveryId: 'id2', message: t.input, traceparent: traceparent('id1', 2) },
      { deliveryId: 'id4', message: next, traceparent: traceparent('id1', 3) },
    ]);
    expect(t.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'channel.self_delivery_released',
      fields: { channel: 'main', handle: 'lead-1', conversation: 'id1', deliveryId: 'id4', after: 'id2' },
    });
    expect(t.channel.working('id1')).toEqual(['lead-1']);
    // Its bound began at the ack, not at its posting: 1,000 ms after the posting nothing has expired, nor 999 ms
    // after the ack; at 1,000 ms after the ack it has.
    vi.advanceTimersByTime(1);
    expect(t.timeouts).toEqual([]);
    vi.advanceTimersByTime(998);
    expect(t.timeouts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.timeouts).toEqual([
      {
        channel: 'main',
        handle: 'lead-1',
        delivery: { deliveryId: 'id4', message: next, traceparent: traceparent('id1', 3) },
      },
    ]);
    // Its span is a child of the sender's post span, ended by the expiry; the first delivery's ended ok at its ack.
    expect(t.spans.filter((r) => r.kind === 'delivery')).toEqual([
      deliverySpan('id1', 2, span(1), 'lead-1', 'ok', null),
      deliverySpan('id1', 3, POST_SPAN, 'lead-1', 'error', 'expired'),
    ]);
  });

  it('counts one agent post: the fourth self-addressed message of a conversation budgeted three ends it budget_exceeded, and each held one is delivered at the ack, in order', () => {
    const t = withLead(true);
    const sent = ['a', 'b', 'c'].map((text) => t.toSelf(text));
    expect(thrownBy(() => t.toSelf('d'))).toStrictEqual(
      new CallRefused(
        'conversation_ended',
        "conversation id1 has ended (budget_exceeded): lead-1's internal is not posted",
      ),
    );
    expect(
      t.logger.entries.filter((e) => e.event === 'channel.conversation_ended').map((e) => e.fields['detail']),
    ).toEqual(['conversation id1 reached its budget of 3 agent posts']);
    t.channel.ack('lead-1', 'id2');
    expect(t.box.map((d) => [d.deliveryId, d.message])).toEqual([
      ['id2', t.input],
      ['id4', sent[0]],
      ['id6', sent[1]],
      ['id8', sent[2]],
    ]);
  });

  it('a message held for a delivery that expires is dropped, logged, since its sender is then killed; one held for a restarted sender stays held until the re-sent delivery is acked', () => {
    const t = withLead(true);
    t.toSelf('never');
    vi.advanceTimersByTime(1_000);
    expect(t.timeouts.map((x) => x.delivery.deliveryId)).toEqual(['id2']);
    expect(t.logger.entries.filter((e) => e.event === 'channel.self_delivery_dropped')).toEqual([
      {
        level: 'warn',
        event: 'channel.self_delivery_dropped',
        fields: { channel: 'main', handle: 'lead-1', conversation: 'id1', deliveryId: 'id4', after: 'id2' },
      },
    ]);
    // Nobody works on the conversation any more, and nothing was delivered.
    expect(t.channel.working('id1')).toEqual([]);
    expect(t.box.map((d) => d.deliveryId)).toEqual(['id2']);

    const r = withLead(true);
    const held = r.toSelf('after the restart');
    r.channel.suspend('lead-1');
    const again: Delivery[] = [];
    r.channel.rejoin('lead-1', { deliver: (d) => again.push(d), deliveryTimeoutMs: 1_000, selfDelivery: true });
    // The restart sends again only what the agent had been given: the held message waits for that delivery's ack.
    expect(r.channel.resume('lead-1', 1)).toBe(1);
    expect(again.map((d) => [d.deliveryId, d.message.restarted])).toEqual([['id2', { attempt: 1 }]]);
    r.channel.ack('lead-1', 'id2');
    expect(again.map((d) => [d.deliveryId, d.message])).toEqual([
      ['id2', { ...r.input, restarted: { attempt: 1 } }],
      ['id4', held],
    ]);
  });

  // The short code review's R1-DESIGN-002: the delivery in hand is the one given first, not the one posted first.
  it('holds a message for the delivery the sender was given first of those it holds: a message it sent itself earlier, given to it after a later one from another member, is not the one in hand', () => {
    const t = withLead(true);
    const other = t.channel.join('other', { deliver: () => undefined, deliveryTimeoutMs: 1_000 });
    // D1 (id2) in hand: the lead asks for its next unit, M2 (id4), held for D1.
    t.toSelf('unit 2');
    // Another member's message to the lead, D3 (id6), is given to it at once: before M2, which is posted earlier.
    t.channel.post({
      from: other,
      kind: 'internal',
      text: 'a shot is back',
      conversation: 'id1',
      to: 'lead-1',
      parentSpanId: POST_SPAN,
    });
    t.channel.ack('lead-1', 'id2');
    expect(t.box.map((d) => d.deliveryId)).toEqual(['id2', 'id6', 'id4']);
    // The lead now works on D3, the one it was given first; what it asks for from there waits for D3's ack, not M2's.
    t.channel.post({ from: 'lead-1', kind: 'status', text: 'ok', conversation: 'id1', parentSpanId: POST_SPAN });
    const fromD3 = t.channel.post({
      from: 'lead-1',
      kind: 'internal',
      text: 'after the shot',
      conversation: 'id1',
      to: 'lead-1',
      parentSpanId: POST_SPAN,
    });
    expect(t.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'channel.self_delivery_held',
      fields: { channel: 'main', handle: 'lead-1', conversation: 'id1', deliveryId: 'id9', until: 'id6' },
    });
    t.channel.ack('lead-1', 'id6');
    expect(t.box.map((d) => [d.deliveryId, d.message.text])).toEqual([
      ['id2', 'go'],
      ['id6', 'a shot is back'],
      ['id4', 'unit 2'],
      ['id9', fromD3.text],
    ]);
  });

  // The short reviews' R1-COVERAGE-005 and R1-SEM-001: an ack that lands once the member is suspended.
  it('a message released while its sender is suspended stays held, with no bound, for the restarted agent, and is sent at the resume carrying restarted', () => {
    const t = withLead(true);
    const held = t.toSelf('after the restart');
    // The agent's last request before it died — its ack — lands after the supervisor suspended the member.
    t.channel.suspend('lead-1');
    t.channel.ack('lead-1', 'id2');
    expect(t.box.map((d) => d.deliveryId)).toEqual(['id2']);
    expect(t.logger.entries.filter((e) => e.event === 'channel.self_delivery_released')).toEqual([]);
    // No bound runs while it waits for the restart, however long that takes.
    vi.advanceTimersByTime(60_000);
    expect(t.timeouts).toEqual([]);
    expect(t.channel.working('id1')).toEqual(['lead-1']);
    const again: Delivery[] = [];
    t.channel.rejoin('lead-1', { deliver: (d) => again.push(d), deliveryTimeoutMs: 1_000, selfDelivery: true });
    expect(t.channel.resume('lead-1', 1)).toBe(1);
    expect(again).toEqual([
      {
        deliveryId: 'id4',
        message: { ...held, restarted: { attempt: 1 } },
        traceparent: traceparent('id1', 3),
      },
    ]);
    // Its bound began at the resume.
    vi.advanceTimersByTime(999);
    expect(t.timeouts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.timeouts.map((x) => x.delivery.deliveryId)).toEqual(['id4']);
  });

  // The short unit-test review's R1-SEM-001: a persisted member's message to itself waits in its queue.
  it("a persisted member's message to itself waits in its queue: given to it only once the acked delivery's checkpoint has ended, its bound starting then", async () => {
    const t = setup();
    const box: Delivery[] = [];
    const journalled: string[] = [];
    let checkpointed!: () => void;
    const checkpoint = new Promise<void>((resolve) => (checkpointed = resolve));
    const lead = t.channel.join('lead', {
      deliver: (d) => box.push(d),
      deliveryTimeoutMs: 1_000,
      selfDelivery: true,
      journal: {
        fits: () => undefined,
        record: (d) => {
          journalled.push(`record ${d.deliveryId}`);
          return Promise.resolve();
        },
        resending: () => Promise.resolve(),
        acknowledged: (d) => {
          journalled.push(`acknowledged ${d.deliveryId}`);
          return checkpoint;
        },
        unacknowledged: () => undefined,
        left: () => undefined,
      },
    });
    const input = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: lead });
    // The input's record is written before it is released.
    await vi.advanceTimersByTimeAsync(0);
    expect(box.map((d) => d.deliveryId)).toEqual(['id2']);
    const next = t.channel.post({
      from: lead,
      kind: 'internal',
      text: 'unit 2',
      conversation: input.conversation,
      to: lead,
      parentSpanId: POST_SPAN,
    });
    await vi.advanceTimersByTimeAsync(0);
    // Recorded and queued behind the delivery in hand: the queue's own rule holds it, so no hold is logged.
    expect(journalled).toEqual(['record id2', 'record id4']);
    expect(box.map((d) => d.deliveryId)).toEqual(['id2']);
    expect(t.logger.entries.filter((e) => e.event.startsWith('channel.self_delivery'))).toEqual([]);
    t.channel.ack(lead, 'id2');
    await vi.advanceTimersByTimeAsync(5_000);
    // Acked, its checkpoint still running: nothing is released, and nothing has a bound to pass.
    expect([journalled.at(-1), box.map((d) => d.deliveryId), t.timeouts]).toEqual(['acknowledged id2', ['id2'], []]);
    checkpointed();
    await vi.advanceTimersByTimeAsync(0);
    expect(box).toEqual([
      { deliveryId: 'id2', message: input, traceparent: traceparent('id1', 2) },
      { deliveryId: 'id4', message: next, traceparent: traceparent('id1', 3) },
    ]);
    await vi.advanceTimersByTimeAsync(999);
    expect(t.timeouts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.timeouts.map((x) => x.delivery.deliveryId)).toEqual(['id4']);
  });
});

describe('a member whose recipe names progressBound: its bound restarts at each status it posts (docs/plans/archive/coding-team.md R27)', () => {
  /** setup() with `lead-1`, progressBound or not, holding the user's input (delivery id2) on a 1 s bound. */
  function withLead(progressBound: boolean) {
    const t = setup();
    const lead = t.channel.join('lead', {
      deliver: () => undefined,
      deliveryTimeoutMs: 1_000,
      ...(progressBound ? { progressBound: true } : {}),
    });
    const input = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'go', to: lead });
    /** A status in `conversation`, the input's by default; null for a presence status, in none. */
    const status = (text: string, conversation: string | null = input.conversation) =>
      t.channel.post({ from: lead, kind: 'status', text, ...(conversation === null ? {} : { conversation }) });
    return { ...t, lead, input, status };
  }

  it('a status in the conversation of the delivery it holds restarts that bound, logged channel.delivery_progress', () => {
    const t = withLead(true);
    vi.advanceTimersByTime(900);
    t.status('step: consult analyst');
    vi.advanceTimersByTime(999);
    expect(t.timeouts).toEqual([]);
    t.status('step: command test');
    vi.advanceTimersByTime(999);
    expect(t.timeouts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.timeouts.map((x) => [x.handle, x.delivery.deliveryId])).toEqual([['lead-1', 'id2']]);
    expect(t.logger.entries.filter((e) => e.event === 'channel.delivery_progress')).toEqual(
      ['step: consult analyst', 'step: command test'].map((text) => ({
        level: 'info',
        event: 'channel.delivery_progress',
        fields: { channel: 'main', handle: 'lead-1', deliveryId: 'id2', conversation: 'id1', boundMs: 1_000, text },
      })),
    );
  });

  it('a status from a member without progressBound restarts nothing: its delivery expires at its first bound', () => {
    const t = withLead(false);
    vi.advanceTimersByTime(900);
    t.status('step: consult analyst');
    vi.advanceTimersByTime(99);
    expect(t.timeouts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.timeouts.map((x) => [x.handle, x.delivery.deliveryId])).toEqual([['lead-1', 'id2']]);
    expect(t.logger.entries.filter((e) => e.event === 'channel.delivery_progress')).toEqual([]);
  });

  it('a presence status, or a status in a conversation it holds no delivery in, restarts nothing', () => {
    const t = withLead(true);
    const other = t.channel.join('other', { deliver: () => undefined, deliveryTimeoutMs: 1_000 });
    const elsewhere = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'else', to: other });
    vi.advanceTimersByTime(900);
    t.status('Hi', null);
    t.status('elsewhere', elsewhere.conversation);
    vi.advanceTimersByTime(100);
    expect(t.timeouts.map((x) => [x.handle, x.delivery.deliveryId])).toEqual([
      ['lead-1', 'id2'],
      ['other-1', 'id4'],
    ]);
    expect(t.logger.entries.filter((e) => e.event === 'channel.delivery_progress')).toEqual([]);
  });

  it("a suspended member's held delivery, which has no running bound, is not given one by its status", () => {
    const t = withLead(true);
    t.channel.suspend(t.lead);
    expect(vi.getTimerCount()).toBe(0);
    t.status('step: consult analyst');
    expect(vi.getTimerCount()).toBe(0);
    expect(t.logger.entries.filter((e) => e.event === 'channel.delivery_progress')).toEqual([]);
  });

  it('an acked delivery is not restarted by a later status', () => {
    const t = withLead(true);
    t.channel.ack(t.lead, 'id2');
    expect(vi.getTimerCount()).toBe(0);
    t.status('late');
    expect(vi.getTimerCount()).toBe(0);
    expect(t.logger.entries.filter((e) => e.event === 'channel.delivery_progress')).toEqual([]);
  });
});

// docs/plans/chat.md step 9 (R15, R17, R42): a conversation's `thread`, a label its application chose, and a user's input's
// `key`, which a repeat of a send is told by. The thread is on every message of the conversation and on the events of its
// calls; the key is on the input the agent is given and on nothing else: not on what the watchers, the transcript or the
// post's own return carry, and not in a log record.
describe("a conversation's thread, and the key of the input that began it (chat step 9)", () => {
  const THREAD = 'week-42';
  const KEY = 'send-7';

  /** a-1 and b-1 on a channel, and a user's input to a-1 with a thread and a key, the watchers listening. */
  function threaded(options: { readonly thread?: string; readonly key?: string } = { thread: THREAD, key: KEY }) {
    const transcript = recordingTranscript();
    const t = setup('main', undefined, transcript.sink);
    t.join('a');
    t.join('b');
    const seen: WatchEvent[] = [];
    t.channel.watchAll((e) => seen.push(e));
    const input = t.channel.postToConversation({ from: 'user-1', kind: 'input', text: 'ask b', to: 'a-1', ...options });
    return { ...t, seen, input, transcript };
  }

  it('puts the thread on the input, on each later message in its conversation of every kind, and on the harness’s own', () => {
    const { channel, join, input } = threaded();
    join('c');
    const status = channel.post({ from: 'a-1', kind: 'status', text: 'ok', conversation: input.conversation });
    const task = channel.post({
      from: 'a-1',
      kind: 'internal',
      text: 'Say: hi',
      conversation: input.conversation,
      to: 'b-1',
      parentSpanId: POST_SPAN,
    });
    const reply = channel.post({
      from: 'b-1',
      kind: 'output',
      text: 'hi',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    const messages = [input, status, task, reply];
    expect(messages.map((m) => ('thread' in m ? m.thread : undefined))).toEqual([THREAD, THREAD, THREAD, THREAD]);
    // The harness's notice in the conversation, and its reply when no agent answered, say the thread too.
    const notices: WatchEvent[] = [];
    channel.watchAll((e) => notices.push(e));
    channel.notice('⚠ something', input.conversation);
    const other = channel.postToConversation({
      from: 'user-1',
      kind: 'input',
      text: 'nobody home',
      to: 'c-1',
      thread: 'other',
    });
    channel.leave('c-1', 'gone');
    const harnessMessages = notices.flatMap((e) =>
      e.type === 'message' && e.message.conversation !== null && e.message.from === 'asha' ? [e.message] : [],
    );
    expect(harnessMessages.map((m) => [m.conversation, m.from, m.thread])).toEqual([
      [input.conversation, 'asha', THREAD],
      [other.conversation, 'asha', 'other'],
    ]);
  });

  it('puts no thread where none was given: a message, an event and a transcript line are exactly what they were', () => {
    const { channel, input, seen, transcript } = threaded({});
    const ids = { handle: 'a-1', conversation: input.conversation, call: '0123456789abcdef' };
    channel.publishModelStart({ type: 'model_start', ...ids, model: 'm' });
    channel.publishModel({ type: 'model_delta', ...ids, seq: 0, part: 'text', text: 'hi' });
    expect('thread' in input || 'key' in input).toBe(false);
    for (const e of seen) expect('thread' in e || ('message' in e && 'thread' in e.message)).toBe(false);
    expect(JSON.stringify(transcript.calls)).not.toContain('thread');
  });

  /** Posts agent messages in `conversation` until the harness ends it (the channel's budget is 3 agent posts). */
  function overBudget(channel: Channel, conversation: string): void {
    const post = () =>
      channel.post({ from: 'a-1', kind: 'internal', text: 'x', conversation, parentSpanId: POST_SPAN });
    for (let i = 0; i < 3; i += 1) post();
    expect(() => {
      post();
    }).toThrow(CallRefused);
  }

  it('puts the thread on the transcript line of the end the harness made of its conversation, and none on one without a thread (chat step 11, R53)', () => {
    const threadedEnd = threaded();
    overBudget(threadedEnd.channel, threadedEnd.input.conversation);
    const plain = threaded({});
    overBudget(plain.channel, plain.input.conversation);
    const ended = (t: { readonly transcript: ReturnType<typeof recordingTranscript> }) =>
      t.transcript.calls.filter((c) => c[0] === 'conversationEnded').map((c) => c[1]);
    expect(ended(threadedEnd)).toEqual([
      expect.objectContaining({ conversation: threadedEnd.input.conversation, user: 'user-1', thread: THREAD }),
    ]);
    expect(ended(plain).map((e) => 'thread' in (e as object))).toEqual([false]);
  });

  it('lists the conversations of a user in a thread, ended or not, and says whether an agent holds a delivery of a user (chat step 11, R53, R55)', () => {
    const { channel, input, inbox } = threaded();
    const second = channel.postToConversation({
      from: 'user-1',
      kind: 'input',
      text: 'again',
      to: 'a-1',
      thread: THREAD,
    });
    const other = channel.postToConversation({
      from: 'user-1',
      kind: 'input',
      text: 'else',
      to: 'b-1',
      thread: 'other',
    });
    const none = channel.postToConversation({ from: 'user-1', kind: 'input', text: 'bare', to: 'b-1' });
    overBudget(channel, input.conversation);
    expect(channel.conversationsOf('user-1', THREAD)).toEqual([input.conversation, second.conversation]);
    expect(channel.conversationsOf('user-1', 'other')).toEqual([other.conversation]);
    expect(channel.conversationsOf('user-2', THREAD)).toEqual([]);
    expect(channel.conversationsOf('user-1', 'absent')).toEqual([]);
    expect(none.conversation).not.toBe(other.conversation);
    // a-1 holds the deliveries of user-1's inputs, and b-1 those of the other two; neither holds one of anyone else.
    expect([channel.holdsDeliveryOf('a-1', 'user-1'), channel.holdsDeliveryOf('b-1', 'user-1')]).toEqual([true, true]);
    expect([channel.holdsDeliveryOf('a-1', 'user-2'), channel.holdsDeliveryOf('c-9', 'user-1')]).toEqual([
      false,
      false,
    ]);
    // Acknowledged, a delivery is no longer held: once a-1 has acknowledged both of its inputs it holds nothing of user-1.
    for (const delivery of box(inbox, 'a-1')) channel.ack('a-1', delivery.deliveryId);
    expect(channel.holdsDeliveryOf('a-1', 'user-1')).toBe(false);
    expect(channel.holdsDeliveryOf('b-1', 'user-1')).toBe(true);
    expect(channel.threadOf(input.conversation)).toEqual({ thread: THREAD });
    expect(channel.threadOf(none.conversation)).toEqual({});
    expect(channel.threadOf(null)).toEqual({});
  });

  it('puts the thread on the events of its conversation’s calls, to the conversation’s watchers and the channel’s, and keeps them for a later watcher', () => {
    const { channel, input, seen } = threaded();
    const events: ConversationEvent[] = [];
    channel.watch(input.conversation, (e) => events.push(e));
    const ids = { handle: 'a-1', conversation: input.conversation, call: '0123456789abcdef' };
    const tool = { module: 'm', tool: 'generate' };
    channel.publishModelStart({ type: 'model_start', ...ids, model: 'm' });
    channel.publishModel({ type: 'model_delta', ...ids, seq: 0, part: 'text', text: 'hi' });
    channel.publishModel({ type: 'model_done', ...ids, outcome: 'ok', model: 'm' });
    channel.publishTool({ type: 'tool_start', ...ids, ...tool, summary: 's', at: AT });
    channel.publishTool({ type: 'tool_progress', ...ids, ...tool, step: 1, total: 2, elapsedMs: 1, at: AT });
    expect(channel.openTools().map((e) => [e.type, e.thread])).toEqual([
      ['tool_start', THREAD],
      ['tool_progress', THREAD],
    ]);
    channel.publishTool({ type: 'tool_done', ...ids, ...tool, at: AT, durationMs: 1, outcome: 'ok' });
    const types = (list: readonly { readonly type: string }[]) => list.map((e) => e.type);
    // Everything of the calls, each with the thread; the channel's list also holds the input's own message.
    const calls = seen.filter((e) => e.type !== 'message');
    expect(types(calls)).toEqual([
      'model_start',
      'model_delta',
      'model_done',
      'tool_start',
      'tool_progress',
      'tool_done',
    ]);
    expect(calls.map((e) => 'thread' in e && e.thread)).toEqual(Array<string>(6).fill(THREAD));
    // The conversation's watchers have all but the start of a model call, which they never had.
    expect(types(events)).toEqual(['model_delta', 'model_done', 'tool_start', 'tool_progress', 'tool_done']);
    expect(events.map((e) => 'thread' in e && e.thread)).toEqual(Array<string>(5).fill(THREAD));
  });

  it('gives the agent the key with the input and tells nobody else: not the watchers, the transcript, the return, a log record or a later message', () => {
    const { channel, inbox, input, seen, transcript, logger } = threaded();
    const delivered = firstDelivery(inbox, 'a-1');
    expect([delivered.message.key, delivered.message.thread]).toEqual([KEY, THREAD]);
    // What the post returns, shows the watchers and writes to the transcript, and every log record, are without it.
    expect('key' in input).toBe(false);
    const told = JSON.stringify([input, seen, transcript.calls, logger.entries]);
    expect(told).not.toContain(KEY);
    expect(told).toContain(THREAD);
    // The one delivery is the input with the key and nothing else added.
    expect({ ...delivered.message, key: undefined }).toEqual({ ...input, key: undefined });
    // Neither a later message of the conversation nor its answer carries it.
    const reply = channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'done',
      conversation: input.conversation,
      parentSpanId: POST_SPAN,
    });
    expect('key' in reply).toBe(false);
  });

  it('refuses a thread or a key on anything but a user’s input, posting nothing', () => {
    const { channel, input } = threaded();
    for (const extra of [{ thread: 'x' }, { key: 'y' }]) {
      const attempt = () =>
        channel.post({
          from: 'a-1',
          kind: 'output',
          text: 'hi',
          conversation: input.conversation,
          parentSpanId: POST_SPAN,
          ...extra,
        });
      expect(attempt).toThrow("only a user's input carries a thread and a key");
    }
  });

  it('gives an answer to an ask the conversation’s thread, and no key', () => {
    const { channel, inbox, input } = threaded();
    channel.post({
      from: 'a-1',
      kind: 'output',
      text: 'which day?',
      conversation: input.conversation,
      asks: true,
      parentSpanId: POST_SPAN,
    });
    const answer = channel.answer({ from: 'user-1', conversation: input.conversation, text: 'Tuesday' });
    expect([answer.thread, 'key' in answer]).toEqual([THREAD, false]);
    expect(box(inbox, 'a-1').map((d) => d.message.key)).toEqual([KEY, undefined]);
  });
});

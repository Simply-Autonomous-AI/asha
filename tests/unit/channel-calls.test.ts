// Calls on the channel (docs/plans/archive/agent-calls.md): a consult's record and
// its questions (R2, R3), each refusal (R2, R11), the open call keeping its
// caller working (R10), the outcomes and the one gather (R7, R8), the
// reservation of posts (R11), the close when the caller leaves (R19), and the
// spans and logs of a call (R12). Acceptance A2, A4 and A5.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallRefused, Channel, ChannelRequestInvalid, gatherText } from '../../src/daemon/channel/index.js';
import { JsonLinesLogger, type Logger } from '../../src/daemon/log.js';
import { DaemonTracer, type TraceRecord } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  GATHER_EARLIER_ASKED_CHARS,
  CALL_MAX_ADDRESSEES,
  GATHER_EARLIER_MAX,
  type CallRefusalReason,
  type ConversationEvent,
  type ConversationMessage,
  type Delivery,
} from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { MemoryUserLedger, RecordingLogger } from '../helpers/fakes.js';

const T0 = Date.parse('2026-09-27T12:00:00.000Z');
/** T0 as every message and span the fake clock stamps before time is advanced. */
const AT0 = '2026-09-27T12:00:00.000Z';
/** The caller's post span, as the consult's traceparent names it. */
const POST_SPAN = 'feedfeedfeedfeed';
/** Placed in every question and answer text: no log or span record may hold it (R12). */
const SECRET = 'zebra-quartz-17';

function setup(options: { readonly logger?: Logger; readonly maxPosts?: number; readonly ids?: string } = {}) {
  const logger = options.logger ?? new RecordingLogger();
  /** Every call of the onDeliveryTimeout hook, with all three of its arguments. */
  const timeouts: { channel: string; handle: string; delivery: Delivery }[] = [];
  let n = 0;
  const spans: TraceRecord[] = [];
  let spanIds = 0;
  const clock = () => new Date(Date.now());
  const tracer = new DaemonTracer({
    clock,
    newSpanId: () => (++spanIds).toString(16).padStart(16, '0'),
    record: (r) => spans.push(r),
  });
  const channel = new Channel({
    name: 'main',
    logger,
    clock,
    newId: () => `${options.ids ?? 'id'}${String(++n)}`,
    onDeliveryTimeout: (channelName, handle, delivery) => timeouts.push({ channel: channelName, handle, delivery }),
    maxAgentPostsPerConversation: options.maxPosts ?? 32,
    users: new MemoryUserLedger(),
    tracer,
  });
  const inbox = new Map<string, Delivery[]>();
  /** A member joined under `base`; `singleConsult` as its recipe's flag sets it (docs/plans/archive/nonneural-3d-modeler.md R15a). */
  const join = (base: string, deliveryTimeoutMs = 60_000, singleConsult = false): string => {
    const box: Delivery[] = [];
    const handle = channel.join(base, {
      deliver: (d) => box.push(d),
      deliveryTimeoutMs,
      ...(singleConsult ? { singleConsult: true } : {}),
    });
    inbox.set(handle, box);
    return handle;
  };
  const user = channel.claimUser('alice');
  const events: ConversationEvent[] = [];
  /** The user's message to one agent: it holds the delivery it returns. */
  const ask = (
    to: string,
    text = 'Find out for me, and tell me yourself.',
  ): { conversation: string; delivery: Delivery } => {
    const message = channel.postToConversation({ from: user.id, kind: 'input', text, to });
    channel.watch(message.conversation, (e) => events.push(e));
    const box = present(inbox.get(to), `inbox for ${to}`);
    return { conversation: message.conversation, delivery: present(box.at(-1), `box.at(-1) for ${to}`) };
  };
  /** The delivery a callee holds for a call's question. */
  const question = (handle: string, call: string): Delivery =>
    present(
      present(inbox.get(handle), `inbox for ${handle}`).find(
        (d) => d.message.call?.role === 'question' && d.message.call.id === call,
      ),
      `question ${call} for ${handle}`,
    );
  const gathers = (handle: string): Delivery[] =>
    present(inbox.get(handle), `inbox for ${handle}`).filter((d) => d.message.call?.role === 'gather');
  /** Everything the channel records or shows: its log, the watched conversation's events, the spans, each inbox. */
  const recorded = () => ({
    log: logger instanceof RecordingLogger ? [...logger.entries] : [],
    events: [...events],
    spans: [...spans],
    inbox: Object.fromEntries([...inbox].map(([h, box]) => [h, [...box]])),
  });
  return { channel, logger, timeouts, inbox, join, user, ask, question, gathers, events, spans, recorded };
}

function refusal(fn: () => unknown): CallRefusalReason {
  try {
    fn();
  } catch (error) {
    if (error instanceof CallRefused) return error.reason;
    throw error;
  }
  throw new Error('not refused');
}

/** A refused call's whole error as its caller sees it: the CallRefused class, its reason and its message. */
function refusedWith(fn: () => unknown): {
  readonly name: string;
  readonly reason: CallRefusalReason;
  readonly message: string;
} {
  try {
    fn();
  } catch (error) {
    if (error instanceof CallRefused) return { name: error.name, reason: error.reason, message: error.message };
    throw error;
  }
  throw new Error('not refused');
}

describe('a call (agent-calls R2, R3, R10, R11, R19; A2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a consult of 3 and posts its questions in request order, each marked with the channel-minted call and the user', () => {
    const { channel, join, ask, inbox, logger } = setup();
    const [caller, b, c, d] = [join('hewo'), join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);

    const opened = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: d, text: 'Say: one' },
        { to: b, text: 'Say: two' },
        { to: c, text: 'Say: three' },
      ],
      POST_SPAN,
    );

    // ids: id1 the input, id2 its delivery, id3 the call, then each question and its delivery.
    expect(opened.call).toBe('id3');
    expect(opened.messages.map((m) => [m.to, m.text])).toEqual([
      [d, 'Say: one'],
      [b, 'Say: two'],
      [c, 'Say: three'],
    ]);
    const asked = (id: string, to: string, text: string): ConversationMessage => ({
      id,
      channel: 'main',
      conversation,
      user: 'alice',
      from: caller,
      to,
      kind: 'internal',
      text,
      at: AT0,
      call: { id: 'id3', role: 'question' },
    });
    expect(opened.messages).toEqual([
      asked('id4', d, 'Say: one'),
      asked('id6', b, 'Say: two'),
      asked('id8', c, 'Say: three'),
    ]);
    expect([b, c, d].map((h) => present(inbox.get(h), `inbox for ${h}`).map((x) => x.message.id))).toEqual([
      [present(opened.messages[1], 'opened.messages[1]').id],
      [present(opened.messages[2], 'opened.messages[2]').id],
      [present(opened.messages[0], 'opened.messages[0]').id],
    ]);
    expect((logger as RecordingLogger).entries.filter((e) => e.event === 'channel.call_opened')).toEqual([
      {
        level: 'info',
        event: 'channel.call_opened',
        fields: { channel: 'main', conversation, call: 'id3', caller, addressees: [d, b, c] },
      },
    ]);
    // Every log entry of the call: its opening, then each question posted, never a text.
    const posted = (id: string, to: string, length: number) => ({
      level: 'info',
      event: 'channel.posted',
      fields: {
        channel: 'main',
        id,
        conversation,
        from: caller,
        to,
        kind: 'internal',
        length,
        call: 'id3',
        role: 'question',
      },
    });
    expect((logger as RecordingLogger).entries.filter((e) => e.fields['call'] === 'id3')).toEqual([
      {
        level: 'info',
        event: 'channel.call_opened',
        fields: { channel: 'main', conversation, call: 'id3', caller, addressees: [d, b, c] },
      },
      posted('id4', d, 8),
      posted('id6', b, 8),
      posted('id8', c, 10),
    ]);
  });

  it(`opens a consult of exactly CALL_MAX_ADDRESSEES (${String(CALL_MAX_ADDRESSEES)}) addressees, and refuses 11 (R11)`, () => {
    expect(CALL_MAX_ADDRESSEES).toBe(10);
    const { channel, join, ask, inbox, recorded } = setup();
    const caller = join('hewo');
    const ten = Array.from({ length: 10 }, () => join('many'));
    const eleventh = join('many');
    const { delivery } = ask(caller);
    const before = recorded();
    expect(
      refusedWith(() =>
        channel.openCall(
          caller,
          delivery.deliveryId,
          [...ten, eleventh].map((to) => ({ to, text: 'x' })),
          POST_SPAN,
        ),
      ),
    ).toEqual({
      name: 'CallRefused',
      reason: 'too_many_addressees',
      message: 'too_many_addressees: 11 addressees; a call has at most 10',
    });
    expect(recorded(), 'eleven refused: nothing recorded').toEqual(before);

    // Ten needs 20 of the 32 posts: it opens, one question to each addressee, in request order.
    const opened = channel.openCall(
      caller,
      delivery.deliveryId,
      ten.map((to, i) => ({ to, text: `q${String(i)}` })),
      POST_SPAN,
    );
    expect(opened.messages.map((m) => [m.to, m.text, m.call])).toEqual(
      ten.map((to, i) => [to, `q${String(i)}`, { id: opened.call, role: 'question' }]),
    );
    expect([...ten, eleventh].map((h) => present(inbox.get(h), `inbox for ${h}`).length)).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0,
    ]);
  });

  it('refuses each bad consult with its reason and posts nothing', () => {
    const { channel, join, ask, inbox, recorded } = setup();
    const [caller, b, c] = [join('hewo'), join('hewo'), join('hewo')];
    const others = Array.from({ length: 10 }, () => join('many'));
    const { delivery } = ask(caller);
    const before = recorded();
    const open =
      (requests: { to: string; text: string }[], who = caller, id = delivery.deliveryId) =>
      () =>
        channel.openCall(who, id, requests, POST_SPAN);

    expect(refusal(open([{ to: b, text: 'x' }], b)), "another agent's delivery").toBe('not_holding_delivery');
    expect(refusal(open([{ to: b, text: 'x' }], caller, 'nope')), 'no such delivery').toBe('not_holding_delivery');
    expect(refusal(open([{ to: 'ghost-1', text: 'x' }])), 'unknown').toBe('unknown_handle');
    expect(refusal(open([{ to: caller, text: 'x' }])), 'self').toBe('self_addressed');
    expect(
      refusal(
        open([
          { to: b, text: 'x' },
          { to: b, text: 'y' },
        ]),
      ),
      'duplicate',
    ).toBe('duplicate_addressee');
    expect(refusal(open([b, ...others].map((to) => ({ to, text: 'x' })))), '11 addressees').toBe('too_many_addressees');
    expect(
      refusal(
        open([
          { to: b, text: 'x' },
          { to: c, text: '  ' },
        ]),
      ),
      'empty text',
    ).toBe('empty_text');
    // Nothing logged, shown to a watcher, traced or delivered.
    expect(recorded(), 'nothing recorded').toEqual(before);

    // A callee cannot consult from its question; a caller has one open call per conversation.
    const { call } = channel.openCall(caller, delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN);
    const qBox = present(inbox.get(b), `inbox for ${b}`);
    const q = present(qBox.at(-1), `qBox.at(-1) for ${b}`);
    const opened = recorded();
    expect(
      refusal(() => channel.openCall(b, q.deliveryId, [{ to: c, text: 'y' }], POST_SPAN)),
      'nested',
    ).toBe('nested_call');
    expect(refusal(open([{ to: c, text: 'x' }])), 'second open call').toBe('call_open');
    expect(recorded(), 'nothing recorded for the nested or the second call').toEqual(opened);
    expect(present(inbox.get(c), `inbox for ${c}`), 'nothing delivered to c').toHaveLength(0);
    expect(call).toBe('id3');
  });

  it('limits a caller to one open call per conversation, not overall: with a call open in one, it consults in another (R11)', () => {
    const { channel, join, ask } = setup();
    const [caller, b, c] = [join('hewo'), join('hewo'), join('hewo')];
    const first = ask(caller, 'the first request');
    const firstCall = channel.openCall(caller, first.delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN);
    // The caller acks its turn; its call stays open, and the user's next message is a new conversation.
    channel.ack(caller, first.delivery.deliveryId);
    const second = ask(caller, 'the second request');
    expect(second.conversation).not.toBe(first.conversation);

    // ids: id1-id2 the first input, id3 its call, id4-id5 its question; id6-id7 the second input; this call id8.
    expect(channel.openCall(caller, second.delivery.deliveryId, [{ to: c, text: 'y' }], POST_SPAN)).toEqual({
      call: 'id8',
      messages: [
        {
          id: 'id9',
          channel: 'main',
          conversation: second.conversation,
          user: 'alice',
          from: caller,
          to: c,
          kind: 'internal',
          text: 'y',
          at: AT0,
          call: { id: 'id8', role: 'question' },
        },
      ],
    });
    expect(firstCall.call).toBe('id3');
  });

  it('reserves 2N posts: with 27 of 32 used a consult of 3 is refused post_budget, a consult of 2 is not', () => {
    const { channel, join, ask, recorded } = setup();
    const [caller, b, c, d] = [join('hewo'), join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    for (let i = 0; i < 27; i += 1)
      channel.postToConversation({
        from: d,
        kind: 'internal',
        text: `m${String(i)}`,
        conversation,
        to: caller,
        parentSpanId: POST_SPAN,
      });
    const three = [
      { to: b, text: 'x' },
      { to: c, text: 'x' },
      { to: d, text: 'x' },
    ];

    const before = recorded();
    expect(refusedWith(() => channel.openCall(caller, delivery.deliveryId, three, POST_SPAN))).toEqual({
      name: 'CallRefused',
      reason: 'post_budget',
      message: "post_budget: a call of 3 needs 6 of the conversation's agent posts; 5 remain",
    });
    // R2: refused posting nothing — no log entry, watcher event, span or delivery.
    expect(recorded(), 'nothing recorded').toEqual(before);
    channel.openCall(caller, delivery.deliveryId, three.slice(0, 2), POST_SPAN);
    // 27 + 2 questions posted, 2 answers reserved: 1 post left for anyone else, then none.
    channel.postToConversation({
      from: d,
      kind: 'internal',
      text: 'last',
      conversation,
      to: caller,
      parentSpanId: POST_SPAN,
    });
    // The post past the 32 ends the conversation and is refused (patterns-phase-3 R16).
    expect(
      refusedWith(() =>
        channel.postToConversation({
          from: d,
          kind: 'internal',
          text: 'over',
          conversation,
          to: caller,
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toEqual({
      name: 'CallRefused',
      reason: 'conversation_ended',
      message: `conversation_ended: conversation ${conversation} has ended (budget_exceeded): ${d}'s internal is not posted`,
    });
    expect(channel.isEnded(conversation)).toBe(true);
  });

  it('lets each addressee answer from its reservation when every free post is used, and only then ends at the next post (R11)', () => {
    const { channel, join, ask, question, gathers } = setup();
    const [caller, b, c, d] = [join('hewo'), join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    for (let i = 0; i < 27; i += 1)
      channel.postToConversation({
        from: d,
        kind: 'internal',
        text: `m${String(i)}`,
        conversation,
        to: caller,
        parentSpanId: POST_SPAN,
      });
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'y' },
      ],
      POST_SPAN,
    );
    // 27 + 2 questions + this post = 30 of 32: the 2 left are the answers' reservation, no post is free.
    channel.postToConversation({
      from: d,
      kind: 'internal',
      text: 'last',
      conversation,
      to: caller,
      parentSpanId: POST_SPAN,
    });

    // ids: id1 the input, id2 its delivery, id3-id56 the 27 posts and their deliveries, id57 the call, id58-id61 the
    // questions and their deliveries, id62-id63 'last' and its delivery.
    const answered = (id: string, from: string, text: string): ConversationMessage => ({
      id,
      channel: 'main',
      conversation,
      user: 'alice',
      from,
      to: caller,
      kind: 'internal',
      text,
      at: AT0,
      call: { id: 'id57', role: 'answer', outcome: 'answered' },
    });
    expect(call).toBe('id57');
    expect(channel.answerCall(b, question(b, call).deliveryId, { text: 'from b' })).toEqual(
      answered('id64', b, 'from b'),
    );
    expect(channel.answerCall(c, question(c, call).deliveryId, { text: 'from c' })).toEqual(
      answered('id65', c, 'from c'),
    );
    expect(channel.isEnded(conversation), 'the answers ended nothing').toBe(false);
    expect(gathers(caller).map((g) => g.message.call?.role === 'gather' && g.message.call.answers)).toEqual([
      [
        { from: b, outcome: 'answered', text: 'from b' },
        { from: c, outcome: 'answered', text: 'from c' },
      ],
    ]);
    // All 32 are used now: the next post is the one past the budget.
    expect(
      refusedWith(() =>
        channel.postToConversation({
          from: d,
          kind: 'internal',
          text: 'over',
          conversation,
          to: caller,
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toEqual({
      name: 'CallRefused',
      reason: 'conversation_ended',
      message: `conversation_ended: conversation ${conversation} has ended (budget_exceeded): ${d}'s internal is not posted`,
    });
  });

  it('keeps the caller working while its call is open, after it acked its own delivery, and never concludes the conversation', () => {
    const { channel, join, ask, inbox, question, events } = setup();
    const [caller, b, c] = [join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'y' },
      ],
      POST_SPAN,
    );
    channel.ack(caller, delivery.deliveryId);
    channel.answerCall(b, question(b, call).deliveryId, { text: 'yes' });
    channel.ack(b, question(b, call).deliveryId);

    expect(channel.working(conversation), 'b done, c still asked, the caller waiting').toEqual(
      [c, caller].sort(byCodeUnit),
    );
    expect(
      events.filter((e) => e.type === 'message' && e.message.kind === 'output'),
      'no harness reply',
    ).toEqual([]);
    expect(
      present(inbox.get(caller), `inbox for ${caller}`).filter((d) => d.message.call !== undefined),
      'no answer delivered to the caller before the gather',
    ).toEqual([]);
  });

  it('gives two callers consulting the same callee in one conversation each answer on its own call', () => {
    const { channel, join, user, inbox, question, gathers } = setup();
    const [a1, a2, callee] = [join('hewo'), join('hewo'), join('hewo')];
    const input = channel.postToConversation({ from: user.id, kind: 'input', text: 'all of you' });
    const first = channel.openCall(
      a1,
      present(present(inbox.get(a1), `inbox for ${a1}`)[0], `inbox for ${a1}, entry 0`).deliveryId,
      [{ to: callee, text: 'for a1' }],
      POST_SPAN,
    );
    const second = channel.openCall(
      a2,
      present(present(inbox.get(a2), `inbox for ${a2}`)[0], `inbox for ${a2}, entry 0`).deliveryId,
      [{ to: callee, text: 'for a2' }],
      POST_SPAN,
    );

    const toA2 = channel.answerCall(callee, question(callee, second.call).deliveryId, { text: 'answer for a2' });
    const toA1 = channel.answerCall(callee, question(callee, first.call).deliveryId, { text: 'answer for a1' });

    expect([toA1.to, toA1.call, toA2.to, toA2.call]).toEqual([
      a1,
      { id: first.call, role: 'answer', outcome: 'answered' },
      a2,
      { id: second.call, role: 'answer', outcome: 'answered' },
    ]);
    expect(gathers(a1).map((d) => d.message.call)).toEqual([
      {
        id: first.call,
        role: 'gather',
        context: { from: 'alice', text: 'all of you' },
        requests: [{ to: callee, text: 'for a1' }],
        answers: [{ from: callee, outcome: 'answered', text: 'answer for a1' }],
      },
    ]);
    expect(gathers(a2).map((d) => d.message.call)).toEqual([
      {
        id: second.call,
        role: 'gather',
        context: { from: 'alice', text: 'all of you' },
        requests: [{ to: callee, text: 'for a2' }],
        answers: [{ from: callee, outcome: 'answered', text: 'answer for a2' }],
      },
    ]);
    expect(input.conversation).toBe(toA1.conversation);
  });

  it('releases the reservation of each addressee that did not answer when the call is gathered', () => {
    const { channel, join, ask, question, gathers } = setup();
    const [caller, b, c, d] = [join('hewo'), join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'x' },
        { to: d, text: 'x' },
      ],
      POST_SPAN,
    );
    channel.answerCall(b, question(b, call).deliveryId, { text: 'yes' });
    channel.answerCall(c, question(c, call).deliveryId, { pass: 'not my role' });
    channel.ack(d, question(d, call).deliveryId);
    // 3 questions + 1 answer posted, and the two answers not given are free again: 28 of 32 remain.
    for (let i = 0; i < 22; i += 1)
      channel.postToConversation({
        from: d,
        kind: 'internal',
        text: `m${String(i)}`,
        conversation,
        to: b,
        parentSpanId: POST_SPAN,
      });
    // 6 remain: a consult of 3 from the gather fits exactly; had two stayed reserved, 4 would remain and it would be refused.
    const [gather] = gathers(caller);
    const opened = channel.openCall(
      caller,
      present(gather, 'gather').deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'x' },
        { to: d, text: 'x' },
      ],
      POST_SPAN,
    );
    // ids: id1-id2 the input, id3 the call, id4-id9 its questions, id10 the answer, id11 the pass, id12-id13 the gather,
    // id14-id57 the 22 posts and their deliveries; then this call id58 and its questions.
    const asked = (id: string, to: string): ConversationMessage => ({
      id,
      channel: 'main',
      conversation,
      user: 'alice',
      from: caller,
      to,
      kind: 'internal',
      text: 'x',
      at: AT0,
      call: { id: 'id58', role: 'question' },
    });
    expect(opened).toEqual({ call: 'id58', messages: [asked('id59', b), asked('id61', c), asked('id63', d)] });
  });

  it('closes a call whose caller leaves (R19): no gather, reservations released, a later answer call_closed, the conversation concluded', () => {
    const { channel, join, ask, question, inbox, events, logger, recorded } = setup();
    const [caller, b, c, d] = [join('hewo'), join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'y' },
      ],
      POST_SPAN,
    );
    channel.answerCall(b, question(b, call).deliveryId, { text: 'yes' });

    channel.leave(caller, 'container exited with code 1');

    expect(
      channel.working(conversation),
      'the caller is no longer working; the addressees still hold their questions',
    ).toEqual([b, c]);
    const beforeLate = recorded();
    expect(refusal(() => channel.answerCall(c, question(c, call).deliveryId, { text: 'late' }))).toBe('call_closed');
    // R5: the refusal records nothing — no post, outcome or other log entry, no watcher event, span or delivery.
    expect(recorded(), 'the late answer recorded nothing').toEqual(beforeLate);
    channel.ack(b, question(b, call).deliveryId);
    channel.ack(c, question(c, call).deliveryId);
    expect(
      present(inbox.get(caller), `inbox for ${caller}`).filter((x) => x.message.call?.role === 'gather'),
      'no gather',
    ).toEqual([]);
    const outputs = events.flatMap((e) => (e.type === 'message' && e.message.kind === 'output' ? [e.message] : []));
    expect(outputs.map((m) => [m.from, m.to])).toEqual([['asha', 'alice']]);
    // b answered the call, which is not a status: it stays as delivered; c never answered.
    expect(present(outputs[0], 'outputs[0]').text).toBe(
      [
        'No agent could answer this:',
        `- ${caller} left the channel before replying (container exited with code 1)`,
        `- ${b} received it but said nothing`,
        `- ${c} received it but said nothing`,
      ].join('\n'),
    );
    expect((logger as RecordingLogger).entries.filter((e) => e.event === 'channel.call_closed')).toEqual([
      {
        level: 'warn',
        event: 'channel.call_closed',
        fields: {
          channel: 'main',
          conversation,
          call,
          caller,
          outcomes: [
            { addressee: b, outcome: 'answered' },
            { addressee: c, outcome: null },
          ],
        },
      },
    ]);
    // Released: 2 questions + 1 answer used, nothing reserved; d can post the other 29.
    for (let i = 0; i < 29; i += 1)
      channel.postToConversation({
        from: d,
        kind: 'internal',
        text: `m${String(i)}`,
        conversation,
        to: b,
        parentSpanId: POST_SPAN,
      });
    expect(
      refusedWith(() =>
        channel.postToConversation({
          from: d,
          kind: 'internal',
          text: 'over',
          conversation,
          to: b,
          parentSpanId: POST_SPAN,
        }),
      ),
    ).toEqual({
      name: 'CallRefused',
      reason: 'conversation_ended',
      message: `conversation_ended: conversation ${conversation} has ended (budget_exceeded): ${d}'s internal is not posted`,
    });
  });

  it('a caller that consulted, acked its turn and then crashed — holding no delivery — is named as left in the no-reply text (R19; the s1 review R1-DESIGN-021)', () => {
    const { channel, join, ask, question, events, logger, recorded } = setup();
    const [caller, b, c] = [join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'y' },
      ],
      POST_SPAN,
    );
    // The caller acked its own delivery; the call's questions are the addressees' — it holds nothing.
    channel.ack(caller, delivery.deliveryId);

    channel.leave(caller, 'container exited with code 1');
    expect(
      (logger as RecordingLogger).entries.filter((e) => e.event === 'channel.left'),
      'the call conversation counts as abandoned even with no pending delivery',
    ).toEqual([
      {
        level: 'info',
        event: 'channel.left',
        fields: { channel: 'main', handle: caller, detail: 'container exited with code 1', abandoned: [conversation] },
      },
    ]);
    // The addressees' questions keep their shape: b answers into a closed call, which records nothing (R5).
    const beforeLate = recorded();
    expect(refusedWith(() => channel.answerCall(b, question(b, call).deliveryId, { text: 'late' }))).toEqual({
      name: 'CallRefused',
      reason: 'call_closed',
      message: `call_closed: call ${call} has ${b}'s outcome already, or is closed`,
    });
    expect(recorded(), 'the answer into a closed call recorded nothing').toEqual(beforeLate);
    channel.ack(b, question(b, call).deliveryId);
    channel.ack(c, question(c, call).deliveryId);

    const outputs = events.flatMap((e) => (e.type === 'message' && e.message.kind === 'output' ? [e.message] : []));
    expect(outputs.map((m) => [m.from, m.to, m.text])).toEqual([
      [
        'asha',
        'alice',
        [
          'No agent could answer this:',
          `- ${caller} left the channel before replying (container exited with code 1)`,
          `- ${b} received it but said nothing`,
          `- ${c} received it but said nothing`,
        ].join('\n'),
      ],
    ]);
    expect((logger as RecordingLogger).entries.filter((e) => e.event === 'channel.call_closed')).toEqual([
      {
        level: 'warn',
        event: 'channel.call_closed',
        fields: {
          channel: 'main',
          conversation,
          call,
          caller,
          outcomes: [
            { addressee: b, outcome: null },
            { addressee: c, outcome: null },
          ],
        },
      },
    ]);
  });
});

describe('outcomes and the gather (agent-calls R7, R8, R10, R11; A4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A consult of 5 whose addressees answer, pass, let their question expire, leave, and ack without answering. */
  function fiveOutcomes(logger?: Logger) {
    const t = setup(logger === undefined ? {} : { logger });
    const caller = t.join('hewo', 90_000);
    const [answers, passes, expires, leaves, acks] = [
      t.join('ans'),
      t.join('pas', 10_000),
      t.join('exp', 5_000),
      t.join('lef'),
      t.join('ack'),
    ];
    const { conversation, delivery } = t.ask(caller);
    const requests = [answers, passes, expires, leaves, acks].map((to) => ({
      to,
      text: `${SECRET} question for ${to}`,
    }));
    const { call } = t.channel.openCall(caller, delivery.deliveryId, requests, POST_SPAN);
    t.channel.ack(caller, delivery.deliveryId);
    vi.advanceTimersByTime(1_000);
    t.channel.answerCall(answers, t.question(answers, call).deliveryId, { text: `${SECRET} the answer` });
    t.channel.ack(answers, t.question(answers, call).deliveryId);
    t.channel.answerCall(passes, t.question(passes, call).deliveryId, { pass: 'not my role' });
    t.channel.ack(passes, t.question(passes, call).deliveryId);
    t.channel.leave(leaves, 'container exited with code 137');
    vi.advanceTimersByTime(4_000); // exp's question expires at 5 s
    return { ...t, caller, conversation, call, handles: { answers, passes, expires, leaves, acks } };
  }

  it('delivers exactly one gather, from asha, internal, with every outcome in request order, before the last ack reports the working set', () => {
    const { channel, caller, conversation, call, handles, question, inbox, events, timeouts } = fiveOutcomes();
    expect(timeouts, 'the expired addressee is reported, with the very delivery it held').toEqual([
      { channel: 'main', handle: handles.expires, delivery: question(handles.expires, call) },
    ]);
    expect(channel.working(conversation)).toEqual([handles.acks, caller].sort(byCodeUnit));
    const seen = events.length;

    channel.ack(handles.acks, question(handles.acks, call).deliveryId);

    const gathers = present(inbox.get(caller), `inbox for ${caller}`).filter((d) => d.message.call?.role === 'gather');
    expect(gathers).toHaveLength(1);
    const gather = present(gathers[0], 'gathers[0]').message;
    // ids: id1-id2 the input, id3 the call, id4-id13 its questions, id14 the answer, id15 the pass; the gather id16.
    const expected: ConversationMessage = {
      id: 'id16',
      channel: 'main',
      conversation,
      user: 'alice',
      from: 'asha',
      to: caller,
      kind: 'internal',
      text: `Answers to ${caller}'s call: 1 answered, 1 passed, 1 timed out, 1 left, 1 unanswered.`,
      at: '2026-09-27T12:00:05.000Z',
      call: {
        id: call,
        role: 'gather',
        context: { from: 'alice', text: 'Find out for me, and tell me yourself.' },
        requests: Object.values(handles).map((to) => ({ to, text: `${SECRET} question for ${to}` })),
        answers: [
          { from: handles.answers, outcome: 'answered', text: `${SECRET} the answer` },
          { from: handles.passes, outcome: 'passed', reason: 'not my role' },
          { from: handles.expires, outcome: 'timed_out' },
          { from: handles.leaves, outcome: 'left', detail: 'container exited with code 137' },
          { from: handles.acks, outcome: 'unanswered' },
        ],
      },
    };
    expect(gather).toEqual(expected);
    // The gather's message event comes before the status of the ack that completed the call, which shows the caller working on it.
    const after = events.slice(seen);
    expect(after.map((e) => e.type)).toEqual(['message', 'status']);
    expect(after[0]).toEqual({ type: 'message', message: expected, working: [caller] });
    expect(after[1]).toEqual({ type: 'status', conversation: gather.conversation, working: [caller] });
    // No answer reached the caller in any other way, and nothing was an output.
    expect(
      present(inbox.get(caller), `inbox for ${caller}`).map((d) => d.message.call?.role ?? d.message.kind),
    ).toEqual(['input', 'gather']);
    expect(events.filter((e) => e.type === 'message' && e.message.kind === 'output')).toEqual([]);
  });

  it("bounds the gather's delivery by the caller's delivery timeout, like any delivery", () => {
    const { channel, caller, call, handles, question, gathers, timeouts } = fiveOutcomes();
    channel.ack(handles.acks, question(handles.acks, call).deliveryId);
    const expired = { channel: 'main', handle: handles.expires, delivery: question(handles.expires, call) };
    vi.advanceTimersByTime(89_999);
    expect(timeouts).toEqual([expired]);
    vi.advanceTimersByTime(1);
    expect(timeouts).toEqual([
      expired,
      { channel: 'main', handle: caller, delivery: present(gathers(caller)[0], "the caller's gather") },
    ]);
  });

  it("posts an accepted answer to the caller and a pass as the callee's status, delivering neither to any agent", () => {
    const { channel, join, ask, question, inbox, events, recorded } = setup();
    const [caller, b, c] = [join('hewo'), join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(
      caller,
      delivery.deliveryId,
      [
        { to: b, text: 'x' },
        { to: c, text: 'y' },
      ],
      POST_SPAN,
    );
    const answer = channel.answerCall(b, question(b, call).deliveryId, { text: 'yes' });
    const pass = channel.answerCall(c, question(c, call).deliveryId, { pass: 'not my role' });

    // ids: id1 the input, id2 its delivery, id3 the call, id4-id7 the questions and their deliveries.
    expect(answer).toEqual({
      id: 'id8',
      channel: 'main',
      conversation,
      user: 'alice',
      from: b,
      to: caller,
      kind: 'internal',
      text: 'yes',
      at: AT0,
      call: { id: call, role: 'answer', outcome: 'answered' },
    });
    expect(pass).toEqual({
      id: 'id9',
      channel: 'main',
      conversation,
      user: 'alice',
      from: c,
      to: null,
      kind: 'status',
      text: 'pass: not my role',
      at: AT0,
    });
    // The watcher saw the two questions, the answer and the pass, then the gather the pass completed (R8).
    const shown = events.flatMap((e) => (e.type === 'message' ? [[e.message.id, e.message.call?.role] as const] : []));
    expect(shown).toEqual([
      ['id4', 'question'],
      ['id6', 'question'],
      [answer.id, 'answer'],
      [pass.id, undefined],
      ['id10', 'gather'],
    ]);
    expect([...inbox.values()].flat().filter((d) => d.message.id === answer.id || d.message.id === pass.id)).toEqual(
      [],
    );
    const beforeAgain = recorded();
    expect(
      refusal(() => channel.answerCall(b, question(b, call).deliveryId, { text: 'again' })),
      'a second answer',
    ).toBe('call_closed');
    expect(recorded(), 'the second answer recorded nothing (R5)').toEqual(beforeAgain);
  });

  it('refuses an answer that is too large or not to a call, recording nothing', () => {
    const { channel, join, ask, question, recorded } = setup();
    const [caller, b] = [join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(caller, delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN);
    const before = recorded();
    expect(refusal(() => channel.answerCall(b, question(b, call).deliveryId, { text: 'a'.repeat(1_001) }))).toBe(
      'answer_too_large',
    );
    expect(refusal(() => channel.answerCall(caller, delivery.deliveryId, { text: 'a' }))).toBe('not_a_call');
    expect(refusal(() => channel.answerCall(caller, question(b, call).deliveryId, { text: 'a' }))).toBe(
      'not_holding_delivery',
    );
    // R5: nothing recorded — no log entry (no post, no outcome), no event to a watcher, no span, no delivery.
    expect(recorded()).toEqual(before);
    // Exactly 1,000 characters is accepted, the next id after the question's delivery (id5).
    expect(channel.answerCall(b, question(b, call).deliveryId, { text: 'a'.repeat(1_000) })).toEqual({
      id: 'id6',
      channel: 'main',
      conversation,
      user: 'alice',
      from: b,
      to: caller,
      kind: 'internal',
      text: 'a'.repeat(1_000),
      at: AT0,
      call: { id: 'id3', role: 'answer', outcome: 'answered' },
    });
  });

  it('refuses an agent that holds only call questions in a conversation its internal and output posts, and accepts its status (R6)', () => {
    const { channel, join, ask, question } = setup();
    const [caller, b] = [join('hewo'), join('hewo')];
    const { conversation, delivery } = ask(caller);
    const { call } = channel.openCall(caller, delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN);
    const post = (kind: 'internal' | 'output') => () =>
      channel.postToConversation({
        from: b,
        kind,
        text: 'hi',
        conversation,
        ...(kind === 'internal' ? { to: caller } : {}),
        parentSpanId: POST_SPAN,
      });
    expect(refusal(post('output'))).toBe('call_answer_only');
    expect(refusal(post('internal'))).toBe('call_answer_only');
    // ids: id1-id2 the input, id3 the call, id4-id5 its question; the refused posts minted none.
    expect(channel.post({ from: b, kind: 'status', text: 'ok', conversation })).toEqual({
      id: 'id6',
      channel: 'main',
      conversation,
      user: 'alice',
      from: b,
      to: null,
      kind: 'status',
      text: 'ok',
      at: AT0,
    });
    // The caller holds its own (non-call) delivery: it may post.
    expect(
      channel.postToConversation({
        from: caller,
        kind: 'output',
        text: 'hello',
        conversation,
        parentSpanId: POST_SPAN,
      }),
    ).toEqual({
      id: 'id7',
      channel: 'main',
      conversation,
      user: 'alice',
      from: caller,
      // An output always goes to the user who asked.
      to: 'alice',
      kind: 'output',
      text: 'hello',
      at: AT0,
    });
    channel.ack(b, question(b, call).deliveryId);
  });

  it("gives a call opened from a gather that gather's context, so a context is never a gather (R3)", () => {
    const { channel, join, ask, question, gathers } = setup();
    const [caller, b] = [join('hewo'), join('hewo')];
    const { delivery } = ask(caller, 'the original request');
    const first = channel.openCall(caller, delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN);
    channel.answerCall(b, question(b, first.call).deliveryId, { text: 'one' });
    const second = channel.openCall(
      caller,
      present(gathers(caller)[0], 'gathers(caller)[0]').deliveryId,
      [{ to: b, text: 'y' }],
      POST_SPAN,
    );
    channel.answerCall(b, question(b, second.call).deliveryId, { text: 'two' });
    const last = present(gathers(caller)[1], 'gathers(caller)[1]').message.call;
    expect(last?.role === 'gather' && last.context).toEqual({ from: 'alice', text: 'the original request' });
  });

  it('gatherText counts the non-zero outcomes in order', () => {
    expect(
      gatherText('hewo-1', [
        { from: 'a', outcome: 'passed' },
        ...Array.from({ length: 8 }, () => ({ from: 'b', outcome: 'answered' as const })),
      ]),
    ).toBe("Answers to hewo-1's call: 8 answered, 1 passed.");
  });
});

describe('the spans and logs of a call (agent-calls R12, R19; A5)', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    dir = mkdtempSync(join(tmpdir(), 'asha-calls-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records asha.call, its question and gather deliveries as children, and the call events, never with the texts', () => {
    const file = join(dir, 'daemon.jsonl');
    const logger = new JsonLinesLogger({ file, echo: () => undefined, clock: () => new Date(Date.now()) });
    // A4's call: five outcomes, the first failing one timed_out.
    const five = setup({ logger });
    const caller = five.join('hewo', 90_000);
    const addressees = [
      five.join('ans'),
      five.join('pas'),
      five.join('exp', 5_000),
      five.join('lef'),
      five.join('ack'),
    ];
    const [ans, pas, , lef, ack] = [
      present(addressees[0], 'addressees[0]'),
      present(addressees[1], 'addressees[1]'),
      present(addressees[2], 'addressees[2]'),
      present(addressees[3], 'addressees[3]'),
      present(addressees[4], 'addressees[4]'),
    ];
    const { conversation, delivery } = five.ask(caller);
    const { call } = five.channel.openCall(
      caller,
      delivery.deliveryId,
      addressees.map((to) => ({ to, text: `${SECRET} q` })),
      POST_SPAN,
    );
    five.channel.answerCall(ans, five.question(ans, call).deliveryId, { text: `${SECRET} a` });
    five.channel.answerCall(pas, five.question(pas, call).deliveryId, { pass: 'no' });
    five.channel.ack(ans, five.question(ans, call).deliveryId);
    five.channel.ack(pas, five.question(pas, call).deliveryId);
    five.channel.leave(lef, 'bye');
    vi.advanceTimersByTime(5_000);
    // exp's question expired at 5 s: the hook was called once, for it, and for nothing else.
    expect(five.timeouts).toEqual([
      {
        channel: 'main',
        handle: present(addressees[2], 'addressees[2]'),
        delivery: five.question(present(addressees[2], 'addressees[2]'), call),
      },
    ]);
    five.channel.ack(ack, five.question(ack, call).deliveryId);

    const callSpan = present(
      five.spans.find((s) => s.name === 'asha.call'),
      "span named 'asha.call'",
    );
    // Span ids in order of start: the conversation 1, the input's delivery 2, the call 3, its questions' deliveries 4-8.
    expect(callSpan).toEqual({
      traceId: traceIdFor(conversation),
      spanId: '0000000000000003',
      parentSpanId: POST_SPAN,
      name: 'asha.call',
      kind: 'call',
      channel: 'main',
      handle: caller,
      start: AT0,
      end: '2026-09-27T12:00:05.000Z',
      status: 'error',
      reason: 'expired',
    });
    expect(Object.keys(callSpan)).toEqual([
      'traceId',
      'spanId',
      'parentSpanId',
      'name',
      'kind',
      'channel',
      'handle',
      'start',
      'end',
      'status',
      'reason',
    ]);
    const children = five.spans.filter((s) => s.parentSpanId === callSpan.spanId);
    const byToString = (a: unknown, b: unknown) => byCodeUnit(String(a), String(b));
    expect(children.map((s) => [s.name, s.handle]).sort(byToString)).toEqual(
      addressees.map((h) => ['asha.delivery', h]).sort(byToString),
    );
    // The gather's delivery span is open until the caller acks it; it too is the call's child.
    const gather = present(five.gathers(caller)[0], 'five.gathers(caller)[0]');
    five.channel.ack(caller, gather.deliveryId);
    expect(five.spans.at(-1)).toEqual({
      traceId: traceIdFor(conversation),
      spanId: '0000000000000009',
      parentSpanId: callSpan.spanId,
      name: 'asha.delivery',
      kind: 'delivery',
      channel: 'main',
      handle: caller,
      start: '2026-09-27T12:00:05.000Z',
      end: '2026-09-27T12:00:05.000Z',
      status: 'ok',
      reason: null,
    });

    // An all-answered call: info, span ok.
    const ok = setup({ logger, ids: 'ok' });
    const [okCaller, okCallee] = [ok.join('hewo'), ok.join('hewo')];
    const { conversation: okConversation, delivery: okDelivery } = ok.ask(okCaller);
    const okCall = ok.channel.openCall(
      okCaller,
      okDelivery.deliveryId,
      [{ to: okCallee, text: `${SECRET} q` }],
      POST_SPAN,
    ).call;
    ok.channel.answerCall(okCallee, ok.question(okCallee, okCall).deliveryId, { text: `${SECRET} a` });
    expect(ok.spans.find((s) => s.name === 'asha.call')).toEqual({
      traceId: traceIdFor(okConversation),
      spanId: '0000000000000003',
      parentSpanId: POST_SPAN,
      name: 'asha.call',
      kind: 'call',
      channel: 'main',
      handle: okCaller,
      start: '2026-09-27T12:00:05.000Z',
      end: '2026-09-27T12:00:05.000Z',
      status: 'ok',
      reason: null,
    });

    // A2's closed call: error/agent_left.
    const closed = setup({ logger, ids: 'cl' });
    const [clCaller, clCallee] = [closed.join('hewo'), closed.join('hewo')];
    const { conversation: clConversation, delivery: clDelivery } = closed.ask(clCaller);
    closed.channel.openCall(clCaller, clDelivery.deliveryId, [{ to: clCallee, text: `${SECRET} q` }], POST_SPAN);
    closed.channel.leave(clCaller, 'crashed');
    expect(closed.spans.find((s) => s.name === 'asha.call')).toEqual({
      traceId: traceIdFor(clConversation),
      spanId: '0000000000000003',
      parentSpanId: POST_SPAN,
      name: 'asha.call',
      kind: 'call',
      channel: 'main',
      handle: clCaller,
      start: '2026-09-27T12:00:05.000Z',
      end: '2026-09-27T12:00:05.000Z',
      status: 'error',
      reason: 'agent_left',
    });

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(
      lines.filter((l) => l.includes(SECRET)),
      'no log line holds a question or answer text',
    ).toEqual([]);
    expect(JSON.stringify([...five.spans, ...ok.spans, ...closed.spans])).not.toContain(SECRET);
    const records = lines.map(
      (l) => JSON.parse(l) as { level: string; event: string; call?: string; [k: string]: unknown },
    );
    const ofCall = (id: string, event: string) => records.filter((r) => r.call === id && r.event === event);
    expect(ofCall(call, 'channel.call_opened').map((r) => [r.level, r['addressees']])).toEqual([['info', addressees]]);
    expect(ofCall(call, 'channel.call_outcome').map((r) => [r.level, r['addressee'], r['outcome'], r['ms']])).toEqual([
      ['info', addressees[0], 'answered', 0],
      ['info', addressees[1], 'passed', 0],
      ['info', addressees[3], 'left', 0],
      ['info', addressees[2], 'timed_out', 5_000],
      ['info', addressees[4], 'unanswered', 5_000],
    ]);
    expect(ofCall(call, 'channel.call_gathered').map((r) => [r.level, r['counts'], r['ms']])).toEqual([
      ['warn', { answered: 1, passed: 1, timed_out: 1, left: 1, unanswered: 1 }, 5_000],
    ]);
    expect(ofCall(okCall, 'channel.call_gathered').map((r) => [r.level, r['counts']])).toEqual([
      ['info', { answered: 1, passed: 0, timed_out: 0, left: 0, unanswered: 0 }],
    ]);

    // The 3am query (docs/architecture/index.md#logs) finds both calls that lost answers, and not the all-answered one.
    const query = 'select((.event=="channel.call_gathered" or .event=="channel.call_closed") and .level=="warn")';
    const found = execFileSync('jq', ['-c', query, file], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; call: string });
    const label = (c: string): string => {
      if (c === call) return 'five';
      if (c === okCall) return 'ok';
      return 'closed';
    };
    expect(found.map((r) => [r.event, label(r.call)])).toEqual([
      ['channel.call_gathered', 'five'],
      ['channel.call_closed', 'closed'],
    ]);
  });
});

describe("a gathered call's asha.call reason is its first failing outcome's, in request order (agent-calls R12)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends error agent_left when the first failing outcome is left, though a later one is unanswered', () => {
    const t = setup();
    const [caller, b, c, d] = [t.join('hewo'), t.join('hewo'), t.join('hewo'), t.join('hewo')];
    const { conversation, delivery } = t.ask(caller);
    const { call } = t.channel.openCall(
      caller,
      delivery.deliveryId,
      [b, c, d].map((to) => ({ to, text: 'x' })),
      POST_SPAN,
    );
    t.channel.answerCall(b, t.question(b, call).deliveryId, { text: 'yes' });
    vi.advanceTimersByTime(1_000);
    t.channel.ack(d, t.question(d, call).deliveryId);
    t.channel.leave(c, 'container exited with code 1');

    // Gathered, not closed: the caller is still here.
    expect(t.gathers(caller).map((g) => g.message.call?.role === 'gather' && g.message.call.answers)).toEqual([
      [
        { from: b, outcome: 'answered', text: 'yes' },
        { from: c, outcome: 'left', detail: 'container exited with code 1' },
        { from: d, outcome: 'unanswered' },
      ],
    ]);
    expect(t.spans.filter((s) => s.name === 'asha.call')).toEqual([
      {
        traceId: traceIdFor(conversation),
        spanId: '0000000000000003',
        parentSpanId: POST_SPAN,
        name: 'asha.call',
        kind: 'call',
        channel: 'main',
        handle: caller,
        start: AT0,
        end: '2026-09-27T12:00:01.000Z',
        status: 'error',
        reason: 'agent_left',
      },
    ]);
    // R12: each outcome with its ms since the question, and the gather at warn, since not every outcome was answered or passed.
    const outcome = (addressee: string, result: string, ms: number) => ({
      level: 'info',
      event: 'channel.call_outcome',
      fields: { channel: 'main', conversation, call, addressee, outcome: result, ms },
    });
    expect((t.logger as RecordingLogger).entries.filter((e) => e.event.startsWith('channel.call_'))).toEqual([
      {
        level: 'info',
        event: 'channel.call_opened',
        fields: { channel: 'main', conversation, call, caller, addressees: [b, c, d] },
      },
      outcome(b, 'answered', 0),
      outcome(d, 'unanswered', 1_000),
      outcome(c, 'left', 1_000),
      {
        level: 'warn',
        event: 'channel.call_gathered',
        fields: {
          channel: 'main',
          conversation,
          call,
          caller,
          counts: { answered: 1, passed: 0, timed_out: 0, left: 1, unanswered: 1 },
          ms: 1_000,
        },
      },
    ]);
  });

  it('ends error unanswered when the first failing outcome in request order is unanswered, though left came first', () => {
    const t = setup();
    const [caller, b, c] = [t.join('hewo'), t.join('hewo'), t.join('hewo')];
    const { conversation, delivery } = t.ask(caller);
    const { call } = t.channel.openCall(
      caller,
      delivery.deliveryId,
      [b, c].map((to) => ({ to, text: 'x' })),
      POST_SPAN,
    );
    t.channel.leave(c, 'container exited with code 137');
    vi.advanceTimersByTime(2_000);
    t.channel.ack(b, t.question(b, call).deliveryId);

    expect(t.gathers(caller).map((g) => g.message.call?.role === 'gather' && g.message.call.answers)).toEqual([
      [
        { from: b, outcome: 'unanswered' },
        { from: c, outcome: 'left', detail: 'container exited with code 137' },
      ],
    ]);
    expect(t.spans.filter((s) => s.name === 'asha.call')).toEqual([
      {
        traceId: traceIdFor(conversation),
        spanId: '0000000000000003',
        parentSpanId: POST_SPAN,
        name: 'asha.call',
        kind: 'call',
        channel: 'main',
        handle: caller,
        start: AT0,
        end: '2026-09-27T12:00:02.000Z',
        status: 'error',
        reason: 'unanswered',
      },
    ]);
  });
});

describe("a singleConsult caller's gathers carry its earlier consults (docs/plans/archive/nonneural-3d-modeler.md R15a)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** One consult of `callee` from the delivery `holding`, answered `answer`: the caller's gather delivery. */
  const consulted = (
    t: ReturnType<typeof setup>,
    caller: string,
    callee: string,
    holding: Delivery,
    text: string,
    answer: string,
  ): Delivery => {
    const { call } = t.channel.openCall(caller, holding.deliveryId, [{ to: callee, text }], POST_SPAN);
    const asked = t.question(callee, call);
    t.channel.answerCall(callee, asked.deliveryId, { text: answer });
    t.channel.ack(callee, asked.deliveryId);
    return present(t.gathers(caller).at(-1), `the gather of ${call}`);
  };

  it('carries none on its first gather, and on its second the first call’s requests and answers', () => {
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { delivery } = t.ask(caller, 'run the build');

    const first = consulted(t, caller, callee, delivery, 'step one', 'DONE one');
    const second = consulted(t, caller, callee, first, 'step two', 'DONE two');

    expect(first.message.call).toEqual({
      id: 'id3',
      role: 'gather',
      context: { from: t.user.id, text: 'run the build' },
      requests: [{ to: callee, text: 'step one' }],
      answers: [{ from: callee, outcome: 'answered', text: 'DONE one' }],
    });
    expect(second.message.call).toEqual({
      // ids: id1-id2 the input; the first call id3, its question id4-id5, answer id6, gather id7-id8; this call id9.
      id: 'id9',
      role: 'gather',
      context: { from: t.user.id, text: 'run the build' },
      requests: [{ to: callee, text: 'step two' }],
      answers: [{ from: callee, outcome: 'answered', text: 'DONE two' }],
      earlier: [
        {
          requests: [{ to: callee, text: 'step one' }],
          answers: [{ from: callee, outcome: 'answered', text: 'DONE one' }],
        },
      ],
    });
  });

  it('attaches none to any other caller’s gather: its second gather is as before, byte for byte', () => {
    const t = setup();
    const [caller, callee] = [t.join('hewo'), t.join('hewo')];
    const { delivery } = t.ask(caller, 'run the build');

    const first = consulted(t, caller, callee, delivery, 'step one', 'DONE one');
    const second = consulted(t, caller, callee, first, 'step two', 'DONE two');

    expect(second.message.call).toEqual({
      // ids: id1-id2 the input; the first call id3, its question id4-id5, answer id6, gather id7-id8; this call id9.
      id: 'id9',
      role: 'gather',
      context: { from: t.user.id, text: 'run the build' },
      requests: [{ to: callee, text: 'step two' }],
      answers: [{ from: callee, outcome: 'answered', text: 'DONE two' }],
    });
  });

  it('carries each singleConsult caller only its own earlier calls when two share a conversation', () => {
    const t = setup();
    const [a1, a2, callee] = [t.join('hewo', 60_000, true), t.join('hewo', 60_000, true), t.join('hewo')];
    // The user's message to everyone: each of the three holds a delivery of it.
    t.channel.postToConversation({ from: t.user.id, kind: 'input', text: 'all of you' });
    const inputOf = (h: string): Delivery => present(present(t.inbox.get(h), `inbox for ${h}`)[0], `${h}'s input`);

    const a1First = consulted(t, a1, callee, inputOf(a1), 'a1 one', 'DONE a1 one');
    const a2First = consulted(t, a2, callee, inputOf(a2), 'a2 one', 'DONE a2 one');
    const a1Second = consulted(t, a1, callee, a1First, 'a1 two', 'DONE a1 two');
    const a2Second = consulted(t, a2, callee, a2First, 'a2 two', 'DONE a2 two');

    const earlierOf = (g: Delivery) => (g.message.call?.role === 'gather' ? g.message.call.earlier : 'not a gather');
    // a2's first gather follows a1's call in the conversation, and carries none of it.
    expect([a1First, a2First, a1Second, a2Second].map(earlierOf)).toEqual([
      undefined,
      undefined,
      [
        {
          requests: [{ to: callee, text: 'a1 one' }],
          answers: [{ from: callee, outcome: 'answered', text: 'DONE a1 one' }],
        },
      ],
      [
        {
          requests: [{ to: callee, text: 'a2 one' }],
          answers: [{ from: callee, outcome: 'answered', text: 'DONE a2 one' }],
        },
      ],
    ]);
  });

  it(`keeps the conversation's last GATHER_EARLIER_MAX calls, whoever made them: each gather carries its caller's own among them`, () => {
    // docs/architecture/channel.md, "The gather's earlier answers": at most the conversation's last 12 calls.
    expect(GATHER_EARLIER_MAX).toBe(12);
    const t = setup({ maxPosts: 64 });
    const [a1, a2, callee] = [t.join('hewo', 60_000, true), t.join('hewo', 60_000, true), t.join('hewo')];
    t.channel.postToConversation({ from: t.user.id, kind: 'input', text: 'all of you' });
    const inputOf = (h: string): Delivery => present(present(t.inbox.get(h), `inbox for ${h}`)[0], `${h}'s input`);
    let [h1, h2] = [inputOf(a1), inputOf(a2)];
    const gathered: Record<string, Delivery> = {};
    // In turn, seven calls each: a1 1, a2 1, a1 2, ..., a2 7 — then an eighth each.
    for (let i = 1; i <= 8; i += 1) {
      h1 = consulted(t, a1, callee, h1, `a1 ${String(i)}`, `a1 ${String(i)}`);
      gathered[`a1 ${String(i)}`] = h1;
      h2 = consulted(t, a2, callee, h2, `a2 ${String(i)}`, `a2 ${String(i)}`);
      gathered[`a2 ${String(i)}`] = h2;
    }
    const earlierTexts = (key: string): string[] | string => {
      const call = present(gathered[key], key).message.call;
      return call?.role === 'gather'
        ? (call.earlier ?? []).map((e) => e.answers.map((a) => a.text ?? '').join())
        : 'not a gather';
    };

    expect(Object.fromEntries(['a1 7', 'a2 7', 'a1 8', 'a2 8'].map((k) => [k, earlierTexts(k)]))).toEqual({
      // The 13th call (a1 7) sees 12 recorded, and is itself the 13th: a1 1, the oldest, goes.
      'a1 7': ['a1 1', 'a1 2', 'a1 3', 'a1 4', 'a1 5', 'a1 6'],
      // The 14th (a2 7) sees a2 1 still among the last 12; then a2 1 goes.
      'a2 7': ['a2 1', 'a2 2', 'a2 3', 'a2 4', 'a2 5', 'a2 6'],
      // a1 made seven calls before its eighth, but the conversation keeps 12 calls, six of them a1's.
      'a1 8': ['a1 2', 'a1 3', 'a1 4', 'a1 5', 'a1 6', 'a1 7'],
      // a1 8 pushed out a1 2, another caller's call; a2 keeps its last six.
      'a2 8': ['a2 2', 'a2 3', 'a2 4', 'a2 5', 'a2 6', 'a2 7'],
    });
  });

  it('refuses its consult of two too_many_addressees, whatever its image offered, posting nothing; another caller’s is opened', () => {
    const t = setup();
    const [caller, b, c] = [t.join('hewo', 60_000, true), t.join('hewo'), t.join('hewo')];
    const { conversation, delivery } = t.ask(caller, 'ask both');
    const two = [
      { to: b, text: 'x' },
      { to: c, text: 'y' },
    ];
    const before = t.recorded();

    let refused: unknown;
    try {
      t.channel.openCall(caller, delivery.deliveryId, two, POST_SPAN);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(CallRefused);
    expect((refused as CallRefused).reason).toBe('too_many_addressees');
    expect((refused as CallRefused).message).toBe(
      `too_many_addressees: ${caller}'s recipe names singleConsult: a consult names one addressee, and this one names 2`,
    );
    // Posting nothing: no log entry, watcher event, span or delivery.
    expect(t.recorded(), 'nothing recorded').toEqual(before);
    // Its consult of one opens (ids: id1-id2 the input; the call id3, its question id4); a caller without the flag
    // consults both at once, as before.
    expect(t.channel.openCall(caller, delivery.deliveryId, [{ to: b, text: 'x' }], POST_SPAN)).toEqual({
      call: 'id3',
      messages: [
        {
          id: 'id4',
          channel: 'main',
          conversation,
          user: 'alice',
          from: caller,
          to: b,
          kind: 'internal',
          text: 'x',
          at: AT0,
          call: { id: 'id3', role: 'question' },
        },
      ],
    });
    const other = t.join('hewo');
    const asked = t.ask(other, 'ask both');
    expect(t.channel.openCall(other, asked.delivery.deliveryId, two, POST_SPAN).messages.map((m) => m.to)).toEqual([
      b,
      c,
    ]);
  });

  it("refuses a singleConsult member's internal broadcast at the post path too, and a named addressee posts as before (3d-modeler R15c)", () => {
    const t = setup();
    const [caller, b] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { conversation } = t.ask(caller, 'start the build');
    const before = t.recorded();

    let refused: unknown;
    try {
      t.channel.postToConversation({
        from: caller,
        kind: 'internal',
        text: 'to everyone',
        conversation,
        parentSpanId: POST_SPAN,
      });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ChannelRequestInvalid);
    expect((refused as Error).message).toBe(
      `${caller}'s recipe names singleConsult: its send_message names one addressee, and this one names none`,
    );
    expect(t.recorded(), 'nothing recorded').toEqual(before);

    // A named addressee posts and delivers as R15c's handoff requires.
    const posted = t.channel.postToConversation({
      from: caller,
      kind: 'internal',
      text: 'build /channel/build-1/spec.json',
      to: b,
      conversation,
      parentSpanId: POST_SPAN,
    });
    expect(posted.to).toBe(b);
    expect(present(t.inbox.get(b), `inbox for ${b}`).map((d) => d.message.id)).toContain(posted.id);

    // A member without the flag broadcasts as before.
    const plain = t.join('hewo');
    const broadcast = t.channel.postToConversation({
      from: plain,
      kind: 'internal',
      text: 'to everyone',
      conversation,
      parentSpanId: POST_SPAN,
    });
    expect(broadcast.to).toBeNull();
  });

  it('opens a consult identical to its previous one as any consult: its question is posted and its gather follows', () => {
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { delivery } = t.ask(caller, 'run the build');
    const first = consulted(t, caller, callee, delivery, 'step one', 'DONE one');

    const again = t.channel.openCall(caller, first.deliveryId, [{ to: callee, text: 'step one' }], POST_SPAN);

    expect(again.messages.map((m) => [m.from, m.to, m.text, m.call])).toEqual([
      [caller, callee, 'step one', { id: again.call, role: 'question' }],
    ]);
    t.channel.answerCall(callee, t.question(callee, again.call).deliveryId, { text: 'DONE again' });
    expect(t.gathers(caller).map((g) => g.message.call?.id)).toEqual(['id3', again.call]);
  });

  it(`keeps at most GATHER_EARLIER_MAX (${String(GATHER_EARLIER_MAX)}) earlier calls: the 14th gather carries the 2nd to the 13th`, () => {
    expect(GATHER_EARLIER_MAX).toBe(12);
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    let holding = t.ask(caller, 'run the build').delivery;
    for (let i = 1; i <= 14; i++)
      holding = consulted(t, caller, callee, holding, `step ${String(i)}`, `DONE ${String(i)}`);

    const last = present(holding.message.call, 'the 14th gather’s call');
    expect(last.role === 'gather' ? last.earlier : undefined).toEqual(
      Array.from({ length: 12 }, (_, i) => ({
        requests: [{ to: callee, text: `step ${String(i + 2)}` }],
        answers: [{ from: callee, outcome: 'answered', text: `DONE ${String(i + 2)}` }],
      })),
    );
  });

  it(`keeps each earlier request's first GATHER_EARLIER_ASKED_CHARS (${String(GATHER_EARLIER_ASKED_CHARS)}) characters, so the kept requests stay bounded`, () => {
    expect(GATHER_EARLIER_ASKED_CHARS).toBe(200);
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { delivery } = t.ask(caller, 'run the build');
    const long = `${'a'.repeat(200)}b`;

    const first = consulted(t, caller, callee, delivery, long, 'DONE one');
    const second = consulted(t, caller, callee, first, 'step two', 'DONE two');

    // The first gather's own request is whole; the second carries it cut to 200 characters.
    expect(first.message.call?.role === 'gather' ? first.message.call.requests : undefined).toEqual([
      { to: callee, text: long },
    ]);
    expect(second.message.call?.role === 'gather' ? second.message.call.earlier : undefined).toEqual([
      {
        requests: [{ to: callee, text: 'a'.repeat(200) }],
        answers: [{ from: callee, outcome: 'answered', text: 'DONE one' }],
      },
    ]);
  });

  it('releases them when the conversation settles: the answer to its ask opens a round whose first gather carries none', () => {
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { conversation, delivery } = t.ask(caller, 'run the build');
    const first = consulted(t, caller, callee, delivery, 'step one', 'DONE one');
    // The caller asks the user on its gather, and acks it: nobody works on the conversation, and it settles.
    t.channel.postToConversation({
      from: caller,
      kind: 'output',
      conversation,
      text: 'Which colour?',
      parentSpanId: POST_SPAN,
      asks: true,
    });
    t.channel.ack(caller, first.deliveryId);
    t.channel.ack(caller, delivery.deliveryId);
    expect(t.channel.isSettled(conversation)).toBe(true);

    t.channel.answer({ from: t.user.id, conversation, text: 'Red.' });
    const answered = present(present(t.inbox.get(caller), `inbox for ${caller}`).at(-1), 'the answer’s delivery');
    const next = consulted(t, caller, callee, answered, 'step two', 'DONE two');

    expect(next.message.call).toEqual({
      // ids: the first consult id3-id8, the ask id9, the user's answer id10-id11; this call id12.
      id: 'id12',
      role: 'gather',
      context: { from: t.user.id, text: 'Red.' },
      requests: [{ to: callee, text: 'step two' }],
      answers: [{ from: callee, outcome: 'answered', text: 'DONE two' }],
    });
  });

  it('releases them when the harness ends the conversation: a call gathered after the end carries none', () => {
    const t = setup();
    const [caller, callee] = [t.join('hewo', 60_000, true), t.join('hewo')];
    const { conversation, delivery } = t.ask(caller, 'run the build');
    const first = consulted(t, caller, callee, delivery, 'step one', 'DONE one');
    const open = t.channel.openCall(caller, first.deliveryId, [{ to: callee, text: 'step two' }], POST_SPAN);

    t.channel.end(conversation, 'budget_exceeded', 'ended under test');
    // Its answer is refused now; its ack records the outcome unanswered, which gathers the call.
    t.channel.ack(callee, t.question(callee, open.call).deliveryId);

    expect(present(t.gathers(caller).at(-1), 'the gather after the end').message.call).toEqual({
      id: open.call,
      role: 'gather',
      context: { from: t.user.id, text: 'run the build' },
      requests: [{ to: callee, text: 'step two' }],
      answers: [{ from: callee, outcome: 'unanswered' }],
    });
  });
});

/** Keeps the message type in use for readers of the helpers. */
export type { ConversationMessage };

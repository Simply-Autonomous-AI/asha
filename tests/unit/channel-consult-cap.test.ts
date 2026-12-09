// A per-callee consult cap, kept by the channel (the teams audit's PAT-0, debt D41): a caller whose recipe names
// `maxConsultsPerCallee` consults any one addressee at most that many times in a conversation; the next consult naming
// it is refused `consult_cap` with its exact detail, nothing posted, the refusal logged; each gather names the
// addressees the caller has reached; counts are per caller and addressee, per conversation, and start from none in a
// new conversation and in a round an ask's answer opens (R25).

import { describe, expect, it } from 'vitest';

import { CallRefused, Channel } from '../../src/daemon/channel/index.js';
import { DaemonTracer } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { MemoryUserLedger, RecordingLogger } from '../helpers/fakes.js';

const POST_SPAN = 'feedfeedfeedfeed';
const CAP = 3;
const TWO = 2;
const FOUR = 4;
const POSTS = 32;
const HEX = 16;
const BOUND_MS = 60_000;

function setup() {
  const logger = new RecordingLogger();
  let n = 0;
  const clock = () => new Date('2026-12-07T12:00:00.000Z');
  const channel = new Channel({
    name: 'main',
    logger,
    clock,
    newId: () => `id${String(++n)}`,
    onDeliveryTimeout: () => undefined,
    maxAgentPostsPerConversation: POSTS,
    users: new MemoryUserLedger(),
    tracer: new DaemonTracer({
      clock,
      newSpanId: () => (++n).toString(HEX).padStart(HEX, '0'),
      record: () => undefined,
    }),
  });
  const inbox = new Map<string, Delivery[]>();
  const join = (base: string, cap?: number): string => {
    const box: Delivery[] = [];
    const handle = channel.join(base, {
      deliver: (d) => box.push(d),
      deliveryTimeoutMs: BOUND_MS,
      ...(cap === undefined ? {} : { maxConsultsPerCallee: cap }),
    });
    inbox.set(handle, box);
    return handle;
  };
  const box = (handle: string): Delivery[] => present(inbox.get(handle), `the inbox of ${handle}`);
  const user = channel.claimUser('alice');
  const input = (to: string): { conversation: string; held: Delivery } => {
    const message = channel.postToConversation({ from: user.id, kind: 'input', text: 'Write a sentence.', to });
    return { conversation: message.conversation, held: present(box(to).at(-1), 'the input delivery') };
  };
  /** One round: `caller` consults `to` from `held`, each addressee answers, and the gather it then holds. */
  const round = (caller: string, held: Delivery, to: readonly string[], r: number): Delivery => {
    const opened = channel.openCall(
      caller,
      held.deliveryId,
      to.map((t) => ({ to: t, text: `Round ${String(r)}. Draft: the harbour is quiet.` })),
      POST_SPAN,
    );
    to.forEach((t) => {
      const question = present(
        box(t).find((d) => d.message.call?.role === 'question' && d.message.call.id === opened.call),
        `the question to ${t}`,
      );
      channel.answerCall(t, question.deliveryId, { text: `Round ${String(r)}: REVISE: write it again.` });
      channel.ack(t, question.deliveryId);
    });
    return present(box(caller).at(-1), 'the gather');
  };
  const refused = (fn: () => unknown): { reason: string; message: string } => {
    try {
      fn();
    } catch (error) {
      if (error instanceof CallRefused) return { reason: error.reason, message: error.message };
      throw error;
    }
    throw new Error('not refused');
  };
  return { channel, logger, join, box, user, input, round, refused };
}

const cappedOf = (d: Delivery): unknown => (d.message.call?.role === 'gather' ? d.message.call.capped : 'no gather');

describe('maxConsultsPerCallee (PAT-0)', () => {
  it('lets a capped caller consult an addressee three times, names it in the third gather, and refuses the fourth with the exact detail, posting nothing', () => {
    const { logger, join, box, input, round, refused, channel } = setup();
    const writer = join('writer', CAP);
    const critic = join('critic');
    const { conversation, held } = input(writer);
    const g1 = round(writer, held, [critic], 1);
    const g2 = round(writer, g1, [critic], TWO);
    const g3 = round(writer, g2, [critic], CAP);
    expect([g1, g2, g3].map(cappedOf)).toEqual([undefined, undefined, { limit: CAP, handles: ['critic-1'] }]);
    const posts = channel.postsUsed(conversation);
    expect(
      refused(() =>
        channel.openCall(writer, g3.deliveryId, [{ to: critic, text: 'Round 4. Draft: again.' }], POST_SPAN),
      ),
    ).toEqual({
      reason: 'consult_cap',
      message: `consult_cap: writer-1's recipe names maxConsultsPerCallee 3: critic-1 was consulted 3 times in conversation ${conversation}, and is consulted no more`,
    });
    // Nothing posted: the critic holds three questions, the posts used are unchanged, and the refusal is logged.
    expect(box(critic).flatMap((d) => (d.message.call?.role === 'question' ? [d.message.text] : []))).toEqual(
      [1, TWO, CAP].map((r) => `Round ${String(r)}. Draft: the harbour is quiet.`),
    );
    expect(channel.postsUsed(conversation)).toBe(posts);
    expect(logger.entries.filter((e) => e.event === 'channel.consult_capped')).toEqual([
      {
        level: 'warn',
        event: 'channel.consult_capped',
        fields: { channel: 'main', conversation, caller: writer, callee: critic, limit: CAP },
      },
    ]);
  });

  it('counts each addressee apart: another is consulted after one is capped, and a consult naming a capped one is refused whole', () => {
    const { join, box, input, round, refused, channel, logger } = setup();
    const writer = join('writer', 1);
    const [critic, editor] = [join('critic'), join('editor')];
    const { conversation, held } = input(writer);
    const g1 = round(writer, held, [critic], 1);
    expect(cappedOf(g1)).toEqual({ limit: 1, handles: ['critic-1'] });
    const posts = channel.postsUsed(conversation);
    expect(
      refused(() =>
        channel.openCall(
          writer,
          g1.deliveryId,
          [
            { to: editor, text: 'Round 2. Draft: a.' },
            { to: critic, text: 'Round 2. Draft: a.' },
          ],
          POST_SPAN,
        ),
      ),
    ).toEqual({
      reason: 'consult_cap',
      message: `consult_cap: writer-1's recipe names maxConsultsPerCallee 1: critic-1 was consulted 1 time in conversation ${conversation}, and is consulted no more`,
    });
    expect(channel.postsUsed(conversation)).toBe(posts);
    expect(logger.entries.filter((e) => e.event === 'channel.consult_capped')).toEqual([
      {
        level: 'warn',
        event: 'channel.consult_capped',
        fields: { channel: 'main', conversation, caller: writer, callee: critic, limit: 1 },
      },
    ]);
    // The refused call asked neither, so the editor is still unconsulted: its first consult opens, and caps it too.
    expect(box(editor)).toEqual([]);
    const g2 = round(writer, g1, [editor], TWO);
    expect(cappedOf(g2)).toEqual({ limit: 1, handles: ['critic-1', 'editor-1'] });
  });

  it('counts per caller: an uncapped caller is never refused or told, and a capped one is counted on its own', () => {
    const { join, input, round } = setup();
    const free = join('free');
    const capped = join('writer', CAP);
    const critic = join('critic');
    const last = [1, TWO, CAP, FOUR].reduce((held, r) => round(free, held, [critic], r), input(free).held);
    expect(cappedOf(last)).toBeUndefined();
    // The free caller's four consults of critic-1 count nothing against writer-1's cap.
    const g1 = round(capped, input(capped).held, [critic], 1);
    expect(cappedOf(g1)).toBeUndefined();
  });

  it("counts per caller in one conversation: a second capped caller is not capped by the first one's consults of the same addressee", () => {
    const { join, box, input, round, channel } = setup();
    const writer = join('writer', 1);
    const editor = join('editor', TWO);
    const critic = join('critic');
    const { conversation, held } = input(writer);
    const g1 = round(writer, held, [critic], 1);
    expect(cappedOf(g1)).toEqual({ limit: 1, handles: ['critic-1'] });
    // The writer hands the editor the draft in the same conversation; the editor consults the critic once.
    channel.postToConversation({
      from: writer,
      kind: 'internal',
      to: editor,
      conversation,
      text: 'Edit this draft.',
      parentSpanId: POST_SPAN,
    });
    const handed = present(box(editor).at(-1), "the editor's delivery");
    expect(handed.message.conversation).toBe(conversation);
    // Counted apart: the writer's one consult of critic-1 counts nothing against the editor's cap of 2.
    const e1 = round(editor, handed, [critic], 1);
    expect(cappedOf(e1)).toBeUndefined();
    expect(cappedOf(round(editor, e1, [critic], TWO))).toEqual({ limit: TWO, handles: ['critic-1'] });
  });

  it('starts every conversation from none: a caller capped in one consults the same addressee in the next', () => {
    const { join, input, round } = setup();
    const writer = join('writer', 1);
    const critic = join('critic');
    const first = round(writer, input(writer).held, [critic], 1);
    expect(cappedOf(first)).toEqual({ limit: 1, handles: ['critic-1'] });
    const next = input(writer);
    expect(next.conversation).not.toBe(first.message.conversation);
    expect(cappedOf(round(writer, next.held, [critic], 1))).toEqual({ limit: 1, handles: ['critic-1'] });
  });

  it("starts a round an ask's answer opens from none (R25): the caller capped before its ask consults again after it", () => {
    const { join, box, user, input, round, channel } = setup();
    const writer = join('writer', 1);
    const critic = join('critic');
    const { conversation, held } = input(writer);
    const g1 = round(writer, held, [critic], 1);
    expect(cappedOf(g1)).toEqual({ limit: 1, handles: ['critic-1'] });
    channel.postToConversation({
      from: writer,
      kind: 'output',
      conversation,
      text: 'Which harbour?',
      parentSpanId: POST_SPAN,
      asks: true,
    });
    channel.ack(writer, held.deliveryId);
    channel.ack(writer, g1.deliveryId);
    expect(channel.isSettled(conversation)).toBe(true);
    channel.answer({ from: user.id, conversation, text: 'The north one.' });
    const answered = present(box(writer).at(-1), "the answer's delivery");
    expect(answered.message.text).toBe('The north one.');
    expect(cappedOf(round(writer, answered, [critic], 1))).toEqual({ limit: 1, handles: ['critic-1'] });
  });
});

// The launch stream's follower of re-sent conversations (docs/plans/archive/agent-persistence.md R9 (i); A8 test 11): events
// held until `launched`, then `resending`, the held events in order and `settled`; live after that; a hang-up (the
// route's stream ending calls close) drops every watch and settled-callback; held events past the stream's unwritten
// bound end it with `slow_reader`, logged at error (the completion review, finding 6); and only the events a launch
// stream carries are written (LaunchEvent): a conversation's message, status, agent_left and models' events.

import { describe, expect, it } from 'vitest';

import type { Channel } from '../../src/daemon/channel/index.js';
import { ResentFollower, type ControlStream, type StreamError } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import type { ConversationEvent, ConversationMessage, LaunchEvent } from '../../src/shared/protocol.js';
import { SSE_MAX_UNWRITTEN_BYTES, sseEvent } from '../../src/shared/sse.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** A channel whose watches and settled-callbacks the test fires, counting how many are live. */
function fakeChannel() {
  const watchers = new Map<string, Set<(e: ConversationEvent) => void>>();
  const settled = new Map<string, Set<() => void>>();
  const add = <T>(map: Map<string, Set<T>>, key: string, value: T) => {
    const set = map.get(key) ?? new Set<T>();
    map.set(key, set);
    set.add(value);
    return () => {
      set.delete(value);
    };
  };
  return {
    channel: {
      watch: (c: string, w: (e: ConversationEvent) => void) => add(watchers, c, w),
      whenSettled: (c: string, cb: () => void) => add(settled, c, cb),
    } as unknown as Channel,
    emit: (c: string, e: ConversationEvent) => {
      [...(watchers.get(c) ?? [])].forEach((w) => {
        w(e);
      });
    },
    settle: (c: string) => {
      [...(settled.get(c) ?? [])].forEach((cb) => {
        cb();
      });
    },
    live: () => [...watchers.values(), ...settled.values()].reduce((n, s) => n + s.size, 0),
  };
}

function fakeStream() {
  const written: (LaunchEvent | StreamError)[] = [];
  let ended = false;
  const stream: ControlStream<LaunchEvent | StreamError> = {
    write: (e) => {
      if (!ended) written.push(e);
    },
    end: () => {
      ended = true;
    },
    ended: () => ended,
  };
  return { stream, written, isEnded: () => ended };
}

const reply = (conversation: string, text: string): ConversationEvent => ({
  type: 'message',
  message: {
    id: `m-${String(text.length)}`,
    conversation,
    from: 'keep-1',
    to: 'ivy',
    kind: 'output',
    text,
    at: '2026-09-29T10:00:00.000Z',
    user: 'ivy',
  } as unknown as ConversationMessage,
  working: [],
});

describe('ResentFollower', () => {
  it("holds a re-sent conversation's events until launched, then writes resending, them in order, and settled; ends when all settle", async () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    follower.add('c1', '2026-09-28T09:00:00.000Z');
    c.emit('c1', reply('c1', 'one'));
    c.settle('c1');
    expect(s.written).toEqual([]);
    follower.go();
    // The held settled, written by go(), names its conversation as a live one does.
    expect(s.written).toEqual([
      { type: 'resending', conversation: 'c1', savedAt: '2026-09-28T09:00:00.000Z' },
      reply('c1', 'one'),
      { type: 'settled', conversation: 'c1' },
    ]);
    await follower.done;
    expect(c.live()).toBe(0);
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
  });

  it('writes a conversation joined after launched live, and waits for every one to settle', async () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    follower.add('c1', 'a');
    follower.go();
    follower.add('c2', 'b');
    c.settle('c1');
    let done = false;
    void follower.done.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    c.emit('c2', reply('c2', 'two'));
    c.settle('c2');
    await follower.done;
    // c2, joined after launched, is announced at once with its own savedAt (the CLI prints it per entry).
    expect(s.written).toEqual([
      { type: 'resending', conversation: 'c1', savedAt: 'a' },
      { type: 'resending', conversation: 'c2', savedAt: 'b' },
      { type: 'settled', conversation: 'c1' },
      reply('c2', 'two'),
      { type: 'settled', conversation: 'c2' },
    ]);
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
  });

  it('a hang-up (close) drops every watch and settled-callback, and later events write nothing', async () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    follower.add('c1', 'a');
    follower.add('c2', 'b');
    follower.go();
    expect(c.live()).toBe(4);
    const resending = [
      { type: 'resending', conversation: 'c1', savedAt: 'a' },
      { type: 'resending', conversation: 'c2', savedAt: 'b' },
    ];
    expect(s.written).toEqual(resending);
    follower.close();
    // close() only drops: the stream stays open for the route's own error event, and nothing is logged.
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
    await follower.done;
    expect(c.live()).toBe(0);
    c.emit('c1', reply('c1', 'late'));
    expect(s.written).toEqual(resending);
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
  });

  it("writes a conversation's message, status, agent_left, model_delta and model_done, held or live, and never its phase, announced, posted or error, which are no launch stream's", () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    const message = reply('c1', 'one') as Extract<ConversationEvent, { type: 'message' }>;
    const announcement = {
      id: 'm0',
      channel: 'lab',
      conversation: null,
      from: 'keep-1',
      to: null,
      kind: 'status',
      text: 'online',
      at: '2026-09-29T10:00:00.000Z',
    } as const;
    const carried: ConversationEvent[] = [
      message,
      { type: 'status', conversation: 'c1', working: ['keep-1'] },
      { type: 'agent_left', conversation: 'c1', agent: 'keep-1', detail: 'stopped', working: [] },
      { type: 'model_delta', handle: 'keep-1', conversation: 'c1', call: 'k1', seq: 0, text: 'o', part: 'text' },
      { type: 'model_done', handle: 'keep-1', conversation: 'c1', call: 'k1', outcome: 'ok', model: 'chat-model' },
    ];
    const notCarried: ConversationEvent[] = [
      { type: 'phase', phase: 'image', detail: 'current' },
      { type: 'announced', message: announcement },
      { type: 'posted', message: message.message, working: [] },
      { type: 'error', reason: 'budget_exceeded', detail: 'ended' },
    ];
    const every = [...notCarried.slice(0, 2), ...carried, ...notCarried.slice(2)];
    follower.add('c1', '2026-09-28T09:00:00.000Z');
    // Held, before launched: only the carried ones are kept.
    for (const event of every) c.emit('c1', event);
    expect(s.written).toEqual([]);
    follower.go();
    // Live, after it: the same.
    for (const event of every) c.emit('c1', event);
    expect(s.written).toEqual([
      { type: 'resending', conversation: 'c1', savedAt: '2026-09-28T09:00:00.000Z' },
      ...carried,
      ...carried,
    ]);
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
  });

  it('held events past the unwritten bound end the stream with slow_reader, logged at error with no user text', () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    follower.add('c1', 'a');
    const big = 'zora '.repeat(Math.ceil(SSE_MAX_UNWRITTEN_BYTES / 5));
    c.emit('c1', reply('c1', big));
    expect(s.written).toEqual([
      {
        type: 'error',
        reason: 'slow_reader',
        detail: `the stream held more than ${String(SSE_MAX_UNWRITTEN_BYTES)} bytes of re-sent conversations' events before its launch ended, and was ended`,
      },
    ]);
    expect(s.isEnded()).toBe(true);
    // The one held event's bytes as the stream would carry them: 1,048,580 characters of text and 201 of frame.
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'stream.slow_reader',
        fields: {
          route: '/v1/agents',
          unwrittenBytes: 1_048_781,
          error: new Error(
            "the launch stream held 1048781 bytes of re-sent conversations' events, over 1048576; its stream was ended",
          ),
        },
      },
    ]);
    const entry = present(logger.entries[0], 'logger.entries[0]');
    expect(
      JSON.stringify({
        ...entry.fields,
        error: (entry.fields['error'] as Error).message,
      }),
    ).not.toContain('zora');
  });
  // R9 (i): held events count toward the bound as one total across every conversation, and only a total past it ends
  // the stream. Two events of exactly half the bound each, in two conversations, reach it and end nothing; a third,
  // tiny one tips it. Neither a per-event nor a per-conversation size, nor a >= comparison, behaves so.
  it('counts held events of every conversation as one total: a total at the bound ends nothing, the next event past it ends the stream', () => {
    const c = fakeChannel();
    const s = fakeStream();
    const logger = new RecordingLogger();
    const follower = new ResentFollower(c.channel, s.stream, logger);
    follower.add('c1', 'a');
    follower.add('c2', 'b');
    const half1 = reply('c1', 'x'.repeat(524_088));
    const half2 = reply('c2', 'y'.repeat(524_088));
    const tip = reply('c1', 'z');
    // The fixture's sizes, as the stream would carry each event: 512 KiB, 512 KiB and 196 bytes.
    expect([half1, half2, tip].map((e) => Buffer.byteLength(sseEvent(e)))).toEqual([524_288, 524_288, 196]);
    c.emit('c1', half1);
    c.emit('c2', half2);
    expect(s.written).toEqual([]);
    expect(s.isEnded()).toBe(false);
    expect(logger.entries).toEqual([]);
    c.emit('c1', tip);
    expect(s.written).toEqual([
      {
        type: 'error',
        reason: 'slow_reader',
        detail:
          "the stream held more than 1048576 bytes of re-sent conversations' events before its launch ended, and was ended",
      },
    ]);
    expect(s.isEnded()).toBe(true);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'stream.slow_reader',
        fields: {
          route: '/v1/agents',
          unwrittenBytes: 1_048_772,
          error: new Error(
            "the launch stream held 1048772 bytes of re-sent conversations' events, over 1048576; its stream was ended",
          ),
        },
      },
    ]);
  });
});

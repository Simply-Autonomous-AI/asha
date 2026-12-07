// What Cloud Connect 3 relays, and to whom (the web plan cloud-connect-live-channels.md, What is relayed, Whose
// conversations; R14, R15, R29, R37; A6, A14).

import { describe, expect, it } from 'vitest';

import {
  DELTA_FRAME_BYTES,
  DeltaBatch,
  EVENT_FRAME_BYTES,
  PieceRedactor,
  cleaner,
  eventParts,
  maySee,
  relayEvent,
  relayMessage,
  type Piece,
} from '../../src/daemon/cloud/channel-content.js';
import type { WatchEvent } from '../../src/shared/protocol.js';

// A made-up secret: the redaction under test matches this exact text, whatever its shape, so it is plain and low in
// entropy (3.1 bits a character) rather than a key-like string, which a secret scanner would report as a leaked key.
const SECRET = 'fake-secret-fake-secret-0';
const clean = cleaner(() => [SECRET]);

const OWNER_CAL = 'a'.repeat(40);

describe('maySee (R37, A14)', () => {
  it('lets an owner see every local id and no id of the cloud form, near misses included', () => {
    const ids = [
      'alice',
      'user-1',
      'c0123456789abcdef0123456789abcde',
      'c0123456789abcdef0123456789abcd',
      'c0123456789abcdef0123456789abcdef',
      'c0123456789ABCDEF0123456789abcde',
      'd0123456789abcdef0123456789abcde',
    ];
    expect(ids.map((id) => maySee({ role: 'owner', cal: OWNER_CAL }, id, []))).toEqual([
      true,
      true,
      false,
      true,
      true,
      true,
      true,
    ]);
  });
});

const MESSAGE = {
  id: 'm-2',
  channel: 'chat',
  from: 'hewo-1',
  to: 'alice',
  kind: 'output',
  text: `the key is ${SECRET}`,
  at: '2026-11-28T10:00:00.000Z',
  conversation: 'm-1',
  user: 'alice',
  asks: true,
  topic: 'build',
  files: [{ id: 'f1', name: 'out.png', size: 10, sha256: 'ab' }],
  attachments: [{ path: '/channel/upload-0123456789abcdef/in.txt', size: 3, sha256: 'cd' }],
  approved: { approval: 'a', module: 'm', tool: 't', arguments: '{}', outcome: { ok: true, result: 'secret result' } },
  redelivered: { savedAt: 'x', originalConversation: 'y', originalMessage: 'z' },
  call: {
    id: 'k-1',
    role: 'gather',
    context: { from: 'alice', text: 'ctx' },
    requests: [{ to: 'b-1', text: 'q?' }],
    answers: [{ from: 'b-1', outcome: 'answered', text: 'a!' }],
  },
};

describe('relayMessage (R15, R29, A6)', () => {
  it('builds exactly the Relayed fields, a file as name, size and hash, the text redacted', () => {
    expect(relayMessage(MESSAGE, clean)).toEqual({
      id: 'm-2',
      conversation: 'm-1',
      user: 'alice',
      asks: true,
      message: {
        id: 'm-2',
        from: 'hewo-1',
        to: 'alice',
        kind: 'output',
        text: 'the key is [redacted]',
        at: '2026-11-28T10:00:00.000Z',
        conversation: 'm-1',
        user: 'alice',
        asks: true,
        topic: 'build',
        call: {
          id: 'k-1',
          role: 'gather',
          context: { from: 'alice', text: 'ctx' },
          requests: [{ to: 'b-1', text: 'q?' }],
          answers: [{ from: 'b-1', outcome: 'answered', text: 'a!' }],
        },
        files: [{ name: 'out.png', size: 10, sha256: 'ab' }],
        attachments: [{ name: 'in.txt', size: 3, sha256: 'cd' }],
      },
    });
  });

  it('reads a transcript line the same way, its type and run left out', () => {
    const line = { type: 'message', run: 'abcd1234', ...MESSAGE };
    expect(relayMessage(line, clean)?.message).toEqual(relayMessage(MESSAGE, clean)?.message);
  });

  it('relays a presence status with no conversation, and refuses a shape the channel never writes', () => {
    const status = {
      id: 's',
      channel: 'c',
      from: 'a-1',
      to: null,
      kind: 'status',
      text: 'Hi',
      at: 't',
      conversation: null,
    };
    expect(relayMessage(status, clean)).toEqual({
      id: 's',
      conversation: null,
      user: null,
      asks: false,
      message: { id: 's', from: 'a-1', to: null, kind: 'status', text: 'Hi', at: 't', conversation: null },
    });
    expect(relayMessage({ ...MESSAGE, kind: 'shout' }, clean)).toBeUndefined();
    expect(relayMessage({ ...MESSAGE, user: undefined }, clean)).toBeUndefined();
  });

  it('cuts a text over 256 KB with the transcript marker (R14)', () => {
    const text = 'x'.repeat(300_000);
    expect(relayMessage({ ...MESSAGE, text }, clean)?.message['text']).toBe(
      `${'x'.repeat(262_144)} [transcript cut: 300000 bytes in full]`,
    );
  });
});

describe('relayEvent (R29, A6)', () => {
  const events: WatchEvent[] = [
    { type: 'model_start', handle: 'a-1', conversation: 'm-1', call: 'c-1', model: 'chat-model' },
    { type: 'model_done', handle: 'a-1', conversation: 'm-1', call: 'c-1', outcome: 'ok', model: 'chat-model' },
    {
      type: 'tool_start',
      handle: 'a-1',
      conversation: 'm-1',
      call: 't-1',
      module: 'web',
      tool: 'search',
      summary: `q=${SECRET}`,
      at: 't',
      estimateSeconds: 4,
      firstRunHere: true,
      rung: 'deep-search-2',
    },
    {
      type: 'tool_progress',
      handle: 'a-1',
      conversation: 'm-1',
      call: 't-1',
      module: 'web',
      tool: 'search',
      step: 1,
      total: 3,
      elapsedMs: 5,
      at: 't',
    },
    {
      type: 'tool_done',
      handle: 'a-1',
      conversation: 'm-1',
      call: 't-1',
      module: 'web',
      tool: 'search',
      at: 't',
      durationMs: 9,
      outcome: 'ok',
    },
    { type: 'agent_joined', agent: 'a-1' },
    { type: 'agent_left', agent: 'a-1', detail: 'stopped' },
    { type: 'error', reason: 'internal', detail: `boom ${SECRET}` },
    { type: 'watching', channel: 'chat', agents: [] },
  ];

  it('builds each field for field, firstRunHere and watching left out, texts redacted', () => {
    expect(events.map((each) => relayEvent(each, clean))).toEqual([
      // applications R125: a call begun, its agent and id alone.
      {
        event: { type: 'model_start', handle: 'a-1', conversation: 'm-1', call: 'c-1', model: 'chat-model' },
        conversation: 'm-1',
      },
      {
        event: {
          type: 'model_done',
          handle: 'a-1',
          conversation: 'm-1',
          call: 'c-1',
          outcome: 'ok',
          model: 'chat-model',
        },
        conversation: 'm-1',
      },
      {
        event: {
          type: 'tool_start',
          handle: 'a-1',
          conversation: 'm-1',
          call: 't-1',
          module: 'web',
          tool: 'search',
          at: 't',
          estimateSeconds: 4,
          summary: 'q=[redacted]',
          // image-generation R39: the rung the call runs on, whole.
          rung: 'deep-search-2',
        },
        conversation: 'm-1',
      },
      {
        event: {
          type: 'tool_progress',
          handle: 'a-1',
          conversation: 'm-1',
          call: 't-1',
          module: 'web',
          tool: 'search',
          step: 1,
          total: 3,
          elapsedMs: 5,
          at: 't',
        },
        conversation: 'm-1',
      },
      {
        event: {
          type: 'tool_done',
          handle: 'a-1',
          conversation: 'm-1',
          call: 't-1',
          module: 'web',
          tool: 'search',
          at: 't',
          durationMs: 9,
          outcome: 'ok',
        },
        conversation: 'm-1',
      },
      { event: { type: 'agent_joined', agent: 'a-1' }, conversation: null },
      { event: { type: 'agent_left', agent: 'a-1', detail: 'stopped' }, conversation: null },
      { event: { type: 'error', reason: 'internal', detail: 'boom [redacted]' }, conversation: null },
      undefined,
    ]);
  });

  // Short review 2026-12-06 M1: a measurement call's model is a run model's name, `job <id>/<path>`, the path a file
  // name a job's command wrote; only an id-shaped name (a catalogue id, or `<module>/<name>`) is relayed.
  it('relays only an id-shaped model, a catalogue id or <module>/<name>, and leaves any other out (review M1)', () => {
    const start = (model: string): WatchEvent => ({
      type: 'model_start',
      handle: 'a-1',
      conversation: 'm-1',
      call: 'c-1',
      model,
    });
    const done = (model: string): WatchEvent => ({
      type: 'model_done',
      handle: 'a-1',
      conversation: 'm-1',
      call: 'c-1',
      outcome: 'ok',
      model,
    });
    const modelOf = (event: WatchEvent): unknown => relayEvent(event, clean)?.event['model'];
    expect(modelOf(start('qwen3-vl-8b-instruct-q4_k_m'))).toBe('qwen3-vl-8b-instruct-q4_k_m');
    expect(modelOf(done('openai_compat/gpt-4.1-mini'))).toBe('openai_compat/gpt-4.1-mini');
    expect(modelOf(start(`a${'b'.repeat(127)}`))).toBe(`a${'b'.repeat(127)}`);
    const refused = [
      'job 9f3c2a7b1d4e5f60/model-q8_0.gguf',
      `a${'b'.repeat(128)}`,
      'Chat-Model',
      'a/b/c',
      '/abs',
      'mod/',
      `x ${SECRET}`,
      '',
    ];
    refused.forEach((model) => {
      expect(relayEvent(start(model), clean)).toEqual({
        event: { type: 'model_start', handle: 'a-1', conversation: 'm-1', call: 'c-1' },
        conversation: 'm-1',
      });
      expect(relayEvent(done(model), clean)).toEqual({
        event: { type: 'model_done', handle: 'a-1', conversation: 'm-1', call: 'c-1', outcome: 'ok' },
        conversation: 'm-1',
      });
    });
  });
});

describe('eventParts (R14, A6)', () => {
  it('keeps a small event whole, and splits a 300 KB one into parts within 120 KB that join to it', () => {
    expect(eventParts('chat', 0, false, '{"type":"gap"}')).toEqual(['{"type":"gap"}']);
    const big = JSON.stringify({ type: 'message', message: { text: `"é${'y'.repeat(299_000)}\n` } });
    const parts = eventParts('chat', 7, true, big);
    if (parts === undefined) throw new Error('no parts');
    expect(parts.join('')).toBe(big);
    expect(parts).toHaveLength(3);
    const sizes = parts.map((body, index) =>
      Buffer.byteLength(
        JSON.stringify({
          k: 'ch_event',
          channel: 'chat',
          seq: 7,
          history: true,
          part: index + 1,
          parts: parts.length,
          body,
        }),
      ),
    );
    expect(sizes.every((size) => size <= EVENT_FRAME_BYTES)).toBe(true);
  });

  it('gives up past three parts', () => {
    expect(eventParts('chat', 0, false, 'z'.repeat(400_000))).toBeUndefined();
  });
});

function piece(text: string, seq: number, part: Piece['part'] = 'thinking'): Piece {
  return { channel: 'chat', agent: 'a-1', conversation: 'm-1', call: 'c-1', part, seq, text };
}

describe('PieceRedactor (R29, A6)', () => {
  it('redacts a secret split across three pieces, holding back its length less one', () => {
    const redactor = new PieceRedactor(() => [SECRET]);
    const out = [
      redactor.push(piece(`hello ${SECRET.slice(0, 8)}`, 0)),
      redactor.push(piece(SECRET.slice(8, 16), 1)),
      redactor.push(piece(`${SECRET.slice(16)} and more text after it`, 2)),
      ...redactor.done('c-1'),
    ]
      .filter((each): each is Piece => each !== undefined)
      .map((each) => each.text)
      .join('');
    expect(out).toBe('hello [redacted] and more text after it');
  });

  it('redacts a secret once when the hold-back point falls inside it', () => {
    const redactor = new PieceRedactor(() => [SECRET]);
    const out = [
      redactor.push(piece(`key ${SECRET.slice(0, 10)}`, 0)),
      redactor.push(piece(`${SECRET.slice(10)} done`, 1)),
      ...redactor.done('c-1'),
    ]
      .filter((each): each is Piece => each !== undefined)
      .map((each) => each.text)
      .join('');
    expect(out).toBe('key [redacted] done');
  });

  it('passes pieces straight through when no secret is held', () => {
    const redactor = new PieceRedactor(() => []);
    expect(redactor.push(piece('abc', 0))).toEqual(piece('abc', 0));
    expect(redactor.done('c-1')).toEqual([]);
  });
});

describe('DeltaBatch (R14, A6)', () => {
  it('joins consecutive pieces of one call and part, in order', () => {
    const batch = new DeltaBatch();
    batch.add(piece('a', 0));
    batch.add(piece('b', 1));
    batch.add(piece('c', 2, 'text'));
    expect(batch.take()).toEqual({
      pieces: [
        { channel: 'chat', agent: 'a-1', conversation: 'm-1', call: 'c-1', part: 'thinking', seq: 0, text: 'ab' },
        { channel: 'chat', agent: 'a-1', conversation: 'm-1', call: 'c-1', part: 'text', seq: 2, text: 'c' },
      ],
      cut: [],
    });
    expect(batch.empty).toBe(true);
  });

  it('past 16 KB drops the oldest text and names the call and part that lost it', () => {
    const batch = new DeltaBatch();
    batch.add(piece('o'.repeat(10_000), 0, 'thinking'));
    batch.add(piece('n'.repeat(10_000), 1, 'tool_args'));
    const taken = batch.take();
    expect(taken.cut).toEqual([{ channel: 'chat', call: 'c-1', part: 'thinking' }]);
    expect(Buffer.byteLength(JSON.stringify({ k: 'ch_delta', ...taken }))).toBeLessThanOrEqual(DELTA_FRAME_BYTES);
    expect(taken.pieces.at(-1)?.['text']).toBe('n'.repeat(10_000));
  });
});

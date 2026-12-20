// A page's send, its `thread` and its `key` (docs/plans/chat.md step 9; R17, R42; design 5.16): the memory of posted keys
// (src/daemon/apps/sends.ts) on its own, and `POST /v1/conversations` over it on the real server and channel
// (tests/helpers/server-harness.ts). A key posts one message: a repeat of it with the same text is answered with that
// message and posts nothing, two that arrive at once post one and answer both, a send that failed is forgotten so the
// same key may be tried again, the same key with other text is 409 `key_reused`, and two users may use one key. The
// memory is bounded at 1,000 keys a channel, the oldest forgotten first, holds of a text only its SHA-256, and is each
// channel's own. The thread is on the message and the events the page sees and
// the key is on the agent's delivery alone; no key and no text is in a log record. A repeat is the same send when its
// text, its thread and its `to` are the same, and another of any of them is `key_reused`; an attachment is not compared
// (R44). A send that waits behind another for its key and whose page hangs up claims no user and sends nothing, and
// leaves no interval, listener or held key whichever way the first send ends; so does a page that hangs up while its
// upload is looked up (fix round 1, I1). A channel whose every send failed is not kept (M6).

import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { forgetThreadIn } from '../../src/daemon/apps/forget-thread.js';
import { KeyReused, SEND_KEYS_MAX, Sends, type Begun } from '../../src/daemon/apps/sends.js';
import type { Channel } from '../../src/daemon/channel/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type ConversationMessage, type Delivery } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { TranscriptWriter, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import { DISK_LOAD_TIMEOUT_MS, harness as persistence } from '../helpers/persistence.js';
import { MemoryStateFs } from '../helpers/state-fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { trackIntervals, type IntervalTracker } from '../helpers/intervals.js';
import { until } from '../helpers/until.js';

let h: ServerHarness | undefined;
let tracker: IntervalTracker | undefined;
afterEach(async () => {
  tracker?.restore();
  tracker = undefined;
  await h?.close();
  h = undefined;
});

const THREAD = 'week-42';
const KEY = 'send-7';
const TEXT = 'the third quarter, please';
const OK = 200;
const BAD_REQUEST = 400;
const CONFLICT = 409;
/** The longest a thread or a key is, and a value that is not text at all. */
const LABEL_MAX = 64;
const NOT_TEXT = 7;
const TWICE = 2;
/** An agent's bound to acknowledge a delivery, longer than anything these cases wait. */
const DELIVERY_BOUND_MS = 60_000;

/** A posted message as the channel would give it, of `text`. */
function messageOf(id: string, text: string, extra: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id,
    channel: 'lab',
    conversation: id,
    user: 'alice',
    from: 'alice',
    to: null,
    kind: 'input',
    text,
    at: '2026-12-16T12:00:00.000Z',
    ...extra,
  };
}

/** Calls `woke` once a held send has settled; nothing for a send that is not held. */
async function wakeWhenSettled(begun: Begun, woke: () => void): Promise<void> {
  if (begun.kind !== 'held') return;
  await begun.settled;
  woke();
}

/** What `begin` gave, as a send that must be a new one: its hold. */
function holdOf(begun: Begun) {
  if (begun.kind !== 'new') throw new Error(`expected a new send, got ${begun.kind}`);
  return begun.hold;
}

describe('Sends: the memory of a channel’s posted keys', () => {
  it('answers a repeat of a posted key and text with the message posted, which holds no text', () => {
    const sends = new Sends();
    const lab = 'lab';
    const posted = messageOf('id1', TEXT, { thread: THREAD });
    holdOf(sends.begin(lab, 'alice', KEY, TEXT)).posted(posted);
    const again = sends.begin(lab, 'alice', KEY, TEXT);
    expect(again.kind).toBe('posted');
    const { text, ...rest } = posted;
    expect([again.kind === 'posted' && again.message, text]).toEqual([rest, TEXT]);
    expect(again.kind === 'posted' && 'text' in again.message).toBe(false);
  });

  it('holds of a text its SHA-256 alone: nothing of it, whole or in part, is in what is kept', () => {
    const sends = new Sends();
    const lab = 'lab';
    const text = 'a secret sentence nobody must read';
    holdOf(sends.begin(lab, 'alice', KEY, text)).posted(messageOf('id1', text));
    holdOf(sends.begin(lab, 'alice', 'other-key', text));
    const kept = inspect(sends, { depth: null, showHidden: true, maxStringLength: null });
    expect(kept).not.toContain('secret');
    expect(kept).not.toContain('sentence');
    // A SHA-256 as hex, 64 hexadecimal digits: it matches "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" and rejects "secret".
    expect(kept).toMatch(/[0-9a-f]{64}/);
  });

  it('refuses the same key with other text, as posted and while it is held, naming the rule and neither the key nor the text', () => {
    const sends = new Sends();
    const lab = 'lab';
    const hold = holdOf(sends.begin(lab, 'alice', KEY, TEXT));
    const refusal = (() => {
      try {
        sends.begin(lab, 'alice', KEY, 'other text');
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(refusal).toBeInstanceOf(KeyReused);
    const reused = refusal as KeyReused;
    expect([reused.reason, reused.message.includes(KEY), reused.message.includes('other text')]).toEqual([
      'key_reused',
      false,
      false,
    ]);
    hold.posted(messageOf('id1', TEXT));
    expect(() => sends.begin(lab, 'alice', KEY, 'other text')).toThrow(KeyReused);
    // The same text is no refusal.
    expect(sends.begin(lab, 'alice', KEY, TEXT).kind).toBe('posted');
  });

  it('makes a second send of a held key wait for the first, which posts it', async () => {
    const sends = new Sends();
    const lab = 'lab';
    const hold = holdOf(sends.begin(lab, 'alice', KEY, TEXT));
    const joined = sends.begin(lab, 'alice', KEY, TEXT);
    expect(joined.kind).toBe('held');
    const woke = vi.fn();
    void wakeWhenSettled(joined, woke);
    await Promise.resolve();
    expect(woke).not.toHaveBeenCalled();
    hold.posted(messageOf('id1', TEXT));
    await until(() => {
      expect(woke).toHaveBeenCalledTimes(1);
    });
    expect(sends.begin(lab, 'alice', KEY, TEXT).kind).toBe('posted');
  });

  it('forgets a send that failed: its joiner is woken, and the key is new again, to whichever asks first', async () => {
    const sends = new Sends();
    const lab = 'lab';
    const hold = holdOf(sends.begin(lab, 'alice', KEY, TEXT));
    const joined = sends.begin(lab, 'alice', KEY, TEXT);
    const woke = vi.fn();
    void wakeWhenSettled(joined, woke);
    hold.failed();
    await until(() => {
      expect(woke).toHaveBeenCalledTimes(1);
    });
    // Other text is no refusal now: nothing was posted under the key.
    const next = sends.begin(lab, 'alice', KEY, 'other text');
    expect(next.kind).toBe('new');
    // A second asker finds it held again.
    expect(sends.begin(lab, 'alice', KEY, 'other text').kind).toBe('held');
  });

  it('counts a hold settled once: failing after posting changes nothing, and posting twice is a defect', () => {
    const sends = new Sends();
    const lab = 'lab';
    const hold = holdOf(sends.begin(lab, 'alice', KEY, TEXT));
    hold.posted(messageOf('id1', TEXT));
    hold.failed();
    expect(sends.begin(lab, 'alice', KEY, TEXT).kind).toBe('posted');
    expect(() => {
      hold.posted(messageOf('id2', TEXT));
    }).toThrow('already settled');
  });

  it('keeps users apart: two may use one key, each posting once, for the same or another text', () => {
    const sends = new Sends();
    const lab = 'lab';
    holdOf(sends.begin(lab, 'alice', KEY, TEXT)).posted(messageOf('id1', TEXT));
    const bob = sends.begin(lab, 'bob', KEY, 'something else');
    expect(bob.kind).toBe('new');
    holdOf(bob).posted(messageOf('id2', 'something else', { user: 'bob', from: 'bob' }));
    expect(sends.begin(lab, 'alice', KEY, TEXT).kind).toBe('posted');
    expect(sends.begin(lab, 'bob', KEY, 'something else').kind).toBe('posted');
  });

  it('makes a repeat the same send when its text, its thread and its `to` are the same, and any other of them key_reused (R44)', () => {
    const sends = new Sends();
    const lab = 'lab';
    const same = { thread: THREAD, to: 'hewo-1' };
    const hold = holdOf(sends.begin(lab, 'alice', KEY, TEXT, same));
    const others: Record<string, { thread?: string; to?: string }> = {
      'another thread': { thread: 'week-43', to: 'hewo-1' },
      'no thread': { to: 'hewo-1' },
      'another agent': { thread: THREAD, to: 'hewo-2' },
      'no agent': { thread: THREAD },
      neither: {},
    };
    // While it is held, and once it is posted: the same refusals, and the same send is the same.
    Object.values(others).forEach((other) => {
      expect(() => sends.begin(lab, 'alice', KEY, TEXT, other)).toThrow(KeyReused);
    });
    expect(sends.begin(lab, 'alice', KEY, TEXT, { ...same }).kind).toBe('held');
    hold.posted(messageOf('id1', TEXT, { thread: THREAD, to: 'hewo-1' }));
    Object.values(others).forEach((other) => {
      expect(() => sends.begin(lab, 'alice', KEY, TEXT, other)).toThrow(KeyReused);
    });
    expect(sends.begin(lab, 'alice', KEY, TEXT, { ...same }).kind).toBe('posted');
    // A send with neither is the same as one begun with neither, and a thread or an agent makes it another.
    holdOf(sends.begin(lab, 'alice', 'plain', TEXT)).posted(messageOf('id2', TEXT));
    expect(sends.begin(lab, 'alice', 'plain', TEXT, {}).kind).toBe('posted');
    expect(() => sends.begin(lab, 'alice', 'plain', TEXT, { thread: THREAD })).toThrow(KeyReused);
    expect(() => sends.begin(lab, 'alice', 'plain', TEXT, { to: 'hewo-1' })).toThrow(KeyReused);
  });

  it('keeps nothing of a channel whose every send failed, and keeps the channel that holds a posted key', () => {
    const sends = new Sends();
    holdOf(sends.begin('laboratory-7', 'alice', KEY, TEXT)).failed();
    holdOf(sends.begin('laboratory-7', 'alice', 'other-key', TEXT)).failed();
    holdOf(sends.begin('studio-9', 'alice', KEY, TEXT)).posted(messageOf('id1', TEXT));
    const kept = inspect(sends, { depth: null, showHidden: true });
    expect(kept).not.toContain('laboratory-7');
    expect(kept).toContain('studio-9');
    // One failing beside another still held keeps the channel, and the one posted is not forgotten for it.
    const second = new Sends();
    const held = holdOf(second.begin('laboratory-7', 'alice', KEY, TEXT));
    holdOf(second.begin('laboratory-7', 'alice', 'other-key', TEXT)).failed();
    expect(inspect(second, { depth: null, showHidden: true })).toContain('laboratory-7');
    held.posted(messageOf('id2', TEXT));
    expect(second.begin('laboratory-7', 'alice', KEY, TEXT).kind).toBe('posted');
  });

  it('keeps channels apart, each its own memory', () => {
    const sends = new Sends();
    const [one, two] = ['lab', 'studio'];
    holdOf(sends.begin(one, 'alice', KEY, TEXT)).posted(messageOf('id1', TEXT));
    expect(sends.begin(two, 'alice', KEY, 'other text').kind).toBe('new');
    expect(sends.begin(one, 'alice', KEY, TEXT).kind).toBe('posted');
  });

  it(`remembers ${String(SEND_KEYS_MAX)} keys a channel and forgets the oldest first`, () => {
    const sends = new Sends();
    const lab = 'lab';
    const post = (n: number): void => {
      holdOf(sends.begin(lab, 'alice', `k${String(n)}`, TEXT)).posted(messageOf(`id${String(n)}`, TEXT));
    };
    Array.from({ length: SEND_KEYS_MAX }, (_, n) => n).forEach(post);
    // A repeat does not renew a key: it is forgotten by when it was posted.
    expect(sends.begin(lab, 'alice', 'k0', TEXT).kind).toBe('posted');
    post(SEND_KEYS_MAX);
    expect(sends.begin(lab, 'alice', 'k0', TEXT).kind).toBe('new');
    expect(sends.begin(lab, 'alice', 'k1', TEXT).kind).toBe('posted');
    expect(sends.begin(lab, 'alice', `k${String(SEND_KEYS_MAX)}`, TEXT).kind).toBe('posted');
  });

  it('does not count a send in flight against the bound', () => {
    const sends = new Sends();
    const lab = 'lab';
    const holds = Array.from({ length: SEND_KEYS_MAX + 1 }, (_, n) =>
      holdOf(sends.begin(lab, 'alice', `k${String(n)}`, TEXT)),
    );
    holds.forEach((hold, n) => {
      hold.posted(messageOf(`id${String(n)}`, TEXT));
    });
    expect(sends.begin(lab, 'alice', 'k0', TEXT).kind).toBe('new');
    expect(sends.begin(lab, 'alice', 'k1', TEXT).kind).toBe('posted');
  });
});

// ------------------------------------------------------------------------------------------------ the route

/** lab with hewo-1 on it, whose deliveries a test reads. */
function labWithHewo(harnessed: ServerHarness): { lab: Channel; delivered: Delivery[] } {
  const lab = harnessed.channels.get('lab');
  const delivered: Delivery[] = [];
  lab.join('hewo', { deliver: (d) => delivered.push(d), deliveryTimeoutMs: DELIVERY_BOUND_MS });
  return { lab, delivered };
}

const send = (body: unknown) =>
  present(h, 'h').request(Routes.conversations, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Every event of a stream response, to its end or until `type` has come, whichever is first; the connection then closed. */
async function eventsUntil(response: Response, type: string): Promise<unknown[]> {
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const sse = new SseDecoder();
  const seen: unknown[] = [];
  const read = async (): Promise<unknown[]> => {
    const chunk = await reader.read();
    if (chunk.done) return seen;
    seen.push(...sse.push(decoder.decode(chunk.value, { stream: true })));
    if (!seen.some((e) => (e as { type: string }).type === type)) return read();
    await reader.cancel();
    return seen;
  };
  return read();
}

const posted = async (response: Response) => {
  const events = await eventsUntil(response, 'posted');
  return events.find((e) => (e as { type: string }).type === 'posted') as
    { type: 'posted'; message: ConversationMessage; working: string[] } | undefined;
};

/** A send, and the message its stream says was posted. */
const sentAndPosted = async (body: unknown) => posted(await send(body));

const BODY = { channel: 'lab', user: 'alice', to: 'hewo-1', message: TEXT };

describe('POST /v1/conversations {thread, key} (chat step 9; R17, R42)', () => {
  it('posts the message with its thread, gives the agent the key with it, and shows the page the thread and never the key', async () => {
    h = await serverHarness({});
    const { delivered } = labWithHewo(h);
    const one = await posted(await send({ ...BODY, thread: THREAD, key: KEY }));
    expect([one?.message.thread, one !== undefined && 'key' in one.message, one?.working]).toEqual([
      THREAD,
      false,
      ['hewo-1'],
    ]);
    expect(delivered.map((d) => [d.message.id, d.message.thread, d.message.key])).toEqual([
      [one?.message.id, THREAD, KEY],
    ]);
  });

  it('posts no thread and no key, on the message or in the record of the call, when a send names none', async () => {
    h = await serverHarness({});
    const { lab } = labWithHewo(h);
    const spy = vi.spyOn(lab, 'postToConversation');
    const one = await posted(await send(BODY));
    expect(one !== undefined && ('thread' in one.message || 'key' in one.message)).toBe(false);
    expect(spy.mock.calls).toEqual([[{ from: 'alice', kind: 'input', text: TEXT, to: 'hewo-1' }]]);
  });

  it('answers a repeat of a posted key with the same message and posts nothing: one delivery, one message, the same conversation', async () => {
    h = await serverHarness({});
    const { lab, delivered } = labWithHewo(h);
    const spy = vi.spyOn(lab, 'postToConversation');
    const first = await posted(await send({ ...BODY, thread: THREAD, key: KEY }));
    const second = await posted(await send({ ...BODY, thread: THREAD, key: KEY }));
    expect(second).toEqual(first);
    expect(second?.message.text).toBe(TEXT);
    expect([spy.mock.calls.length, delivered.length]).toEqual([1, 1]);
    // Its user is released as any conversation's is, once the page hangs up.
    await h.logged('conversation.closed');
    await until(() => {
      expect(lab.users()).toEqual([]);
    });
  });

  it(
    'answers a repeat that comes after the erase of its thread, which the agent asked for, with the first message: nothing is posted again, and the transcripts hold no line of it (chat step 11, R64)',
    async () => {
      const dir = join(await mkdtemp(join(tmpdir(), 'asha-sends-erase-')), 'transcripts');
      const writer = new TranscriptWriter({
        dir,
        files: nodeTranscriptFiles,
        clock: () => new Date(),
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        run: 'a1b2c3d4',
        secrets: () => [],
        fieldCapBytes: 262_144,
        fileCapBytes: 128 * 1024 * 1024,
        totalCapBytes: 1024 * 1024 * 1024,
      });
      writer.start();
      // The daemon's supervisor and channels with a keeper online, the erase asking what the daemon's composition gives it.
      const sends = new Sends();
      const daemon = await persistence({
        fs: new MemoryStateFs(),
        transcripts: writer,
        transcript: writer,
        forgetThread: forgetThreadIn(() => ({ forgetThread: () => 0 })),
      });
      await daemon.supervisor.launchNew('keeper', daemon.main, daemon.sink);
      await until(() => {
        expect(daemon.tokens.size).toBe(1);
      });
      const container = daemon.container();
      const token = present(daemon.tokens.get(container), 'the keeper token');
      h = await serverHarness(daemon.supervisor, { sends, channels: daemon.channels });
      const page = { channel: 'main', user: 'alice', message: TEXT, thread: THREAD, key: KEY };
      const written = async (): Promise<string> =>
        (
          await Promise.all(
            (await readdir(dir, { recursive: true }))
              .filter((name) => name.endsWith('.jsonl'))
              .map((name) => readFile(join(dir, name), 'utf8')),
          )
        ).join('\n');
      const first = await posted(await send(page));
      await until(() => {
        expect(daemon.inbox.get(container)).toHaveLength(1);
      });
      expect(await written()).toContain(TEXT);
      await daemon.supervisor.eraseThread(token, 'alice', THREAD);
      expect(await written()).not.toContain(TEXT);
      const again = await posted(await send(page));
      expect(again).toEqual(first);
      // One message to the agent in all, and nothing of it written again.
      expect(daemon.inbox.get(container)).toHaveLength(1);
      expect(await written()).not.toContain(TEXT);
    },
    DISK_LOAD_TIMEOUT_MS,
  );

  it('answers two sends of one key that arrive at once with one message, posted once', async () => {
    const release = Promise.withResolvers<undefined>();
    const sends = new Sends();
    const begin = vi.spyOn(sends, 'begin');
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>(async (_recipe, channel) => {
      if (channel.handles().length === 0)
        channel.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_BOUND_MS });
      await release.promise;
      return {} as never;
    });
    h = await serverHarness({ ensureOnline }, { sends });
    const lab = h.channels.get('lab');
    const spy = vi.spyOn(lab, 'postToConversation');
    const both = [
      sentAndPosted({ ...BODY, recipe: 'hello-world', thread: THREAD, key: KEY }),
      sentAndPosted({ ...BODY, recipe: 'hello-world', thread: THREAD, key: KEY }),
    ];
    // The second is held behind the first, which is still bringing its agent online.
    await until(() => {
      expect(begin).toHaveBeenCalledTimes(TWICE);
    });
    expect(spy).not.toHaveBeenCalled();
    release.resolve(undefined);
    const [a, b] = await Promise.all(both);
    expect(a?.message.id).toBeDefined();
    expect(b).toEqual(a);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(ensureOnline).toHaveBeenCalledTimes(1);
  });

  it('forgets a send whose agent could not be brought online, so the same key posts on the next try', async () => {
    let attempts = 0;
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>((_recipe, channel) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('the model server failed to start'));
      channel.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_BOUND_MS });
      return Promise.resolve({} as never);
    });
    h = await serverHarness({ ensureOnline });
    const failed = await eventsUntil(await send({ ...BODY, recipe: 'hello-world', key: KEY }), 'error');
    expect(failed.some((e) => (e as { type: string }).type === 'error')).toBe(true);
    const lab = h.channels.get('lab');
    const spy = vi.spyOn(lab, 'postToConversation');
    const again = await posted(await send({ ...BODY, recipe: 'hello-world', key: KEY }));
    expect(again?.message.text).toBe(TEXT);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('forgets a send the channel refused, so the same key posts on the next try', async () => {
    h = await serverHarness({});
    const { lab } = labWithHewo(h);
    // Refused by the channel: a topic nobody subscribes to.
    const refused = await eventsUntil(await send({ ...BODY, to: undefined, topic: 'billing', key: KEY }), 'error');
    expect(refused.some((e) => (e as { reason?: string }).reason === 'unknown_topic')).toBe(true);
    expect(lab.users()).toEqual([]);
    const next = await posted(await send({ ...BODY, key: KEY }));
    expect(next?.message.text).toBe(TEXT);
  });

  it('forgets a send whose page hung up before it was posted, which posted nothing', async () => {
    const release = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>(async (_recipe, channel) => {
      if (channel.handles().length === 0)
        channel.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: DELIVERY_BOUND_MS });
      entered.resolve(undefined);
      await release.promise;
      return {} as never;
    });
    h = await serverHarness({ ensureOnline });
    const lab = h.channels.get('lab');
    const spy = vi.spyOn(lab, 'postToConversation');
    const response = await send({ ...BODY, recipe: 'hello-world', key: KEY });
    await entered.promise;
    // The page hangs up while the agent comes online; the post that follows is for nobody to read, and is not made.
    await (present(response.body, 'response.body') as ReadableStream<Uint8Array>).cancel();
    await until(() => {
      expect(lab.users()).toEqual([]);
    });
    release.resolve(undefined);
    // Asked at once, it is held behind the first send if that has not ended yet, and sends itself once it has: nothing was posted.
    const next = await posted(await send({ ...BODY, key: KEY }));
    expect(next?.message.text).toBe(TEXT);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refuses the same key with other text: 409 key_reused, nothing posted, and neither the key nor the text in the answer or a log', async () => {
    h = await serverHarness({});
    const { lab, delivered } = labWithHewo(h);
    await posted(await send({ ...BODY, key: KEY }));
    const spy = vi.spyOn(lab, 'postToConversation');
    const response = await send({ ...BODY, message: 'a different message', key: KEY });
    const body = (await response.json()) as { error: string; reason: string };
    expect([response.status, body.reason]).toEqual([CONFLICT, 'key_reused']);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(JSON.stringify(body)).not.toContain('different');
    expect([spy.mock.calls.length, delivered.length]).toEqual([0, 1]);
    expect(lab.users()).toEqual([]);
    const logged = JSON.stringify(h.logger.entries);
    expect([logged.includes(KEY), logged.includes(TEXT), logged.includes('different')]).toEqual([false, false, false]);
  });

  it('lets two users use one key on one channel, each posting once', async () => {
    h = await serverHarness({});
    const { delivered } = labWithHewo(h);
    const alice = await posted(await send({ ...BODY, key: KEY }));
    const bob = await posted(await send({ ...BODY, user: 'bob', message: 'mine', key: KEY }));
    expect([alice?.message.user, bob?.message.user, delivered.length]).toEqual(['alice', 'bob', TWICE]);
    expect(alice?.message.conversation).not.toBe(bob?.message.conversation);
  });

  it('refuses the same key with another thread or another agent as 409 key_reused, and takes the same ones as a repeat (R44)', async () => {
    h = await serverHarness({});
    const { lab, delivered } = labWithHewo(h);
    const first = await posted(await send({ ...BODY, thread: THREAD, key: KEY }));
    const spy = vi.spyOn(lab, 'postToConversation');
    for (const other of [{ thread: 'week-43' }, { thread: undefined }, { to: 'hewo-2' }, { to: undefined }]) {
      const response = await send({ ...BODY, thread: THREAD, key: KEY, ...other });
      expect([response.status, ((await response.json()) as { reason: string }).reason]).toEqual([
        CONFLICT,
        'key_reused',
      ]);
    }
    const same = await posted(await send({ ...BODY, thread: THREAD, key: KEY }));
    expect(same?.message.id).toBe(first?.message.id);
    expect([spy.mock.calls.length, delivered.length]).toEqual([0, 1]);
    await until(() => {
      expect(lab.users()).toEqual([]);
    });
  });

  it('does not compare an attachment: a repeat that names another upload, or none, is the same send and asks for no upload', async () => {
    h = await serverHarness({});
    labWithHewo(h);
    const first = await posted(await send({ ...BODY, key: KEY }));
    const again = await posted(await send({ ...BODY, attachments: 'u-another', key: KEY }));
    expect(again?.message.id).toBe(first?.message.id);
  });

  describe('a waiter whose page hangs up (fix round 1, I1)', () => {
    /** The harness's heartbeat period: the interval a stream that never finished would leave. */
    const HEARTBEAT_MS = 60_000;

    /** A send that the test can hang up on: its response, and the abort. */
    function abortable(body: unknown): { readonly response: Promise<Response>; readonly hangUp: () => void } {
      const controller = new AbortController();
      const response = present(h, 'h').request(Routes.conversations, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return {
        response,
        hangUp: () => {
          controller.abort();
        },
      };
    }

    /** Waits for a hung-up request to end, as the client sees it: it is the test's own doing. */
    async function hungUp(request: { readonly response: Promise<Response> }): Promise<void> {
      try {
        await request.response;
      } catch {
        // Aborted by the hang-up, as asked.
      }
    }

    /** One more tick of the event loop: what a settled promise sets going has all run. */
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    it.each([
      [
        'posts',
        (hold: ReturnType<typeof holdOf>) => {
          hold.posted(messageOf('id1', TEXT));
        },
      ],
      [
        'fails',
        (hold: ReturnType<typeof holdOf>) => {
          hold.failed();
        },
      ],
    ])(
      'claims no user, sets no interval and sends nothing, however the send it waited for ends: it %s',
      async (ending, end) => {
        tracker = trackIntervals(HEARTBEAT_MS);
        const sends = new Sends();
        // The send under way is the same send as the waiter's: its text and its `to` (R44).
        const first = holdOf(sends.begin('lab', 'alice', KEY, TEXT, { to: 'hewo-1' }));
        const begin = vi.spyOn(sends, 'begin');
        h = await serverHarness({}, { sends });
        const { lab, delivered } = labWithHewo(h);
        const claim = vi.spyOn(lab, 'claimUser');
        const post = vi.spyOn(lab, 'postToConversation');
        const waiter = abortable({ ...BODY, key: KEY });
        await until(() => {
          expect(begin).toHaveBeenCalledTimes(1);
        });
        // It is the same send, so it waits behind the first, and does not begin one of its own.
        expect(begin.mock.results[0]?.value).toMatchObject({ kind: 'held' });
        waiter.hangUp();
        await hungUp(waiter);
        // The daemon has seen the page go before the send it waits for ends.
        await until(() => {
          expect(present(h, 'h').activity.ended).toBe(1);
        });
        end(first);
        await tick();
        expect([claim.mock.calls.length, post.mock.calls.length, delivered.length]).toEqual([0, 0, 0]);
        expect([lab.users(), tracker.live()]).toEqual([[], 0]);
        // No key is left held by it: a send of the key is the first of it again, or the posted one's repeat.
        const next = sends.begin('lab', 'alice', KEY, TEXT, { to: 'hewo-1' });
        expect(next.kind).toBe(ending === 'posts' ? 'posted' : 'new');
      },
    );

    it.each([
      ['with a key', { key: KEY }],
      ['without one', {}],
    ])(
      'claims no user and leaves no interval for a page that hangs up while its upload is looked up, %s, and posts nothing',
      async (_what, extra) => {
        tracker = trackIntervals(HEARTBEAT_MS);
        const found = Promise.withResolvers<unknown>();
        const finding = vi.fn(() => found.promise);
        const sends = new Sends();
        h = await serverHarness({}, { sends, uploads: { find: finding } as never });
        const { lab, delivered } = labWithHewo(h);
        const claim = vi.spyOn(lab, 'claimUser');
        const post = vi.spyOn(lab, 'postToConversation');
        const sender = abortable({ ...BODY, attachments: 'u1', ...extra });
        await until(() => {
          expect(finding).toHaveBeenCalledTimes(1);
        });
        sender.hangUp();
        await hungUp(sender);
        await until(() => {
          expect(present(h, 'h').activity.ended).toBe(1);
        });
        found.resolve({ user: 'alice', files: [] });
        await tick();
        expect([claim.mock.calls.length, post.mock.calls.length, delivered.length]).toEqual([0, 0, 0]);
        expect([lab.users(), tracker.live()]).toEqual([[], 0]);
        // Nothing is held for the key it carried: the next send of it is a first.
        if ('key' in extra) expect(sends.begin('lab', 'alice', KEY, TEXT, { to: 'hewo-1' }).kind).toBe('new');
      },
    );
  });

  it.each([
    ['a thread that is empty', { thread: '' }, 'thread must be 1 to 64 of A-Z a-z 0-9 _ -'],
    ['a thread with a space', { thread: 'a b' }, 'thread must be 1 to 64 of A-Z a-z 0-9 _ -'],
    ['a thread of 65 characters', { thread: 'a'.repeat(LABEL_MAX + 1) }, 'thread must be 1 to 64 of A-Z a-z 0-9 _ -'],
    ['a thread that is not text', { thread: NOT_TEXT }, 'thread must be a string'],
    ['a key that is empty', { key: '' }, 'key must be 1 to 64 of A-Z a-z 0-9 _ -'],
    ['a key with a slash', { key: 'a/b' }, 'key must be 1 to 64 of A-Z a-z 0-9 _ -'],
    ['a key of 65 characters', { key: 'k'.repeat(LABEL_MAX + 1) }, 'key must be 1 to 64 of A-Z a-z 0-9 _ -'],
  ])('refuses %s: 400 naming the rule, nothing claimed, posted or logged', async (_what, extra, error) => {
    h = await serverHarness({});
    const { lab, delivered } = labWithHewo(h);
    h.logger.entries.length = 0;
    const response = await send({ ...BODY, ...extra });
    expect([response.status, await response.json()]).toEqual([BAD_REQUEST, { error }]);
    expect([delivered.length, lab.users(), h.logger.entries]).toEqual([0, [], []]);
  });

  it('refuses a key with no user to scope it to: 400, nothing posted', async () => {
    h = await serverHarness({});
    const { delivered } = labWithHewo(h);
    const response = await send({ channel: 'lab', to: 'hewo-1', message: TEXT, key: KEY });
    expect([response.status, await response.json()]).toEqual([
      BAD_REQUEST,
      { error: 'key: a message with a key names its user' },
    ]);
    expect(delivered).toEqual([]);
  });

  it('refuses a thread or a key on an answer to an ask, whose body is channel, user, message and conversation alone', async () => {
    h = await serverHarness({});
    labWithHewo(h);
    const response = await send({
      channel: 'lab',
      user: 'alice',
      conversation: 'id1',
      message: 'Tuesday',
      thread: 'x',
    });
    expect(response.status).toBe(BAD_REQUEST);
    expect(((await response.json()) as { error: string }).error).toContain('not thread');
  });

  it('keeps a repeat from asking for its upload again: the first send used it, so a repeat must not find it gone', async () => {
    h = await serverHarness({});
    labWithHewo(h);
    // No upload is kept under this id: any lookup of it is 400 upload_gone, and a repeat makes none.
    const first = await posted(await send({ ...BODY, key: KEY }));
    const repeat = await send({ ...BODY, key: KEY, attachments: 'fedcba98765432100123456789abcdef' });
    expect(repeat.status).toBe(OK);
    expect((await posted(repeat))?.message.id).toBe(first?.message.id);
  });
});

// `POST /v1/conversations` past what server-files.test.ts covers, and `GET` and `POST /v1/approvals/<id>`, on the real
// server (tests/helpers/server-harness.ts) and the real channel, their contract as docs/architecture/index.md ("The two
// APIs"), docs/architecture/channel.md and src/shared/protocol.ts state it: the answer to the ask a conversation waits
// on and its `not_awaiting` refusal (patterns-phase-3 R25); a budget (R15); a topic (R21) and its `unknown_topic`
// refusal (R22); a message to one agent, and to an agent not on the channel; a persisted agent whose record of unsaved
// deliveries is full (agent-persistence R9 (a)); each refusal rolling a claimed upload back (agent-files R3a); a
// recipe's agent brought online, and the hang-up while it comes online, which posts nothing; and an approval's id
// checks, its sha256, and the stream of its result (extension-modules R12 (b)–(e)). The supervisor is a stand-in
// holding only the methods a test names, each a vi.fn whose whole call list the test compares: any other supervisor
// call fails the route, which the test's exact answer or stream would show. Where a test names an upload, the file
// spaces are a stand-in too, every call of which the test compares.

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { UnknownHandle, type Channel, type MemberJournal } from '../../src/daemon/channel/index.js';
import type { HeldUpload, HeldUploads } from '../../src/daemon/files/held.js';
import type { FileSpaces } from '../../src/daemon/files/index.js';
import type { ApprovalRequest } from '../../src/daemon/modules/approvals.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type ApprovedCall, type ChannelMessage, type Delivery } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { readThenFail } from '../helpers/stream-cut.js';

// Nothing these routes do draws a random id. randomBytes is strict here, as in server-files.test.ts: any draw fails.
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: vi.fn(() => {
      throw new Error('randomBytes was called by a test that did not arrange it');
    }),
  };
});

let h: ServerHarness | undefined;
beforeEach(() => {
  vi.mocked(randomBytes).mockReset();
});
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.useRealTimers();
});

const NOW = '2026-10-22T12:00:00.000Z';
const SAVED_AT = '2026-10-21T09:30:00.000Z';
/** A control stream's headers (model-streaming R5), its connection kept alive. */
const STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
/** The headers of a JSON answer to fetch, which keeps its connection alive: chunked, its head written before its body. */
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
/** The span the stand-in agents name as their own `post` span, as an agent's traceparent would. */
const AGENT_SPAN = 'b'.repeat(16);
/** An upload's id (32 hex) and the one file a stand-in file space claims for it (agent-files R3a). */
const UPLOAD = 'fedcba98765432100123456789abcdef';
const ATTACHMENT = { path: '/channel/upload-0123456789abcdef/a', size: 1, sha256: '0a'.repeat(32) };

/** A response's headers, but its `date`, which is the wall clock's. */
function headersOf(headers: Headers): Record<string, string> {
  const all = Object.fromEntries(headers.entries());
  expect(typeof all['date']).toBe('string');
  delete all['date'];
  return all;
}

/** A JSON answer whole: its status, its headers (but `date`) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  return { status: response.status, headers: headersOf(response.headers), body: await response.json() };
}

/** A stream answer whole: its status, its headers (but `date`) and every SSE event to its end, parsed as the CLI does. */
async function streamed(response: Response): Promise<{ status: number; headers: unknown; events: unknown[] }> {
  return {
    status: response.status,
    headers: headersOf(response.headers),
    events: new SseDecoder().push(await response.text()),
  };
}

/**
 * A stream response read a part at a time, as the CLI reads it: `until` gives every event up to and including the
 * first of a type, and `hangUp` cancels the read, closing the connection. A stream is ordered, so what `until` gives is
 * the same however its bytes were cut into reads.
 */
function reading(response: Response) {
  // Typed on the body's bytes, as server-files.test.ts's readUntil does, so the reads below are not unsafe.
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: unknown[] = [];
  return {
    async until(type: string): Promise<unknown[]> {
      for (;;) {
        const at = queued.findIndex((e) => (e as { type: string }).type === type);
        if (at >= 0) return queued.splice(0, at + 1);
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`the stream ended before ${type}`);
        queued.push(...sse.push(text.decode(chunk.value, { stream: true })));
      }
    },
    hangUp: () => reader.cancel(),
  };
}

/** The server's response to the next request, once the daemon has seen it close, however it closed. */
function nextResponseClosed(): Promise<undefined> {
  const closed = Promise.withResolvers<undefined>();
  present(h, 'h').server.once('request', (_req: IncomingMessage, res: ServerResponse) => {
    res.once('close', () => {
      closed.resolve(undefined);
    });
  });
  return closed.promise;
}

const post = (body: unknown) =>
  present(h, 'h').request(Routes.conversations, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/**
 * Stand-ins for a message's file (applications R81a): the kept upload UPLOAD, copied into lab's space as ATTACHMENT under
 * the same id; `dropped` settles when the kept upload goes, its message refused. Any other call fails the route.
 */
function uploadSpaces() {
  const dropped = Promise.withResolvers<undefined>();
  const held: HeldUpload = {
    id: UPLOAD,
    channel: 'lab',
    user: 'alice',
    files: [{ name: 'notes.txt', size: ATTACHMENT.size, sha256: ATTACHMENT.sha256 }],
    until: NOW,
    sent: false,
  };
  const files = {
    exists: vi.fn<FileSpaces['exists']>(() => true),
    upload: vi.fn<FileSpaces['upload']>(() =>
      Promise.resolve({ ok: true, answer: { upload: UPLOAD, files: [{ ...ATTACHMENT, name: 'notes.txt' }] } }),
    ),
    claim: vi.fn<FileSpaces['claim']>(() => ({ ok: true, attachments: [ATTACHMENT] })),
    refused: vi.fn<FileSpaces['refused']>(),
    used: vi.fn<FileSpaces['used']>(),
  };
  const uploads = {
    find: vi.fn<HeldUploads['find']>((_channel, _user, id) => Promise.resolve(id === UPLOAD ? held : undefined)),
    body: vi.fn<HeldUploads['body']>(async function* () {
      yield await Promise.resolve(Buffer.from('[]\n'));
    }),
    refused: vi.fn<HeldUploads['refused']>(() => {
      dropped.resolve(undefined);
      return Promise.resolve();
    }),
  };
  return {
    files,
    uploads,
    held,
    dropped: dropped.promise,
    overrides: { files: files as unknown as FileSpaces, uploads: uploads as unknown as HeldUploads },
  };
}

/** The input a test's user posts on lab, as the channel records it: `id` its id and conversation, at NOW. */
const input = (id: string, user: string, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  channel: 'lab',
  conversation: id,
  user,
  from: user,
  to: null,
  kind: 'input',
  text,
  at: NOW,
  ...extra,
});

/** A user online on `channel` and its conversation's record, as the channel logs them. */
const userOnline = (user: string) => ({
  level: 'info',
  event: 'channel.user_online',
  fields: { channel: 'lab', user },
});

// ------------------------------------------------------------------ the answer to an ask (patterns-phase-3 R25)

/**
 * lab with hewo-1 on it, and alice's conversation id1 posted while she was online; with `asks`, hewo-1 has asked her
 * "which day?" in it (its message id5: the harness's ids and span ids share one count). Alice is offline after, and
 * the log is emptied, so a test's log is its own request's.
 */
function conversationOnLab(asks: boolean): { lab: Channel; delivered: Delivery[] } {
  const lab = present(h, 'h').channels.get('lab');
  const delivered: Delivery[] = [];
  lab.join('hewo', { deliver: (d) => delivered.push(d), deliveryTimeoutMs: 60_000 });
  const alice = lab.claimUser('alice');
  lab.postToConversation({ from: 'alice', kind: 'input', text: 'book a room' });
  if (asks)
    lab.postToConversation({
      from: 'hewo-1',
      kind: 'output',
      conversation: 'id1',
      text: 'which day?',
      asks: true,
      parentSpanId: AGENT_SPAN,
    });
  alice.release();
  present(h, 'h').logger.entries.length = 0;
  return { lab, delivered };
}

describe('POST /v1/conversations {user, channel, conversation, message}: the answer to the ask it waits on (R25)', () => {
  it('posts the answer to the agent that asked, carrying the ask; the stream is posted, and the log says answers', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    h = await serverHarness({});
    const { lab, delivered } = conversationOnLab(true);
    expect(lab.waitingOn('id1')).toEqual({ agent: 'hewo-1', message: 'id5', text: 'which day?' });
    const response = await post({ channel: 'lab', user: 'alice', conversation: 'id1', message: 'Tuesday' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    // The answer: alice's input in her conversation, to hewo-1 alone, carrying the ask it answers (set by the channel).
    const answer = {
      id: 'id6',
      channel: 'lab',
      conversation: 'id1',
      user: 'alice',
      from: 'alice',
      to: 'hewo-1',
      kind: 'input',
      text: 'Tuesday',
      at: NOW,
      answers: { ask: 'id5', text: 'which day?' },
    };
    // hewo-1 holds both of the conversation's deliveries, unacknowledged: it is working.
    expect(await stream.until('posted')).toEqual([{ type: 'posted', message: answer, working: ['hewo-1'] }]);
    // Delivered as a child of the ask's post span, in the conversation's trace.
    expect(delivered.map((d) => d.message.id)).toEqual(['id1', 'id6']);
    expect(delivered[1]).toEqual({
      deliveryId: 'id7',
      message: answer,
      traceparent: `00-${traceIdFor('id1')}-0000000000000008-01`,
    });
    expect(lab.waitingOn('id1')).toBeUndefined();
    await stream.hangUp();
    await h.logged('conversation.closed');
    expect(h.logger.entries).toEqual([
      userOnline('alice'),
      {
        level: 'info',
        event: 'channel.posted',
        fields: {
          channel: 'lab',
          id: 'id6',
          conversation: 'id1',
          from: 'alice',
          to: 'hewo-1',
          kind: 'input',
          length: 7,
          answers: 'id5',
        },
      },
      {
        level: 'info',
        event: 'conversation.started',
        fields: { channel: 'lab', conversation: 'id1', recipe: null, answers: true },
      },
      { level: 'info', event: 'conversation.closed', fields: { channel: 'lab', conversation: 'id1' } },
    ]);
    // The answer's stream claimed alice; its close released her.
    expect(lab.users()).toEqual([]);
  });

  it.each([
    ['a conversation the channel does not hold', false, 'alice', 'c9', 'conversation c9 is not on channel "lab"'],
    ['a conversation that asks nothing', false, 'alice', 'id1', 'conversation id1 is not waiting for an answer'],
    ["another user's conversation", true, 'bob', 'id1', "conversation id1 waits for alice's answer, not bob's"],
  ])(
    '%s: one error event not_awaiting, logged at warn naming the conversation, nothing posted',
    async (_label, asks, user, conversation, detail) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
      h = await serverHarness({});
      const { lab, delivered } = conversationOnLab(asks);
      expect(await streamed(await post({ channel: 'lab', user, conversation, message: 'Tuesday' }))).toEqual({
        status: 200,
        headers: STREAM_HEADERS,
        events: [{ type: 'error', reason: 'not_awaiting', detail }],
      });
      // Never the detail, which can name users (agent-persistence R15): the reason and the conversation named.
      expect(h.logger.entries).toEqual([
        userOnline(user),
        {
          level: 'warn',
          event: 'conversation.refused',
          fields: { channel: 'lab', reason: 'not_awaiting', conversation },
        },
      ]);
      expect(delivered.map((d) => d.message.id)).toEqual(['id1']);
      expect(lab.waitingOn('id1')).toEqual(asks ? { agent: 'hewo-1', message: 'id5', text: 'which day?' } : undefined);
      expect(lab.users()).toEqual([]);
    },
  );

  const ANSWER_SHAPE = 'an answer (conversation) carries channel, user and message, and no other key';
  it.each([
    ['a recipe', { user: 'alice', recipe: 'hello-world' }, `${ANSWER_SHAPE}: not recipe`],
    ['a "to" and a topic', { user: 'alice', to: 'hewo-1', topic: 'billing' }, `${ANSWER_SHAPE}: not to, topic`],
    [
      'attachments and a budget',
      { user: 'alice', attachments: UPLOAD, budget: { posts: 1 } },
      `${ANSWER_SHAPE}: not attachments, budget`,
    ],
    ['no user', {}, ANSWER_SHAPE],
    ['an empty conversation', { user: 'alice', conversation: '' }, 'conversation must be a non-empty string'],
  ])('an answer with %s: 400 naming the rule, nothing claimed, posted or logged', async (_label, extra, error) => {
    h = await serverHarness({});
    const { lab, delivered } = conversationOnLab(true);
    expect(await answered(await post({ channel: 'lab', conversation: 'id1', message: 'Tuesday', ...extra }))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(delivered.map((d) => d.message.id)).toEqual(['id1']);
    expect(lab.users()).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ a message's budget, topic and addressee

/** What a supervisor's OnlineSink is: the server's own closures, the one argument a test cannot know. */
const ONLINE_SINK = {
  phase: expect.any(Function) as unknown,
  announced: expect.any(Function) as unknown,
  resent: expect.any(Function) as unknown,
};

describe('POST /v1/conversations: a budget, a topic or one agent (R15, R21; docs/architecture/channel.md, addressing)', () => {
  it.each([
    [
      'a budget: its message reaches every agent',
      { budget: { posts: 3, tokens: 500 } },
      { budget: { posts: 3, tokens: 500 } },
      {},
      ['hewo-1', 'keep-1'],
    ],
    [
      'a topic: its message reaches the members subscribed to it alone, and carries it',
      { topic: 'billing' },
      { topic: 'billing' },
      { topic: 'billing' },
      ['hewo-1'],
    ],
    ['a "to": its message reaches that agent alone', { to: 'keep-1' }, { to: 'keep-1' }, { to: 'keep-1' }, ['keep-1']],
  ])(
    '%s; the channel is given it with the message, and the stream is posted',
    async (_label, extra, given, carried, working) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
      h = await serverHarness({});
      const lab = h.channels.get('lab');
      const delivered: string[] = [];
      lab.join('hewo', {
        deliver: (d) => delivered.push(`hewo-1 ${d.message.id}`),
        deliveryTimeoutMs: 60_000,
        topics: ['billing'],
      });
      lab.join('keep', { deliver: (d) => delivered.push(`keep-1 ${d.message.id}`), deliveryTimeoutMs: 60_000 });
      h.logger.entries.length = 0;
      // The real post, its calls recorded.
      const posted = vi.spyOn(lab, 'postToConversation');
      const response = await post({ channel: 'lab', user: 'alice', message: 'hi', ...extra });
      expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
      const stream = reading(response);
      const message = input('id1', 'alice', 'hi', carried);
      expect(await stream.until('posted')).toEqual([{ type: 'posted', message, working }]);
      expect(posted.mock.calls).toEqual([[{ from: 'alice', kind: 'input', text: 'hi', ...given }]]);
      expect(delivered).toEqual(working.map((handle) => `${handle} id1`));
      await stream.hangUp();
      await h.logged('conversation.closed');
      expect(h.logger.entries).toEqual([
        userOnline('alice'),
        {
          level: 'info',
          event: 'channel.posted',
          fields: {
            channel: 'lab',
            id: 'id1',
            conversation: 'id1',
            from: 'alice',
            length: 2,
            kind: 'input',
            ...carried,
            to: message.to,
          },
        },
        { level: 'info', event: 'conversation.started', fields: { channel: 'lab', conversation: 'id1', recipe: null } },
        { level: 'info', event: 'conversation.closed', fields: { channel: 'lab', conversation: 'id1' } },
      ]);
    },
  );

  const BUDGET_RULE = 'budget is {"posts": <1–32>, "tokens": <1–1000000>}, each a whole number, at least one of them';
  it.each([
    ['an empty budget', { budget: {} }, BUDGET_RULE],
    ['a budget of 0 posts', { budget: { posts: 0 } }, BUDGET_RULE],
    ['a budget of 33 posts', { budget: { posts: 33 } }, BUDGET_RULE],
    ['a budget of 1.5 tokens', { budget: { tokens: 1.5 } }, BUDGET_RULE],
    ['a budget of 1,000,001 tokens', { budget: { tokens: 1_000_001 } }, BUDGET_RULE],
    ['a budget with another key', { budget: { posts: 1, turns: 2 } }, BUDGET_RULE],
    ['a budget that is a number', { budget: 3 }, BUDGET_RULE],
    ['a budget that is null', { budget: null }, BUDGET_RULE],
    ['a topic that is no name', { topic: 'Billing' }, 'topic must be a topic name (/^[a-z][a-z0-9-]{0,31}$/)'],
    ['an empty topic', { topic: '' }, 'topic must be a non-empty string'],
    [
      'a topic and a "to"',
      { topic: 'billing', to: 'keep-1' },
      'a message goes to a topic or to one agent (to), not both',
    ],
    ['a message of 100,001 characters', { message: 'x'.repeat(100_001) }, 'message exceeds 100000 characters'],
    // docs/plans/archive/model-ladder.md R9: rungs choose for the message's own launch, so only beside a recipe.
    [
      'rungs with no recipe',
      { rungs: { coding: 'mid-model' } },
      'rungs is given only with the recipe or team it launches',
    ],
    ['rungs empty', { recipe: 'coder', rungs: {} }, 'rungs must name at least one ladder when given'],
  ])('%s: 400 naming the rule, nothing claimed, posted or logged', async (_label, extra, error) => {
    h = await serverHarness({});
    const lab = h.channels.get('lab');
    lab.join('keep', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    h.logger.entries.length = 0;
    const posted = vi.spyOn(lab, 'postToConversation');
    expect(await answered(await post({ channel: 'lab', user: 'alice', message: 'hi', ...extra }))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(posted.mock.calls).toEqual([]);
    expect(lab.users()).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ the post's refusals and its failure

describe('POST /v1/conversations: a post the channel refuses or fails ends the stream with one error event', () => {
  it.each([false, true])(
    'a topic no one on the channel takes (upload %s): unknown_topic, logged at warn, nothing posted; an upload is rolled back',
    async (withUpload) => {
      const spaces = uploadSpaces();
      h = await serverHarness({}, withUpload ? spaces.overrides : {});
      const lab = h.channels.get('lab');
      // hewo-1 is on lab, subscribed to support alone: what reached it is recorded, and nothing may.
      const delivered: Delivery[] = [];
      lab.join('hewo', { deliver: (d) => delivered.push(d), deliveryTimeoutMs: 60_000, topics: ['support'] });
      h.logger.entries.length = 0;
      const body = { channel: 'lab', user: 'alice', message: 'hi', topic: 'billing' };
      expect(await streamed(await post(withUpload ? { ...body, attachments: UPLOAD } : body))).toEqual({
        status: 200,
        headers: STREAM_HEADERS,
        events: [
          { type: 'error', reason: 'unknown_topic', detail: 'no agent on channel "lab" subscribes to topic "billing"' },
        ],
      });
      expect(h.logger.entries).toEqual([
        userOnline('alice'),
        {
          level: 'warn',
          event: 'conversation.refused',
          fields: { channel: 'lab', reason: 'unknown_topic', topic: 'billing' },
        },
      ]);
      expect(spaces.files.claim.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.files.refused.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.uploads.refused.mock.calls).toEqual(withUpload ? [[spaces.held]] : []);
      expect(spaces.files.used.mock.calls).toEqual([]);
      expect(delivered).toEqual([]);
      expect(lab.users()).toEqual([]);
    },
  );

  it.each([false, true])(
    "a persisted agent whose record of unsaved deliveries is full (upload %s): pending_full, the journal's to log; an upload is rolled back",
    async (withUpload) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
      const spaces = uploadSpaces();
      h = await serverHarness({}, withUpload ? spaces.overrides : {});
      const lab = h.channels.get('lab');
      const fits = vi.fn<MemberJournal['fits']>(() => 'keep-1 holds 32 unsaved deliveries');
      lab.join('keep', {
        deliver: () => undefined,
        deliveryTimeoutMs: 60_000,
        journal: { fits } as unknown as MemberJournal,
      });
      h.logger.entries.length = 0;
      const body = { channel: 'lab', user: 'alice', message: 'hi' };
      expect(await streamed(await post(withUpload ? { ...body, attachments: UPLOAD } : body))).toEqual({
        status: 200,
        headers: STREAM_HEADERS,
        events: [{ type: 'error', reason: 'pending_full', detail: 'keep-1 holds 32 unsaved deliveries' }],
      });
      // The journal was asked about the one delivery the post would make (its id the harness's second), and refused it.
      expect(fits.mock.calls).toEqual([
        [input('id1', 'alice', 'hi', withUpload ? { attachments: [ATTACHMENT] } : {}), 'id2'],
      ]);
      // The journal logs state.pending_full; the route logs nothing more than the user's claim.
      expect(h.logger.entries).toEqual([userOnline('alice')]);
      expect(spaces.files.claim.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.files.refused.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.uploads.refused.mock.calls).toEqual(withUpload ? [[spaces.held]] : []);
      expect(spaces.files.used.mock.calls).toEqual([]);
      expect(lab.users()).toEqual([]);
    },
  );

  it.each([false, true])(
    'a message to an agent not on the channel (upload %s): unknown_handle, logged conversation.post_failed; an upload is rolled back',
    async (withUpload) => {
      const spaces = uploadSpaces();
      h = await serverHarness({}, withUpload ? spaces.overrides : {});
      const lab = h.channels.get('lab');
      lab.join('keep', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
      h.logger.entries.length = 0;
      const body = { channel: 'lab', user: 'alice', message: 'hi', to: 'ghost-1' };
      expect(await streamed(await post(withUpload ? { ...body, attachments: UPLOAD } : body))).toEqual({
        status: 200,
        headers: STREAM_HEADERS,
        events: [{ type: 'error', reason: 'unknown_handle', detail: 'no agent "ghost-1" on channel "lab"' }],
      });
      expect(h.logger.entries).toEqual([
        userOnline('alice'),
        {
          level: 'error',
          event: 'conversation.post_failed',
          fields: {
            channel: 'lab',
            recipe: null,
            to: 'ghost-1',
            reason: 'unknown_handle',
            error: new UnknownHandle('lab', 'ghost-1'),
          },
        },
      ]);
      expect(spaces.files.claim.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.files.refused.mock.calls).toEqual(withUpload ? [['lab', UPLOAD]] : []);
      expect(spaces.uploads.refused.mock.calls).toEqual(withUpload ? [[spaces.held]] : []);
      expect(spaces.files.used.mock.calls).toEqual([]);
      expect(lab.users()).toEqual([]);
    },
  );
});

// ------------------------------------------------------------------ a recipe's agent, brought online first

describe("POST /v1/conversations {recipe}: the recipe's agent brought online before the post", () => {
  it('its phases and its announcement, resumed when it resumed, then posted; a re-send its sink reports writes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    const announcement: ChannelMessage = {
      id: 'm0',
      channel: 'lab',
      conversation: null,
      from: 'hewo-1',
      to: null,
      kind: 'status',
      text: 'Hi',
      at: SAVED_AT,
    };
    const delivered: string[] = [];
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>((_recipe, channel, sink) => {
      sink.phase('image', 'agent image current');
      channel.join('hewo', { deliver: (d) => delivered.push(d.message.id), deliveryTimeoutMs: 60_000 });
      sink.announced(announcement, { savedAt: SAVED_AT, previousHandle: 'hewo-3' });
      // A message command does not follow a persisted agent's re-sends (agent-persistence R9 (h)): nothing is written.
      sink.resent('c0', SAVED_AT);
      return Promise.resolve({} as never);
    });
    h = await serverHarness({ ensureOnline });
    const response = await post({ channel: 'lab', user: 'alice', recipe: 'hello-world', message: 'hi' });
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    expect(await stream.until('posted')).toEqual([
      { type: 'phase', phase: 'image', detail: 'agent image current' },
      { type: 'announced', message: announcement, resumed: { savedAt: SAVED_AT, previousHandle: 'hewo-3' } },
      { type: 'posted', message: input('id1', 'alice', 'hi'), working: ['hewo-1'] },
    ]);
    expect(delivered).toEqual(['id1']);
    expect(ensureOnline.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    await stream.hangUp();
    await h.logged('conversation.closed');
    expect(h.logger.entries).toEqual([
      userOnline('alice'),
      { level: 'info', event: 'channel.joined', fields: { channel: 'lab', handle: 'hewo-1' } },
      {
        level: 'info',
        event: 'channel.posted',
        fields: { channel: 'lab', id: 'id1', conversation: 'id1', from: 'alice', to: null, kind: 'input', length: 2 },
      },
      {
        level: 'info',
        event: 'conversation.started',
        fields: { channel: 'lab', conversation: 'id1', recipe: 'hello-world' },
      },
      { level: 'info', event: 'conversation.closed', fields: { channel: 'lab', conversation: 'id1' } },
    ]);
  });

  // The short review's R1-SEM-002, its route half: a message's own launch hands its rungs to ensureOnline as sent.
  it('hands the rungs of a message with a recipe to ensureOnline (model-ladder R9)', async () => {
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>(() => Promise.resolve({} as never));
    h = await serverHarness({ ensureOnline });
    const response = await post({
      channel: 'lab',
      user: 'alice',
      recipe: 'hello-world',
      message: 'hi',
      rungs: { coding: 'mid-model' },
    });
    expect(response.status).toBe(200);
    await reading(response).hangUp();
    expect(ensureOnline.mock.calls).toEqual([
      ['hello-world', h.channels.get('lab'), ONLINE_SINK, { coding: 'mid-model' }],
    ]);
  });

  it('a client that hangs up while the agent comes online: nothing is posted for nobody to read, and its upload goes', async () => {
    const online = Promise.withResolvers<never>();
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>((_recipe, _channel, sink) => {
      sink.phase('model', 'model files verified');
      return online.promise;
    });
    const { files, uploads, held, dropped, overrides } = uploadSpaces();
    h = await serverHarness({ ensureOnline }, overrides);
    const lab = h.channels.get('lab');
    const posted = vi.spyOn(lab, 'postToConversation');
    const closed = nextResponseClosed();
    const stream = reading(
      await post({ channel: 'lab', user: 'alice', recipe: 'hello-world', message: 'hi', attachments: UPLOAD }),
    );
    expect(await stream.until('phase')).toEqual([{ type: 'phase', phase: 'model', detail: 'model files verified' }]);
    await stream.hangUp();
    await closed;
    // The stream's close released alice at once; the upload waits for the agent's outcome.
    expect(lab.users()).toEqual([]);
    expect(uploads.refused.mock.calls).toEqual([]);
    online.resolve({} as never);
    await dropped;
    // Never copied into the space: nobody was there to read it yet.
    expect([files.upload.mock.calls, files.claim.mock.calls, files.refused.mock.calls]).toEqual([[], [], []]);
    expect(uploads.refused.mock.calls).toEqual([[held]]);
    expect(files.used.mock.calls).toEqual([]);
    expect(posted.mock.calls).toEqual([]);
    expect(ensureOnline.mock.calls).toEqual([['hello-world', lab, ONLINE_SINK, {}]]);
    // No conversation began: nothing is logged past the user's claim.
    expect(h.logger.entries).toEqual([userOnline('alice')]);
  });

  it('a keyed send whose page hangs up while its upload is looked up posts nothing, and its upload goes, and the key is free', async () => {
    const { uploads, held, overrides } = uploadSpaces();
    const asked = Promise.withResolvers<undefined>();
    const found = Promise.withResolvers<HeldUpload>();
    uploads.find.mockImplementationOnce(() => {
      asked.resolve(undefined);
      return found.promise;
    });
    h = await serverHarness({}, overrides);
    const lab = h.channels.get('lab');
    const posted = vi.spyOn(lab, 'postToConversation');
    const closed = nextResponseClosed();
    const hangUp = new AbortController();
    const first = present(h, 'h')
      .request(Routes.conversations, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'lab', user: 'alice', message: 'hi', key: 'k1', attachments: UPLOAD }),
        signal: hangUp.signal,
      })
      .catch(() => undefined);
    await asked.promise;
    hangUp.abort();
    await first;
    await closed;
    found.resolve(held);
    // The same key, sent again: it waits for the first send to end, so its post is after everything the first did.
    const again = reading(await post({ channel: 'lab', user: 'alice', message: 'hi', key: 'k1' }));
    await again.until('posted');
    expect(uploads.refused.mock.calls).toEqual([[held]]);
    expect(posted.mock.calls).toHaveLength(1);
    await again.hangUp();
  });
});

// ------------------------------------------------------------------ GET and POST /v1/approvals/<id> (R12 (b)–(e))

const APPROVAL = '0123456789abcdef';
const SHA256 = 'ab'.repeat(32);
/** A pending request, as the supervisor reads it (src/daemon/modules/approvals.ts). */
const REQUEST: ApprovalRequest = {
  id: APPROVAL,
  agent: 'hewo-1',
  channel: 'lab',
  user: 'alice',
  module: 'bank',
  tool: 'transfer',
  arguments: '{"amount":5}',
  sha256: SHA256,
  conversation: 'c1',
  at: SAVED_AT,
  expiresAt: '2026-10-21T09:40:00.000Z',
  timeoutMs: 30_000,
};
const OUTCOME: ApprovedCall['outcome'] = { ok: true, result: { sent: 5 } };
type Approve = AgentSupervisor['approve'];
type Approved = Extract<ReturnType<Approve>, { ok: true }>;

const approval = (method: 'GET' | 'POST', body?: string, id = APPROVAL) =>
  present(h, 'h').request(`${Routes.approvals}/${id}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
  });

/** A stand-in supervisor whose readApproval finds REQUEST pending, and whose approve is `approve`. */
function approvals(approve: Approve = vi.fn<Approve>()) {
  const readApproval = vi.fn<AgentSupervisor['readApproval']>(() => ({ ok: true, request: REQUEST }));
  return { readApproval, approve: vi.mocked(approve) };
}

describe('GET and POST /v1/approvals/<id>: an id, then a body, then its sha256, each checked before anything is done', () => {
  it('GET: 200 with the pending request whole; nothing is taken', async () => {
    const supervisor = approvals();
    h = await serverHarness(supervisor);
    expect(await answered(await approval('GET'))).toEqual({ status: 200, headers: JSON_HEADERS, body: REQUEST });
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['GET', 'expired', undefined],
    ['GET', 'agent_gone', undefined],
    // An id refused first, whatever the body: one that does not parse is not read.
    ['POST', 'expired', '{'],
    ['POST', 'agent_gone', JSON.stringify({ sha256: SHA256 })],
  ] as const)('%s of an id the supervisor reads as %s: 404 naming it, nothing taken', async (method, reason, body) => {
    const supervisor = approvals();
    supervisor.readApproval.mockReturnValue({ ok: false, reason });
    h = await serverHarness(supervisor);
    expect(await answered(await approval(method, body))).toEqual({
      status: 404,
      headers: JSON_HEADERS,
      body: { error: `approval ${APPROVAL}: ${reason}`, reason },
    });
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['a body that does not parse', '{', 400, { error: 'body is not valid JSON' }],
    ['a list', '[]', 400, { error: 'body must be a JSON object' }],
    [
      'another key beside sha256',
      JSON.stringify({ sha256: SHA256, yes: true }),
      400,
      { error: 'unknown field(s): yes' },
    ],
    [
      'another sha256',
      JSON.stringify({ sha256: 'cd'.repeat(32) }),
      409,
      { error: `approval ${APPROVAL}: the sha256 sent is not the request's`, reason: 'mismatch' },
    ],
    [
      'no sha256',
      '{}',
      409,
      { error: `approval ${APPROVAL}: the sha256 sent is not the request's`, reason: 'mismatch' },
    ],
  ])('POST with %s: %s, and the request is not taken', async (_label, body, status, answer) => {
    const supervisor = approvals();
    h = await serverHarness(supervisor);
    expect(await answered(await approval('POST', body))).toEqual({ status, headers: JSON_HEADERS, body: answer });
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it('POST of a request another approval took while its body was read: 404 unknown, nothing performed', async () => {
    const supervisor = approvals(vi.fn<Approve>(() => ({ ok: false, reason: 'unknown' })));
    h = await serverHarness(supervisor);
    expect(await answered(await approval('POST', JSON.stringify({ sha256: SHA256 })))).toEqual({
      status: 404,
      headers: JSON_HEADERS,
      body: { error: `approval ${APPROVAL}: unknown`, reason: 'unknown' },
    });
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([[APPROVAL]]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe('POST /v1/approvals/<id> approved: the call made, then its result streamed as a conversation (R12 (c)–(e))', () => {
  /** An approval whose perform is `perform` and whose deliver is `deliver`, each a vi.fn. */
  function approved(perform: Approved['perform'], deliver: Approved['deliver']) {
    const run = { ok: true as const, request: REQUEST, perform: vi.fn(perform), deliver: vi.fn(deliver) };
    return { run, supervisor: approvals(vi.fn<Approve>(() => run)) };
  }

  it("streams posted, asha's result message to the agent, then the agent's reply; the hang-up drops the watch", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    const text = `asha made the approved call bank/transfer (approval ${APPROVAL}): ok`;
    const approvedCall = {
      approval: APPROVAL,
      module: 'bank',
      tool: 'transfer',
      arguments: '{"amount":5}',
      outcome: OUTCOME,
    };
    const { run, supervisor } = approved(
      () => Promise.resolve(OUTCOME),
      (outcome) => {
        const lab = present(h, 'h').channels.get('lab');
        const message = lab.postApproved({ to: 'hewo-1', user: 'alice', text, approved: { ...approvedCall, outcome } });
        return { ok: true, message, channel: lab };
      },
    );
    h = await serverHarness(supervisor);
    const lab = h.channels.get('lab');
    const delivered: Delivery[] = [];
    lab.join('hewo', { deliver: (d) => delivered.push(d), deliveryTimeoutMs: 60_000 });
    h.logger.entries.length = 0;
    // The real watch, its drop recorded: the stream's end must drop it.
    const watch = lab.watch.bind(lab);
    const unwatched = Promise.withResolvers<undefined>();
    const watched = vi.spyOn(lab, 'watch').mockImplementation((conversation, watcher) => {
      const drop = watch(conversation, watcher);
      return () => {
        drop();
        unwatched.resolve(undefined);
      };
    });
    const response = await approval('POST', JSON.stringify({ sha256: SHA256 }));
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    const stream = reading(response);
    const result = {
      id: 'id1',
      channel: 'lab',
      conversation: 'id1',
      user: 'alice',
      from: 'asha',
      to: 'hewo-1',
      kind: 'internal',
      text,
      at: NOW,
      approved: approvedCall,
    };
    expect(await stream.until('posted')).toEqual([{ type: 'posted', message: result, working: ['hewo-1'] }]);
    expect(delivered.map((d) => d.message)).toEqual([result]);
    // The agent replies to the user in that conversation: the stream carries it.
    lab.postToConversation({
      from: 'hewo-1',
      kind: 'output',
      conversation: 'id1',
      text: 'Sent 5.',
      parentSpanId: AGENT_SPAN,
    });
    const reply = {
      ...input('id5', 'alice', 'Sent 5.'),
      conversation: 'id1',
      from: 'hewo-1',
      to: 'alice',
      kind: 'output',
    };
    expect(await stream.until('message')).toEqual([{ type: 'message', message: reply, working: ['hewo-1'] }]);
    await stream.hangUp();
    await unwatched.promise;
    expect(watched.mock.calls).toEqual([['id1', expect.any(Function)]]);
    expect(run.perform.mock.calls).toEqual([[]]);
    expect(run.deliver.mock.calls).toEqual([[OUTCOME]]);
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([[APPROVAL]]);
    // The channel's records of the two posts; the route logs nothing of its own.
    expect(h.logger.entries).toEqual([
      {
        level: 'info',
        event: 'channel.posted',
        fields: {
          channel: 'lab',
          id: 'id1',
          conversation: 'id1',
          from: 'asha',
          to: 'hewo-1',
          kind: 'internal',
          length: text.length,
          approved: APPROVAL,
        },
      },
      {
        level: 'info',
        event: 'channel.posted',
        fields: {
          channel: 'lab',
          id: 'id5',
          conversation: 'id1',
          from: 'hewo-1',
          to: 'alice',
          kind: 'output',
          length: 7,
        },
      },
    ]);
  });

  it('a reader that hangs up while the approved call runs has no watch begun for it, and the result is still given', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    const running = Promise.withResolvers<ApprovedCall['outcome']>();
    const delivered = Promise.withResolvers<undefined>();
    const { run, supervisor } = approved(
      () => running.promise,
      (outcome) => {
        const lab = present(h, 'h').channels.get('lab');
        const message = lab.postApproved({
          to: 'hewo-1',
          user: 'alice',
          text: 'made the call',
          approved: {
            approval: APPROVAL,
            module: 'bank',
            tool: 'transfer',
            arguments: '{"amount":5}',
            outcome,
          },
        });
        delivered.resolve(undefined);
        return { ok: true, message, channel: lab };
      },
    );
    h = await serverHarness(supervisor);
    const lab = h.channels.get('lab');
    const handed: Delivery[] = [];
    lab.join('hewo', { deliver: (d) => handed.push(d), deliveryTimeoutMs: 60_000 });
    const watched = vi.spyOn(lab, 'watch');
    const closed = nextResponseClosed();
    const stream = reading(await approval('POST', JSON.stringify({ sha256: SHA256 })));
    await stream.hangUp();
    await closed;
    running.resolve(OUTCOME);
    await delivered.promise;
    // Its call was made and its result given to the agent; nobody is there to watch the conversation it began.
    expect([run.perform.mock.calls, run.deliver.mock.calls]).toEqual([[[]], [[OUTCOME]]]);
    expect(handed).toHaveLength(1);
    expect(watched.mock.calls).toEqual([]);
  });

  it.each([
    [
      'unknown_handle',
      `hewo-1 could not be given the result of approval ${APPROVAL} (it has left); the call's outcome: ok`,
    ],
    [
      'pending_full',
      `hewo-1 could not be given the result of approval ${APPROVAL} (its record of unsaved deliveries is full); the call's outcome: ok`,
    ],
  ] as const)(
    'a result that cannot be given (%s): one error event saying so, and the stream ends',
    async (reason, detail) => {
      const { run, supervisor } = approved(
        () => Promise.resolve(OUTCOME),
        () => ({ ok: false, reason, detail }),
      );
      h = await serverHarness(supervisor);
      expect(await streamed(await approval('POST', JSON.stringify({ sha256: SHA256 })))).toEqual({
        status: 200,
        headers: STREAM_HEADERS,
        events: [{ type: 'error', reason, detail }],
      });
      expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
      expect(supervisor.approve.mock.calls).toEqual([[APPROVAL]]);
      expect(run.perform.mock.calls).toEqual([[]]);
      expect(run.deliver.mock.calls).toEqual([[OUTCOME]]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it('a call that throws once its stream has begun (a defect): logged http.handler_failed, and the stream is cut, never ended whole', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const performing = Promise.withResolvers<undefined>();
    const failure = Promise.withResolvers<never>();
    const defect = new Error(`approval ${APPROVAL} names bank/transfer, which hewo-1 is not granted`);
    const { run, supervisor } = approved(
      () => {
        performing.resolve(undefined);
        return failure.promise;
      },
      () => {
        throw new Error('not reached');
      },
    );
    h = await serverHarness(supervisor, { heartbeatMs: 10_000 });
    const answer = approval('POST', JSON.stringify({ sha256: SHA256 }));
    await performing.promise;
    // A heartbeat while the call runs: the stream's head and its first bytes are on their way.
    vi.advanceTimersByTime(10_000);
    const response = await answer;
    expect([response.status, headersOf(response.headers)]).toEqual([200, STREAM_HEADERS]);
    // The reader sees the connection cut, not a stream's end: a cut stream is never read as a whole one. Its cause is
    // the socket the daemon closed, which the CLI's streamCut reads to tell a cut from any other failed read.
    expect(
      await readThenFail(response, () => {
        failure.reject(defect);
      }),
    ).toEqual({ first: ': heartbeat\n\n', then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' } });
    const failed = await h.logged('http.handler_failed');
    expect(failed).toEqual({
      level: 'error',
      event: 'http.handler_failed',
      fields: { method: 'POST', url: `${Routes.approvals}/${APPROVAL}`, error: defect },
    });
    expect(h.logger.entries).toEqual([failed]);
    expect(supervisor.readApproval.mock.calls).toEqual([[APPROVAL]]);
    expect(supervisor.approve.mock.calls).toEqual([[APPROVAL]]);
    expect(run.perform.mock.calls).toEqual([[]]);
    expect(run.deliver.mock.calls).toEqual([]);
  });
});

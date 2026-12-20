// The agent API's routes on the real server (tests/helpers/server-harness.ts), their contract as
// docs/architecture/index.md ("The two APIs", `traceparent`) and src/shared/protocol.ts state it: a post to the channel
// (patterns-phase-3 R23, R24; agent-files R12) and its `traceparent` (otel-traces R2a); a call's consult and its answer
// (agent-calls R2, R5, R6), each refusal of the channel's answered 409 with its reason; the roster; a module tool's call
// (extension-modules R8); an embedding; and the agent's spans (otel-traces R3, R9). The token passes the guard
// (`isAgentToken`) and is the one the routes hand on. The supervisor is a stand-in holding only the methods a test
// names, each a vi.fn whose whole call list the test compares: any other supervisor call fails the route, which the
// test's exact answer would show.

import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { SpaceBusy } from '../../src/daemon/files/index.js';
import { CallRefused, ChannelRequestInvalid } from '../../src/daemon/channel/index.js';
import type { CallOutput, ModelDelta } from '../../src/daemon/model-gateway/index.js';
import type { TraceFileWriter } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type ConversationMessage } from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { until } from '../helpers/until.js';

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
});

const TOKEN = 'a'.repeat(64);
/** The conversation c1's trace, and the caller's own span in it: its traceparent (otel-traces R2, R2a). */
const TRACE = traceIdFor('c1');
const SPAN = '1'.repeat(16);
const TRACEPARENT = `00-${TRACE}-${SPAN}-01`;
const PARENT = { traceId: TRACE, spanId: SPAN };
const TRACEPARENT_RULE = "traceparent must be 00-<32 hex>-<16 hex>-01, naming the caller's span";
const IN_TRACE_RULE = `traceparent must be in the conversation's trace, ${TRACE}`;
/** The headers of a JSON answer to fetch, which keeps its connection alive: chunked, its head written before its body. */
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
/** A message the channel posted, as a stand-in supervisor answers it. */
const MESSAGE: ConversationMessage = {
  id: 'm7',
  channel: 'lab',
  conversation: 'c1',
  user: 'alice',
  from: 'hewo-1',
  to: 'alice',
  kind: 'output',
  text: 'done',
  at: '2026-10-22T12:00:00.000Z',
};

/** A JSON answer whole: its status, its headers (but `date`, the wall clock's) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  const headers = Object.fromEntries(response.headers.entries());
  expect(typeof headers['date']).toBe('string');
  delete headers['date'];
  return { status: response.status, headers, body: await response.json() };
}

/** The guard's token check: TOKEN is the one live agent token. */
const tokenCheck = () => vi.fn<AgentSupervisor['isAgentToken']>((token) => token === TOKEN);

/** A request as the agent sends it: its token, a JSON body (a string is sent as it is), and `headers` beside them. */
const asAgent = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  present(h, 'h').request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

const inTrace = { traceparent: TRACEPARENT };
/** A text at the bound, 100,000 characters: taken, as a text one past it is refused (docs/architecture/index.md). */
const AT_BOUND = 'x'.repeat(100_000);

// ------------------------------------------------------------------ POST /agent/v1/channel/messages

describe("POST /agent/v1/channel/messages: a post, in its conversation's trace (R23, R24; otel-traces R2a)", () => {
  it.each([
    [
      'an internal message to one agent',
      { conversation: 'c1', kind: 'internal', text: 'over to you', to: 'keep-1' },
      inTrace,
      { kind: 'internal', text: 'over to you', conversation: 'c1', to: 'keep-1' },
      SPAN,
    ],
    [
      'an output that asks the user (ask_user)',
      { conversation: 'c1', kind: 'output', text: 'which day?', asks: true },
      inTrace,
      { kind: 'output', text: 'which day?', conversation: 'c1', asks: true },
      SPAN,
    ],
    [
      'a status in a conversation',
      { conversation: 'c1', kind: 'status', text: 'working on it' },
      inTrace,
      { kind: 'status', text: 'working on it', conversation: 'c1' },
      SPAN,
    ],
    [
      'an output whose text is 100,000 characters, the bound',
      { conversation: 'c1', kind: 'output', text: AT_BOUND },
      inTrace,
      { kind: 'output', text: AT_BOUND, conversation: 'c1' },
      SPAN,
    ],
    [
      'a status about itself, in no conversation, carrying no traceparent',
      { kind: 'status', text: 'ready' },
      {},
      { kind: 'status', text: 'ready' },
      undefined,
    ],
  ])('%s: 200 {message}, posted as the token with its post span', async (_label, body, headers, request, span) => {
    const isAgentToken = tokenCheck();
    const post = vi.fn<AgentSupervisor['post']>(() => MESSAGE);
    h = await serverHarness({ isAgentToken, post });
    expect(await answered(await asAgent(Routes.agentMessages, body, headers))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { message: MESSAGE },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(post.mock.calls).toEqual([[TOKEN, request, span]]);
    expect(h.logger.entries).toEqual([]);
  });

  const KIND_RULE = 'kind must be "internal", "output" or "status"';
  const ASKS_RULE = 'asks must be true, on an output with neither "to" nor files';
  const CONVERSATION_RULE = 'conversation must be a non-empty string';
  it.each([
    ['a kind of its own', { conversation: 'c1', kind: 'shout', text: 'x' }, KIND_RULE],
    ['no kind', { conversation: 'c1', text: 'x' }, KIND_RULE],
    ['an internal message in no conversation', { kind: 'internal', text: 'x' }, CONVERSATION_RULE],
    ['an output in no conversation', { kind: 'output', text: 'x' }, CONVERSATION_RULE],
    ['an empty conversation', { conversation: '', kind: 'status', text: 'x' }, CONVERSATION_RULE],
    ['an empty "to"', { conversation: 'c1', kind: 'internal', text: 'x', to: '' }, 'to must be a non-empty string'],
    ['asks false', { conversation: 'c1', kind: 'output', text: 'x', asks: false }, ASKS_RULE],
    ['asks on an internal message', { conversation: 'c1', kind: 'internal', text: 'x', asks: true }, ASKS_RULE],
    ['asks with a "to"', { conversation: 'c1', kind: 'output', text: 'x', asks: true, to: 'keep-1' }, ASKS_RULE],
    [
      'asks with files',
      { conversation: 'c1', kind: 'output', text: 'x', asks: true, files: ['/channel/a'] },
      ASKS_RULE,
    ],
    ['an empty text', { conversation: 'c1', kind: 'output', text: '' }, 'text must be a non-empty string'],
    [
      'a text of 100,001 characters',
      { conversation: 'c1', kind: 'output', text: 'x'.repeat(100_001) },
      'text exceeds 100000 characters',
    ],
    ['a key of its own', { conversation: 'c1', kind: 'output', text: 'x', user: 'alice' }, 'unknown field(s): user'],
  ])('%s: 400 naming the rule, nothing posted', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const post = vi.fn<AgentSupervisor['post']>();
    h = await serverHarness({ isAgentToken, post });
    expect(await answered(await asAgent(Routes.agentMessages, body, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(post.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no traceparent', {}, TRACEPARENT_RULE],
    ['a traceparent that is not W3C trace context', { traceparent: `00-${TRACE}-${SPAN}` }, TRACEPARENT_RULE],
    ['a traceparent whose span id is all zeros', { traceparent: `00-${TRACE}-${'0'.repeat(16)}-01` }, TRACEPARENT_RULE],
    ["another conversation's trace", { traceparent: `00-${traceIdFor('c2')}-${SPAN}-01` }, IN_TRACE_RULE],
  ])('a post in a conversation with %s: 400 naming the rule, nothing posted', async (_label, headers, error) => {
    const isAgentToken = tokenCheck();
    const post = vi.fn<AgentSupervisor['post']>();
    h = await serverHarness({ isAgentToken, post });
    const body = { conversation: 'c1', kind: 'output', text: 'done' };
    expect(await answered(await asAgent(Routes.agentMessages, body, headers))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(post.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('an output with files (reply_with_files): 200 {message}, copied out and posted with its post span (agent-files R12)', async () => {
    const isAgentToken = tokenCheck();
    const withFiles = {
      ...MESSAGE,
      files: [{ name: 'out.txt', id: '0f'.repeat(16), size: 2, sha256: '0b'.repeat(32) }],
    };
    const postWithFiles = vi.fn<AgentSupervisor['postWithFiles']>(() =>
      Promise.resolve({ ok: true, message: withFiles }),
    );
    h = await serverHarness({ isAgentToken, postWithFiles });
    const body = { conversation: 'c1', kind: 'output', text: 'here', files: ['/channel/out.txt'] };
    expect(await answered(await asAgent(Routes.agentMessages, body, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { message: withFiles },
    });
    expect(postWithFiles.mock.calls).toEqual([
      [TOKEN, { conversation: 'c1', text: 'here', files: ['/channel/out.txt'] }, SPAN],
    ]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    [
      "the supervisor's refusal of the agent's request",
      new AgentRequestInvalid('announce yourself with a status message before posting'),
      400,
      { error: 'announce yourself with a status message before posting' },
    ],
    [
      "the channel's refusal",
      new ChannelRequestInvalid('unknown conversation c1'),
      409,
      { error: 'unknown conversation c1' },
    ],
    [
      "the channel's refusal with a reason the agent acts on",
      new CallRefused('ask_open', 'conversation c1 already waits on an ask'),
      409,
      { error: 'ask_open: conversation c1 already waits on an ask', reason: 'ask_open' },
    ],
  ])('%s: %s with its message, nothing logged', async (_label, refusal, status, body) => {
    const isAgentToken = tokenCheck();
    const post = vi.fn<AgentSupervisor['post']>(() => {
      throw refusal;
    });
    h = await serverHarness({ isAgentToken, post });
    const request = { conversation: 'c1', kind: 'output', text: 'which day?', asks: true };
    expect(await answered(await asAgent(Routes.agentMessages, request, inTrace))).toEqual({
      status,
      headers: JSON_HEADERS,
      body,
    });
    expect(post.mock.calls).toEqual([
      [TOKEN, { kind: 'output', text: 'which day?', conversation: 'c1', asks: true }, SPAN],
    ]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a post that fails for any other reason (a defect): 500, logged http.handler_failed with the error', async () => {
    const isAgentToken = tokenCheck();
    const defect = new Error('the channel lost its conversation');
    const post = vi.fn<AgentSupervisor['post']>(() => {
      throw defect;
    });
    h = await serverHarness({ isAgentToken, post });
    expect(await answered(await asAgent(Routes.agentMessages, { kind: 'status', text: 'ready' }))).toEqual({
      status: 500,
      headers: JSON_HEADERS,
      body: { error: 'internal error; see the daemon log' },
    });
    expect(post.mock.calls).toEqual([[TOKEN, { kind: 'status', text: 'ready' }, undefined]]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: { method: 'POST', url: Routes.agentMessages, error: defect },
      },
    ]);
  });
});

// ------------------------------------------------------------------ calls: a consult and its answer (agent-calls)

describe('POST /agent/v1/channel/calls: a consult from the delivery the agent holds (agent-calls R2)', () => {
  it('200 {call, messages}: opened from the held delivery, its requests in order, with the post span', async () => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const consult = vi.fn<AgentSupervisor['consult']>(() => ({ call: 'k1', messages: ['m8', 'm9'] }));
    h = await serverHarness({ isAgentToken, heldConversation, consult });
    // An empty text is the channel's to refuse (empty_text), not the route's.
    const requests = [
      { to: 'keep-1', text: 'what is due?' },
      { to: 'lead-1', text: '' },
    ];
    expect(await answered(await asAgent(Routes.agentCalls, { delivery: 'd1', requests }, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { call: 'k1', messages: ['m8', 'm9'] },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(consult.mock.calls).toEqual([[TOKEN, 'd1', requests, SPAN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a request whose text is 100,000 characters, the bound: 200 {call, messages}, consulted with it whole', async () => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const consult = vi.fn<AgentSupervisor['consult']>(() => ({ call: 'k1', messages: ['m8'] }));
    h = await serverHarness({ isAgentToken, heldConversation, consult });
    const requests = [{ to: 'keep-1', text: AT_BOUND }];
    expect(await answered(await asAgent(Routes.agentCalls, { delivery: 'd1', requests }, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { call: 'k1', messages: ['m8'] },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(consult.mock.calls).toEqual([[TOKEN, 'd1', [{ to: 'keep-1', text: AT_BOUND }], SPAN]]);
    expect(h.logger.entries).toEqual([]);
  });

  const REQUESTS_RULE = 'requests must be a non-empty array of {to, text}';
  it.each([
    ['no delivery', { requests: [{ to: 'keep-1', text: 'q' }] }, 'delivery must be a non-empty string'],
    ['no requests', { delivery: 'd1' }, REQUESTS_RULE],
    ['no request in the list', { delivery: 'd1', requests: [] }, REQUESTS_RULE],
    ['requests that are one object', { delivery: 'd1', requests: { to: 'keep-1', text: 'q' } }, REQUESTS_RULE],
    ['a request that is a string', { delivery: 'd1', requests: ['keep-1'] }, 'body must be a JSON object'],
    [
      'a request naming its call',
      { delivery: 'd1', requests: [{ to: 'keep-1', text: 'q', call: 'k0' }] },
      'unknown field(s): call',
    ],
    [
      'a request with no text',
      { delivery: 'd1', requests: [{ to: 'keep-1' }] },
      "each request's text must be a string",
    ],
    [
      'a request whose text is 100,001 characters',
      { delivery: 'd1', requests: [{ to: 'keep-1', text: 'x'.repeat(100_001) }] },
      "a request's text exceeds 100000 characters",
    ],
    ['a request to no one', { delivery: 'd1', requests: [{ to: '', text: 'q' }] }, 'to must be a non-empty string'],
    [
      'a body naming its conversation',
      { delivery: 'd1', requests: [{ to: 'keep-1', text: 'q' }], conversation: 'c1' },
      'unknown field(s): conversation',
    ],
  ])('%s: 400 naming the rule, before the delivery is looked up', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>();
    const consult = vi.fn<AgentSupervisor['consult']>();
    h = await serverHarness({ isAgentToken, heldConversation, consult });
    expect(await answered(await asAgent(Routes.agentCalls, body, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(heldConversation.mock.calls).toEqual([]);
    expect(consult.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it("a traceparent outside the held delivery's conversation: 400, nothing opened", async () => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const consult = vi.fn<AgentSupervisor['consult']>();
    h = await serverHarness({ isAgentToken, heldConversation, consult });
    const body = { delivery: 'd1', requests: [{ to: 'keep-1', text: 'q' }] };
    const headers = { traceparent: `00-${traceIdFor('c2')}-${SPAN}-01` };
    expect(await answered(await asAgent(Routes.agentCalls, body, headers))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: IN_TRACE_RULE },
    });
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(consult.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['a delivery it does not hold', 'heldConversation', new CallRefused('not_holding_delivery', 'hewo-1 holds no d1')],
    ['a consult the channel refuses', 'consult', new CallRefused('self_addressed', 'hewo-1 cannot consult itself')],
  ] as const)('%s: 409 {error, reason}, nothing logged', async (_label, refuses, refusal) => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => {
      if (refuses === 'heldConversation') throw refusal;
      return 'c1';
    });
    const consult = vi.fn<AgentSupervisor['consult']>(() => {
      throw refusal;
    });
    h = await serverHarness({ isAgentToken, heldConversation, consult });
    const requests = [{ to: 'hewo-1', text: 'q' }];
    expect(await answered(await asAgent(Routes.agentCalls, { delivery: 'd1', requests }, inTrace))).toEqual({
      status: 409,
      headers: JSON_HEADERS,
      body: { error: refusal.message, reason: refusal.reason },
    });
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(consult.mock.calls).toEqual(refuses === 'consult' ? [[TOKEN, 'd1', requests, SPAN]] : []);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe("POST /agent/v1/channel/calls/answer: a callee's answer or pass to the question it holds (agent-calls R5)", () => {
  it.each([
    ['an answer', { text: 'Friday' }],
    ['a pass with its reason', { pass: 'not mine to answer' }],
    ['an answer of 100,000 characters, the bound', { text: AT_BOUND }],
    ['a pass of 100,000 characters, the bound', { pass: AT_BOUND }],
  ])('%s: 200 {message}, given for the held delivery', async (_label, answer) => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const answerCall = vi.fn<AgentSupervisor['answerCall']>(() => MESSAGE);
    h = await serverHarness({ isAgentToken, heldConversation, answerCall });
    expect(await answered(await asAgent(Routes.agentCallAnswer, { delivery: 'd1', ...answer }, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { message: MESSAGE },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(answerCall.mock.calls).toEqual([[TOKEN, 'd1', answer]]);
    expect(h.logger.entries).toEqual([]);
  });

  const ONE_OF = 'an answer carries exactly one of text and pass';
  const PASS_RULE = 'pass must be a reason, a string of at most 100000 characters';
  it.each([
    ['both text and pass', { delivery: 'd1', text: 'Friday', pass: 'busy' }, ONE_OF],
    ['neither text nor pass', { delivery: 'd1' }, ONE_OF],
    ['an empty text', { delivery: 'd1', text: '' }, 'text must be a non-empty string'],
    ['a text of 100,001 characters', { delivery: 'd1', text: 'x'.repeat(100_001) }, 'text exceeds 100000 characters'],
    ['a pass that is a number', { delivery: 'd1', pass: 5 }, PASS_RULE],
    ['a pass of 100,001 characters', { delivery: 'd1', pass: 'x'.repeat(100_001) }, PASS_RULE],
    ['no delivery', { text: 'Friday' }, 'delivery must be a non-empty string'],
    ['a "to"', { delivery: 'd1', text: 'Friday', to: 'lead-1' }, 'unknown field(s): to'],
    [
      'its call and conversation',
      { delivery: 'd1', text: 'Friday', call: 'k1', conversation: 'c1' },
      'unknown field(s): call, conversation',
    ],
  ])('%s: 400 naming the rule, before the delivery is looked up', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>();
    const answerCall = vi.fn<AgentSupervisor['answerCall']>();
    h = await serverHarness({ isAgentToken, heldConversation, answerCall });
    expect(await answered(await asAgent(Routes.agentCallAnswer, body, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(heldConversation.mock.calls).toEqual([]);
    expect(answerCall.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it("no traceparent in the held delivery's conversation: 400, nothing recorded", async () => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const answerCall = vi.fn<AgentSupervisor['answerCall']>();
    h = await serverHarness({ isAgentToken, heldConversation, answerCall });
    expect(await answered(await asAgent(Routes.agentCallAnswer, { delivery: 'd1', text: 'Friday' }))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: TRACEPARENT_RULE },
    });
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(answerCall.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it("a traceparent outside the held delivery's conversation (R5: in the conversation's trace): 400, nothing recorded", async () => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => 'c1');
    const answerCall = vi.fn<AgentSupervisor['answerCall']>();
    h = await serverHarness({ isAgentToken, heldConversation, answerCall });
    const headers = { traceparent: `00-${traceIdFor('c2')}-${SPAN}-01` };
    expect(await answered(await asAgent(Routes.agentCallAnswer, { delivery: 'd1', text: 'Friday' }, headers))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: IN_TRACE_RULE },
    });
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(answerCall.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    [
      'a delivery it does not hold (not_holding_delivery)',
      'heldConversation',
      new CallRefused('not_holding_delivery', 'keep-1 holds no d1'),
      { error: 'not_holding_delivery: keep-1 holds no d1', reason: 'not_holding_delivery' },
    ],
    [
      'an answer the channel refuses (call_closed)',
      'answerCall',
      new CallRefused('call_closed', 'call k1 has closed'),
      { error: 'call_closed: call k1 has closed', reason: 'call_closed' },
    ],
  ] as const)('%s: 409 {error, reason}, nothing logged', async (_label, refuses, refusal, body) => {
    const isAgentToken = tokenCheck();
    const heldConversation = vi.fn<AgentSupervisor['heldConversation']>(() => {
      if (refuses === 'heldConversation') throw refusal;
      return 'c1';
    });
    const answerCall = vi.fn<AgentSupervisor['answerCall']>(() => {
      throw refusal;
    });
    h = await serverHarness({ isAgentToken, heldConversation, answerCall });
    expect(await answered(await asAgent(Routes.agentCallAnswer, { delivery: 'd1', text: 'Friday' }, inTrace))).toEqual({
      status: 409,
      headers: JSON_HEADERS,
      body,
    });
    expect(heldConversation.mock.calls).toEqual([[TOKEN, 'd1']]);
    expect(answerCall.mock.calls).toEqual(refuses === 'answerCall' ? [[TOKEN, 'd1', { text: 'Friday' }]] : []);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /agent/v1/channel/agents

describe("GET /agent/v1/channel/agents: the other agents on the caller's channel", () => {
  it("200 {agents}: the supervisor's roster for the token, whole", async () => {
    const isAgentToken = tokenCheck();
    const agents = [
      { handle: 'keep-1', recipe: 'keeper', description: 'Keeps the notes.' },
      { handle: 'lead-1', recipe: 'lead', description: 'Splits the work.' },
    ];
    const roster = vi.fn<AgentSupervisor['roster']>(() => agents);
    h = await serverHarness({ isAgentToken, roster });
    expect(await answered(await asAgent(Routes.agentRoster))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { agents },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(roster.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ the allowance and the space (film-crew R32)

describe('POST /agent/v1/channel/allowance: a production sizes its allowance (docs/plans/archive/film-crew.md R32)', () => {
  const FIGURES = {
    posts: 1_750,
    bytes: 3_523_400_000,
    entries: 3_828,
    returned: 1_000,
    fileBytes: 25_000_000,
    returnMs: 20_000,
  };

  it('200 with the figures as the call left them: the conversation and the units handed to the supervisor whole', async () => {
    const isAgentToken = tokenCheck();
    const size = vi.fn<AgentSupervisor['size']>(() => Promise.resolve(FIGURES));
    h = await serverHarness({ isAgentToken, size });
    const units = { shot: 22, merge: 14, variant: 0 };
    expect(await answered(await asAgent(Routes.agentAllowance, { conversation: 'c1', units }))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: FIGURES,
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(size.mock.calls).toEqual([[TOKEN, { conversation: 'c1', units }]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no units', { conversation: 'c1' }, 'units must be an object {<unit>: <count>}'],
    ['units that are a list', { conversation: 'c1', units: [1] }, 'units must be an object {<unit>: <count>}'],
    ['units that are null', { conversation: 'c1', units: null }, 'units must be an object {<unit>: <count>}'],
    ['no conversation', { units: { shot: 1 } }, 'conversation must be a non-empty string'],
    ['an empty conversation', { conversation: '', units: { shot: 1 } }, 'conversation must be a non-empty string'],
    ['a field it does not take', { conversation: 'c1', units: {}, delivery: 'd1' }, 'unknown field(s): delivery'],
    ['a body that is a list', [], 'body must be a JSON object'],
  ])('%s: 400 naming the rule, and nothing sized', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const size = vi.fn<AgentSupervisor['size']>();
    h = await serverHarness({ isAgentToken, size });
    expect(await answered(await asAgent(Routes.agentAllowance, body))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(size.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it("the supervisor's refusal — an unknown unit, a count that is no whole number — is 400 naming the figure", async () => {
    const isAgentToken = tokenCheck();
    const problem = 'units.shot must be a whole number from 0 to 1000000000000, not -1';
    const size = vi.fn<AgentSupervisor['size']>(() => Promise.reject(new AgentRequestInvalid(problem)));
    h = await serverHarness({ isAgentToken, size });
    expect(await answered(await asAgent(Routes.agentAllowance, { conversation: 'c1', units: { shot: -1 } }))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: problem },
    });
    expect(size.mock.calls).toEqual([[TOKEN, { conversation: 'c1', units: { shot: -1 } }]]);
  });

  // The short code review of 80e54c15, R1-RELIABILITY-003: a busy space is expected, so it is data — never a 500.
  it("a space whose lock stayed held past the daemon's wait: 503 space_busy, said as data and not logged as a failure", async () => {
    const isAgentToken = tokenCheck();
    const size = vi.fn<AgentSupervisor['size']>(() => Promise.reject(new SpaceBusy('lab', 60_000)));
    h = await serverHarness({ isAgentToken, size });
    expect(await answered(await asAgent(Routes.agentAllowance, { conversation: 'c1', units: { shot: 1 } }))).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: 'the space of channel lab was busy past 60000 ms', reason: 'space_busy' },
    });
    expect(size.mock.calls).toEqual([[TOKEN, { conversation: 'c1', units: { shot: 1 } }]]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe("POST /agent/v1/channel/resume: a team's entry member says whether a relaunch resumes it (film-crew R29a)", () => {
  it.each([true, false])('200 {ok: true}: the conversation and resume %s handed to the supervisor', async (resume) => {
    const isAgentToken = tokenCheck();
    const resumeCall = vi.fn<AgentSupervisor['resume']>(() => Promise.resolve());
    h = await serverHarness({ isAgentToken, resume: resumeCall });
    expect(await answered(await asAgent(Routes.agentResume, { conversation: 'c1', resume }))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { ok: true },
    });
    expect(resumeCall.mock.calls).toEqual([[TOKEN, { conversation: 'c1', resume }]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no resume', { conversation: 'c1' }, 'resume must be true or false'],
    ['a resume that is a string', { conversation: 'c1', resume: 'true' }, 'resume must be true or false'],
    ['a resume that is 1', { conversation: 'c1', resume: 1 }, 'resume must be true or false'],
    ['no conversation', { resume: true }, 'conversation must be a non-empty string'],
    ['a field it does not take', { conversation: 'c1', resume: true, user: 'alice' }, 'unknown field(s): user'],
  ])('%s: 400 naming the rule, and nothing written', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const resumeCall = vi.fn<AgentSupervisor['resume']>();
    h = await serverHarness({ isAgentToken, resume: resumeCall });
    expect(await answered(await asAgent(Routes.agentResume, body))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(resumeCall.mock.calls).toEqual([]);
  });

  it("the supervisor's refusal — another member's token, a conversation the caller holds no delivery in — is 400 naming the rule", async () => {
    const isAgentToken = tokenCheck();
    const rule =
      "editor-1 keeps no resume record for channel lab: only the member a team's team.json names in resume does";
    const resumeCall = vi.fn<AgentSupervisor['resume']>(() => Promise.reject(new AgentRequestInvalid(rule)));
    h = await serverHarness({ isAgentToken, resume: resumeCall });
    expect(await answered(await asAgent(Routes.agentResume, { conversation: 'c1', resume: true }))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: rule },
    });
    expect(resumeCall.mock.calls).toEqual([[TOKEN, { conversation: 'c1', resume: true }]]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe("GET /agent/v1/channel/space: the caller's channel space as its listing finds it (film-crew R32, R32b)", () => {
  it("200 with the space's bytes and entries and colima's disk, for the token", async () => {
    const isAgentToken = tokenCheck();
    const found = { bytes: 20_000, entries: 3, free: 31_457_476_608, volumeBytes: 210_778_099_712 };
    const space = vi.fn<AgentSupervisor['space']>(() => Promise.resolve(found));
    h = await serverHarness({ isAgentToken, space });
    expect(await answered(await asAgent(Routes.agentSpace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: found,
    });
    expect(space.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a channel with no file space: 400 saying so', async () => {
    const isAgentToken = tokenCheck();
    const space = vi.fn<AgentSupervisor['space']>(() =>
      Promise.reject(new AgentRequestInvalid('channel lab has no file space')),
    );
    h = await serverHarness({ isAgentToken, space });
    expect(await answered(await asAgent(Routes.agentSpace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: 'channel lab has no file space' },
    });
    expect(space.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it("a space whose lock stayed held past the daemon's wait: 503 space_busy, not logged as a failure", async () => {
    const isAgentToken = tokenCheck();
    const space = vi.fn<AgentSupervisor['space']>(() => Promise.reject(new SpaceBusy('lab', 60_000)));
    h = await serverHarness({ isAgentToken, space });
    expect(await answered(await asAgent(Routes.agentSpace))).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: 'the space of channel lab was busy past 60000 ms', reason: 'space_busy' },
    });
    expect([space.mock.calls, h.logger.entries]).toEqual([[[TOKEN]], []]);
  });

  it('any other failure of the reading is still a defect: 500, logged', async () => {
    const isAgentToken = tokenCheck();
    const space = vi.fn<AgentSupervisor['space']>(() =>
      Promise.reject(new Error('measuring the space of channel lab failed: exit 1')),
    );
    h = await serverHarness({ isAgentToken, space });
    expect((await asAgent(Routes.agentSpace)).status).toBe(500);
    expect(h.logger.entries.map((e) => [e.level, e.event])).toEqual([['error', 'http.handler_failed']]);
  });
});

// ------------------------------------------------------------------ POST /agent/v1/modules/call (extension-modules R8)

describe("POST /agent/v1/modules/call: a granted module tool's call, one JSON answer (extension-modules R8)", () => {
  const CALL = { tool: 'bank__balance', arguments: { account: 'main' } };

  it.each([
    ['200, the outcome of a granted call', 200, { ok: true, result: { balance: 12 } }],
    [
      '200, a failure of a granted call',
      200,
      { ok: false, reason: 'approval_required', detail: 'approval 0123456789abcdef' },
    ],
    [
      '403 module_forbidden',
      403,
      { error: 'bank__balance is not a tool recipe greeter grants', reason: 'module_forbidden' },
    ],
  ] as const)("%s: the supervisor's status and body, as they are", async (_label, status, body) => {
    const isAgentToken = tokenCheck();
    const moduleCall = vi.fn<AgentSupervisor['moduleCall']>(() => Promise.resolve({ status, body } as never));
    h = await serverHarness({ isAgentToken, moduleCall });
    expect(await answered(await asAgent(Routes.agentModuleCall, CALL, inTrace))).toEqual({
      status,
      headers: JSON_HEADERS,
      body,
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    // The body as it parsed, and the call's parent from its traceparent.
    expect(moduleCall.mock.calls).toEqual([[TOKEN, CALL, PARENT]]);
    expect(h.logger.entries).toEqual([]);
  });

  /** CALL with a `pad` that makes its JSON `bytes` long, every character one byte. */
  const padded = (bytes: number) => ({
    ...CALL,
    pad: 'x'.repeat(bytes - JSON.stringify({ ...CALL, pad: '' }).length),
  });

  it('a body of 1 MiB, 1,048,576 bytes, the bound: read whole, and the call made with it', async () => {
    const isAgentToken = tokenCheck();
    const moduleCall = vi.fn<AgentSupervisor['moduleCall']>(() =>
      Promise.resolve({ status: 200, body: { ok: true, result: { balance: 12 } } }),
    );
    h = await serverHarness({ isAgentToken, moduleCall });
    const body = JSON.stringify(padded(1024 * 1024));
    expect(Buffer.byteLength(body)).toBe(1_048_576);
    expect(await answered(await asAgent(Routes.agentModuleCall, body, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { ok: true, result: { balance: 12 } },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(moduleCall.mock.calls).toEqual([[TOKEN, padded(1024 * 1024), PARENT]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['a body that does not parse', '{"tool":', 'body is not valid JSON'],
    [
      'a body of 1,048,577 bytes, one past 1 MiB',
      JSON.stringify(padded(1024 * 1024 + 1)),
      'body exceeds 1048576 bytes',
    ],
    ['a body over 1 MiB', JSON.stringify({ ...CALL, pad: 'x'.repeat(1024 * 1024) }), 'body exceeds 1048576 bytes'],
  ])('%s: 400 {error, reason: bad_request}, no call', async (_label, body, error) => {
    const isAgentToken = tokenCheck();
    const moduleCall = vi.fn<AgentSupervisor['moduleCall']>();
    h = await serverHarness({ isAgentToken, moduleCall });
    expect(await answered(await asAgent(Routes.agentModuleCall, body, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error, reason: 'bad_request' },
    });
    expect(moduleCall.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('no traceparent: 400 naming it, as the chat route answers (R8: "refused 400 as there"), no call', async () => {
    const isAgentToken = tokenCheck();
    const moduleCall = vi.fn<AgentSupervisor['moduleCall']>();
    h = await serverHarness({ isAgentToken, moduleCall });
    expect(await answered(await asAgent(Routes.agentModuleCall, CALL))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: TRACEPARENT_RULE },
    });
    expect(moduleCall.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a body whose read fails (its agent hung up mid-body) is no bad_request but a failure: logged http.handler_failed, no call', async () => {
    const isAgentToken = tokenCheck();
    const moduleCall = vi.fn<AgentSupervisor['moduleCall']>();
    const begun = Promise.withResolvers<undefined>();
    h = await serverHarness(
      { isAgentToken, moduleCall },
      {
        activity: () => {
          begun.resolve(undefined);
          return () => undefined;
        },
      },
    );
    const { port } = new URL(h.base);
    const request = httpRequest({
      host: '127.0.0.1',
      port: Number(port),
      method: 'POST',
      path: Routes.agentModuleCall,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        traceparent: TRACEPARENT,
        'content-length': '64',
      },
      agent: false,
    });
    const errors: unknown[] = [];
    request.on('error', (error) => errors.push(error));
    request.write('{"tool":"bank__');
    // The route is reading the body once its request has begun: the read is awaited inside the same tick.
    await begun.promise;
    request.destroy();
    const failed = await h.logged('http.handler_failed');
    expect(failed).toEqual({
      level: 'error',
      event: 'http.handler_failed',
      fields: {
        method: 'POST',
        url: Routes.agentModuleCall,
        error: Object.assign(new Error('aborted'), { code: 'ECONNRESET' }),
      },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([failed]);
    expect(errors).toEqual([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]);
    expect(moduleCall.mock.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /agent/v1/model/embed

describe('POST /agent/v1/model/embed: an embedding, in a delivered trace (otel-traces R2a)', () => {
  it("200: the supervisor's answer whole, for the body and the call's parent", async () => {
    const isAgentToken = tokenCheck();
    const embed = vi.fn<AgentSupervisor['embed']>(() => Promise.resolve({ ok: true, vectors: [[0.5, 0.25]] }));
    h = await serverHarness({ isAgentToken, embed });
    const body = { texts: ['a note'], purpose: 'query' };
    expect(await answered(await asAgent(Routes.agentEmbed, body, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { ok: true, vectors: [[0.5, 0.25]] },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(embed.mock.calls).toEqual([[TOKEN, body, PARENT]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no traceparent, with a body that is no embedding request', { texts: 'a note' }, {}, TRACEPARENT_RULE],
    ['a body that does not parse', '{"texts":', inTrace, 'body is not valid JSON'],
  ])('%s: 400 naming it, the model never asked', async (_label, body, headers, error) => {
    const isAgentToken = tokenCheck();
    const embed = vi.fn<AgentSupervisor['embed']>();
    h = await serverHarness({ isAgentToken, embed });
    expect(await answered(await asAgent(Routes.agentEmbed, body, headers))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(embed.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /agent/v1/traces (otel-traces R3, R9)

describe("POST /agent/v1/traces: the agent's spans, OTLP/HTTP JSON (otel-traces R3, R4, R9)", () => {
  /** One `chat` span in `trace`, child of the caller's span, half a second long at 2026-10-22T12:00:00Z. */
  const span = (trace: string, id: string) => ({
    traceId: trace,
    spanId: id,
    parentSpanId: SPAN,
    name: 'chat',
    startTimeUnixNano: '1792670400000000000',
    endTimeUnixNano: '1792670400500000000',
    status: { code: 1 },
  });
  const otlp = (...spans: unknown[]) => ({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  /** The record R4 makes of span(TRACE, id), its handle and channel the token's. */
  const record = (id: string) => ({
    traceId: TRACE,
    spanId: id,
    parentSpanId: SPAN,
    name: 'chat',
    kind: 'model_call',
    channel: 'lab',
    handle: 'hewo-1',
    start: '2026-10-22T12:00:00.000Z',
    end: '2026-10-22T12:00:00.500Z',
    status: 'ok',
    reason: null,
  });
  /** The token's scope: hewo-1 on lab, delivered conversation c1 alone. */
  const scope = () =>
    vi.fn<AgentSupervisor['traceScope']>(() => ({ handle: 'hewo-1', channel: 'lab', traces: new Set([TRACE]) }));

  it.each(['application/json', 'application/json; charset=utf-8'])(
    "content-type %s: 200 {}, every span recorded as the token's agent, charged to it",
    async (type) => {
      const isAgentToken = tokenCheck();
      const traceScope = scope();
      const write = vi.fn<TraceFileWriter['write']>(() => ({ ok: true }));
      h = await serverHarness({ isAgentToken, traceScope }, { traces: { write } as unknown as TraceFileWriter });
      const body = otlp(span(TRACE, '2'.repeat(16)), span(TRACE, '3'.repeat(16)));
      expect(await answered(await asAgent(Routes.agentTraces, body, { 'content-type': type }))).toEqual({
        status: 200,
        headers: JSON_HEADERS,
        body: {},
      });
      expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
      expect(traceScope.mock.calls).toEqual([[TOKEN]]);
      expect(write.mock.calls).toEqual([[[record('2'.repeat(16)), record('3'.repeat(16))], { agent: 'lab/hewo-1' }]]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it('a span in a trace not delivered to the agent: dropped and counted, 200 partialSuccess, one warn', async () => {
    const isAgentToken = tokenCheck();
    const traceScope = scope();
    const write = vi.fn<TraceFileWriter['write']>(() => ({ ok: true }));
    h = await serverHarness({ isAgentToken, traceScope }, { traces: { write } as unknown as TraceFileWriter });
    const body = otlp(span(TRACE, '2'.repeat(16)), span(traceIdFor('c2'), '3'.repeat(16)));
    expect(await answered(await asAgent(Routes.agentTraces, body))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { partialSuccess: { rejectedSpans: 1 } },
    });
    expect(write.mock.calls).toEqual([[[record('2'.repeat(16))], { agent: 'lab/hewo-1' }]]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(traceScope.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([
      { level: 'warn', event: 'traces.foreign_trace', fields: { handle: 'hewo-1', count: 1 } },
    ]);
  });

  it('an append that fails: 503, the writer having logged it', async () => {
    const isAgentToken = tokenCheck();
    const traceScope = scope();
    const write = vi.fn<TraceFileWriter['write']>(() => ({ ok: false, reason: 'write_failed' }));
    h = await serverHarness({ isAgentToken, traceScope }, { traces: { write } as unknown as TraceFileWriter });
    expect(await answered(await asAgent(Routes.agentTraces, otlp(span(TRACE, '2'.repeat(16)))))).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: 'the spans could not be written; see the daemon log' },
    });
    expect(write.mock.calls).toEqual([[[record('2'.repeat(16))], { agent: 'lab/hewo-1' }]]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(traceScope.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  const TYPE_RULE = 'spans must be sent as OTLP/HTTP JSON (content-type: application/json)';
  it.each([
    ['protobuf', { 'content-type': 'application/x-protobuf' }, TYPE_RULE],
    ['a type that only begins application/json', { 'content-type': 'application/jsonl' }, TYPE_RULE],
    ['no content type', undefined, TYPE_RULE],
    ['a body that is no OTLP export', { 'content-type': 'application/json' }, 'resourceSpans must be an array'],
  ])('%s: 400 naming why, nothing recorded and no scope looked up', async (_label, headers, error) => {
    const isAgentToken = tokenCheck();
    const traceScope = scope();
    const write = vi.fn<TraceFileWriter['write']>();
    h = await serverHarness({ isAgentToken, traceScope }, { traces: { write } as unknown as TraceFileWriter });
    const bytes = new TextEncoder().encode(
      JSON.stringify(error === TYPE_RULE ? otlp(span(TRACE, '2'.repeat(16))) : { spans: [] }),
    );
    // Bytes, not a string, so fetch sets no content type of its own.
    const response = await h.request(Routes.agentTraces, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      body: bytes,
    });
    expect(await answered(response)).toEqual({ status: 400, headers: JSON_HEADERS, body: { error } });
    expect(traceScope.mock.calls).toEqual([]);
    expect(write.mock.calls).toEqual([]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ the OpenAI-compatible routes

describe('POST /agent/v1/chat/completions and GET /agent/v1/models: OpenAI-compatible (openai-compatible-endpoint)', () => {
  const MODEL = 'qwen3-8b-q4_k_m';
  const BOUNDS = { model: MODEL, maxTokens: 4096, thinking: false };
  const CALL_SPAN = '00f067aa0ba902b7';
  const COMPLETION_ID = `chatcmpl-${CALL_SPAN}`;
  /** The wall clock the route reads for `created`: 2026-11-03T12:00:00Z. */
  const NOW = Date.UTC(2026, 10, 3, 12);
  const CREATED = NOW / 1000;
  const STATS = { ttfcMs: 120, chunks: 3, promptTokens: 42, completionTokens: 7, cachedTokens: 40 };
  const USAGE = {
    prompt_tokens: 42,
    completion_tokens: 7,
    total_tokens: 49,
    prompt_tokens_details: { cached_tokens: 40 },
  };
  const HELLO = { model: MODEL, messages: [{ role: 'user', content: 'hi' }] };
  /** HELLO as /model/chat's body: what chatCall is handed. */
  const TRANSLATED = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 };
  const SSE_HEADERS = {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'keep-alive': 'timeout=5',
    'transfer-encoding': 'chunked',
  };
  const error = (type: string, code: string, message: string) => ({ error: { message, type, param: null, code } });
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${CALL_SPAN}`,
      object: 'chat.completion.chunk',
      created: CREATED,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    })}\n\n`;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A stand-in chatBounds: the agent is online, its model MODEL, its bound 4096. */
  const bounds = () => vi.fn<AgentSupervisor['chatBounds']>(() => BOUNDS);
  /**
   * A stand-in chatCall, as the supervisor's: `begin` once its checks have passed (R20), then `deltas` given to the
   * route's sink, then `done` answered.
   */
  const calling = (
    response: Awaited<ReturnType<AgentSupervisor['chatCall']>>['response'],
    deltas: readonly CallOutput[] = [],
    finishReason: string | null = 'stop',
  ) =>
    vi.fn<AgentSupervisor['chatCall']>((_token, _body, _parent, _closed, onOutput) => {
      onOutput?.({ part: 'begin' }, CALL_SPAN);
      for (const delta of deltas) onOutput?.(delta, CALL_SPAN);
      return Promise.resolve({ response, call: CALL_SPAN, stats: STATS, finishReason });
    });
  /** A streamed answer whole: its status, its headers (but date), its text. */
  async function streamed(response: Response): Promise<{ status: number; headers: unknown; text: string }> {
    const headers = Object.fromEntries(response.headers.entries());
    delete headers['date'];
    return { status: response.status, headers, text: await response.text() };
  }

  it('200 chat.completion: the request translated and handed to chatCall with its parent; the answer mapped back', async () => {
    const isAgentToken = tokenCheck();
    const chatBounds = bounds();
    const chatCall = calling({ ok: true, text: 'Hello', toolCalls: [] });
    h = await serverHarness({ isAgentToken, chatBounds, chatCall });
    expect(await answered(await asAgent(Routes.agentChatCompletions, HELLO, inTrace))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: {
        id: `chatcmpl-${CALL_SPAN}`,
        object: 'chat.completion',
        created: CREATED,
        model: MODEL,
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop', logprobs: null },
        ],
        usage: USAGE,
      },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(chatBounds.mock.calls).toEqual([[TOKEN]]);
    // Not streamed: no sink; the request-closed signal, still open once answered.
    expect(chatCall.mock.calls).toEqual([[TOKEN, TRANSLATED, PARENT, expect.any(AbortSignal), undefined, 0]]);
    expect(chatCall.mock.calls[0]?.[3].aborted).toBe(false);
    expect(h.logger.entries).toEqual([]);
  });

  it("an earlier assistant turn's reasoning_content, dropped while thinking is off, reaches chatCall as its count (R7)", async () => {
    const chatCall = calling({ ok: true, text: 'Hello', toolCalls: [] });
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall });
    const sent = {
      model: MODEL,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hm', reasoning_content: 'a thought' },
        { role: 'user', content: 'go on' },
      ],
    };
    expect((await answered(await asAgent(Routes.agentChatCompletions, sent, inTrace))).status).toBe(200);
    expect(chatCall.mock.calls).toEqual([
      [
        TOKEN,
        {
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hm' },
            { role: 'user', content: 'go on' },
          ],
          maxTokens: 4096,
        },
        PARENT,
        expect.any(AbortSignal),
        undefined,
        1,
      ],
    ]);
  });

  it('200 chat.completion with tool calls from a provider: content null, finish_reason tool_calls (R12)', async () => {
    const isAgentToken = tokenCheck();
    const call = { id: 'c1', name: 'get_weather', arguments: { city: 'Paris' } };
    const chatCall = calling({ ok: true, text: '', toolCalls: [call] }, [], null);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    const body = {
      ...HELLO,
      tool_choice: 'required',
      tools: [{ type: 'function', function: { name: 'get_weather' } }],
    };
    expect((await answered(await asAgent(Routes.agentChatCompletions, body, inTrace))).body).toEqual({
      id: `chatcmpl-${CALL_SPAN}`,
      object: 'chat.completion',
      created: CREATED,
      model: MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
            ],
          },
          finish_reason: 'tool_calls',
          logprobs: null,
        },
      ],
      usage: USAGE,
    });
    expect(chatCall.mock.calls.map((c) => c[1])).toEqual([
      {
        ...TRANSLATED,
        requireToolCall: true,
        tools: [
          {
            type: 'function',
            function: { name: 'get_weather', description: '', parameters: { type: 'object', properties: {} } },
          },
        ],
      },
    ]);
  });

  it('stream: the reply text as it is parsed, then the finish, the usage asked for, [DONE] (R13)', async () => {
    const isAgentToken = tokenCheck();
    const chatCall = calling({ ok: true, text: 'Hello', toolCalls: [] }, [
      { part: 'thinking', text: 'hm' },
      { part: 'text', text: 'Hel' },
      { part: 'text', text: 'lo' },
    ]);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    const body = { ...HELLO, stream: true, stream_options: { include_usage: true } };
    expect(await streamed(await asAgent(Routes.agentChatCompletions, body, inTrace))).toEqual({
      status: 200,
      headers: SSE_HEADERS,
      text: [
        // The thinking is a keep-alive, none of its text sent (R20).
        ': keep-alive\n\n',
        chunk({ role: 'assistant', content: 'Hel' }),
        chunk({ content: 'lo' }),
        chunk({}, 'stop'),
        `data: ${JSON.stringify({ id: COMPLETION_ID, object: 'chat.completion.chunk', created: CREATED, model: MODEL, choices: [], usage: USAGE })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''),
    });
    expect(chatCall.mock.calls).toEqual([
      [TOKEN, TRANSLATED, PARENT, expect.any(AbortSignal), expect.any(Function), 0],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  it('stream without stream_options.include_usage: the text, the finish and [DONE], no usage chunk (R13)', async () => {
    const isAgentToken = tokenCheck();
    const chatCall = calling({ ok: true, text: 'Hello', toolCalls: [] }, [
      { part: 'text', text: 'Hel' },
      { part: 'text', text: 'lo' },
    ]);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    expect(await streamed(await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace))).toEqual({
      status: 200,
      headers: SSE_HEADERS,
      text: [
        chunk({ role: 'assistant', content: 'Hel' }),
        chunk({ content: 'lo' }),
        chunk({}, 'stop'),
        'data: [DONE]\n\n',
      ].join(''),
    });
    expect(chatCall.mock.calls).toEqual([
      [TOKEN, TRANSLATED, PARENT, expect.any(AbortSignal), expect.any(Function), 0],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  it('keep-alive (R14, R20): a model failure before any text of a non-streamed call: its status, the error, x-should-retry: false', async () => {
    const isAgentToken = tokenCheck();
    const detail = 'no chunk within the idle bound';
    const chatCall = calling({ ok: false, reason: 'timeout', detail }, [{ part: 'thinking', text: 'hm' }]);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    for (const stream of [false, undefined])
      expect(await answered(await asAgent(Routes.agentChatCompletions, { ...HELLO, stream }, inTrace))).toEqual({
        status: 504,
        headers: { ...JSON_HEADERS, 'x-should-retry': 'false' },
        body: error('server_error', 'timeout', detail),
      });
    expect(h.logger.entries).toEqual([]);
  });

  it('keep-alive (R14, R20): a model failure before any text of a streamed call: 200, a keep-alive for its thinking, one error event, no [DONE]', async () => {
    const isAgentToken = tokenCheck();
    const detail = 'no chunk within the idle bound';
    const chatCall = calling({ ok: false, reason: 'timeout', detail }, [{ part: 'thinking', text: 'hm' }]);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    // The head went at begin, so the status is 200 and no x-should-retry is sent: the failure is an event.
    expect(await streamed(await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace))).toEqual({
      status: 200,
      headers: SSE_HEADERS,
      text: `: keep-alive\n\ndata: ${JSON.stringify(error('server_error', 'timeout', detail))}\n\n`,
    });
    expect(h.logger.entries).toEqual([]);
  });

  it('a model failure after text: one error event, never [DONE] (R14)', async () => {
    const isAgentToken = tokenCheck();
    const detail = 'the answer was cut at max_tokens';
    const chatCall = calling({ ok: false, reason: 'truncated', detail }, [{ part: 'text', text: 'Hel' }]);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    expect(await streamed(await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace))).toEqual({
      status: 200,
      headers: SSE_HEADERS,
      text:
        chunk({ role: 'assistant', content: 'Hel' }) +
        `data: ${JSON.stringify(error('invalid_request_error', 'truncated', detail))}\n\n`,
    });
  });

  it.each([
    ['after text streamed', [{ part: 'text', text: 'Hel' }] as ModelDelta[]],
    ['with no text streamed', [] as ModelDelta[]],
  ])("a provider's stream that differs from its answer, %s: bad_response, logged (R19)", async (label, deltas) => {
    const isAgentToken = tokenCheck();
    const chatCall = calling({ ok: true, text: 'Hello', toolCalls: [] }, deltas, null);
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    const message = "the text streamed differs from the answer's text";
    if (label === 'after text streamed')
      expect(await streamed(response)).toEqual({
        status: 200,
        headers: SSE_HEADERS,
        text:
          chunk({ role: 'assistant', content: 'Hel' }) +
          `data: ${JSON.stringify(error('server_error', 'bad_response', message))}\n\n`,
      });
    else
      // The head went at begin (R20): the mismatch is an error event, as after text.
      expect(await streamed(response)).toEqual({
        status: 200,
        headers: SSE_HEADERS,
        text: `data: ${JSON.stringify(error('server_error', 'bad_response', message))}\n\n`,
      });
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'model.chat_stream_mismatch',
        fields: {
          model: MODEL,
          streamedLength: deltas.length === 0 ? 0 : 3,
          answerLength: 5,
          error: new Error(message),
        },
      },
    ]);
  });

  /**
   * A stand-in chatCall that begins (R20) and then holds the call: the test reports what the gateway would, through
   * `report`, and ends it with `answer`.
   */
  function holding() {
    type Response = Awaited<ReturnType<AgentSupervisor['chatCall']>>['response'];
    const answer = Promise.withResolvers<Response>();
    let output: ((o: CallOutput) => void) | undefined;
    let signal: AbortSignal | undefined;
    const chatCall = vi.fn<AgentSupervisor['chatCall']>(async (_token, _body, _parent, closed, onOutput) => {
      signal = closed;
      output = (o) => onOutput?.(o, CALL_SPAN);
      onOutput?.({ part: 'begin' }, CALL_SPAN);
      const response = await answer.promise;
      return { response, call: CALL_SPAN, stats: STATS, finishReason: response.ok ? 'stop' : null };
    });
    return {
      chatCall,
      report: (o: CallOutput) => {
        present(output, "the route's onOutput")(o);
      },
      answer: (response: Response) => {
        answer.resolve(response);
      },
      closed: () => present(signal, "the call's signal"),
    };
  }
  const KEEP_ALIVE = ': keep-alive\n\n';
  const DONE = 'data: [DONE]\n\n';
  const HI: Awaited<ReturnType<AgentSupervisor['chatCall']>>['response'] = { ok: true, text: 'Hi', toolCalls: [] };
  /** The wait's timer on a fake clock: faked after the server listens, so its own timers stay real. */
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOW });

  it('keep-alive (R20): the head before anything is reported; a comment for each progress signal and piece of thinking, none of its text; the role on the first chunk', async () => {
    const held = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: held.chatCall });
    // The response's head arrives while the call holds and nothing has been reported.
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    expect([response.status, response.headers.get('content-type'), response.headers.get('cache-control')]).toEqual([
      200,
      'text/event-stream',
      'no-store',
    ]);
    held.report({ part: 'progress' });
    held.report({ part: 'thinking', text: 'a secret thought' });
    held.report({ part: 'text', text: 'Hi' });
    held.answer(HI);
    const text = await response.text();
    expect(text).toBe(KEEP_ALIVE + KEEP_ALIVE + chunk({ role: 'assistant', content: 'Hi' }) + chunk({}, 'stop') + DONE);
    expect(text).not.toContain('thought');
    expect(h.logger.entries).toEqual([]);
  });

  it.each<[string, CallOutput, string]>([
    ['a progress signal', { part: 'progress' }, KEEP_ALIVE],
    ['a piece of thinking', { part: 'thinking', text: 'hm' }, KEEP_ALIVE],
    ['a text delta', { part: 'text', text: 'H' }, chunk({ role: 'assistant', content: 'H' })],
  ])(
    'keep-alive (R20, slot wait): a comment at 10,000 and 20,000 ms while the call waits; the first report, %s, stops the timer',
    async (_label, first, firstBytes) => {
      fakeTimers();
      const held = holding();
      h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: held.chatCall });
      const before = vi.getTimerCount();
      const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
      // The wait's one timer, armed at begin.
      expect(vi.getTimerCount()).toBe(before + 1);
      vi.advanceTimersByTime(25_000);
      held.report(first);
      // The model has begun: the timer is gone, and only its own signals write comments from now on.
      expect(vi.getTimerCount()).toBe(before);
      vi.advanceTimersByTime(30_000);
      held.report({ part: 'progress' });
      const rest = first.part === 'text' ? 'i' : 'Hi';
      held.report({ part: 'text', text: rest });
      held.answer(HI);
      const tail = first.part === 'text' ? chunk({ content: 'i' }) : chunk({ role: 'assistant', content: 'Hi' });
      expect(await response.text()).toBe(
        KEEP_ALIVE + KEEP_ALIVE + firstBytes + KEEP_ALIVE + tail + chunk({}, 'stop') + DONE,
      );
    },
  );

  it('keep-alive (R20): the timer stops when the call ends and when the agent hangs up, and is never armed for a non-streamed call', async () => {
    fakeTimers();
    const ended = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: ended.chatCall });
    const before = vi.getTimerCount();
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    ended.answer({ ok: true, text: '', toolCalls: [] });
    expect(await response.text()).toBe(chunk({ role: 'assistant' }, 'stop') + DONE);
    expect(vi.getTimerCount()).toBe(before);
    vi.advanceTimersByTime(30_000);
    await h.close();

    const hungUp = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: hungUp.chatCall });
    const base = vi.getTimerCount();
    const open = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    expect(vi.getTimerCount()).toBe(base + 1);
    await present(open.body, 'the stream').cancel();
    await until(() => {
      expect(hungUp.closed().aborted).toBe(true);
    });
    expect(vi.getTimerCount()).toBe(base);
    hungUp.answer({ ok: false, reason: 'timeout', detail: 'abandoned' });
    await hungUp.chatCall.mock.results[0]?.value;
    await h.close();

    const plain = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: plain.chatCall });
    const floor = vi.getTimerCount();
    const answer = asAgent(Routes.agentChatCompletions, HELLO, inTrace);
    await until(() => {
      expect(plain.chatCall).toHaveBeenCalledTimes(1);
    });
    vi.advanceTimersByTime(30_000);
    expect(vi.getTimerCount()).toBe(floor);
    plain.answer(HI);
    expect((await answered(await answer)).status).toBe(200);
    expect(h.logger.entries).toEqual([]);
  });

  it('keep-alive (R20, R14): the first-chunk bound passing while the call waits is one error event naming it, never [DONE]', async () => {
    fakeTimers();
    const held = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: held.chatCall });
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    vi.advanceTimersByTime(102_000);
    const detail = 'no chunk within the queue bound of 102000 ms after the request was sent';
    held.answer({ ok: false, reason: 'timeout', detail });
    expect(await streamed(response)).toEqual({
      status: 200,
      headers: SSE_HEADERS,
      text: KEEP_ALIVE.repeat(10) + `data: ${JSON.stringify(error('server_error', 'timeout', detail))}\n\n`,
    });
    expect(h.logger.entries).toEqual([]);
  });

  it('keep-alive (R18, R20): a streamed request with no traceparent answers 400 before any head, the call never made', async () => {
    const held = holding();
    h = await serverHarness({ isAgentToken: tokenCheck(), chatBounds: bounds(), chatCall: held.chatCall });
    const answer = await answered(await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }));
    expect([answer.status, (answer.headers as Record<string, string>)['content-type']]).toEqual([
      400,
      'application/json',
    ]);
    expect(held.chatCall).not.toHaveBeenCalled();
  });

  // That nothing is written after the hang-up cannot be seen from here (a write to a closed socket is silent in Node);
  // CompletionStream's own test proves it (openai-compat.test.ts, 'nothing is written once the agent cannot read').
  it('the agent hanging up mid-stream aborts the call, and nothing is logged (R13)', async () => {
    const isAgentToken = tokenCheck();
    const aborted = Promise.withResolvers<undefined>();
    const chatCall = vi.fn<AgentSupervisor['chatCall']>(async (_token, _body, _parent, closed, onOutput) => {
      onOutput?.({ part: 'text', text: 'Hel' }, CALL_SPAN);
      closed.addEventListener('abort', () => {
        aborted.resolve(undefined);
      });
      await aborted.promise;
      onOutput?.({ part: 'text', text: 'lo' }, CALL_SPAN);
      return {
        response: { ok: false, reason: 'timeout', detail: 'abandoned' },
        call: CALL_SPAN,
        stats: STATS,
        finishReason: null,
      };
    });
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    const reader: ReadableStreamDefaultReader<Uint8Array> = present(response.body, 'the stream').getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(chunk({ role: 'assistant', content: 'Hel' }));
    // The agent hangs up: the route's request closes, which aborts the call's signal.
    await reader.cancel();
    await aborted.promise;
    expect(chatCall.mock.calls[0]?.[3].aborted).toBe(true);
    // The route has had the call's answer, and done with it all it does: logged nothing.
    await chatCall.mock.results[0]?.value;
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    [
      'a key outside the subset',
      { ...HELLO, temperature: 0 },
      inTrace,
      400,
      'invalid_request_error',
      'unsupported_parameter',
      'unsupported parameter(s): temperature; this route takes model, messages, max_tokens, max_completion_tokens, tools, tool_choice, stream, stream_options, n',
    ],
    [
      'another model',
      { ...HELLO, model: 'gpt-4o' },
      inTrace,
      404,
      'invalid_request_error',
      'model_not_found',
      `model must be "${MODEL}", this agent's recipe's model (GET /agent/v1/models); got "gpt-4o"`,
    ],
    [
      'an image URL',
      {
        ...HELLO,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }],
      },
      inTrace,
      400,
      'invalid_request_error',
      'unsupported_image_url',
      "messages[0]: content[0]: image_url.url must be a /channel/… path in this channel's file space; a data: URI or a URL is not taken, and the daemon fetches nothing",
    ],
    ['no traceparent', HELLO, {}, 400, 'invalid_request_error', 'invalid_request', TRACEPARENT_RULE],
    // R18: the traceparent's form is read before the body's shape.
    [
      'no traceparent, and a body outside the subset',
      { temperature: 0 },
      {},
      400,
      'invalid_request_error',
      'invalid_request',
      TRACEPARENT_RULE,
    ],
    [
      'a body that does not parse',
      '{"model":',
      inTrace,
      400,
      'invalid_request_error',
      'invalid_request',
      'body is not valid JSON',
    ],
  ])(
    "%s: OpenAI's error, the model never asked (R4, R5, R8, R14, R18)",
    async (_label, body, headers, status, type, code, message) => {
      const isAgentToken = tokenCheck();
      const chatCall = vi.fn<AgentSupervisor['chatCall']>();
      h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
      expect(await answered(await asAgent(Routes.agentChatCompletions, body, headers))).toEqual({
        status,
        headers: JSON_HEADERS,
        body: error(type, code, message),
      });
      expect(chatCall.mock.calls).toEqual([]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it("chatCall's own refusal (the allowlist, a bound, an undelivered trace) is OpenAI's 400 (R2, R14)", async () => {
    const isAgentToken = tokenCheck();
    const message = "tools not on recipe greeter's allowlist: rm";
    const chatCall = vi.fn<AgentSupervisor['chatCall']>(() => Promise.reject(new AgentRequestInvalid(message)));
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    expect(await answered(await asAgent(Routes.agentChatCompletions, HELLO, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: error('invalid_request_error', 'invalid_request', message),
    });
    expect(h.logger.entries).toEqual([]);
  });

  it('an agent not yet online is refused before the subset is read (R18)', async () => {
    const isAgentToken = tokenCheck();
    const message = 'announce yourself with a status message first';
    const chatBounds = vi.fn<AgentSupervisor['chatBounds']>(() => {
      throw new AgentRequestInvalid(message);
    });
    const chatCall = vi.fn<AgentSupervisor['chatCall']>();
    h = await serverHarness({ isAgentToken, chatBounds, chatCall });
    expect(await answered(await asAgent(Routes.agentChatCompletions, { temperature: 0 }, inTrace))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: error('invalid_request_error', 'invalid_request', message),
    });
    expect(chatCall.mock.calls).toEqual([]);
  });

  it("a defect is 500 internal_error in OpenAI's shape, logged http.handler_failed (R14)", async () => {
    const isAgentToken = tokenCheck();
    const defect = new Error('a harness defect');
    const chatCall = vi.fn<AgentSupervisor['chatCall']>(() => Promise.reject(defect));
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    expect(await answered(await asAgent(Routes.agentChatCompletions, HELLO, inTrace))).toEqual({
      status: 500,
      headers: JSON_HEADERS,
      body: error('server_error', 'internal_error', 'internal error; see the daemon log'),
    });
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: { method: 'POST', url: Routes.agentChatCompletions, error: defect },
      },
    ]);
  });

  it('a defect after the head cuts the stream, logged http.handler_failed (R14)', async () => {
    const isAgentToken = tokenCheck();
    const defect = new Error('a harness defect');
    const chatCall = vi.fn<AgentSupervisor['chatCall']>(async (_token, _body, _parent, _closed, onOutput) => {
      onOutput?.({ part: 'text', text: 'Hel' }, CALL_SPAN);
      // The head and the first chunk reach the agent before the defect.
      await new Promise((resolve) => setImmediate(resolve));
      throw defect;
    });
    h = await serverHarness({ isAgentToken, chatBounds: bounds(), chatCall });
    const response = await asAgent(Routes.agentChatCompletions, { ...HELLO, stream: true }, inTrace);
    expect(response.status).toBe(200);
    // The stream ends with no [DONE] and no clean end: the connection is cut.
    await expect(response.text()).rejects.toThrow(new TypeError('terminated'));
    expect(await h.logged('http.handler_failed')).toEqual({
      level: 'error',
      event: 'http.handler_failed',
      fields: { method: 'POST', url: Routes.agentChatCompletions, error: defect },
    });
  });

  it("GET /agent/v1/models for an agent not yet online: 400 in OpenAI's shape (R15, R18)", async () => {
    const isAgentToken = tokenCheck();
    const message = 'announce yourself with a status message first';
    const chatBounds = vi.fn<AgentSupervisor['chatBounds']>(() => {
      throw new AgentRequestInvalid(message);
    });
    h = await serverHarness({ isAgentToken, chatBounds });
    expect(await answered(await asAgent(Routes.agentModels))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: error('invalid_request_error', 'invalid_request', message),
    });
    expect(h.logger.entries).toEqual([]);
  });

  it("GET /agent/v1/models: the agent's model alone, no traceparent needed (R15)", async () => {
    const isAgentToken = tokenCheck();
    const chatBounds = bounds();
    h = await serverHarness({ isAgentToken, chatBounds });
    expect(await answered(await asAgent(Routes.agentModels))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'asha' }] },
    });
    expect(chatBounds.mock.calls).toEqual([[TOKEN]]);
  });

  it.each([
    ['GET', Routes.agentModels],
    ['POST', Routes.agentChatCompletions],
  ])(
    "%s %s with an unknown token: 401 in OpenAI's shape, its code the refusal's reason (R14)",
    async (method, path) => {
      const isAgentToken = tokenCheck();
      h = await serverHarness({ isAgentToken });
      const response = await present(h, 'h').request(path, {
        method,
        headers: { authorization: `Bearer ${'b'.repeat(64)}`, ...inTrace },
        ...(method === 'POST' ? { body: JSON.stringify(HELLO) } : {}),
      });
      expect(await answered(response)).toEqual({
        status: 401,
        headers: { ...JSON_HEADERS, 'www-authenticate': 'Bearer' },
        body: error('authentication_error', 'token_invalid', 'missing or unknown agent token'),
      });
    },
  );

  it.each([
    ['GET', Routes.agentModels],
    ['POST', Routes.agentChatCompletions],
  ])(
    "%s %s with no token: 401 in OpenAI's shape, code token_missing, the token never looked up (R14, A3)",
    async (method, path) => {
      const isAgentToken = tokenCheck();
      h = await serverHarness({ isAgentToken });
      // fetch itself, not h.request, which adds the daemon's credential as a bearer: no authorization header at all.
      const response = await fetch(`${present(h, 'h').base}${path}`, {
        method,
        headers: inTrace,
        ...(method === 'POST' ? { body: JSON.stringify(HELLO) } : {}),
      });
      expect(await answered(response)).toEqual({
        status: 401,
        headers: { ...JSON_HEADERS, 'www-authenticate': 'Bearer' },
        body: error('authentication_error', 'token_missing', 'missing or unknown agent token'),
      });
      expect(isAgentToken.mock.calls).toEqual([]);
    },
  );
});

// docs/plans/archive/film-crew.md R4a; the short unit-test review's R1-SEM-004: the `run` the daemon itself writes.
describe("GET /agent/v1/channel — the agent's stream", () => {
  it("opens with a welcome carrying the daemon's run id beside the agent's handle, channel, tools, prompt, guidance and modules", async () => {
    const isAgentToken = tokenCheck();
    const agent = {
      handle: 'probe-1',
      channel: 'lab',
      tools: ['read_file'],
      recipe: { prompt: 'You test.' },
      guidance: [],
      modules: [],
    };
    const connect = vi.fn<AgentSupervisor['connect']>(() => agent as unknown as ReturnType<AgentSupervisor['connect']>);
    const disconnect = vi.fn<AgentSupervisor['disconnect']>(() => undefined);
    // Its channel space's bounds as it joins (film-crew R32): here a space an allowance has raised.
    const raised = { bytes: 3_520_000_000, entries: 3_828, fileBytes: 40_000_000, returnMs: 20_334 };
    const boundsFor = vi.fn<AgentSupervisor['boundsFor']>(() => raised);
    // The harness's daemon has the run id 0123abcd (tests/helpers/server-harness.ts).
    h = await serverHarness({ isAgentToken, connect, disconnect, boundsFor });
    const controller = new AbortController();
    const response = await fetch(`${h.base}${Routes.agentChannel}?name=probe`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    });
    const reader = present<ReadableStream<Uint8Array>>(response.body, 'the stream').getReader();
    const { value } = await reader.read();
    const first: unknown = JSON.parse(present(new TextDecoder().decode(value).split('\n')[0], 'the first line'));
    // The supervisor's way to tell this agent a raise (R32): the fourth thing the server hands it. Called, the
    // stream's next line is the bounds event exactly as an agent reads it — the figures beside `type`, not under a key.
    const call = present(connect.mock.calls[0], 'the connect call');
    expect(call.map((argument) => typeof argument)).toEqual(['string', 'string', 'function', 'function']);
    const later = { bytes: 35_970_000_000, entries: 28_408, fileBytes: 80_000_000, returnMs: 20_667 };
    present(call[3], 'the bounds callback')(later);
    const next = await reader.read();
    const second: unknown = JSON.parse(new TextDecoder().decode(next.value).trimEnd());
    controller.abort();
    expect(second).toEqual({ type: 'bounds', ...later });
    expect([response.status, first]).toEqual([
      200,
      {
        type: 'welcome',
        handle: 'probe-1',
        channel: 'lab',
        run: '0123abcd',
        tools: ['read_file'],
        prompt: 'You test.',
        guidance: [],
        modules: [],
        bounds: raised,
      },
    ]);
    expect(connect.mock.calls.map((call) => call.slice(0, 2))).toEqual([[TOKEN, 'probe']]);
    expect(boundsFor.mock.calls).toEqual([[TOKEN]]);
    // The stream's end takes the agent off its channel.
    await until(() => {
      expect(disconnect.mock.calls).toEqual([[TOKEN]]);
    });
  });
});

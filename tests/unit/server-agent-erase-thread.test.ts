// The agent API's erase route on the real server (tests/helpers/server-harness.ts): `POST /agent/v1/channel/erase-thread`
// (docs/plans/chat.md, step 11; R14, R53, R55). The supervisor is a stand-in holding only `eraseThread`, a vi.fn whose whole
// call list the test compares, as server-agent-save.test.ts does. 200 `{ok: true, lines, bytes}` once it is erased; 403 for
// an agent that holds no call or delivery of that user, answered as the guard answers a refusal, with nothing read; 500
// `erase_failed` for a file that could not be erased; 400 for a body that is not exactly `{user, thread}` with a thread that
// is a label. No answer and no log line names the user or the thread.

import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestForbidden, ThreadEraseIncomplete, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { ThreadEraseFailed } from '../../src/daemon/transcripts/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

// Nothing this route does draws a random id (as in server-agent-save.test.ts).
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
const THREAD = 'week-42';

const tokenCheck = () => vi.fn<AgentSupervisor['isAgentToken']>((token) => token === TOKEN);

/** A request as the agent sends it: its token and a JSON body (a string is sent as it is). */
const asAgent = (body: unknown, token = TOKEN) =>
  present(h, 'h').request(Routes.agentEraseThread, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const answered = async (response: Response): Promise<{ status: number; body: unknown }> => ({
  status: response.status,
  body: await response.json(),
});

describe('POST /agent/v1/channel/erase-thread: one thread of one user (chat step 11; R14, R53, R55)', () => {
  it('is 200 with the counts once the supervisor has erased, asked for the token, the user and the thread', async () => {
    const isAgentToken = tokenCheck();
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => Promise.resolve({ lines: 7, bytes: 900 }));
    h = await serverHarness({ isAgentToken, eraseThread });
    expect(await answered(await asAgent({ user: 'ivy', thread: THREAD }))).toEqual({
      status: 200,
      body: { ok: true, lines: 7, bytes: 900 },
    });
    expect(eraseThread.mock.calls).toEqual([[TOKEN, 'ivy', THREAD]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('an agent that holds no call or delivery of the user is 403 as the guard refuses, saying why and naming neither user nor thread', async () => {
    const isAgentToken = tokenCheck();
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => {
      throw new AgentRequestForbidden('this agent holds no call or delivery of that user');
    });
    h = await serverHarness({ isAgentToken, eraseThread });
    const refused = await answered(await asAgent({ user: 'ivy', thread: THREAD }));
    expect(refused).toEqual({
      status: 403,
      body: { error: 'forbidden: this agent holds no call or delivery of that user' },
    });
    expect(JSON.stringify([refused, h.logger.entries])).not.toMatch(/ivy|week-42/);
  });

  it('a file that could not be erased is 500 erase_failed with the counts of the others, and no user or thread', async () => {
    const isAgentToken = tokenCheck();
    const failure = new ThreadEraseFailed([{ file: 'f.jsonl', error: new Error('disk full') }], 2, {
      lines: 5,
      bytes: 50,
    });
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => Promise.reject(failure));
    h = await serverHarness({ isAgentToken, eraseThread });
    const answer = await answered(await asAgent({ user: 'ivy', thread: THREAD }));
    expect(answer).toEqual({
      status: 500,
      body: { error: 'the erase failed in 1 of 2 files; 5 lines were erased from the others', reason: 'erase_failed' },
    });
    expect(JSON.stringify(answer)).not.toMatch(/ivy|week-42|disk full/);
  });

  it('a record of unsaved deliveries that could not be erased is 500 erase_failed too, with counts only (chat step 11, R61)', async () => {
    const isAgentToken = tokenCheck();
    const failure = new ThreadEraseIncomplete(
      { failed: 1, of: 2 },
      new ThreadEraseFailed([{ file: 'f.jsonl', error: new Error('disk full') }], 3, { lines: 5, bytes: 50 }),
    );
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => Promise.reject(failure));
    h = await serverHarness({ isAgentToken, eraseThread });
    const answer = await answered(await asAgent({ user: 'ivy', thread: THREAD }));
    expect(answer).toEqual({
      status: 500,
      body: {
        error:
          'the erase did not finish: 1 of 2 records of unsaved deliveries and 1 of 3 transcript files could not be erased; the rest were, and repeating it erases these',
        reason: 'erase_failed',
      },
    });
    expect(JSON.stringify([answer, h.logger.entries])).not.toMatch(/ivy|week-42|disk full/);
  });

  it('does not answer before the erase is done: the answer waits for the supervisor', async () => {
    const isAgentToken = tokenCheck();
    let done!: (counts: { lines: number; bytes: number }) => void;
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => new Promise((resolve) => (done = resolve)));
    h = await serverHarness({ isAgentToken, eraseThread });
    const response = asAgent({ user: 'ivy', thread: THREAD });
    let settled = false;
    void response.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(eraseThread.mock.calls).toHaveLength(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    done({ lines: 0, bytes: 0 });
    expect((await answered(await response)).status).toBe(200);
  });

  it.each([
    ['no user', { thread: THREAD }],
    ['an empty user', { user: '', thread: THREAD }],
    ['a user that is no string', { user: 7, thread: THREAD }],
    ['no thread', { user: 'ivy' }],
    ['a thread that is no string', { user: 'ivy', thread: 7 }],
    ['a thread that is no label', { user: 'ivy', thread: 'week 42' }],
    ['a thread of 65 characters', { user: 'ivy', thread: 'w'.repeat(65) }],
    ['an empty thread', { user: 'ivy', thread: '' }],
    ['a field it does not take', { user: 'ivy', thread: THREAD, all: true }],
    ['a body that is no object', []],
  ])('%s is 400 and nothing is erased', async (_what, body) => {
    const isAgentToken = tokenCheck();
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => Promise.resolve({ lines: 0, bytes: 0 }));
    h = await serverHarness({ isAgentToken, eraseThread });
    const refused = await answered(await asAgent(body));
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused)).not.toMatch(/ivy|week-42/);
    expect(eraseThread.mock.calls).toEqual([]);
  });

  it('a request with no agent token is refused before the supervisor is asked', async () => {
    const isAgentToken = tokenCheck();
    const eraseThread = vi.fn<AgentSupervisor['eraseThread']>(() => Promise.resolve({ lines: 0, bytes: 0 }));
    h = await serverHarness({ isAgentToken, eraseThread });
    expect((await asAgent({ user: 'ivy', thread: THREAD }, 'b'.repeat(64))).status).toBe(401);
    expect(eraseThread.mock.calls).toEqual([]);
  });
});

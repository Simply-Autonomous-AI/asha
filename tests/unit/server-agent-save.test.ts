// The agent API's save route on the real server (tests/helpers/server-harness.ts): `POST /agent/v1/state/save`
// (docs/plans/chat.md, step 11; R51). The supervisor is a stand-in holding only `saveState`, a vi.fn whose whole call
// list the test compares, as server-agent-routes.test.ts does. The route is answered once the save is: 200 `{ok: true}`;
// a failed checkpoint is 503 with the failure's word and `retryable: true`; an agent stopping or gone is 503 and not
// retryable; an agent that persists nothing is the usual 400; the body is `{}` and nothing else.

import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { StateSaveEnded, StateSaveFailed } from '../../src/daemon/agents/persisted.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

// Nothing this route does draws a random id (as in server-agent-routes.test.ts).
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
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};

const tokenCheck = () => vi.fn<AgentSupervisor['isAgentToken']>((token) => token === TOKEN);

/** A request as the agent sends it: its token and a JSON body (a string is sent as it is). */
const asAgent = (body: unknown, token = TOKEN) =>
  present(h, 'h').request(Routes.agentStateSave, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/** A JSON answer whole: its status, its headers (but `date`, the wall clock's) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  const headers = Object.fromEntries(response.headers.entries());
  expect(typeof headers['date']).toBe('string');
  delete headers['date'];
  return { status: response.status, headers, body: await response.json() };
}

describe('POST /agent/v1/state/save: a save outside a message (chat step 11; R51)', () => {
  it('is 200 {ok: true} once the supervisor has saved, for the token alone, and logs nothing', async () => {
    const isAgentToken = tokenCheck();
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => Promise.resolve());
    h = await serverHarness({ isAgentToken, saveState });
    expect(await answered(await asAgent({}))).toEqual({ status: 200, headers: JSON_HEADERS, body: { ok: true } });
    expect(saveState.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('does not answer before the save is done: the answer waits for the supervisor', async () => {
    const isAgentToken = tokenCheck();
    let done!: () => void;
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => new Promise<void>((resolve) => (done = resolve)));
    h = await serverHarness({ isAgentToken, saveState });
    const response = asAgent({});
    let settled = false;
    void response.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(saveState.mock.calls).toHaveLength(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    done();
    expect((await answered(await response)).status).toBe(200);
  });

  it('a failed checkpoint is 503 with its reason, retryable, and names no path, user or text', async () => {
    const isAgentToken = tokenCheck();
    const failure = new StateSaveFailed('over_bound');
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => Promise.reject(failure));
    h = await serverHarness({ isAgentToken, saveState });
    expect(await answered(await asAgent({}))).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: failure.message, reason: 'over_bound', retryable: true },
    });
    expect(h.logger.entries).toEqual([]);
  });

  it.each(['stopping', 'left'] as const)('an agent that is %s is 503, not retryable', async (reason) => {
    const isAgentToken = tokenCheck();
    const ended = new StateSaveEnded(reason);
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => Promise.reject(ended));
    h = await serverHarness({ isAgentToken, saveState });
    expect(await answered(await asAgent({}))).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: ended.message, reason, retryable: false },
    });
  });

  it('an agent that persists nothing is the supervisor refusal: 400 naming why', async () => {
    const isAgentToken = tokenCheck();
    const rule = 'this agent persists nothing, so there is nothing to save';
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => {
      throw new AgentRequestInvalid(rule);
    });
    h = await serverHarness({ isAgentToken, saveState });
    expect(await answered(await asAgent({}))).toEqual({ status: 400, headers: JSON_HEADERS, body: { error: rule } });
  });

  it('a body with a field is 400 and nothing is saved: the body is `{}`', async () => {
    const isAgentToken = tokenCheck();
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => Promise.resolve());
    h = await serverHarness({ isAgentToken, saveState });
    const refused = await answered(await asAgent({ now: true }));
    expect(refused.status).toBe(400);
    expect(saveState.mock.calls).toEqual([]);
  });

  it('a request with no agent token is refused before the supervisor is asked', async () => {
    const isAgentToken = tokenCheck();
    const saveState = vi.fn<AgentSupervisor['saveState']>(() => Promise.resolve());
    h = await serverHarness({ isAgentToken, saveState });
    const response = await asAgent({}, 'b'.repeat(64));
    expect(response.status).toBe(401);
    expect(saveState.mock.calls).toEqual([]);
  });
});

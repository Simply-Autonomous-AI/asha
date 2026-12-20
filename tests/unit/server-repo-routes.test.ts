// The two repository routes, and a workspace team's install route (docs/plans/archive/coding-team.md R36), on the real server (tests/helpers/server-harness.ts; docs/plans/archive/coding-agent.md R12, R20):
// each POST names its delivery by its traceparent, which must parse (400 naming the rule, the work not asked for); the
// copy-in has no body and the copy-out's JSON is handed on as it parsed; each answers the work's answer, a refusal
// too, at 200, as JSON; and a request that closes before its answer aborts the signal the work was given.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import type { RepoRoutes } from '../../src/daemon/repo/routes.js';
import type { InstallRoute } from '../../src/daemon/workspace/route.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { until } from '../helpers/until.js';

let h: ServerHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const TOKEN = 'a'.repeat(64);
const TRACE = 'c'.repeat(32);
const SPAN = '1'.repeat(16);
const TRACEPARENT = `00-${TRACE}-${SPAN}-01`;
const PARENT = { traceId: TRACE, spanId: SPAN };
const TRACEPARENT_RULE = "traceparent must be 00-<32 hex>-<16 hex>-01, naming the caller's span";
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
const REQUEST = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };

async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  const headers = Object.fromEntries(response.headers.entries());
  delete headers['date'];
  return { status: response.status, headers, body: await response.json() };
}

const tokenCheck = () => vi.fn<AgentSupervisor['isAgentToken']>((token) => token === TOKEN);

function post(path: string, headers: Record<string, string>, body?: string, signal?: AbortSignal) {
  return present(h, 'h').request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
    ...(signal === undefined ? {} : { signal }),
  });
}

describe('POST /agent/v1/repo/copy-in (coding-agent R12)', () => {
  it.each([
    ['the base and branch', { ok: true, base: 'b'.repeat(40), branch: 'main' }],
    ['a refusal, at 200', { ok: false, reason: 'not a git repository: access denied', detail: '' }],
  ] as const)('answers %s as the work gave it', async (_label, answer) => {
    const isAgentToken = tokenCheck();
    const copyIn = vi.fn<RepoRoutes['copyIn']>(() => Promise.resolve(answer));
    h = await serverHarness({ isAgentToken }, { repo: { copyIn, copyOut: vi.fn() } });
    expect(await answered(await post(Routes.agentRepoCopyIn, { traceparent: TRACEPARENT }))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: answer,
    });
    expect(copyIn.mock.calls.map(([token, parent, signal]) => [token, parent, signal.aborted])).toEqual([
      [TOKEN, PARENT, false],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  it('refuses a request with no traceparent, 400 naming the rule, the work not asked for', async () => {
    const copyIn = vi.fn<RepoRoutes['copyIn']>();
    h = await serverHarness({ isAgentToken: tokenCheck() }, { repo: { copyIn, copyOut: vi.fn() } });
    expect(await answered(await post(Routes.agentRepoCopyIn, {}))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: TRACEPARENT_RULE },
    });
    expect(copyIn.mock.calls).toEqual([]);
  });

  it('aborts the signal the work was given when the request closes before its answer', async () => {
    let signal: AbortSignal | undefined;
    const copyIn = vi.fn<RepoRoutes['copyIn']>((_token, _parent, closed) => {
      signal = closed;
      return new Promise((resolve) => {
        closed.addEventListener('abort', () => {
          resolve({ ok: false, reason: 'the copy-in was abandoned', detail: '' });
        });
      });
    });
    h = await serverHarness({ isAgentToken: tokenCheck() }, { repo: { copyIn, copyOut: vi.fn() } });
    const client = new AbortController();
    const answer = post(Routes.agentRepoCopyIn, { traceparent: TRACEPARENT }, undefined, client.signal);
    await until(() => {
      expect(copyIn.mock.calls).toHaveLength(1);
    });
    expect(signal?.aborted).toBe(false);
    client.abort();
    await expect(answer).rejects.toThrow('This operation was aborted');
    await until(() => {
      expect(signal?.aborted).toBe(true);
    });
  });
});

describe('POST /agent/v1/repo/copy-out (coding-agent R20, R24)', () => {
  it('hands the work its body as it parsed, and answers its outcome', async () => {
    const outcome = { kind: 'nothing-to-deliver' } as const;
    const copyOut = vi.fn<RepoRoutes['copyOut']>(() => Promise.resolve({ ok: true, outcome }));
    h = await serverHarness({ isAgentToken: tokenCheck() }, { repo: { copyIn: vi.fn(), copyOut } });
    expect(
      await answered(await post(Routes.agentRepoCopyOut, { traceparent: TRACEPARENT }, JSON.stringify(REQUEST))),
    ).toEqual({ status: 200, headers: JSON_HEADERS, body: { ok: true, outcome } });
    expect(copyOut.mock.calls.map(([token, parent, body, signal]) => [token, parent, body, signal.aborted])).toEqual([
      [TOKEN, PARENT, REQUEST, false],
    ]);
  });

  it('refuses a body that is not JSON, 400, the work not asked for', async () => {
    const copyOut = vi.fn<RepoRoutes['copyOut']>();
    h = await serverHarness({ isAgentToken: tokenCheck() }, { repo: { copyIn: vi.fn(), copyOut } });
    expect(await answered(await post(Routes.agentRepoCopyOut, { traceparent: TRACEPARENT }, '{not json'))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: 'body is not valid JSON' },
    });
    expect(copyOut.mock.calls).toEqual([]);
  });

  it('refuses a request with no traceparent, 400 naming the rule', async () => {
    const copyOut = vi.fn<RepoRoutes['copyOut']>();
    h = await serverHarness({ isAgentToken: tokenCheck() }, { repo: { copyIn: vi.fn(), copyOut } });
    expect(await answered(await post(Routes.agentRepoCopyOut, {}, JSON.stringify(REQUEST)))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: TRACEPARENT_RULE },
    });
    expect(copyOut.mock.calls).toEqual([]);
  });
});

describe('POST /agent/v1/workspace/install (coding-team R36)', () => {
  const BODY = { manager: 'npm', inputs: ['package.json', 'package-lock.json'], timeoutMs: 600_000 };
  const STAGE = { exit: 0, ms: 1_200, output: 'added 1 package', boundHit: false };

  it.each([
    ['both stages', { ok: true, fetch: STAGE, build: STAGE }],
    ['a refusal, at 200', { ok: false, reason: 'this run has had its install', detail: '' }],
  ] as const)('hands the work the token and its body as it parsed, and answers %s', async (_label, answer) => {
    const install = vi.fn<InstallRoute['install']>(() => Promise.resolve(answer));
    h = await serverHarness({ isAgentToken: tokenCheck() }, { install: { install } });
    expect(await answered(await post(Routes.agentWorkspaceInstall, {}, JSON.stringify(BODY)))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: answer,
    });
    expect(install.mock.calls).toEqual([[TOKEN, BODY]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('refuses a body that is not JSON, 400, the work not asked for', async () => {
    const install = vi.fn<InstallRoute['install']>();
    h = await serverHarness({ isAgentToken: tokenCheck() }, { install: { install } });
    expect(await answered(await post(Routes.agentWorkspaceInstall, {}, '{not json'))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: 'body is not valid JSON' },
    });
    expect(install.mock.calls).toEqual([]);
  });

  it('refuses a request with no agent token, 401, the work not asked for', async () => {
    const install = vi.fn<InstallRoute['install']>();
    h = await serverHarness({ isAgentToken: vi.fn(() => false) }, { install: { install } });
    const response = await post(Routes.agentWorkspaceInstall, {}, JSON.stringify(BODY));
    expect(response.status).toBe(401);
    expect(install.mock.calls).toEqual([]);
  });
});

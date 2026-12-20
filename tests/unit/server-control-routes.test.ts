// The control API's one-answer routes on the real server (tests/helpers/server-harness.ts), their contract as
// docs/architecture/index.md ("The two APIs") states it: the portal's failure report, `POST /v1/portal/errors`, its
// 204, its 400s and its 413 at 4,097 bytes (docs/plans/archive/portal.md R6); `GET /v1/telemetry` (R10); `GET /v1/definitions`
// and `GET /v1/demos` (portal-scene-chat R13, R16); `GET /v1/workflows` (docs/plans/archive/workflows.md R2); `POST /v1/modules/enable` (extension-modules R18b, R36); and
// `GET /v1/health`, the daemon's own facts and agents, with a metered module's spend (R21) and with no `spend` key when
// none is enabled. Each prop and supervisor method a route reads is a vi.fn whose whole call list the test compares;
// the portal's failure reports go to the harness's real PortalErrorLog, whose records are the log's.

import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import type { DaemonServerProps } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import {
  Routes,
  type DefinitionsResponse,
  type DemosResponse,
  type TelemetryResponse,
} from '../../src/shared/protocol.js';
import type { WorkflowsResponse } from '../../src/shared/workflow.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { diskFull, failingErrorRecord, unhandledRejections } from '../helpers/stream-cut.js';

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

/** The headers of a JSON answer to fetch, which keeps its connection alive: chunked, its head written before its body. */
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};
const CHANNEL_RULE = 'channel must be a channel name (/^[a-z][a-z0-9-]{0,31}$/)';

/** A response's headers, but its `date`, which is the wall clock's. */
function headersOf(response: Response): Record<string, string> {
  const all = Object.fromEntries(response.headers.entries());
  expect(typeof all['date']).toBe('string');
  delete all['date'];
  return all;
}

/** A JSON answer whole: its status, its headers (but `date`) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  return { status: response.status, headers: headersOf(response), body: await response.json() };
}

const postJson = (path: string, body: string) =>
  present(h, 'h').request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

// ------------------------------------------------------------------ POST /v1/portal/errors (portal R6)

describe("POST /v1/portal/errors: the page's failure report, exactly {reason, detail} (portal R6)", () => {
  /** What the harness's PortalErrorLog records of one report. */
  const reported = (reason: string, detail: string) => ({
    level: 'error',
    event: 'portal.client_error',
    fields: { reason, detail, error: new Error(`the portal page reported ${reason}: ${detail}`) },
  });

  it.each([
    ['a report', JSON.stringify({ reason: 'stream_cut', detail: 'GET /v1/channel: cut after 3 events' })],
    // Exactly PORTAL_ERROR_MAX_BYTES: the most a report may be.
    [
      'a report of exactly 4,096 bytes',
      JSON.stringify({ reason: 'stream_cut', detail: 'GET /v1/channel: cut after 3 events' }).padEnd(4_096, ' '),
    ],
  ])('%s: 204 with no body, logged portal.client_error with its two fields', async (_label, body) => {
    h = await serverHarness({});
    const response = await postJson(Routes.portalErrors, body);
    expect({ status: response.status, headers: headersOf(response), body: await response.text() }).toEqual({
      status: 204,
      headers: { connection: 'keep-alive', 'keep-alive': 'timeout=5' },
      body: '',
    });
    expect(h.logger.entries).toEqual([reported('stream_cut', 'GET /v1/channel: cut after 3 events')]);
  });

  it.each([
    ['a body that does not parse', '{"reason":', 'body is not valid JSON'],
    ['a list', '[]', 'a report is a JSON object'],
    [
      'a key beside the two',
      JSON.stringify({ reason: 'timeout', detail: 'x', user: 'alice' }),
      'a report is exactly {reason, detail}',
    ],
    [
      'a reason of its own',
      JSON.stringify({ reason: 'crashed', detail: 'x' }),
      'reason must be one of request_failed, bad_status, stream_cut, stream_error, timeout, exception',
    ],
    [
      'a detail of 201 characters',
      JSON.stringify({ reason: 'timeout', detail: 'x'.repeat(201) }),
      'detail must be a string of at most 200 characters',
    ],
  ])('%s: 400 naming why, and nothing logged as a client error', async (_label, body, error) => {
    h = await serverHarness({});
    expect(await answered(await postJson(Routes.portalErrors, body))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(h.logger.entries).toEqual([]);
  });

  it('a body of 4,097 bytes: 413, its connection closed, and nothing logged', async () => {
    h = await serverHarness({});
    const body = JSON.stringify({ reason: 'timeout', detail: 'x' }).padEnd(4_097, ' ');
    expect(await answered(await postJson(Routes.portalErrors, body))).toEqual({
      status: 413,
      headers: { 'content-type': 'application/json', connection: 'close', 'transfer-encoding': 'chunked' },
      body: { error: 'a report is at most 4096 bytes' },
    });
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /v1/telemetry, /v1/definitions, /v1/demos

describe("the portal's reads: GET /v1/telemetry (portal R10), /v1/definitions and /v1/demos (portal-scene-chat R13, R16)", () => {
  const TELEMETRY: TelemetryResponse = {
    channel: 'p05-1',
    agents: [
      {
        handle: 'lead-1',
        recipe: 'lead',
        team: 'p05',
        teamEntry: 'lead',
        entry: true,
        model: 'qwen3-4b',
        deliveries: 3,
        modelCalls: 5,
        lastModelCallMs: 1_250,
        modelCallsInFlight: 1,
        lastError: { span: 'asha.chat', reason: 'timeout', at: '2026-10-22T12:00:00.000Z' },
      },
    ],
  };

  it("GET /v1/telemetry?channel=: 200 with that channel's telemetry, whole", async () => {
    const telemetry = vi.fn<DaemonServerProps['telemetry']>(() => TELEMETRY);
    h = await serverHarness({}, { telemetry });
    expect(await answered(await h.request(`${Routes.telemetry}?channel=p05-1`))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: TELEMETRY,
    });
    expect(telemetry.mock.calls).toEqual([['p05-1']]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no channel', ''],
    ['an empty channel', '?channel='],
    ['a name that is no channel name', '?channel=P05'],
  ])('GET /v1/telemetry with %s: 400 naming the rule, nothing read', async (_label, query) => {
    const telemetry = vi.fn<DaemonServerProps['telemetry']>();
    h = await serverHarness({}, { telemetry });
    expect(await answered(await h.request(`${Routes.telemetry}${query}`))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error: CHANNEL_RULE },
    });
    expect(telemetry.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it('GET /v1/definitions: 200 with every recipe and team as read now, whole', async () => {
    const catalog: DefinitionsResponse = {
      recipes: [
        { id: 'hello-world', description: 'Says hello.', model: 'qwen3-4b', modelLadder: null },
        { id: 'broken', problem: 'recipes/broken.json: model must be a catalogue id' },
      ],
      teams: [
        {
          id: 'p05',
          description: 'A lead and a worker.',
          members: [{ name: 'lead', recipe: 'lead', description: 'Splits the work.' }],
        },
      ],
    };
    const definitions = vi.fn<DaemonServerProps['definitions']>(() => Promise.resolve(catalog));
    h = await serverHarness({}, { definitions });
    expect(await answered(await h.request(Routes.definitions))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: catalog,
    });
    expect(definitions.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it("GET /v1/definitions that fails (a defect) whose http.handler_failed the log cannot write (ENOSPC): 500 answered before the write, the write's failure not thrown on (the log has echoed the record with it), no unhandled rejection", async () => {
    const rejections = unhandledRejections();
    try {
      const defect = new Error('recipes/ could not be read');
      const full = diskFull();
      const definitions = vi.fn<DaemonServerProps['definitions']>(() => Promise.reject(defect));
      h = await serverHarness({}, { definitions });
      const error = failingErrorRecord(h.logger, 'http.handler_failed', full);
      expect(await answered(await h.request(Routes.definitions, { signal: rejections.signal }))).toEqual({
        status: 500,
        headers: JSON_HEADERS,
        body: { error: 'internal error; see the daemon log' },
      });
      await rejections.settled();
      expect(rejections.seen).toEqual([]);
      expect(definitions.mock.calls).toEqual([[]]);
      expect(error.mock.calls).toEqual([
        ['http.handler_failed', { method: 'GET', url: Routes.definitions, error: defect }],
      ]);
      expect(h.logger.entries).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  it('GET /v1/demos: 200 with every pattern demo as read now, whole', async () => {
    const demos: DemosResponse = {
      shipped: true,
      demos: [{ pattern: 'p99', page: 'docs/patterns/p99-x.md', problem: 'no run block' }],
    };
    const read = vi.fn<DaemonServerProps['demos']>(() => Promise.resolve(demos));
    h = await serverHarness({}, { demos: read });
    expect(await answered(await h.request(Routes.demos))).toEqual({ status: 200, headers: JSON_HEADERS, body: demos });
    expect(read.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('GET /v1/workflows: 200 with every agent workflow as read now, whole, its problems and a pack being installed among them (workflows R2; A2; host-pack-auto-install R6)', async () => {
    const workflows: WorkflowsResponse = {
      shipped: true,
      workflows: [
        { name: 'broken', problem: 'it holds no workflow.json' },
        { name: 'mug', title: 'A mug', team: 'relay', to: 'lead-1', prompt: 'a blue mug', end: 'stop' },
        {
          name: 'teapot',
          title: 'A teapot',
          team: 'image_generation',
          to: 'director-1',
          prompt: 'a glass teapot',
          end: 'stop',
          installing: 'team image_generation: its pack image_generation is being installed: …',
        },
      ],
    };
    const read = vi.fn<DaemonServerProps['workflows']>(() => Promise.resolve(workflows));
    h = await serverHarness({}, { workflows: read });
    expect(await answered(await h.request(Routes.workflows))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: workflows,
    });
    // `?all=1` is what a run asks for: the gate's own workflows are in that listing (workflows R2).
    expect(await answered(await h.request(`${Routes.workflows}?all=1`))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: workflows,
    });
    expect(read.mock.calls).toEqual([[false], [true]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /v1/modules/enable (extension-modules R18b, R36)

describe("POST /v1/modules/enable {id, conversation, day, month}: a metered module's caps (R18b, R36)", () => {
  it.each([
    ['caps', { conversation: 0.5, day: 2, month: 10 }],
    ['caps of 0', { conversation: 0, day: 0, month: 0 }],
  ])('%s the supervisor accepts: 200 {ok: true}', async (_label, caps) => {
    const enableModule = vi.fn<AgentSupervisor['enableModule']>(() => Promise.resolve({ ok: true }));
    h = await serverHarness({ enableModule });
    expect(await answered(await postJson(Routes.modulesEnable, JSON.stringify({ id: 'search', ...caps })))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { ok: true },
    });
    expect(enableModule.mock.calls).toEqual([['search', caps]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each(['not_installed', 'not_metered', 'over_cap'] as const)(
    'a refusal, %s: 409 {error, reason}, as the supervisor said it',
    async (reason) => {
      const detail = `module search: ${reason}`;
      const enableModule = vi.fn<AgentSupervisor['enableModule']>(() => Promise.resolve({ ok: false, reason, detail }));
      h = await serverHarness({ enableModule });
      const body = JSON.stringify({ id: 'search', conversation: 1, day: 2, month: 3 });
      expect(await answered(await postJson(Routes.modulesEnable, body))).toEqual({
        status: 409,
        headers: JSON_HEADERS,
        body: { error: detail, reason },
      });
      expect(enableModule.mock.calls).toEqual([['search', { conversation: 1, day: 2, month: 3 }]]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  const CAPS_RULE = 'conversation, day and month must each be a number of USD, at least 0';
  it.each([
    ['no id', '{"conversation":1,"day":1,"month":1}', 'id must be a non-empty string'],
    ['a cap that is a string', '{"id":"search","conversation":"1","day":1,"month":1}', CAPS_RULE],
    ['no day', '{"id":"search","conversation":1,"month":1}', CAPS_RULE],
    ['a month below 0', '{"id":"search","conversation":1,"day":1,"month":-1}', CAPS_RULE],
    // 1e999 is valid JSON that parses to Infinity: no number of USD.
    ['a conversation cap of 1e999', '{"id":"search","conversation":1e999,"day":1,"month":1}', CAPS_RULE],
    ['a key of its own', '{"id":"search","conversation":1,"day":1,"month":1,"year":1}', 'unknown field(s): year'],
  ])('%s: 400 naming the rule, nothing enabled', async (_label, body, error) => {
    const enableModule = vi.fn<AgentSupervisor['enableModule']>();
    h = await serverHarness({ enableModule });
    expect(await answered(await postJson(Routes.modulesEnable, body))).toEqual({
      status: 400,
      headers: JSON_HEADERS,
      body: { error },
    });
    expect(enableModule.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /v1/health (R21's spend)

describe('GET /v1/health', () => {
  /**
   * The daemon's own facts, each distinct from the others and from the test's: a route that swapped version and build,
   * or answered its process's pid or the time now, would not answer them.
   */
  const DAEMON = { pid: 4242, version: '0.9.1', build: 'b-1234', startedAt: '2026-10-21T08:00:00.000Z' } as const;
  /** The one agent online, as the supervisor lists it: the CLI's list (src/shared/protocol.ts AgentSummary). */
  const HEWO = { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'asha-image-default-image' };

  it("carries spend, each enabled metered module's day and month, when one is enabled (extension-modules R21)", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-22T12:00:00.000Z') });
    const spend = [{ module: 'search', day: 0.25, dayCap: 2, month: 1.5, monthCap: 10 }];
    const supervisor = {
      spend: vi.fn<AgentSupervisor['spend']>(() => spend),
      list: vi.fn<AgentSupervisor['list']>(() => [{ ...HEWO, cloud: ['search'] }]),
    };
    h = await serverHarness(supervisor, DAEMON);
    expect(await answered(await h.request(Routes.health))).toEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: {
        ok: true,
        pid: 4242,
        version: '0.9.1',
        build: 'b-1234',
        startedAt: '2026-10-21T08:00:00.000Z',
        agents: [{ ...HEWO, cloud: ['search'] }],
        spend: [{ module: 'search', day: 0.25, dayCap: 2, month: 1.5, monthCap: 10 }],
      },
    });
    expect(supervisor.spend.mock.calls).toEqual([[]]);
    expect(supervisor.list.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('carries supervisor, what started it, when launchd did (docs/plans/archive/persistent-macos.md R11)', async () => {
    h = await serverHarness(
      { spend: () => [], list: () => [] },
      { ...DAEMON, startedBy: 'launchd:ai.simplyautonomous.asha.0a1b2c3d' },
    );
    expect((await answered(await h.request(Routes.health))).body).toEqual({
      ok: true,
      pid: 4242,
      version: '0.9.1',
      build: 'b-1234',
      startedAt: '2026-10-21T08:00:00.000Z',
      agents: [],
      supervisor: 'launchd:ai.simplyautonomous.asha.0a1b2c3d',
    });
  });

  it('has no spend key when no metered module is enabled (protocol.ts HealthResponse: "absent when none is enabled")', async () => {
    const supervisor = {
      spend: vi.fn<AgentSupervisor['spend']>(() => []),
      list: vi.fn<AgentSupervisor['list']>(() => [HEWO]),
    };
    h = await serverHarness(supervisor, DAEMON);
    const response = await h.request(Routes.health);
    // Strict: an answer with any key more, `spend` among them, fails.
    expect(await answered(response)).toStrictEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: {
        ok: true,
        pid: 4242,
        version: '0.9.1',
        build: 'b-1234',
        startedAt: '2026-10-21T08:00:00.000Z',
        agents: [HEWO],
      },
    });
    expect(supervisor.spend.mock.calls).toEqual([[]]);
    expect(supervisor.list.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /v1/models-in-use (R28, A16's Metrics clause)

describe('GET /v1/models-in-use: what the telemetry sample names, for `asha --cloud status`', () => {
  it("answers the supervisor's models in use by catalogue id, in code-unit order, and asks it once", async () => {
    // The set's own order is b, a, c: an answer in that order, or one sorted any other way, is not this one.
    const supervisor = {
      modelsInUse: vi.fn<AgentSupervisor['modelsInUse']>(
        () => new Set(['qwen3-8b-q4_k_m', 'bge-m3-q8_0', 'qwen3-8b-q4_k_l']),
      ),
    };
    h = await serverHarness(supervisor);
    expect(await answered(await h.request(Routes.modelsInUse))).toStrictEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { models: ['bge-m3-q8_0', 'qwen3-8b-q4_k_l', 'qwen3-8b-q4_k_m'] },
    });
    expect(supervisor.modelsInUse.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('answers an empty list, not an absent key, when no agent needs a model', async () => {
    const supervisor = { modelsInUse: vi.fn<AgentSupervisor['modelsInUse']>(() => new Set<string>()) };
    h = await serverHarness(supervisor);
    expect(await answered(await h.request(Routes.modelsInUse))).toStrictEqual({
      status: 200,
      headers: JSON_HEADERS,
      body: { models: [] },
    });
    expect(supervisor.modelsInUse.mock.calls).toEqual([[]]);
  });

  it('refuses a request without the control credential, the supervisor not asked', async () => {
    const supervisor = { modelsInUse: vi.fn<AgentSupervisor['modelsInUse']>(() => new Set(['a'])) };
    h = await serverHarness(supervisor);
    const refused = await fetch(`${h.base}${Routes.modelsInUse}`);
    expect(refused.status).toBe(401);
    expect(supervisor.modelsInUse.mock.calls).toEqual([]);
  });
});

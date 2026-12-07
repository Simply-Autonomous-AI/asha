// The jobs routes on the real server (tests/helpers/server-harness.ts; docs/plans/archive/resource-scheduler.md R24, R25,
// R30, the build notes' Routes): each agent route takes the run's token, names its caller by the supervisor's
// jobCaller and answers JobService's answer as it gave it; the control cancel takes the credential; a path that names
// no route is a 404.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import { JobService, type JobAnswer, type JobCaller, type PreparedJob } from '../../src/daemon/jobs/service.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

let h: ServerHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const TOKEN = 'a'.repeat(64);
const ID = '9f3c2a7b1d4e5f60';
/** No caller of these tests is asked to collect: the service, a fake or one holding no succeeded job, never asks. */
const NO_COLLECT: JobCaller['collect'] = () => Promise.reject(new Error('no collect in this test'));
const CALLER: JobCaller = { channel: 'training', granted: () => true, collect: NO_COLLECT };
const ANSWER: JobAnswer = { status: 200, body: { ok: false, reason: 'job_unknown', detail: `job ${ID} is unknown` } };

/** A JobService whose every method records its call and answers `answer`. */
function service(answer: JobAnswer = ANSWER) {
  const calls: unknown[][] = [];
  const answering =
    (name: string) =>
    (...args: unknown[]): Promise<JobAnswer> => {
      calls.push([name, ...args]);
      return Promise.resolve(answer);
    };
  const jobs = {
    start: answering('start'),
    status: answering('status'),
    cancel: answering('cancel'),
    discard: answering('discard'),
    collect: answering('collect'),
    controlCancel: answering('controlCancel'),
  } as unknown as JobService;
  return { calls, jobs };
}

async function harness(
  jobs: JobService,
  jobStart: AgentSupervisor['jobStart'] = () => Promise.reject(new Error('no start in this test')),
): Promise<ServerHarness> {
  return serverHarness(
    {
      isAgentToken: (token) => token === TOKEN,
      jobCaller: vi.fn<AgentSupervisor['jobCaller']>(() => CALLER),
      jobStart,
    },
    { jobs },
  );
}

const agent = (path: string, method = 'GET') =>
  present(h, 'h').request(path, { method, headers: { authorization: `Bearer ${TOKEN}` } });

describe('the jobs routes (R24, R25, R30)', () => {
  it('POST /agent/v1/jobs hands the body to the supervisor and its prepared start to the service; a refusal as it is', async () => {
    const started: JobAnswer = { status: 200, body: { ok: true, job: ID, state: 'starting' } };
    const { calls, jobs } = service(started);
    const prepared = { start: {}, jobArguments: [], fill: () => Promise.resolve({}) } as unknown as PreparedJob;
    const asked: unknown[][] = [];
    h = await harness(jobs, (token, body) => {
      asked.push([token, body]);
      return Promise.resolve(
        (body as { command: string }).command === 'train'
          ? { status: 200, prepared }
          : { status: 403, body: { error: 'm/x is not a command recipe r grants', reason: 'module_forbidden' } },
      );
    });
    const post = (body: string) =>
      present(h, 'h').request(Routes.agentJobs, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body,
      });
    const ok = await post(JSON.stringify({ module: 'm', command: 'train', arguments: {} }));
    expect([ok.status, await ok.json()]).toEqual([200, started.body]);
    const refused = await post(JSON.stringify({ module: 'm', command: 'x', arguments: {} }));
    expect([refused.status, await refused.json()]).toEqual([
      403,
      { error: 'm/x is not a command recipe r grants', reason: 'module_forbidden' },
    ]);
    const bad = await post('{not json');
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { error: expect.stringContaining('JSON') as unknown, reason: 'bad_request' },
    ]);
    expect(asked).toEqual([
      [TOKEN, { module: 'm', command: 'train', arguments: {} }],
      [TOKEN, { module: 'm', command: 'x', arguments: {} }],
    ]);
    // The service is given the route's own bound (R16, Answered 12): its signal, and the means to name the job.
    expect(calls).toEqual([
      ['start', prepared, { named: expect.any(Function) as unknown, signal: expect.any(AbortSignal) as unknown }],
    ]);
  });

  it('GET /agent/v1/jobs/<id> answers the status, with waitMs as given or null', async () => {
    const { calls, jobs } = service({ status: 400, body: { error: 'waitMs must be…', reason: 'bad_request' } });
    h = await harness(jobs);
    const plain = await agent(`${Routes.agentJobs}/${ID}`);
    expect([plain.status, await plain.json()]).toEqual([400, { error: 'waitMs must be…', reason: 'bad_request' }]);
    await agent(`${Routes.agentJobs}/${ID}?waitMs=240000`);
    expect(calls).toEqual([
      ['status', CALLER, ID, null],
      ['status', CALLER, ID, '240000'],
    ]);
  });

  it('POST …/cancel, …/discard and …/collect answer the service, for the caller the token names', async () => {
    const { calls, jobs } = service();
    h = await harness(jobs);
    const cancelled = await agent(`${Routes.agentJobs}/${ID}/cancel`, 'POST');
    expect([cancelled.status, await cancelled.json()]).toEqual([200, ANSWER.body]);
    const discarded = await agent(`${Routes.agentJobs}/${ID}/discard`, 'POST');
    expect([discarded.status, await discarded.json()]).toEqual([200, ANSWER.body]);
    const collected = await agent(`${Routes.agentJobs}/${ID}/collect`, 'POST');
    expect([collected.status, await collected.json()]).toEqual([200, ANSWER.body]);
    expect(calls).toEqual([
      ['cancel', CALLER, ID],
      ['discard', CALLER, ID],
      ['collect', CALLER, ID],
    ]);
  });

  it("POST /v1/jobs/<id>/cancel is the control credential's cancel", async () => {
    const { calls, jobs } = service();
    h = await harness(jobs);
    const answer = await present(h, 'h').request(`${Routes.jobs}/${ID}/cancel`, { method: 'POST' });
    expect([answer.status, await answer.json()]).toEqual([200, ANSWER.body]);
    expect(calls).toEqual([['controlCancel', ID]]);
  });

  it('a path or method no jobs route names is a 404, the service not asked', async () => {
    const { calls, jobs } = service();
    h = await harness(jobs);
    for (const [path, method] of [
      [`${Routes.agentJobs}/${ID}/cancel`, 'GET'],
      [`${Routes.agentJobs}/${ID}/collect`, 'GET'],
      [`${Routes.agentJobs}/${ID}`, 'POST'],
      [`${Routes.agentJobs}/${ID}/other`, 'POST'],
      [`${Routes.agentJobs}/${ID}/cancel/more`, 'POST'],
    ] as const) {
      const answer = await agent(path, method);
      expect([path, method, answer.status]).toEqual([path, method, 404]);
    }
    const control = await present(h, 'h').request(`${Routes.jobs}/${ID}`, { method: 'GET' });
    expect(control.status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("the jobs routes' authorisation, through the real JobService (UT-R1-SEMANTIC-002)", () => {
  const OTHER = 'b'.repeat(64);
  const UNGRANTED = 'e'.repeat(64);
  const RECORD = {
    schema: 1,
    id: ID,
    channel: 'training',
    module: 'model_training',
    env: 'train',
    command: 'train',
    startedBy: { recipe: 'director', handle: 'director-1' },
    argumentsSha256: 'c'.repeat(64),
    peakGiB: 330,
    gpu: true,
    floorGiB: 24,
    timeoutMs: 600_000,
    attempt: 1,
    daemon: 'd-1',
    pid: null,
    pidStartedAt: null,
    state: 'interrupted',
    stopAsked: 'daemon_stop',
    startedAt: '2026-11-26T10:00:00.000Z',
    endedAt: '2026-11-26T10:00:00.000Z',
    progress: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  } as const satisfies JobRecord;
  /** The caller each live token names: the job's channel and grant, another channel's, the channel's without it. */
  const callers: Record<string, JobCaller> = {
    [TOKEN]: { channel: 'training', granted: (m, c) => m === 'model_training' && c === 'train', collect: NO_COLLECT },
    [OTHER]: { channel: 'other', granted: () => true, collect: NO_COLLECT },
    [UNGRANTED]: { channel: 'training', granted: () => false, collect: NO_COLLECT },
  };
  /** A runner holding RECORD, recording what is asked of it beyond finding. */
  function realService() {
    const asked: string[] = [];
    const runner = {
      find: (channel: string, id: string) => Promise.resolve(channel === 'training' && id === ID ? RECORD : undefined),
      findAny: (id: string) => Promise.resolve(id === ID ? RECORD : undefined),
      wait: (channel: string, id: string, ms: number) => {
        asked.push(`wait ${channel} ${id} ${String(ms)}`);
        return Promise.resolve(RECORD);
      },
      cancel: (id: string) => {
        asked.push(`cancel ${id}`);
        return true;
      },
      discard: (channel: string, id: string) => {
        asked.push(`discard ${channel} ${id}`);
        return Promise.resolve({ ok: true } as const);
      },
      start: () => Promise.reject(new Error('no start')),
      resume: () => Promise.reject(new Error('no resume')),
    };
    return {
      asked,
      jobs: new JobService({
        runner,
        store: {
          recordDir: () => '/none',
          readArguments: () => Promise.reject(new Error('no arguments read in this test')),
        },
      }),
    };
  }
  async function authHarness(jobs: JobService, jobStart: AgentSupervisor['jobStart']): Promise<ServerHarness> {
    return serverHarness(
      {
        isAgentToken: (token) => token in callers,
        jobCaller: (token) => present(callers[token], 'a caller'),
        jobStart,
      },
      { jobs },
    );
  }
  /** A request with `token` alone, or none: never the control credential the harness's request() adds. */
  const send = (path: string, method: string, token?: string, body?: string) =>
    fetch(`${present(h, 'h').base}${path}`, {
      method,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body }),
    });
  const answered = async (response: Response): Promise<unknown> => [response.status, await response.json()];
  const unknownJob = [200, { ok: false, reason: 'job_unknown', detail: `job ${ID} is unknown` }];
  const ROUTES = [
    [`${Routes.agentJobs}/${ID}`, 'GET'],
    [`${Routes.agentJobs}/${ID}?waitMs=1000`, 'GET'],
    [`${Routes.agentJobs}/${ID}/cancel`, 'POST'],
    [`${Routes.agentJobs}/${ID}/discard`, 'POST'],
    [`${Routes.agentJobs}/${ID}/collect`, 'POST'],
  ] as const;

  it('each agent route: no token and a token no agent holds are refused before the route; the service is not asked', async () => {
    const { asked, jobs } = realService();
    const started: unknown[] = [];
    h = await authHarness(jobs, (token, body) => {
      started.push([token, body]);
      return Promise.reject(new Error('not reached'));
    });
    const refusals: unknown[] = [];
    for (const [path, method] of [...ROUTES, [Routes.agentJobs, 'POST'] as const])
      for (const token of [undefined, 'd'.repeat(64)])
        refusals.push([
          path,
          token,
          await answered(await send(path, method, token, method === 'POST' ? '{}' : undefined)),
        ]);
    const refused = [401, { error: 'missing or unknown agent token' }];
    expect(refusals).toEqual(
      [...ROUTES, [Routes.agentJobs, 'POST'] as const].flatMap(([path]) => [
        [path, undefined, refused],
        [path, 'd'.repeat(64), refused],
      ]),
    );
    // The control credential is not an agent's token: refused on every agent route alike.
    for (const [path, method] of [...ROUTES, [Routes.agentJobs, 'POST'] as const])
      expect(
        await answered(await send(path, method, present(h, 'h').credential, method === 'POST' ? '{}' : undefined)),
      ).toEqual(refused);
    expect([asked, started]).toEqual([[], []]);
  });

  it("each agent route: another channel's token and a token whose recipe is not granted the command are job_unknown, nothing asked", async () => {
    const { asked, jobs } = realService();
    h = await authHarness(jobs, () => Promise.reject(new Error('not reached')));
    for (const token of [OTHER, UNGRANTED])
      for (const [path, method] of ROUTES) expect(await answered(await send(path, method, token))).toEqual(unknownJob);
    expect(asked).toEqual([]);
    // The job's own channel and grant reach the runner.
    expect(await answered(await send(`${Routes.agentJobs}/${ID}/cancel`, 'POST', TOKEN))).toEqual([
      200,
      expect.objectContaining({ id: ID, state: 'interrupted' }) as unknown,
    ]);
    expect(asked).toEqual([`cancel ${ID}`]);
  });

  it('the control cancel: no credential and an agent token are refused, the service not asked; the credential cancels', async () => {
    const { asked, jobs } = realService();
    h = await authHarness(jobs, () => Promise.reject(new Error('not reached')));
    const path = `${Routes.jobs}/${ID}/cancel`;
    const refusedNone = await fetch(`${present(h, 'h').base}${path}`, { method: 'POST' });
    const refusedAgent = await fetch(`${present(h, 'h').base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect([refusedNone.status, refusedAgent.status]).toEqual([401, 401]);
    expect(asked).toEqual([]);
    const cancelled = await present(h, 'h').request(path, { method: 'POST' });
    expect(cancelled.status).toBe(200);
    expect(asked).toEqual([`cancel ${ID}`]);
  });
});

describe('GET /v1/resources (R33)', () => {
  it("answers the daemon's view under the control credential; an agent token is refused", async () => {
    const view = { free: null, gpu: null, jobs: [] };
    h = await serverHarness({ isAgentToken: (token) => token === TOKEN }, { resources: () => Promise.resolve(view) });
    const answer = await present(h, 'h').request(Routes.resources, { method: 'GET' });
    expect([answer.status, await answer.json()]).toEqual([200, view]);
    expect((await agent(Routes.resources)).status).toBe(401);
  });
});

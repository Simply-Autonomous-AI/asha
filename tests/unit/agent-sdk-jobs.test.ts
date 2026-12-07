// The agent SDK's `context.jobs` (docs/plans/archive/resource-scheduler.md R32; A17's SDK half): each of the six calls sent to
// its route with the run's token, each bounded as R32 bounds it — start 115,000 ms, wait its waitMs + 15,000, collect
// 615,000, the others the SDK's requestTimeoutMs — a 200 answered as the route gives it, a 400 and a 503 as refusals,
// any other status thrown.

import { describe, expect, it, vi } from 'vitest';

import {
  JOB_COLLECT_TIMEOUT_MS,
  JOB_START_TIMEOUT_MS,
  JOB_WAIT_MARGIN_MS,
  JobsRequestError,
  NO_JOBS,
  jobsClient,
  type JobView,
} from '../../src/agent-sdk/jobs.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import { publicJob } from '../../src/daemon/jobs/runner.js';

const ID = '9f3c2a7b1d4e5f60';
const TOKEN = 'tok';
const BASE = 'http://harness.test:7000';

const RECORD: JobRecord = {
  schema: 1,
  id: ID,
  channel: 'training',
  module: 'trainer',
  env: 'quant',
  command: 'calibrate',
  startedBy: { recipe: 'director', handle: 'director-1' },
  argumentsSha256: 'a'.repeat(64),
  peakGiB: 6,
  gpu: false,
  floorGiB: 2,
  timeoutMs: 60_000,
  attempt: 1,
  daemon: 'd',
  pid: 4242,
  pidStartedAt: 'Thu Nov 26 10:00:00 2026',
  state: 'running',
  stopAsked: null,
  startedAt: '2026-11-26T16:00:00.000Z',
  endedAt: null,
  progress: { step: 3, of: 10, at: '2026-11-26T16:01:00.000Z' },
  result: null,
  failure: null,
  outputs: null,
  discarded: false,
};
// The daemon's public fields are the SDK's JobView: a compile-time check that the two agree.
const VIEW: JobView = publicJob(RECORD);

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

/** A fetch answering `status` and `body` to every request, recording each, and the bound each was given. */
function harness(status: number, body: unknown) {
  const sent: Sent[] = [];
  const bounds: number[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    bounds.push(...timeout.mock.calls.map(([ms]) => ms));
    timeout.mockClear();
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  const jobs = jobsClient({ environment: { harnessUrl: BASE, agentToken: TOKEN }, fetch, requestTimeoutMs: 10_000 });
  return {
    jobs,
    sent,
    bounds,
    restore: () => {
      timeout.mockRestore();
    },
  };
}

describe('context.jobs (R32)', () => {
  it("sends each of the six calls to its route with the run's token, each at R32's bound", async () => {
    expect([JOB_START_TIMEOUT_MS, JOB_WAIT_MARGIN_MS, JOB_COLLECT_TIMEOUT_MS]).toEqual([115_000, 15_000, 615_000]);
    const h = harness(200, VIEW);
    try {
      expect(await h.jobs.status(ID)).toEqual(VIEW);
      expect(await h.jobs.wait(ID, 240_000)).toEqual(VIEW);
      expect(await h.jobs.cancel(ID)).toEqual(VIEW);
    } finally {
      h.restore();
    }
    const collected = { ok: true, paths: ['/channel/report.json', '/roots/work/out'] };
    const c = harness(200, collected);
    const d = harness(200, { ok: true });
    try {
      expect(await c.jobs.collect(ID)).toEqual(collected);
      expect(await d.jobs.discard(ID)).toEqual({ ok: true });
    } finally {
      c.restore();
      d.restore();
    }
    h.sent.push(...c.sent, ...d.sent);
    h.bounds.push(...c.bounds, ...d.bounds);
    const auth = `Bearer ${TOKEN}`;
    expect(h.sent).toEqual([
      { url: `${BASE}/agent/v1/jobs/${ID}`, method: 'GET', authorization: auth, body: undefined },
      { url: `${BASE}/agent/v1/jobs/${ID}?waitMs=240000`, method: 'GET', authorization: auth, body: undefined },
      { url: `${BASE}/agent/v1/jobs/${ID}/cancel`, method: 'POST', authorization: auth, body: {} },
      { url: `${BASE}/agent/v1/jobs/${ID}/collect`, method: 'POST', authorization: auth, body: {} },
      { url: `${BASE}/agent/v1/jobs/${ID}/discard`, method: 'POST', authorization: auth, body: {} },
    ]);
    expect(h.bounds).toEqual([10_000, 255_000, 10_000, 615_000, 10_000]);
  });

  it('start: posts the body at 115,000 ms and answers the job id; a refusal as the route gives it', async () => {
    const started = harness(200, { ok: true, job: ID, state: 'starting' });
    const request = { module: 'trainer', command: 'calibrate', arguments: { base: 'x' }, resume: ID };
    try {
      expect(await started.jobs.start(request)).toEqual({ ok: true, job: ID });
    } finally {
      started.restore();
    }
    expect(started.sent).toEqual([
      { url: `${BASE}/agent/v1/jobs`, method: 'POST', authorization: `Bearer ${TOKEN}`, body: request },
    ]);
    expect(started.bounds).toEqual([115_000]);
    const refusal = { ok: false, reason: 'insufficient_resources', detail: 'calibrate needs 8 GiB; 3 are free' };
    const refused = harness(200, refusal);
    try {
      expect(await refused.jobs.start(request)).toEqual(refusal);
    } finally {
      refused.restore();
    }
  });

  it('a 400 is bad_request and a 503 its own reason, each with its error as the detail; any other status throws', async () => {
    const bad = harness(400, { error: 'waitMs must be a whole number of 1..240000', reason: 'bad_request' });
    const busy = harness(503, { error: 'the space is busy', reason: 'space_busy' });
    const defect = harness(401, { error: 'no token' });
    try {
      expect(await bad.jobs.status(ID)).toEqual({
        ok: false,
        reason: 'bad_request',
        detail: 'waitMs must be a whole number of 1..240000',
      });
      expect(await busy.jobs.collect(ID)).toEqual({ ok: false, reason: 'space_busy', detail: 'the space is busy' });
      const thrown = await defect.jobs.discard(ID).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(JobsRequestError);
      expect([(thrown as JobsRequestError).status, (thrown as JobsRequestError).route]).toEqual([
        401,
        `/agent/v1/jobs/${ID}/discard`,
      ]);
    } finally {
      bad.restore();
      busy.restore();
      defect.restore();
    }
  });

  it("start's 403 module_forbidden is a refusal, its error the detail (the late review's R1-DESIGN-001)", async () => {
    const error = 'trainer/fuse is not a command recipe greeter grants';
    const h = harness(403, { error, reason: 'module_forbidden' });
    try {
      expect(await h.jobs.start({ module: 'trainer', command: 'fuse', arguments: {} })).toEqual({
        ok: false,
        reason: 'module_forbidden',
        detail: error,
      });
    } finally {
      h.restore();
    }
  });

  it("a body that is not JSON, at 200, 400, 403 or 503, throws JobsRequestError naming the route and status, never a SyntaxError (the late review's R1-RELIABILITY-003)", async () => {
    for (const status of [200, 400, 403, 503]) {
      const fetch = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(new Response('<html>busy</html>', { status })),
      );
      const jobs = jobsClient({
        environment: { harnessUrl: BASE, agentToken: TOKEN },
        fetch,
        requestTimeoutMs: 10_000,
      });
      const thrown = await jobs.status(ID).catch((caught: unknown) => caught);
      expect(thrown).toBeInstanceOf(JobsRequestError);
      expect((thrown as JobsRequestError).message).toBe(
        `harness rejected /agent/v1/jobs/${ID}: HTTP ${String(status)}: <html>busy</html>`,
      );
    }
  });

  it('wait refuses a waitMs outside 1..240000 before sending anything', async () => {
    const h = harness(200, VIEW);
    try {
      const refused = await Promise.all(
        [0, 240_001, 1.5].map((waitMs) => h.jobs.wait(ID, waitMs).catch((error: unknown) => (error as Error).message)),
      );
      expect(refused).toEqual([
        'wait: waitMs 0 is not a whole number of 1..240000',
        'wait: waitMs 240001 is not a whole number of 1..240000',
        'wait: waitMs 1.5 is not a whole number of 1..240000',
      ]);
    } finally {
      h.restore();
    }
    expect(h.sent).toEqual([]);
  });

  it('a client that serves no jobs rejects every call, naming why', async () => {
    await expect(NO_JOBS.status(ID)).rejects.toThrow('context.jobs: this agent client serves no jobs');
    await expect(NO_JOBS.start({ module: 'm', command: 'c', arguments: {} })).rejects.toThrow(
      'context.jobs: this agent client serves no jobs',
    );
  });
});

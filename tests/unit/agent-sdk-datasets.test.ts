// The agent SDK's dataset client (docs/plans/archive/model-training-team.md R20, R28 (4); A18's member half): the search and
// the stage each posted to its route with the run's token and only its own fields, the search bounded at 45,000 ms
// and the stage at 3,615,000 ms (the daemon's 30,000 and 3,600,000 and a margin of 15,000), a 200 answered as the
// route gives it, refusals and failures among them, a 400 as `bad_request`, and any other status, or a body that is
// not the route's answer, thrown as a harness defect. The fake daemon is a fetch answering as
// src/daemon/server.ts agentDataset does.

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';

import {
  DATASET_SEARCH_TIMEOUT_MS,
  DATASET_STAGE_TIMEOUT_MS,
  DatasetsRequestError,
  datasetsClient,
  type AgentDatasets,
} from '../../src/agent-sdk/datasets.js';
import { AgentTelemetry, HarnessClient, TRACE_LIMITS } from '../../src/agent-sdk/index.js';
import type { SearchAnswer, StageAnswer } from '../../src/daemon/datasets/index.js';

const TOKEN = 'tok';
const BASE = 'http://harness.test:7000';

// The daemon's answers are the SDK's: a compile-time check that the two agree.
const STAGED: Awaited<ReturnType<AgentDatasets['stage']>> & StageAnswer = {
  ok: true,
  entry: 'acme--calls@0123456789ab',
  repo: 'acme/calls',
  revision: '0123456789abcdef0123456789abcdef01234567',
  files: [{ path: 'data/test.jsonl', size: 4096, sha256: 'a'.repeat(64) }],
};
const FOUND: Awaited<ReturnType<AgentDatasets['search']>> & SearchAnswer = {
  ok: true,
  results: [{ id: 'acme/calls', licences: ['mit', 'cc-by-4.0'], size: 4096, downloads: 12 }],
};

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

/** A fake daemon answering `status` and `body` (or raw `text`) to every request, recording each and its bound. */
function daemon(status: number, body: unknown, text?: string) {
  const sent: Sent[] = [];
  const bounds: number[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    bounds.push(...timeout.mock.calls.map(([ms]) => ms));
    timeout.mockClear();
    return Promise.resolve(new Response(text ?? JSON.stringify(body), { status }));
  });
  return { datasets: datasetsClient({ environment: { harnessUrl: BASE, agentToken: TOKEN }, fetch }), sent, bounds };
}

describe('the agent SDK dataset client (R20, A18)', () => {
  it("posts a search's query alone to its route with the run's token at 45,000 ms, and answers as the route gives it", async () => {
    const d = daemon(200, FOUND);
    expect(await d.datasets.search('function calling')).toEqual(FOUND);
    expect(d.sent).toEqual([
      {
        url: `${BASE}/agent/v1/datasets/search`,
        method: 'POST',
        authorization: `Bearer ${TOKEN}`,
        contentType: 'application/json',
        body: { query: 'function calling' },
      },
    ]);
    expect(d.bounds).toEqual([45_000]);
    expect(DATASET_SEARCH_TIMEOUT_MS).toBe(45_000);
  });

  it("posts a stage's repo and measure alone at 3,615,000 ms, and answers the staged entry as the route gives it", async () => {
    const d = daemon(200, STAGED);
    const extra = { repo: 'acme/calls', measure: 'function-calling', revision: 'main' };
    expect(await d.datasets.stage(extra)).toEqual(STAGED);
    expect(d.sent).toEqual([
      {
        url: `${BASE}/agent/v1/datasets/stage`,
        method: 'POST',
        authorization: `Bearer ${TOKEN}`,
        contentType: 'application/json',
        body: { repo: 'acme/calls', measure: 'function-calling' },
      },
    ]);
    expect(d.bounds).toEqual([3_615_000]);
    expect(DATASET_STAGE_TIMEOUT_MS).toBe(3_615_000);
  });

  it("answers a route's refusal or failure at 200 as data, its field and detail unchanged", async () => {
    const refused = {
      ok: false,
      reason: 'invalid_arguments',
      field: 'measure',
      detail: 'measure defects is not one the pack adapts (function-calling)',
    };
    expect(await daemon(200, refused).datasets.stage({ repo: 'acme/calls', measure: 'defects' })).toEqual(refused);
    const failed = { ok: false, reason: 'timeout', detail: 'the search passed 30000 ms' };
    expect(await daemon(200, failed).datasets.search('calls')).toEqual(failed);
  });

  it('a 400 is bad_request with its error as the detail', async () => {
    const d = daemon(400, { error: 'the body is not JSON', reason: 'bad_request' });
    expect(await d.datasets.search('calls')).toEqual({
      ok: false,
      reason: 'bad_request',
      detail: 'the body is not JSON',
    });
  });

  it('throws DatasetsRequestError naming the route and status for any other status, a body not JSON, or not the answer', async () => {
    const cases = [
      daemon(500, { error: 'boom' }),
      daemon(403, { error: 'not yours', reason: 'module_forbidden' }),
      daemon(200, undefined, 'not json'),
      daemon(400, undefined, '<html>'),
      daemon(200, { results: [] }),
      daemon(200, [true]),
      daemon(400, { reason: 'bad_request' }),
    ];
    const thrown = await Promise.all(
      cases.map((c) =>
        c.datasets.search('calls').then(
          () => null,
          (error: unknown) => error,
        ),
      ),
    );
    expect(thrown.map((e) => (e instanceof DatasetsRequestError ? [e.route, e.status, e.body] : e))).toEqual([
      ['/agent/v1/datasets/search', 500, '{"error":"boom"}'],
      ['/agent/v1/datasets/search', 403, '{"error":"not yours","reason":"module_forbidden"}'],
      ['/agent/v1/datasets/search', 200, 'not json'],
      ['/agent/v1/datasets/search', 400, '<html>'],
      ['/agent/v1/datasets/search', 200, '{"results":[]}'],
      ['/agent/v1/datasets/search', 200, '[true]'],
      ['/agent/v1/datasets/search', 400, '{"reason":"bad_request"}'],
    ]);
    expect((thrown[0] as Error).message).toBe('harness rejected /agent/v1/datasets/search: HTTP 500: {"error":"boom"}');
  });

  it("HarnessClient's datasets is this client over its own environment and fetch", async () => {
    const d = daemon(200, FOUND);
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response(JSON.stringify(FOUND))));
    const client = new HarnessClient({
      environment: { harnessUrl: 'http://host.test:1', agentToken: 'own' },
      chatTimeoutMs: 1_000,
      requestTimeoutMs: 100,
      filesRequestTimeoutMs: 400,
      streamIdleTimeoutMs: 1_000,
      fetch,
      telemetry: new AgentTelemetry({
        exporter: new InMemorySpanExporter(),
        writeLine: () => undefined,
        maxQueueSize: TRACE_LIMITS.maxQueueSize,
        maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
      }),
    });
    expect(await client.datasets.search('calls')).toEqual(FOUND);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect([url instanceof URL ? url.href : url, new Headers(init?.headers).get('authorization'), init?.body]).toEqual([
      'http://host.test:1/agent/v1/datasets/search',
      'Bearer own',
      '{"query":"calls"}',
    ]);
    expect(d.sent).toEqual([]);
  });
});

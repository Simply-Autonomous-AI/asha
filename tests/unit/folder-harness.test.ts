// The coding image's task loop wired to the harness and the container (docs/plans/archive/coding-agent.md R8, R12, R14, R20):
// the copy-in and copy-out routes each POST with the delivery's traceparent and the token, waited on for the route's
// bound and ROUTE_MARGIN_MS, their answers and refusals read as the wire contract gives them and any other answer a
// HarnessRequestError; the model id is the model list's first; a task's program is spawned by Node as the uid it is
// given, with exactly its environment and standard input closed; and the task's bounds come from the agent's context.

import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import {
  folderTaskBounds,
  folderTaskHarness,
  nodeFolderTaskDeps,
  nodeTaskSpawn,
  workspaceInstall,
} from '../../src/agent-sdk/folder-harness.js';
import { TASK_UID } from '../../src/agent-sdk/folder-task.js';
import { HarnessRequestError } from '../../src/agent-sdk/index.js';
import { LOOP_SILENCE_MARGIN_MS } from '../../src/shared/protocol.js';
import { until } from '../helpers/until.js';

const TRACEPARENT = `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01`;

interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: unknown;
  readonly body: unknown;
}

/** A fetch that records each request and answers `status` with `body` as JSON. */
function fakeFetch(status: number, body: unknown) {
  const sent: Sent[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
    });
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  };
  return { fetch, sent };
}

function harness(status: number, body: unknown) {
  const { fetch, sent } = fakeFetch(status, body);
  const bounds: number[] = [];
  const h = folderTaskHarness({
    environment: { harnessUrl: 'http://host.test:1', agentToken: 'tok' },
    fetch,
    requestTimeoutMs: 10_000,
    timeout: (ms) => {
      bounds.push(ms);
      return new AbortController().signal;
    },
  });
  return { h, sent, bounds };
}

describe('folderTaskHarness: the repository routes and the model list (R12, R20)', () => {
  it('asks for the copy-in with no body, the traceparent and the token, for 630,000 ms, and gives its answer', async () => {
    const { h, sent, bounds } = harness(200, { ok: true, base: 'b'.repeat(40), branch: 'main' });
    expect(await h.copyIn(TRACEPARENT)).toEqual({ ok: true, base: 'b'.repeat(40), branch: 'main' });
    expect(sent).toEqual([
      {
        url: 'http://host.test:1/agent/v1/repo/copy-in',
        method: 'POST',
        headers: { authorization: 'Bearer tok', traceparent: TRACEPARENT },
        body: undefined,
      },
    ]);
    expect(bounds).toEqual([630_000]);
  });

  it('gives a copy-in refusal as data', async () => {
    const refusal = { ok: false, reason: 'not a git repository: access denied', detail: 'fatal: not a git repository' };
    expect(await harness(200, refusal).h.copyIn(TRACEPARENT)).toEqual(refusal);
  });

  it('sends the copy-out’s body as JSON for 870,000 ms, and gives its outcome', async () => {
    const outcome = { kind: 'fast-forwarded', base: 'b'.repeat(40), tip: 'c'.repeat(40), commits: 1 };
    const { h, sent, bounds } = harness(200, { ok: true, outcome });
    const request = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
    expect(await h.copyOut(request, TRACEPARENT)).toEqual({ ok: true, outcome });
    expect(sent).toEqual([
      {
        url: 'http://host.test:1/agent/v1/repo/copy-out',
        method: 'POST',
        headers: { authorization: 'Bearer tok', traceparent: TRACEPARENT, 'content-type': 'application/json' },
        body: JSON.stringify(request),
      },
    ]);
    expect(bounds).toEqual([870_000]);
  });

  it('gives a copy-out refusal as data', async () => {
    const refusal = {
      ok: false,
      reason: 'not accepted: copy-out refused: no copy-in was made in this delivery',
      detail: '',
    };
    const request = { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } };
    expect(await harness(200, refusal).h.copyOut(request, TRACEPARENT)).toEqual(refusal);
  });

  // docs/plans/archive/coding-team.md R5, R21: a workspace team's director sends the team's body, and its answer, accepted or
  // refused, names the record's folder the daemon kept.
  it("sends a team's copy-out body and keeps the record's folder of its answer and of its refusal", async () => {
    const outcome = { kind: 'nothing-to-deliver' };
    const record = '/home/u/.asha/coding-team-runs/0123456789abcdef/record';
    const request = { bundle: false, result: 'accepted: converged', record: '/result/record.tar' };
    const { h, sent, bounds } = harness(200, { ok: true, outcome, record });
    expect(await h.copyOut(request, TRACEPARENT)).toEqual({ ok: true, outcome, record });
    expect([sent.map((s) => s.body), bounds]).toEqual([[JSON.stringify(request)], [870_000]]);
    const refusal = {
      ok: false,
      reason: 'not accepted: copy-out refused: the result holds installed package files',
      detail: 'vendored.js',
      record,
    };
    expect(await harness(200, refusal).h.copyOut(request, TRACEPARENT)).toEqual(refusal);
  });

  it.each([
    ['a status other than 200', 400, { error: 'bad_request' }, 'HTTP 400: {"error":"bad_request"}'],
    ['a body that is not JSON', 200, 'not json', 'HTTP 200: not json'],
    ['JSON of another shape', 200, { ok: true }, 'HTTP 200: {"ok":true}'],
    ['a refusal without its detail', 200, { ok: false, reason: 'x' }, 'HTTP 200: {"ok":false,"reason":"x"}'],
  ])('throws HarnessRequestError for %s', async (_case, status, body, said) => {
    const answer = harness(status, body).h.copyIn(TRACEPARENT);
    await expect(answer).rejects.toBeInstanceOf(HarnessRequestError);
    await expect(answer).rejects.toThrow(`harness rejected /agent/v1/repo/copy-in: ${said}`);
  });

  it('throws for a copy-out answer whose outcome has no kind', async () => {
    const request = { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } };
    await expect(harness(200, { ok: true, outcome: {} }).h.copyOut(request, TRACEPARENT)).rejects.toThrow(
      'harness rejected /agent/v1/repo/copy-out: HTTP 200: {"ok":true,"outcome":{}}',
    );
  });

  it('reads the model id from the model list’s first entry, with the token, for requestTimeoutMs', async () => {
    const { h, sent, bounds } = harness(200, { object: 'list', data: [{ id: 'm-1', object: 'model' }] });
    expect(await h.modelId()).toBe('m-1');
    expect(sent).toEqual([
      {
        url: 'http://host.test:1/agent/v1/models',
        method: undefined,
        headers: { authorization: 'Bearer tok' },
        body: undefined,
      },
    ]);
    expect(bounds).toEqual([10_000]);
  });

  it('throws for a model list with no entry', async () => {
    await expect(harness(200, { object: 'list', data: [] }).h.modelId()).rejects.toThrow(
      'harness rejected /agent/v1/models: HTTP 200: {"data":[]}',
    );
  });
});

// docs/plans/archive/coding-team.md R36: the director's install, its body the manager, the inputs and the profile's bound
// alone, waited on for that bound and ROUTE_MARGIN_MS; each stage's answer and a refusal read as the wire gives them.
describe('workspaceInstall: the coding team director’s install route (coding-team R36)', () => {
  const REQUEST = { manager: 'npm', inputs: ['package.json', 'package-lock.json'], timeoutMs: 600_000 } as const;
  const STAGE = { exit: 0, ms: 1_200, output: 'added 3 packages', boundHit: false };

  function installer(status: number, body: unknown) {
    const { fetch, sent } = fakeFetch(status, body);
    const bounds: number[] = [];
    const install = workspaceInstall({
      environment: { harnessUrl: 'http://host.test:1', agentToken: 'tok' },
      fetch,
      requestTimeoutMs: 10_000,
      timeout: (ms) => {
        bounds.push(ms);
        return new AbortController().signal;
      },
    });
    return { install, sent, bounds };
  }

  it('posts the request as JSON with the token, for its bound and 30,000 ms, and gives both stages', async () => {
    const answer = { ok: true, fetch: STAGE, build: { ...STAGE, ms: 4_000 } };
    const { install, sent, bounds } = installer(200, answer);
    expect(await install(REQUEST)).toEqual(answer);
    expect(sent).toEqual([
      {
        url: 'http://host.test:1/agent/v1/workspace/install',
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify(REQUEST),
      },
    ]);
    expect(bounds).toEqual([630_000]);
  });

  it('gives a fetch past its bound with no build, and a refusal, as data', async () => {
    const timedOut = { ok: true, fetch: { exit: null, ms: 600_000, output: '', boundHit: true }, build: null };
    expect(await installer(200, timedOut).install(REQUEST)).toEqual(timedOut);
    const refusal = { ok: false, reason: 'package-lock.json is not a regular file', detail: '' };
    expect(await installer(200, refusal).install(REQUEST)).toEqual(refusal);
  });

  it('throws for a stage of another shape, and for a status other than 200', async () => {
    const bad = { ok: true, fetch: { exit: '0', ms: 1, output: '', boundHit: false }, build: null };
    await expect(installer(200, bad).install(REQUEST)).rejects.toThrow(
      `harness rejected /agent/v1/workspace/install: HTTP 200: ${JSON.stringify(bad)}`,
    );
    const noBuild = { ok: true, fetch: STAGE };
    await expect(installer(200, noBuild).install(REQUEST)).rejects.toThrow(
      `harness rejected /agent/v1/workspace/install: HTTP 200: ${JSON.stringify(noBuild)}`,
    );
    await expect(installer(400, { error: 'body is not valid JSON' }).install(REQUEST)).rejects.toThrow(
      'harness rejected /agent/v1/workspace/install: HTTP 400: {"error":"body is not valid JSON"}',
    );
  });
});

/** Everything a stream gave, as text. */
async function textOf(stream: AsyncIterable<Buffer | string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += String(chunk);
  return out;
}

const OWN = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

describe('nodeTaskSpawn: a task’s program, as its uid, with its environment, stdin closed (R8, R9)', () => {
  it('runs in cwd with exactly the environment given, standard input closed', async () => {
    const child = nodeTaskSpawn(
      process.execPath,
      [
        '-e',
        "let n=0;process.stdin.on('data',d=>n+=d.length).on('end',()=>{console.log(JSON.stringify({cwd:process.cwd(),env:process.env,n}));console.error('err');process.exit(3)})",
      ],
      { ...OWN, cwd: tmpdir(), env: { ASHA_X: '1' } },
    );
    const [out, err, end] = await Promise.all([textOf(child.stdout), textOf(child.stderr), child.exited]);
    const seen = JSON.parse(out) as { cwd: string; env: Record<string, string>; n: number };
    expect(seen.n).toBe(0);
    expect(seen.env['ASHA_X']).toBe('1');
    expect(Object.keys(seen.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING')).toEqual(['ASHA_X']);
    expect([err, end]).toEqual(['err\n', { code: 3, signal: null }]);
  });

  it('kills its program with SIGKILL', async () => {
    const child = nodeTaskSpawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      ...OWN,
      cwd: tmpdir(),
      env: {},
    });
    child.kill();
    expect(await child.exited).toEqual({ code: null, signal: 'SIGKILL' });
  });

  it('settles its end when the program exits, while a process it left still holds its output open', async () => {
    // The program starts a detached child that inherits its stdout, prints the child's pid and exits 0.
    const child = nodeTaskSpawn(
      process.execPath,
      [
        '-e',
        "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:['ignore','inherit','inherit'],detached:true});c.unref();console.log(c.pid);process.exit(0)",
      ],
      { ...OWN, cwd: tmpdir(), env: {} },
    );
    let ended = false;
    let out = '';
    const reading = (async () => {
      for await (const chunk of child.stdout) out += chunk.toString();
      ended = true;
    })();
    expect(await child.exited).toEqual({ code: 0, signal: null });
    await until(() => {
      expect(out).toMatch(/^\d+\n$/);
    });
    expect(ended).toBe(false);
    process.kill(Number(out.trim()), 'SIGKILL');
    await reading;
    expect(ended).toBe(true);
  });

  it('rejects its end when the program cannot be started', async () => {
    const child = nodeTaskSpawn('/nonexistent/program', [], { ...OWN, cwd: tmpdir(), env: {} });
    await expect(child.exited).rejects.toThrow('spawn /nonexistent/program ENOENT');
  });
});

describe('folderTaskBounds: a folder task’s bounds from the context (R4, R8, R14)', () => {
  const folderTask = { callLimit: 40, opencodeBoundMs: 1_800_000, memoryGiB: 4, cpus: 2 };
  const silence = { firstChunkBoundMs: 200_000, idleBoundMs: 60_000 };

  it('takes callLimit and opencodeBoundMs from folderTask, the two silence bounds plus the margin, contextSize and maxTokens', () => {
    expect(LOOP_SILENCE_MARGIN_MS).toBe(5_000);
    expect(folderTaskBounds({ folderTask, ...silence, contextSize: 32_768, maxTokens: 4_096 })).toStrictEqual({
      callLimit: 40,
      opencodeBoundMs: 1_800_000,
      headerTimeoutMs: 205_000,
      chunkTimeoutMs: 65_000,
      contextSize: 32_768,
      maxTokens: 4_096,
    });
  });

  it('carries no chatTimeoutMs, which a loop recipe never names (R4)', () => {
    expect(folderTaskBounds({ folderTask, ...silence, contextSize: 32_768, maxTokens: 4_096 })).not.toHaveProperty(
      'chatTimeoutMs',
    );
  });

  it.each([
    [
      { idleBoundMs: 60_000, contextSize: 32_768, folderTask },
      `{"folderTask":${JSON.stringify(folderTask)},"idleBoundMs":60000,"contextSize":32768}`,
    ],
    [
      { firstChunkBoundMs: 200_000, contextSize: 32_768, folderTask },
      `{"folderTask":${JSON.stringify(folderTask)},"firstChunkBoundMs":200000,"contextSize":32768}`,
    ],
    [{ ...silence, contextSize: 32_768 }, '{"firstChunkBoundMs":200000,"idleBoundMs":60000,"contextSize":32768}'],
    [
      { ...silence, folderTask },
      `{"folderTask":${JSON.stringify(folderTask)},"firstChunkBoundMs":200000,"idleBoundMs":60000}`,
    ],
  ])('throws, naming what the welcome gave, when one is absent: %j', (given, said) => {
    expect(() => folderTaskBounds({ ...given, maxTokens: 4_096 })).toThrow(
      `a folder task needs the welcome's folderTask, firstChunkBoundMs, idleBoundMs and contextSize; it gave ${said}`,
    );
  });
});

describe('nodeFolderTaskDeps: the loop on Node (the build notes’ step by step)', () => {
  const parts = {
    harness: folderTaskHarness({
      environment: { harnessUrl: 'http://host.test:1', agentToken: 't' },
      fetch,
      requestTimeoutMs: 1,
    }),
    shim: { startTask: () => undefined, endTask: () => 0 },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  };

  it('keeps its three parts, spawns with nodeTaskSpawn, and fires a timer unless it is cancelled', async () => {
    const deps = nodeFolderTaskDeps(parts);
    expect([deps.harness, deps.shim, deps.log, deps.spawn]).toEqual([
      parts.harness,
      parts.shim,
      parts.log,
      nodeTaskSpawn,
    ]);
    const fired: string[] = [];
    deps.timer(1, () => fired.push('kept'));
    deps.timer(1, () => fired.push('cancelled'))();
    const before = deps.now();
    await deps.sleep(20);
    expect(fired).toEqual(['kept']);
    expect(deps.now() - before).toBeGreaterThanOrEqual(19);
  });

  it('reads /proc for the processes left of the task’s uid, 1001: none of this test’s, unless it runs as that uid', async () => {
    const left = nodeFolderTaskDeps(parts).processesLeft();
    // The container's Linux has /proc; the Mac the gate runs on has none, and processesOf's readdir says so.
    if (process.platform !== 'linux') {
      await expect(left).rejects.toThrow("ENOENT: no such file or directory, scandir '/proc'");
      return;
    }
    // The Coding Team runs its commands as uid 1001 itself (coding-team R13), so there this very process is one of them.
    if (process.getuid?.() === TASK_UID) expect(await left).toContain(String(process.pid));
    else expect(await left).toEqual([]);
  });
});

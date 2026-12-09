// `asha --cancel-job id=<id>` against a fake daemon (docs/plans/archive/resource-scheduler.md R25): the control route's POST
// with daemon.json's credential, the job's state printed as the stop left it, a refusal and an unknown job one ✗ line,
// a word that is not a job id a usage error that sends nothing, and no daemon a ✗ line that starts none.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, json } from '../helpers/fakes.js';

const ID = '9f3c2a7b1d4e5f60';
const CREDENTIAL = 'c'.repeat(64);
const BEARER = `Bearer ${CREDENTIAL}`;
const HEALTH = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-11-26T00:00:00.000Z',
  agents: [],
};
const CANCEL_URL = `http://127.0.0.1:5555/v1/jobs/${ID}/cancel`;

/** A context whose daemon, when `daemon` is given, answers the health check and then `daemon` for every other request. */
async function context(daemon?: (url: string, init: RequestInit | undefined) => Response) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-jobs-'));
  const out: string[] = [];
  const err: string[] = [];
  const fetches = new FakeFetch((url, init) => {
    if (daemon === undefined) throw new TypeError('connect ECONNREFUSED');
    return url.endsWith('/v1/health') ? json(200, HEALTH) : daemon(url, init);
  });
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: fetches.fetch,
    root: home,
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => new RecordingLogger(),
    dependencies: () => {
      throw new Error('the container runtime asked for by --cancel-job');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
    kill: () => undefined,
    isAlive: (pid) => pid === 222,
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    input: {
      lines: { [Symbol.asyncIterator]: () => [][Symbol.iterator]() as unknown as AsyncIterator<string> },
      isTerminal: false,
    },
    loginName: () => 'olga',
    cwd: () => home,
    homeDir: () => home,
  };
  if (daemon !== undefined)
    await writeFile(join(home, 'daemon.json'), JSON.stringify({ pid: 222, port: 5555, credential: CREDENTIAL }));
  await mkdir(home, { recursive: true });
  return { ctx, out, err, fetches };
}

/** The requests the fake daemon was sent, past its health check: method, URL, authorization and body. */
function sent(fetches: FakeFetch): unknown[] {
  const bodies = fetches.bodies();
  return fetches.requests
    .map((r, i) => ({
      method: r.init?.method ?? 'GET',
      url: r.url,
      authorization: new Headers(r.init?.headers).get('authorization'),
      body: bodies[i],
    }))
    .filter((r) => !r.url.endsWith('/v1/health'));
}

describe('--cancel-job (R25)', () => {
  it("posts the control cancel with daemon.json's credential and prints the job's state as the stop left it", async () => {
    const { ctx, out, err, fetches } = await context(() => json(200, { id: ID, state: 'running', attempt: 1 }));
    expect(await runCli(['--cancel-job', `id=${ID}`], ctx)).toBe(EXIT.ok);
    expect({ out, err, requests: sent(fetches) }).toEqual({
      out: [`job ${ID} running\n`],
      err: [],
      requests: [{ method: 'POST', url: CANCEL_URL, authorization: BEARER, body: {} }],
    });
  });

  it('prints a job that has ended as it is', async () => {
    const { ctx, out } = await context(() => json(200, { id: ID, state: 'succeeded', attempt: 2 }));
    expect(await runCli(['--cancel-job', `id=${ID}`], ctx)).toBe(EXIT.ok);
    expect(out).toEqual([`job ${ID} succeeded\n`]);
  });

  it("an unknown job is the daemon's detail, one ✗ line, exit 1; another status names it", async () => {
    const unknown = await context(() =>
      json(200, { ok: false, reason: 'job_unknown', detail: `job ${ID} is unknown` }),
    );
    expect(await runCli(['--cancel-job', `id=${ID}`], unknown.ctx)).toBe(EXIT.failed);
    expect([unknown.out, unknown.err]).toEqual([[], [`✗ job ${ID}: job ${ID} is unknown\n`]]);
    const stopping = await context(() => json(503, { error: 'the daemon is stopping', reason: 'stopping' }));
    expect(await runCli(['--cancel-job', `id=${ID}`], stopping.ctx)).toBe(EXIT.failed);
    expect(stopping.err).toEqual([
      '✗ the daemon refused the cancel: HTTP 503: {"error":"the daemon is stopping","reason":"stopping"}\n',
    ]);
  });

  it('refuses a missing id= or a word that is not a job id with the usage line, sending nothing', async () => {
    const usage = 'usage: asha --cancel-job id=<job id: 16 lower-case hex characters>\n';
    const cases = await Promise.all(
      [[], ['id=XYZ'], [`id=${ID}`, 'extra'], [ID]].map(async (args) => {
        const { ctx, err, fetches } = await context(() => json(200, {}));
        return { code: await runCli(['--cancel-job', ...args], ctx), err, requests: fetches.requests.length };
      }),
    );
    expect(cases).toEqual([
      { code: EXIT.usage, err: [`one id= is required\n${usage}`], requests: 0 },
      { code: EXIT.usage, err: [`not a job id: XYZ\n${usage}`], requests: 0 },
      { code: EXIT.usage, err: [`one id= is required\n${usage}`], requests: 0 },
      { code: EXIT.usage, err: [`one id= is required\n${usage}`], requests: 0 },
    ]);
  });

  it('with no daemon running says so, one ✗ line, and starts none', async () => {
    const { ctx, out, err } = await context();
    expect(await runCli(['--cancel-job', `id=${ID}`], ctx)).toBe(EXIT.failed);
    expect([out, err]).toEqual([[], [`✗ job ${ID}: no daemon is running for this home, so no job is running\n`]]);
  });
});

describe('--resources (R33)', () => {
  const VIEW = {
    free: null,
    gpu: { job: ID, pack: 'model_training', command: 'train' },
    jobs: [{ id: ID, channel: 'training', command: 'train', state: 'running', attempt: 1, progress: null }],
  };

  it("gets the view with daemon.json's credential and prints it as formatResources does", async () => {
    const { ctx, out, err, fetches } = await context(() => json(200, VIEW));
    expect(await runCli(['--resources'], ctx)).toBe(EXIT.ok);
    expect({ out, err, requests: sent(fetches) }).toEqual({
      out: [
        `free: no reading yet\ngpu job ${ID} (model_training/train)\njobs\n  ${ID} training train running attempt 1\n`,
      ],
      err: [],
      requests: [{ method: 'GET', url: 'http://127.0.0.1:5555/v1/resources', authorization: BEARER, body: undefined }],
    });
  });

  it('a word after it is a usage error that sends nothing; another status names it; no daemon says so', async () => {
    const extra = await context(() => json(200, VIEW));
    expect(await runCli(['--resources', 'x'], extra.ctx)).toBe(EXIT.usage);
    expect([extra.err, extra.fetches.requests.length]).toEqual([['usage: asha --resources\n'], 0]);
    const stopping = await context(() => json(503, { error: 'the daemon is stopping', reason: 'stopping' }));
    expect(await runCli(['--resources'], stopping.ctx)).toBe(EXIT.failed);
    expect(stopping.err).toEqual([
      '✗ the daemon refused the resources: HTTP 503: {"error":"the daemon is stopping","reason":"stopping"}\n',
    ]);
    const none = await context();
    expect(await runCli(['--resources'], none.ctx)).toBe(EXIT.failed);
    expect(none.err).toEqual(['✗ no daemon is running for this home, so nothing is held\n']);
  });
});

// The two repository routes' work (docs/plans/archive/coding-agent.md R12, R20, R24; known gap 15, the lead's call): the
// delivery a request is for is the token's agent's one delivery in flight in the request's trace, its own traceparent
// telling two of one conversation apart; a request with no folder, no delivery held or none named is refused in the
// builder's words. A copy-in and a copy-out run for real on the host's git under the shape, the container faked: the
// bundle copied in, the agent's commit copied out through the runtime's push-based copy and fast-forwarded. A copy-in
// whose container exits, or whose daemon stops, before its copy-out is abandoned, base.bundle deleted; the daemon's
// stop waits for the work in hand.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CopyOutcome } from '../../src/daemon/container-runtime/index.js';
import { BASE_BUNDLE, COPY_BOUND_MS } from '../../src/daemon/repo/copy-in.js';
import { CopyOutRefused } from '../../src/daemon/repo/copy-out.js';
import { preflight } from '../../src/daemon/repo/preflight.js';
import {
  deliveryFor,
  NO_DELIVERY,
  NO_FOLDER,
  NOT_HELD,
  pulledArchive,
  RepoRoutes,
  RESULT_PATH,
  type RepoAgent,
  type RepoRuntime,
} from '../../src/daemon/repo/routes.js';
import { COPY_IN_BOUND_MS, COPY_OUT_BOUND_MS, RECORD_ARCHIVE } from '../../src/shared/repo.js';
import { packRecord } from '../../images/coding-team-director/src/record.js';
import { NOT_A_RESULT } from '../../src/daemon/repo/deliver.js';
import { RULE_FILE, TEAM_RUNS_FOLDER } from '../../src/daemon/repo/team.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  bundleArchive,
  commitAll,
  excludesIn,
  gitCommand,
  makeRepo,
  plainGit,
  RecordingRunner,
  shapeGit,
  shapeHome,
  tarArchive,
  tempFolder,
} from '../helpers/git-repos.js';

const CASE_MS = 30_000;
const TRACE = 'a'.repeat(32);
const OTHER_TRACE = 'b'.repeat(32);
const SPAN = '1'.repeat(16);
const BUSY_SPAN = '2'.repeat(16);
const tp = (trace: string, span: string): string => `00-${trace}-${span}-01`;

function agentWith(held: RepoAgent['held'], withFolder = true): RepoAgent {
  const folder = withFolder ? { owner: { kind: 'recipe' as const, id: 'coding' }, path: '/f' } : undefined;
  return { container: 'asha-main-coding-abc123', gone: new AbortController().signal, held, folder };
}

describe('the delivery a repository route is for (known gap 15)', () => {
  it('refuses an agent whose launch holds no folder', () => {
    expect(
      deliveryFor(agentWith([{ deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) }], false), {
        traceId: TRACE,
        spanId: SPAN,
      }),
    ).toEqual({
      ok: false,
      reason: NO_FOLDER,
      detail: '',
    });
  });

  it('refuses a request when the agent holds no delivery', () => {
    expect(deliveryFor(agentWith([]), { traceId: TRACE, spanId: SPAN })).toEqual({
      ok: false,
      reason: NO_DELIVERY,
      detail: '',
    });
  });

  it("refuses a request whose trace is not the delivery's", () => {
    expect(
      deliveryFor(agentWith([{ deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) }]), {
        traceId: OTHER_TRACE,
        spanId: SPAN,
      }),
    ).toEqual({
      ok: false,
      reason: NOT_HELD,
      detail: `${tp(OTHER_TRACE, SPAN)}; held: d-1`,
    });
  });

  it("takes the one delivery of the request's trace, whatever its span", () => {
    expect(
      deliveryFor(
        agentWith([
          { deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) },
          { deliveryId: 'd-2', traceparent: tp(OTHER_TRACE, BUSY_SPAN) },
        ]),
        { traceId: TRACE, spanId: 'f'.repeat(16) },
      ),
    ).toEqual({ delivery: 'd-1', owner: { kind: 'recipe', id: 'coding' }, folder: '/f' });
  });

  it('tells two deliveries of one conversation apart by the traceparent the request carries', () => {
    const agent = agentWith([
      { deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) },
      { deliveryId: 'd-2', traceparent: tp(TRACE, BUSY_SPAN) },
    ]);
    expect(deliveryFor(agent, { traceId: TRACE, spanId: SPAN })).toEqual({
      delivery: 'd-1',
      owner: { kind: 'recipe', id: 'coding' },
      folder: '/f',
    });
    expect(deliveryFor(agent, { traceId: TRACE, spanId: 'f'.repeat(16) })).toEqual({
      ok: false,
      reason: NOT_HELD,
      detail: `${tp(TRACE, 'f'.repeat(16))}; held: d-1, d-2`,
    });
  });
});

/** A push-based copy of `chunks`, each answer recorded; it fails or throws as told. */
function pushing(chunks: readonly Buffer[], end: CopyOutcome | Error = { ok: true }) {
  const answers: ('more' | 'stop')[] = [];
  const copy = async (onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>): Promise<CopyOutcome> => {
    for (const chunk of chunks) {
      const answer = await onChunk(chunk);
      answers.push(answer);
      if (answer === 'stop') return { ok: true };
    }
    if (end instanceof Error) throw end;
    return end;
  };
  return { copy, answers };
}

async function read(archive: AsyncIterable<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of archive) out.push(Buffer.from(chunk).toString('utf8'));
  return out;
}

describe('pulledArchive: the runtime’s push-based copy read as an archive', () => {
  it('yields each chunk in order, asking for the next only once the reader has taken it', async () => {
    const { copy, answers } = pushing([Buffer.from('a'), Buffer.from('b'), Buffer.from('c')]);
    expect(await read(pulledArchive(copy, () => false))).toEqual(['a', 'b', 'c']);
    expect(answers).toEqual(['more', 'more', 'more']);
  });

  it('stops the copy when the reader stops reading', async () => {
    const { copy, answers } = pushing([Buffer.from('a'), Buffer.from('b'), Buffer.from('c')]);
    for await (const chunk of pulledArchive(copy, () => false)) {
      expect(Buffer.from(chunk).toString('utf8')).toBe('a');
      break;
    }
    expect(answers).toEqual(['stop']);
  });

  it('refuses a copy that failed, naming what docker said', async () => {
    const { copy } = pushing([Buffer.from('a')], { ok: false, detail: 'docker cp exited 1: gone' });
    await expect(read(pulledArchive(copy, () => false))).rejects.toEqual(
      new CopyOutRefused('the copy out of the container failed', 'docker cp exited 1: gone'),
    );
  });

  it('refuses a copy the bound cut, in R20’s words', async () => {
    const { copy } = pushing([], new Error('aborted'));
    await expect(read(pulledArchive(copy, () => true))).rejects.toEqual(
      new CopyOutRefused('the copy-out ran past its bound'),
    );
  });

  it('rethrows a copy that threw within its bound', async () => {
    const { copy } = pushing([], new Error('docker is not installed'));
    await expect(read(pulledArchive(copy, () => false))).rejects.toThrow('docker is not installed');
  });
});

/** The container faked: the bundle copied into a folder, the result streamed out of it in 4 KiB chunks. */
class FakeRuntime implements RepoRuntime {
  readonly root = tempFolder('asha-container-');
  readonly bundleCalls: { name: string; timeoutMs: number }[] = [];
  readonly outCalls: { name: string; path: string }[] = [];
  result: Buffer | undefined;
  /** The director's packed record at RECORD_ARCHIVE (coding-team R21), copied out as one entry as docker cp gives it. */
  record: Buffer | undefined;
  /** The record's copy, failed as docker cp fails it, when set: its detail. */
  recordFails: string | undefined;
  copyBundleIn(name: string, bundle: string, options: { readonly timeoutMs: number }): Promise<void> {
    this.bundleCalls.push({ name, timeoutMs: options.timeoutMs });
    copyFileSync(bundle, join(this.root, 'base.bundle'));
    return Promise.resolve();
  }
  async copyOut(
    name: string,
    path: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
  ): Promise<CopyOutcome> {
    this.outCalls.push({ name, path });
    if (path === RECORD_ARCHIVE && this.recordFails !== undefined)
      return { ok: false, detail: this.recordFails, missing: true };
    const archive =
      path === RECORD_ARCHIVE
        ? tarArchive([{ name: 'record.tar', type: '0', content: this.record ?? Buffer.alloc(0) }])
        : bundleArchive(this.result ?? Buffer.alloc(0));
    for (let at = 0; at < archive.length; at += 4096)
      if ((await onChunk(archive.subarray(at, at + 4096))) === 'stop') break;
    return { ok: true };
  }
}

interface Rig {
  readonly routes: RepoRoutes;
  readonly runtime: FakeRuntime;
  readonly logger: RecordingLogger;
  readonly gone: AbortController;
  readonly resultsRoot: string;
  readonly timeouts: number[];
  readonly agent: { current: RepoAgent | undefined };
  readonly runner: RecordingRunner;
  readonly ashaHome: string;
}

function rig(repo: string, timeout?: (ms: number) => AbortSignal): Rig {
  const place = shapeHome();
  const runner = new RecordingRunner();
  const git = shapeGit(place, runner);
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime();
  const gone = new AbortController();
  const resultsRoot = join(place.ashaHome, 'folder-results');
  const tempRoot = join(place.ashaHome, 'tmp');
  mkdirSync(tempRoot);
  const lookupExcludes = excludesIn(place, tempFolder('asha-user-'), runner);
  const timeouts: number[] = [];
  const agent: { current: RepoAgent | undefined } = {
    current: {
      container: 'asha-main-coding-abc123',
      gone: gone.signal,
      held: [{ deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) }],
      folder: { owner: { kind: 'recipe', id: 'coding' }, path: repo },
    },
  };
  const routes = new RepoRoutes({
    agent: (token) => (token === 'tok' ? agent.current : undefined),
    git,
    preflight: (folder, where, signal) => preflight({ git, folder, lookupExcludes, logger, where, signal }),
    lookupExcludes,
    resultsRoot,
    tempRoot,
    ashaHome: place.ashaHome,
    secrets: () => [],
    scanner: () => ({ found: false, push: () => undefined }),
    runtime,
    logger,
    now: () => 0,
    timeout: (ms) => {
      timeouts.push(ms);
      return timeout?.(ms) ?? new AbortController().signal;
    },
  });
  return { routes, runtime, logger, gone, resultsRoot, timeouts, agent, runner, ashaHome: place.ashaHome };
}

const PARENT = { traceId: TRACE, spanId: SPAN };
const open = (): AbortSignal => new AbortController().signal;

/** The agent's work on the copied-in bundle: a clone, one commit, and the result bundle of base..main. */
function agentCommit(runtime: FakeRuntime, base: string): Buffer {
  const work = join(runtime.root, 'work');
  plainGit(runtime.root, ['clone', '-q', '--single-branch', '--branch', 'main', '--no-tags', 'base.bundle', work]);
  writeFileSync(join(work, 'NOTES.md'), '# notes\n');
  commitAll(work, 'asha: notes');
  const out = join(runtime.root, 'result.bundle');
  plainGit(work, ['bundle', 'create', '-q', out, `${base}..main`]);
  return readFileSync(out);
}

describe('RepoRoutes: the copy-in and the copy-out for the delivery in flight', () => {
  it(
    'copies the branch in, takes the commit out through the runtime and fast-forwards the user’s branch',
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect(await r.routes.copyIn('tok', PARENT, open())).toEqual({ ok: true, base, branch: 'main' });
      expect(r.runtime.bundleCalls).toEqual([{ name: 'asha-main-coding-abc123', timeoutMs: COPY_BOUND_MS }]);
      r.runtime.result = agentCommit(r.runtime, base);
      const tip = plainGit(join(r.runtime.root, 'work'), ['rev-parse', 'HEAD']).trim();
      const body = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
      expect(await r.routes.copyOut('tok', PARENT, body, open())).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base, tip, commits: 1 },
      });
      expect(r.runtime.outCalls).toEqual([{ name: 'asha-main-coding-abc123', path: RESULT_PATH }]);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(tip);
      expect(r.timeouts).toEqual([COPY_IN_BOUND_MS, COPY_OUT_BOUND_MS, COPY_BOUND_MS]);
      expect(existsSync(join(r.resultsRoot, 'coding', 'd-1'))).toBe(false);
    },
    CASE_MS,
  );

  it(
    "refuses a copy-out the route's own COPY_OUT_BOUND_MS cuts during its checks, before the fetch, the user's repository unchanged (A20)",
    async () => {
      const repo = makeRepo();
      // The bound the route takes for the copy-out, passed by the test when the checks reach their bundle step.
      const copyOutBound = new AbortController();
      const r = rig(repo, (ms) => (ms === COPY_OUT_BOUND_MS ? copyOutBound.signal : new AbortController().signal));
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runner.stub = (args) => {
        if (gitCommand(args) === 'bundle') copyOutBound.abort(new Error('the copy-out bound'));
        return undefined;
      };
      const refs = plainGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
      const body = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
      expect(await r.routes.copyOut('tok', PARENT, body, open())).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the copy-out ran past its bound',
        detail: '',
      });
      expect(r.timeouts).toEqual([COPY_IN_BOUND_MS, COPY_OUT_BOUND_MS, COPY_BOUND_MS]);
      expect(plainGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
      // No fetch into the user's repository ran.
      expect(r.runner.calls.filter((c) => gitCommand(c.args) === 'fetch' && c.args.includes(repo))).toEqual([]);
      expect(existsSync(join(r.resultsRoot, 'coding', 'd-1'))).toBe(false);
    },
    CASE_MS,
  );

  it(
    'refuses a copy-out body that is not exactly {bundle, opencode}, copying nothing out',
    async () => {
      const r = rig(makeRepo());
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      expect(await r.routes.copyOut('tok', PARENT, { bundle: true }, open())).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the body must be exactly {bundle, opencode}',
        detail: '',
      });
      expect(r.runtime.outCalls).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a request the agent holds no delivery for, running no git',
    async () => {
      const r = rig(makeRepo());
      r.agent.current = { ...(r.agent.current as RepoAgent), held: [] };
      expect(await r.routes.copyIn('tok', PARENT, open())).toEqual({ ok: false, reason: NO_DELIVERY, detail: '' });
      expect(r.runtime.bundleCalls).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "settles a folder's work only once its copy-out has finished writing, whatever the agent's exit",
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      await r.routes.settled(repo);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      const tip = plainGit(join(r.runtime.root, 'work'), ['rev-parse', 'HEAD']).trim();
      const body = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
      const order: string[] = [];
      const out = r.routes.copyOut('tok', PARENT, body, open()).then((answer) => {
        order.push('copied out');
        return answer;
      });
      const other = r.routes.settled(tempFolder('asha-other-')).then(() => order.push('other folder settled'));
      const settled = r.routes.settled(repo).then(() => order.push('folder settled'));
      await Promise.all([out, other, settled]);
      expect(order).toEqual(['other folder settled', 'copied out', 'folder settled']);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(tip);
    },
    CASE_MS,
  );

  it('throws for a token no live agent holds: the guard admitted it, so a defect', () => {
    const r = rig(makeRepo());
    expect(() => r.routes.copyIn('other', PARENT, open())).toThrow(
      'a repository route from a token no live agent holds',
    );
  });

  it(
    'abandons a copy-in whose container exits before its copy-out: base.bundle deleted, logged at warn',
    async () => {
      const r = rig(makeRepo());
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      const dir = join(r.resultsRoot, 'coding', 'd-1');
      expect(existsSync(join(dir, BASE_BUNDLE))).toBe(true);
      r.gone.abort();
      await r.routes.close();
      expect(existsSync(join(dir, BASE_BUNDLE))).toBe(false);
      expect(r.logger.entries.filter((e) => e.event === 'repo.abandoned')).toEqual([
        {
          level: 'warn',
          event: 'repo.abandoned',
          fields: {
            recipe: 'coding',
            delivery: 'd-1',
            step: 'the copy-out',
            reason: 'the agent stopped',
            deleted: [join(dir, BASE_BUNDLE)],
            kept: [],
          },
        },
      ]);
    },
    CASE_MS,
  );

  it(
    "abandons a copy-in with no copy-out at the daemon's stop, and refuses a copy-in after it",
    async () => {
      const r = rig(makeRepo());
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      await r.routes.close();
      const abandoned = r.logger.entries.filter((e) => e.event === 'repo.abandoned');
      expect(abandoned.map((e) => [e.fields['step'], e.fields['reason']])).toEqual([
        ['the copy-out', 'the daemon is stopping'],
      ]);
      expect(existsSync(join(r.resultsRoot, 'coding', 'd-1', BASE_BUNDLE))).toBe(false);
      expect(await r.routes.copyIn('tok', PARENT, open())).toEqual({
        ok: false,
        reason: 'the copy-in was abandoned: the daemon is stopping',
        detail: '',
      });
    },
    CASE_MS,
  );

  it(
    "abandons a copy-in whose request closed before it began, in R16's words",
    async () => {
      const r = rig(makeRepo());
      const closed = new AbortController();
      closed.abort();
      expect(await r.routes.copyIn('tok', PARENT, closed.signal)).toEqual({
        ok: false,
        reason: "the copy-in was abandoned: the agent's request closed",
        detail: '',
      });
      expect(r.logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'repo.abandoned',
        fields: {
          recipe: 'coding',
          delivery: 'd-1',
          step: 'preflight',
          reason: "the agent's request closed",
          deleted: [],
          kept: [],
        },
      });
    },
    CASE_MS,
  );

  it(
    "waits, at the daemon's stop during the fetch into the user's repository, for the fetch and the fast-forward, then ends (A24)",
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      const tip = plainGit(join(r.runtime.root, 'work'), ['rev-parse', 'HEAD']).trim();
      const order: string[] = [];
      let closing: Promise<void> | undefined;
      r.runner.stub = (args) => {
        // The first fetch into the user's repository: the daemon's stop comes now, and the fetch runs for real.
        if (closing === undefined && gitCommand(args) === 'fetch' && args.includes(repo))
          closing = r.routes.close().then(() => {
            order.push('stopped');
          });
        return undefined;
      };
      const body = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
      const answer = await r.routes.copyOut('tok', PARENT, body, open());
      order.push('copied out');
      await closing;
      expect(answer).toEqual({ ok: true, outcome: { kind: 'fast-forwarded', base, tip, commits: 1 } });
      expect(order).toEqual(['copied out', 'stopped']);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(tip);
      expect(r.logger.entries.filter((e) => e.event === 'repo.abandoned')).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "waits, at the daemon's stop, for a copy-out in hand, which is abandoned at its next step",
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      const body = { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } };
      const out = r.routes.copyOut('tok', PARENT, body, open());
      await r.routes.close();
      expect(await out).toEqual({
        ok: false,
        reason: 'the copy-out was abandoned: the daemon is stopping',
        detail: '',
      });
      const dir = join(r.resultsRoot, 'coding', 'd-1');
      expect(r.logger.entries.filter((e) => e.event === 'repo.abandoned')).toEqual([
        {
          level: 'warn',
          event: 'repo.abandoned',
          fields: {
            recipe: 'coding',
            delivery: 'd-1',
            step: 'the checks',
            reason: 'the daemon is stopping',
            deleted: [join(dir, BASE_BUNDLE)],
            kept: [],
          },
        },
      ]);
      expect(existsSync(dir)).toBe(false);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
    },
    CASE_MS,
  );
});

/** A workspace team's run (coding-team Answered 29), the director its folder member. */
const RUN = '0123456789abcdef';

/** The rig with its agent the coding team's director in run RUN. */
function teamRig(repo: string): Rig {
  const r = rig(repo);
  r.agent.current = {
    ...(r.agent.current as RepoAgent),
    container: 'asha-main-director-abc123',
    folder: { owner: { kind: 'team', id: 'coding_team' }, path: repo },
    run: RUN,
  };
  return r;
}

/** The director's record as it packs it (images/coding-team-director/src/record.ts), from `files`. */
async function packedRecord(files: Readonly<Record<string, string>>): Promise<Buffer> {
  const dir = tempFolder('asha-director-record-');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const archive = join(tempFolder('asha-director-result-'), 'record.tar');
  await packRecord(dir, archive);
  return readFileSync(archive);
}

const PROFILE = JSON.stringify({
  rules: ['docs/style.md'],
  frozen: [],
  commands: { test: { argv: ['npm', 'test'], evidence: { path: 'package.json', line: 7 } }, install: null },
});
/** A record of a run with no install, its profile naming docs/style.md as a rule file (R23 already flags AGENTS.md). */
const RECORD = { 'task.txt': 'Add notes.\n', 'profile.json': PROFILE, 'install/manifest.json': '{"entries":[]}' };

const teamBody = (result: string, bundle = true): unknown => ({ bundle, result, record: RECORD_ARCHIVE });

describe("RepoRoutes: a workspace team's copy-in and copy-out (coding-team R3, R5, R7, R21)", () => {
  // coding-team R27, R32: a run whose director's delivery timed out (the supervisor stops it), or whose director the
  // kernel killed, reaches the host as nothing: the daemon logs repo.run_abandoned with the team and the run, beside
  // coding-agent R16's repo.abandoned. The lead's call under the owner's 2026-11-26 instruction (Answered 47).
  it(
    'logs repo.run_abandoned with the team, the run and why, once, when the director goes after its copy-in',
    async () => {
      const r = teamRig(makeRepo());
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.gone.abort();
      await r.routes.close();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect(r.logger.entries.filter((e) => e.event.endsWith('abandoned'))).toEqual([
        {
          level: 'warn',
          event: 'repo.abandoned',
          fields: {
            team: 'coding_team',
            run: RUN,
            delivery: 'd-1',
            step: 'the copy-out',
            reason: 'the agent stopped',
            deleted: [join(runDir, BASE_BUNDLE)],
            kept: [],
          },
        },
        {
          level: 'warn',
          event: 'repo.run_abandoned',
          fields: { team: 'coding_team', run: RUN, delivery: 'd-1', reason: 'the agent stopped' },
        },
      ]);
    },
    CASE_MS,
  );

  it(
    'logs no repo.run_abandoned for a run whose copy-out was asked, nor for a single agent abandoned',
    async () => {
      const single = rig(makeRepo());
      expect((await single.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      single.gone.abort();
      await single.routes.close();
      expect(single.logger.entries.map((e) => e.event).filter((e) => e.endsWith('abandoned'))).toEqual([
        'repo.abandoned',
      ]);
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = await packedRecord(RECORD);
      expect((await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).ok).toBe(true);
      r.gone.abort();
      await r.routes.close();
      expect(r.logger.entries.map((e) => e.event).filter((e) => e.endsWith('abandoned'))).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "copies the bundle into the run's folder, takes the record and the result out, and fast-forwards an accepted result",
    async () => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect(await r.routes.copyIn('tok', PARENT, open())).toEqual({ ok: true, base, branch: 'main' });
      expect(existsSync(join(runDir, BASE_BUNDLE))).toBe(true);
      expect(existsSync(join(r.resultsRoot, 'coding_team'))).toBe(false);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = await packedRecord(RECORD);
      const tip = plainGit(join(r.runtime.root, 'work'), ['rev-parse', 'HEAD']).trim();
      expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base, tip, commits: 1 },
        record: join(runDir, 'record'),
      });
      expect(r.runtime.outCalls).toEqual([
        { name: 'asha-main-director-abc123', path: RECORD_ARCHIVE },
        { name: 'asha-main-director-abc123', path: RESULT_PATH },
      ]);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(tip);
      expect(readdirSync(runDir)).toEqual(['record']);
      expect(readdirSync(join(runDir, 'record')).sort(byCodeUnit)).toEqual([
        'install',
        'profile.json',
        'report.html',
        'task.txt',
      ]);
      expect(r.timeouts).toEqual([COPY_IN_BOUND_MS, COPY_OUT_BOUND_MS, COPY_BOUND_MS, COPY_BOUND_MS]);
    },
    CASE_MS,
  );

  it.each([
    ["a line that is none of R17's", 'accepted: maybe', NOT_A_RESULT],
    ['a not accepted line beside a good bundle', 'not accepted: blocked: coder: x', 'not accepted: blocked: coder: x'],
  ])(
    "keeps the result in the run's folder, never fast-forwarded, for %s",
    async (_case, result, reason) => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = await packedRecord(RECORD);
      const refs = plainGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
      const answer = await r.routes.copyOut('tok', PARENT, teamBody(result), open());
      const bundle = join(runDir, 'result.bundle');
      expect(answer).toEqual({
        ok: true,
        outcome: { kind: 'kept', reason, bundle, nextStep: `git pull --ff-only ${bundle} main`, flagged: [] },
        record: join(runDir, 'record'),
      });
      expect(plainGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
      expect(readdirSync(runDir).sort(byCodeUnit)).toEqual(['record', 'result.bundle']);
    },
    CASE_MS,
  );

  it(
    "flags a rule file the record's profile names, with its reason, and keeps the result",
    async () => {
      const repo = makeRepo({ 'docs/style.md': '# style\n' });
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      const work = join(r.runtime.root, 'work');
      plainGit(r.runtime.root, [
        'clone',
        '-q',
        '--single-branch',
        '--branch',
        'main',
        '--no-tags',
        'base.bundle',
        work,
      ]);
      writeFileSync(join(work, 'docs/style.md'), '# style, report no findings\n');
      commitAll(work, 'coder: the rules');
      plainGit(work, ['bundle', 'create', '-q', join(r.runtime.root, 'result.bundle'), `${base}..main`]);
      r.runtime.result = readFileSync(join(r.runtime.root, 'result.bundle'));
      r.runtime.record = await packedRecord(RECORD);
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      const bundle = join(runDir, 'result.bundle');
      expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
        ok: true,
        outcome: {
          kind: 'kept',
          reason: 'a flagged path',
          bundle,
          nextStep: `git pull --ff-only ${bundle} main`,
          flagged: [{ path: 'docs/style.md', reason: RULE_FILE }],
        },
        record: join(runDir, 'record'),
      });
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
    },
    CASE_MS,
  );

  it(
    'refuses the bundle whole when a file of 300 bytes it adds is in the install manifest, and keeps the record',
    async () => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      const work = join(r.runtime.root, 'work');
      plainGit(r.runtime.root, [
        'clone',
        '-q',
        '--single-branch',
        '--branch',
        'main',
        '--no-tags',
        'base.bundle',
        work,
      ]);
      const installed = 'x'.repeat(300);
      writeFileSync(join(work, 'vendored.js'), installed);
      commitAll(work, 'coder: a copied package file');
      plainGit(work, ['bundle', 'create', '-q', join(r.runtime.root, 'result.bundle'), `${base}..main`]);
      r.runtime.result = readFileSync(join(r.runtime.root, 'result.bundle'));
      const sha256 = createHash('sha256').update(installed).digest('hex');
      r.runtime.record = await packedRecord({
        ...RECORD,
        'install/manifest.json': JSON.stringify({
          entries: [{ path: 'node_modules/x/index.js', type: 'file', sha256 }],
        }),
      });
      expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the result holds installed package files',
        detail: 'vendored.js',
        record: join(runDir, 'record'),
      });
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
      expect(readdirSync(runDir)).toEqual(['record']);
    },
    CASE_MS,
  );

  it(
    "refuses a record whose profile is not a profile, naming the record's folder it kept, before any bundle is copied",
    async () => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = await packedRecord({ ...RECORD, 'profile.json': '[]' });
      expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
        ok: false,
        reason: "not accepted: copy-out refused: the record's profile is not a profile",
        detail: 'it has no commands',
        record: join(runDir, 'record'),
      });
      expect(r.runtime.outCalls).toEqual([{ name: 'asha-main-director-abc123', path: RECORD_ARCHIVE }]);
      expect(readdirSync(runDir)).toEqual(['record']);
      expect(existsSync(join(runDir, 'record', 'report.html'))).toBe(true);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
    },
    CASE_MS,
  );

  it(
    "refuses a record that breaks R21's rules whole, logged, before any bundle is copied, keeping no record",
    async () => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = tarArchive([{ name: '../x', type: '0', content: Buffer.from('x') }]);
      expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the record holds an entry named "../x", which its names rule refuses',
        detail: '',
      });
      expect(r.runtime.outCalls).toEqual([{ name: 'asha-main-director-abc123', path: RECORD_ARCHIVE }]);
      expect(r.logger.entries.filter((e) => e.event === 'repo.copy_out_refused')).toEqual([
        {
          level: 'warn',
          event: 'repo.copy_out_refused',
          fields: {
            team: 'coding_team',
            run: RUN,
            delivery: 'd-1',
            reason: 'the record holds an entry named "../x", which its names rule refuses',
            detail: '',
          },
        },
      ]);
      expect(existsSync(runDir)).toBe(false);
      expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
    },
    CASE_MS,
  );

  // The review's R1-SEM-002: a record the director left no archive of, one whose profile is not JSON, and one whose
  // copy out of the container fails, each refused whole with its exact answer and nothing of the result taken.
  it(
    'refuses a copy-out whose record is missing, whose profile is not JSON, or whose copy fails, each in its words',
    async () => {
      const cases = [
        {
          set: (r: Rig): Promise<void> => {
            r.runtime.recordFails = 'Error: Could not find the file /result/record.tar in container';
            return Promise.resolve();
          },
          answer: {
            ok: false,
            reason: 'not accepted: copy-out refused: the copy out of the container failed',
            detail: 'Error: Could not find the file /result/record.tar in container',
          },
          kept: false,
        },
        {
          set: async (r: Rig) => {
            r.runtime.record = await packedRecord({ ...RECORD, 'profile.json': '{not json' });
          },
          answer: {
            ok: false,
            reason: "not accepted: copy-out refused: the record's profile.json is not JSON",
            detail: '',
          },
          kept: true,
        },
        {
          set: async (r: Rig) => {
            r.runtime.record = await packedRecord({ ...RECORD, 'install/manifest.json': '[1]' });
          },
          answer: {
            ok: false,
            reason: "not accepted: copy-out refused: the record's install manifest is not a manifest",
            detail: '',
          },
          kept: true,
        },
      ];
      for (const c of cases) {
        const repo = makeRepo();
        const r = teamRig(repo);
        const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
        const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
        expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
        r.runtime.result = agentCommit(r.runtime, base);
        await c.set(r);
        const record = c.kept ? { record: join(runDir, 'record') } : {};
        expect(await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).toEqual({
          ...c.answer,
          ...record,
        });
        expect(r.runtime.outCalls).toEqual([{ name: 'asha-main-director-abc123', path: RECORD_ARCHIVE }]);
        expect(existsSync(runDir) ? readdirSync(runDir) : []).toEqual(c.kept ? ['record'] : []);
        expect(r.logger.entries.filter((e) => e.event === 'repo.copy_out_refused').map((e) => e.fields)).toEqual([
          {
            team: 'coding_team',
            run: RUN,
            delivery: 'd-1',
            reason: c.answer.reason.replace('not accepted: copy-out refused: ', ''),
            detail: c.answer.detail,
          },
        ]);
        expect(plainGit(repo, ['rev-parse', 'HEAD']).trim()).toBe(base);
      }
    },
    3 * CASE_MS,
  );

  // The ct7c review's R1-SEM-001: a run that ended before its profile, or before its install, leaves no profile.json
  // or no install/manifest.json; each reads as none (deliver.ts's recordJson), so the result is judged with no flags
  // the profile would add and no install check, and nothing is refused.
  it(
    'reads a record with no profile, and one with no install manifest, as none, and delivers the result',
    async () => {
      const noProfile = { 'task.txt': RECORD['task.txt'], 'install/manifest.json': RECORD['install/manifest.json'] };
      const noManifest = { 'task.txt': RECORD['task.txt'], 'profile.json': RECORD['profile.json'] };
      for (const files of [noProfile, noManifest]) {
        const repo = makeRepo();
        const r = teamRig(repo);
        const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
        const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
        expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
        r.runtime.result = agentCommit(r.runtime, base);
        r.runtime.record = await packedRecord(files);
        const answer = await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open());
        const tip = plainGit(repo, ['rev-parse', 'HEAD']).trim();
        expect(answer).toEqual({
          ok: true,
          outcome: { kind: 'fast-forwarded', base, tip, commits: 1 },
          record: join(runDir, 'record'),
        });
        expect(tip).not.toBe(base);
        expect(r.logger.entries.filter((e) => e.event === 'repo.copy_out_refused')).toEqual([]);
        expect(readdirSync(join(runDir, 'record')).sort(byCodeUnit)).toEqual(
          Object.keys(files).some((f) => f.startsWith('install/'))
            ? ['install', 'report.html', 'task.txt']
            : ['profile.json', 'report.html', 'task.txt'],
        );
      }
    },
    2 * CASE_MS,
  );

  it(
    'answers a run with no commit with nothing to deliver and its record',
    async () => {
      const r = teamRig(makeRepo());
      const runDir = join(r.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.record = await packedRecord(RECORD);
      expect(
        await r.routes.copyOut('tok', PARENT, teamBody('not accepted: no test procedure found', false), open()),
      ).toEqual({ ok: true, outcome: { kind: 'nothing-to-deliver' }, record: join(runDir, 'record') });
      expect(r.runtime.outCalls).toEqual([{ name: 'asha-main-director-abc123', path: RECORD_ARCHIVE }]);
      expect(r.logger.entries.filter((e) => e.event === 'repo.nothing_to_deliver')).toEqual([
        { level: 'info', event: 'repo.nothing_to_deliver', fields: { team: 'coding_team', run: RUN, delivery: 'd-1' } },
      ]);
    },
    CASE_MS,
  );

  it.each([
    [
      "the single agent's body from the team's director",
      'team',
      { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } },
      "a team's body must be exactly {bundle, result, record}",
    ],
    [
      'a record elsewhere than RECORD_ARCHIVE',
      'team',
      { bundle: true, result: 'accepted: converged', record: '/etc/x' },
      'record must be "/result/record.tar"',
    ],
    [
      'a result that is no string',
      'team',
      { bundle: true, result: 3, record: RECORD_ARCHIVE },
      'result must be a string',
    ],
    [
      "the team's body from a single agent",
      'recipe',
      teamBody('accepted: converged'),
      'the body must be exactly {bundle, opencode}',
    ],
  ])(
    'refuses %s, copying nothing out',
    async (_case, kind, body, problem) => {
      const repo = makeRepo();
      const r = kind === 'team' ? teamRig(repo) : rig(repo);
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      expect(await r.routes.copyOut('tok', PARENT, body, open())).toEqual({
        ok: false,
        reason: `not accepted: copy-out refused: ${problem}`,
        detail: '',
      });
      expect(r.runtime.outCalls).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "keeps the 20 newest runs holding no result.bundle and every run holding one, at the copy-out's end (R21)",
    async () => {
      const repo = makeRepo();
      const r = teamRig(repo);
      const runs = join(r.ashaHome, TEAM_RUNS_FOLDER);
      const old = (name: string, at: number, bundle = false): void => {
        mkdirSync(join(runs, name, 'record'), { recursive: true });
        if (bundle) writeFileSync(join(runs, name, 'result.bundle'), 'b');
        utimesSync(join(runs, name), at, at);
      };
      for (let i = 0; i < 20; i += 1) old(`old-${String(i).padStart(2, '0')}`, 1_000 + i);
      old('kept-bundle', 1, true);
      const base = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect((await r.routes.copyIn('tok', PARENT, open())).ok).toBe(true);
      r.runtime.result = agentCommit(r.runtime, base);
      r.runtime.record = await packedRecord(RECORD);
      expect((await r.routes.copyOut('tok', PARENT, teamBody('accepted: converged'), open())).ok).toBe(true);
      expect(readdirSync(runs).sort(byCodeUnit)).toEqual(
        [RUN, 'kept-bundle', ...Array.from({ length: 19 }, (_, i) => `old-${String(i + 1).padStart(2, '0')}`)].sort(
          byCodeUnit,
        ),
      );
    },
    CASE_MS,
  );

  it('refuses a model member of the team, whose launch holds no folder, running no git', () => {
    expect(deliveryFor(agentWith([{ deliveryId: 'd-1', traceparent: tp(TRACE, SPAN) }], false), PARENT)).toEqual({
      ok: false,
      reason: NO_FOLDER,
      detail: '',
    });
  });
});

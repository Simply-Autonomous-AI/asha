// The copy-in (docs/plans/archive/coding-agent.md R12, A12; R16's copy-in records): the host's real git under the full shape
// on temporary repositories. The bundle holds the checked-out branch alone; a path the credential deny list names
// passes (its refusal withdrawn by the owner, 2026-11-28); a stored secret in any object reachable from the branch (a
// blob since deleted, a commit message, a tag's message merged in), an oversized bundle, a failed or slow copy and the
// route's bound are each refused, naming the cause; a stop abandons the work at its next step, its bundle deleted. The
// copy into the container is the runtime's (its archive through `docker cp -a -`) and the clone the agent's: both wait
// for the wiring, and here the runtime is a fake.

import { copyFileSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  abandonCopyIn,
  BASE_BUNDLE,
  COPY_BOUND_MS,
  copyInRepository,
  RepoTasks,
  type BundleCopier,
  type CopyInProps,
  type SecretScan,
} from '../../src/daemon/repo/copy-in.js';
import { preflight } from '../../src/daemon/repo/preflight.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  commitAll,
  excludesIn,
  gitCommand,
  makeRepo,
  plainGit,
  RecordingRunner,
  shapeGit,
  shapeHome,
  tempFolder,
  writeFiles,
} from '../helpers/git-repos.js';

const CASE_MS = 20_000;
const SECRET = 'sk-asha-stored-secret-0123456789';

/** The daemon's SecretScanner's rule (modules/plugins.ts): any needle in the stream, across chunk edges. */
function scanner(secrets: readonly string[]): SecretScan {
  const needles = secrets.map((s) => Buffer.from(s, 'utf8'));
  const keep = Math.max(0, ...needles.map((n) => n.length - 1));
  let tail = Buffer.alloc(0);
  const scan = {
    found: false,
    push(chunk: Buffer): void {
      const window = Buffer.concat([tail, chunk]);
      if (needles.some((n) => window.includes(n))) scan.found = true;
      tail = window.subarray(Math.max(0, window.length - keep));
    },
  };
  return scan;
}

/** The runtime's half, faked: each copy recorded, the bundle kept aside as it was when copied. */
class FakeCopier implements BundleCopier {
  readonly calls: { bundle: string; timeoutMs: number }[] = [];
  readonly copies = tempFolder('asha-container-bundle-');
  failure: Error | undefined;
  during: (() => void) | undefined;
  copyBundleIn(bundle: string, options: { readonly timeoutMs: number }): Promise<void> {
    this.calls.push({ bundle, timeoutMs: options.timeoutMs });
    this.during?.();
    if (this.failure !== undefined) return Promise.reject(this.failure);
    copyFileSync(bundle, join(this.copies, 'base.bundle'));
    return Promise.resolve();
  }
}

interface Rig {
  readonly props: CopyInProps;
  readonly runner: RecordingRunner;
  readonly logger: RecordingLogger;
  readonly copier: FakeCopier;
  readonly tasks: RepoTasks;
  readonly resultsRoot: string;
  readonly stop: AbortController;
  readonly deadline: AbortController;
  readonly clock: { now: number };
}

function rig(repo: string, extra: Partial<CopyInProps> = {}): Rig {
  const place = shapeHome();
  const runner = new RecordingRunner();
  const logger = new RecordingLogger();
  const copier = new FakeCopier();
  const tasks = new RepoTasks();
  const stop = new AbortController();
  const deadline = new AbortController();
  const clock = { now: 1_000_000 };
  const git = shapeGit(place, runner);
  const resultsRoot = join(place.ashaHome, 'folder-results');
  const props: CopyInProps = {
    git,
    owner: { kind: 'recipe', id: 'coding' },
    delivery: 'd-1',
    resultsRoot,
    ashaHome: place.ashaHome,
    preflight: () =>
      preflight({
        git,
        folder: repo,
        lookupExcludes: excludesIn(place, tempFolder('asha-user-'), runner),
        logger,
        where: { recipe: 'coding', delivery: 'd-1' },
      }),
    secrets: [SECRET],
    scanner,
    copier,
    tasks,
    logger,
    now: () => clock.now,
    stop: stop.signal,
    deadline: deadline.signal,
    ...extra,
  };
  return { props, runner, logger, copier, tasks, resultsRoot, stop, deadline, clock };
}

const taskDir = (r: Rig) => join(r.resultsRoot, 'coding', 'd-1');

describe('the copy-in (R12)', () => {
  it(
    'bundles the checked-out branch alone: no other branch, stash, ignored .env or node_modules/ reaches the clone',
    async () => {
      const repo = makeRepo({ '.gitignore': '.env\nnode_modules/\n', 'src/a.ts': 'export const a = 1;\n' });
      plainGit(repo, ['branch', 'other']);
      writeFiles(repo, { 'src/a.ts': 'export const a = 2;\n' });
      plainGit(repo, ['stash', '-q']);
      writeFiles(repo, { '.env': 'TOKEN=x\n', 'node_modules/x/index.js': 'x\n' });
      const head = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      const r = rig(repo);
      expect(await copyInRepository(r.props)).toEqual({ ok: true, base: head, branch: 'main' });
      const copied = join(r.copier.copies, 'base.bundle');
      expect(r.copier.calls).toEqual([{ bundle: join(taskDir(r), BASE_BUNDLE), timeoutMs: COPY_BOUND_MS }]);
      expect(COPY_BOUND_MS).toBe(120_000);
      expect(plainGit(r.copier.copies, ['bundle', 'list-heads', copied])).toBe(`${head} refs/heads/main\n`);
      const clone = join(tempFolder('asha-clone-'), 'work');
      plainGit(r.copier.copies, ['clone', '-q', '--single-branch', '--branch', 'main', '--no-tags', copied, clone]);
      expect(readdirSync(clone).sort(byCodeUnit)).toEqual(['.git', '.gitignore', 'src']);
      expect(plainGit(clone, ['for-each-ref', '--format=%(refname)'])).toBe(
        'refs/heads/main\nrefs/remotes/origin/main\n',
      );
      expect(existsSync(join(taskDir(r), BASE_BUNDLE))).toBe(true);
      expect(r.tasks.pending('d-1')).toEqual({
        owner: { kind: 'recipe', id: 'coding' },
        delivery: 'd-1',
        folder: repo,
        branch: 'main',
        base: head,
        dir: taskDir(r),
      });
      expect(r.logger.entries).toEqual([
        {
          level: 'info',
          event: 'repo.copied_in',
          fields: { recipe: 'coding', delivery: 'd-1', base: head, branch: 'main', bytes: statSync(copied).size },
        },
      ]);
      expect(r.runner.commands().slice(-4)).toEqual(['ls-files', 'bundle', 'rev-list', 'cat-file']);
      expect(await copyInRepository(r.props)).toEqual({
        ok: false,
        reason: 'the copy-in was already asked for in this delivery',
        detail: '',
      });
    },
    CASE_MS,
  );

  it(
    'passes a repository tracking files the credential deny list names (the owner, 2026-11-28)',
    async () => {
      const named = makeRepo({ 'src/shared/credentials.ts': 'export {};\n', 'config/.env': 'X=1\n' });
      const head = plainGit(named, ['rev-parse', 'HEAD']).trim();
      expect(await copyInRepository(rig(named).props)).toEqual({ ok: true, base: head, branch: 'main' });
    },
    CASE_MS,
  );

  it(
    'refuses a stored secret in a deleted blob, a commit message and a merged tag',
    async () => {
      const deleted = makeRepo({ 'a.txt': `key ${SECRET}\n` });
      const blob = plainGit(deleted, ['rev-parse', 'HEAD:a.txt']).trim();
      const holding = plainGit(deleted, ['rev-parse', 'HEAD']).trim();
      plainGit(deleted, ['rm', '-q', 'a.txt']);
      commitAll(deleted, 'removed');
      const message = makeRepo();
      writeFiles(message, { 'b.txt': 'b\n' });
      plainGit(message, ['add', '-A']);
      plainGit(message, ['commit', '-q', '-m', `uses ${SECRET}`]);
      const messageHead = plainGit(message, ['rev-parse', 'HEAD']).trim();
      const tagged = makeRepo();
      plainGit(tagged, ['checkout', '-q', '-b', 'side']);
      writeFiles(tagged, { 's.txt': 's\n' });
      commitAll(tagged, 'side');
      plainGit(tagged, ['tag', '-a', 'v1', '-m', `release ${SECRET}`]);
      plainGit(tagged, ['checkout', '-q', 'main']);
      plainGit(tagged, ['merge', '-q', '--no-ff', '--no-edit', 'v1']);
      const merge = plainGit(tagged, ['rev-parse', 'HEAD']).trim();
      const cases: readonly (readonly [string, string])[] = [
        [deleted, `the object ${blob} (a.txt) holds a stored secret value, in commit ${holding}`],
        [message, `the commit ${messageHead}'s message holds a stored secret value`],
        [tagged, `the commit ${merge}'s message holds a stored secret value`],
      ];
      for (const [repo, reason] of cases) {
        const r = rig(repo);
        expect(await copyInRepository(r.props)).toEqual({ ok: false, reason, detail: '' });
        expect(r.copier.calls).toEqual([]);
        expect(existsSync(taskDir(r))).toBe(false);
        expect(r.tasks.pending('d-1')).toBeUndefined();
        expect(r.logger.entries).toEqual([
          {
            level: 'warn',
            event: 'repo.copy_in_refused',
            fields: { recipe: 'coding', delivery: 'd-1', reason, detail: '' },
          },
        ]);
      }
    },
    CASE_MS,
  );

  it(
    'refuses a bundle over the limit, a failed copy, a copy past 120,000 ms and the route past its bound',
    async () => {
      const repo = makeRepo();
      const big = rig(repo, { bundleMaxBytes: 10 });
      const answer = await copyInRepository(big.props);
      expect(answer.ok).toBe(false);
      if (!answer.ok) expect(answer.reason).toMatch(/^the bundle is larger than 1 GiB \(\d+ bytes, the limit 10\)$/);
      const failed = rig(repo);
      failed.copier.failure = new Error('docker cp exited 1: no such container');
      expect(await copyInRepository(failed.props)).toEqual({
        ok: false,
        reason: 'the copy into the container failed',
        detail: 'docker cp exited 1: no such container',
      });
      const slow = rig(repo);
      slow.copier.during = () => {
        slow.clock.now += 120_001;
      };
      expect(await copyInRepository(slow.props)).toEqual({
        ok: false,
        reason: 'the copy into the container ran past its bound (120,000 ms)',
        detail: '',
      });
      const late = rig(repo);
      late.runner.stub = (args) => {
        if (gitCommand(args) !== 'bundle') return undefined;
        late.deadline.abort(new Error('the copy-in bound'));
        return Promise.reject(new Error('the copy-in bound'));
      };
      expect(await copyInRepository(late.props)).toEqual({
        ok: false,
        reason: 'the copy-in ran past its bound (600,000 ms)',
        detail: '',
      });
      for (const r of [big, failed, slow, late]) expect(existsSync(taskDir(r))).toBe(false);
    },
    CASE_MS,
  );

  it(
    'abandons the work at its next step when the request closes during the scan, deleting base.bundle',
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      r.runner.stub = (args) => {
        if (gitCommand(args) === 'rev-list') r.stop.abort(new Error('the agent request closed'));
        return undefined;
      };
      expect(await copyInRepository(r.props)).toEqual({
        ok: false,
        reason: 'the copy-in was abandoned: the agent request closed',
        detail: '',
      });
      expect(r.runner.commands().at(-1)).toBe('rev-list');
      expect(existsSync(taskDir(r))).toBe(false);
      expect(r.logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'repo.abandoned',
        fields: {
          recipe: 'coding',
          delivery: 'd-1',
          step: 'read the objects of the branch',
          reason: 'the agent request closed',
          deleted: [join(taskDir(r), BASE_BUNDLE)],
          kept: [],
        },
      });
    },
    CASE_MS,
  );

  it(
    'deletes base.bundle and logs repo.abandoned when the agent container stops after its copy-in',
    async () => {
      const repo = makeRepo();
      const r = rig(repo);
      expect((await copyInRepository(r.props)).ok).toBe(true);
      const task = r.tasks.pending('d-1');
      if (task === undefined) throw new Error('no task');
      await abandonCopyIn(task, 'the copy-out', 'the agent container stopped', r.logger);
      expect(existsSync(taskDir(r))).toBe(false);
      expect(r.logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'repo.abandoned',
        fields: {
          recipe: 'coding',
          delivery: 'd-1',
          step: 'the copy-out',
          reason: 'the agent container stopped',
          deleted: [join(taskDir(r), BASE_BUNDLE)],
          kept: [],
        },
      });
    },
    CASE_MS,
  );

  it(
    'answers the preflight refusal, and refuses a task folder whose name does not match the pattern',
    async () => {
      const plain = tempFolder('asha-plain-');
      writeFileSync(join(plain, 'x'), 'x');
      const r = rig(plain);
      expect(await copyInRepository(r.props)).toEqual({
        ok: false,
        reason: 'not a git repository: access denied',
        detail: 'fatal: not a git repository (or any of the parent directories): .git',
      });
      expect(r.logger.events()).toEqual(['repo.preflight_refused']);
      const bad = rig(makeRepo(), { delivery: '../escape' });
      expect(await copyInRepository(bad.props)).toEqual({
        ok: false,
        reason: 'the name "../escape" does not match /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/',
        detail: '',
      });
      expect(existsSync(join(bad.resultsRoot, 'coding'))).toBe(false);
    },
    CASE_MS,
  );
});

describe("the book of tasks' deliveries in flight (R24's prune)", () => {
  it('holds a delivery in flight from its copy-in until its end, and not one refused', () => {
    const tasks = new RepoTasks();
    const task = {
      owner: { kind: 'recipe', id: 'coding' },
      delivery: 'd-1',
      folder: '/u/repo',
      branch: 'main',
      base: 'b'.repeat(40),
      dir: '/h/folder-results/coding/d-1',
    } as const;
    const seen = (): readonly boolean[] => ['d-1', 'd-2'].map((d) => tasks.inFlight(d));
    expect(seen()).toEqual([false, false]);
    expect([tasks.beginCopyIn('d-1'), tasks.beginCopyIn('d-2')]).toEqual([undefined, undefined]);
    expect(seen()).toEqual([true, true]);
    tasks.endCopyIn('d-1', task);
    tasks.endCopyIn('d-2', undefined);
    expect(seen()).toEqual([true, false]);
    expect(tasks.beginCopyOut('d-1')).toEqual({ task });
    expect(seen()).toEqual([true, false]);
    tasks.end('d-1');
    expect(seen()).toEqual([false, false]);
  });
});

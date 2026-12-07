// `node --experimental-strip-types tools/engines/verify.mts <id> [--write]` (docs/plans/archive/model-builds.md R5): checks the
// engine `engines/<id>.json` against upstream as it is now — by the commands of the plan's build notes, "What
// verify.mts runs" — and exits non-zero naming the first thing that differs; with `--write`, sets the file's
// `analysis.verified` to today and writes the record's header block. It reaches the network (github.com and its API),
// so the gate never runs it; it is run by hand before an engine file is committed, and by the release's preconditions.
// Node built-ins and /usr/bin/git only, in a temporary folder it removes, with R8's fetch environment; every git
// command and API call bounded at 120 s, a call that does not answer the failure `network`, never a pass. The
// decisions are verify-lib.mts's, unit-tested (tests/unit/engines-verify.test.ts).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { registerTsHooks } from '../demos/ts-hooks-register.mjs';
import type { BaseCandidate, EngineToVerify, FileRow, Release } from './verify-lib.mjs';

// verify-lib.mts is imported by its source, named .mjs as module nodenext has it: the resolve hook the demo tools and
// the release use (tools/demos/ts-hooks.mjs) is registered first, so the .mjs specifier resolves to the .mts file, and
// the import is dynamic, since a static one is resolved before this runs (as tools/release/pack.mts does).
await registerTsHooks('../demos/ts-hooks.mjs', import.meta.url);
const {
  LiveRuns,
  stopOnSignals,
  UPSTREAM_REPO,
  defaultBranchOf,
  diffReviewDifference,
  diffReviewRecord,
  engineToVerify,
  isCommit,
  nameStatusRows,
  BASE_LOOKUPS_MAX,
  isPublished,
  releaseOf,
  upstreamDifference,
  upstreamRecord,
  withVerified,
} = await import('./verify-lib.mjs');
// The harness's one AbortSignal.timeout, which rounds a bound up and refuses a bad one (src/shared/abort.ts), by its source.
const { boundedSignal } = await import('../../src/shared/abort.js');

/** The bound on each git command and API call (the build notes: 120,000 ms). */
const BOUND_MS = 120_000;
const API = 'https://api.github.com/repos';
const ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * Every git group and scratch folder live now, ended by a stop (the release's bound sends SIGTERM): the short
 * review's R1-RELIABILITY-002.
 */
const live = new LiveRuns(
  (pid, signal) => process.kill(pid, signal),
  (dir) => {
    rmSync(dir, { recursive: true, force: true });
  },
);

/** A failure verify.mts reports: `network` for a call that did not answer, else what differs. */
class VerifyFailed extends Error {}

/** Where git runs: the temporary folder, and R8's fetch environment, nothing of this process's. */
interface Env {
  readonly cwd: string;
  readonly vars: NodeJS.ProcessEnv;
}

/** How a git command ended: its exit code (null when killed) and its output. */
interface GitRun {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/**
 * Runs /usr/bin/git in `env` alone, in a process group of its own killed whole at the bound or when git exits (as the
 * daemon's runner does, R24); a run past its bound is the failure `network`.
 */
function git(args: readonly string[], env: Env): Promise<GitRun> {
  return new Promise((done, fail) => {
    const child = spawn('/usr/bin/git', [...args], {
      env: env.vars,
      cwd: env.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const group = child.pid;
    if (group !== undefined) live.addGroup(group);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let signalled = false;
    const killGroup = (): void => {
      if (signalled || child.pid === undefined) return;
      signalled = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        // Nothing left to kill: ESRCH, or EPERM on macOS for a group of unreaped zombies (process/launcher.ts).
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'ESRCH' && code !== 'EPERM')
          fail(new Error(`git's process group ${String(child.pid)} could not be killed`, { cause: error }));
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
    }, BOUND_MS);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('exit', killGroup);
    child.once('error', (error) => {
      clearTimeout(timer);
      fail(new Error(`/usr/bin/git ${args.join(' ')} could not run: ${error.message}`, { cause: error }));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (group !== undefined) live.dropGroup(group);
      if (timedOut)
        fail(new VerifyFailed(`network: git ${args.join(' ')} did not finish within ${String(BOUND_MS)} ms`));
      else done({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** A git command that must exit 0: its output, else the command and its error thrown. */
async function gitOut(args: readonly string[], env: Env, what = 'git'): Promise<Buffer> {
  const ran = await git(args, env);
  if (ran.code !== 0)
    throw new VerifyFailed(`${what}: git ${args.join(' ')} exited ${String(ran.code)}: ${ran.stderr.trim()}`);
  return ran.stdout;
}

/** A git command whose exit 0 or 1 is the answer (merge-base --is-ancestor); any other end is thrown. */
async function gitYes(args: readonly string[], env: Env): Promise<boolean> {
  const ran = await git(args, env);
  if (ran.code === 0) return true;
  if (ran.code === 1) return false;
  throw new VerifyFailed(`git ${args.join(' ')} exited ${String(ran.code)}: ${ran.stderr.trim()}`);
}

/** A git command's one line of output. */
async function gitLine(args: readonly string[], env: Env): Promise<string> {
  return (await gitOut(args, env)).toString('utf8').trim();
}

/** A rev-parse that may find nothing: the id, or undefined when git knows no such name. */
async function revParse(name: string, env: Env): Promise<string | undefined> {
  const ran = await git(['-C', 'V', 'rev-parse', '--verify', '--quiet', name], env);
  if (ran.code === 1) return undefined;
  if (ran.code !== 0) throw new VerifyFailed(`git rev-parse ${name} exited ${String(ran.code)}: ${ran.stderr.trim()}`);
  const id = ran.stdout.toString('utf8').trim();
  if (!isCommit(id)) throw new VerifyFailed(`git rev-parse ${name} printed ${JSON.stringify(id)}, not an object id`);
  return id;
}

/**
 * A GitHub API answer, bounded; undefined for a 404 when `missing` allows it. One that does not answer, or answers
 * otherwise than 200, is the failure `network`.
 */
async function api(path: string, missing: 'absent-allowed' | 'required' = 'required'): Promise<unknown> {
  let answer: Response;
  try {
    answer = await fetch(`${API}/${path}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'asha-engine-verify' },
      signal: boundedSignal(BOUND_MS),
    });
  } catch (error) {
    throw new VerifyFailed(`network: ${API}/${path} did not answer: ${(error as Error).message}`, { cause: error });
  }
  if (answer.status === 404 && missing === 'absent-allowed') return undefined;
  if (answer.status !== 200) throw new VerifyFailed(`network: ${API}/${path} answered ${String(answer.status)}`);
  return answer.json();
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** What both bases ask first: the commit fetched by its id, its type, and LICENSE's sha256 at it; then upstream. */
async function fetchCommon(engine: EngineToVerify, env: Env): Promise<{ commitType: string; licenseSha256: string }> {
  await gitOut(['init', '-q', 'V'], env);
  await gitOut(
    [
      '-C',
      'V',
      'fetch',
      '-q',
      '--filter=blob:none',
      '--no-tags',
      `https://github.com/${engine.repo}.git`,
      engine.commit,
    ],
    env,
    'commit',
  );
  const commitType = await gitLine(['-C', 'V', 'cat-file', '-t', engine.commit], env);
  const licenseSha256 = sha256(await gitOut(['-C', 'V', 'show', `${engine.commit}:LICENSE`], env, 'license.sha256'));
  await gitOut(
    [
      '-C',
      'V',
      'fetch',
      '-q',
      '--filter=blob:none',
      `https://github.com/${UPSTREAM_REPO}.git`,
      '+refs/heads/*:refs/remotes/up/*',
      '+refs/tags/*:refs/tags/*',
    ],
    env,
    'upstream',
  );
  return { commitType, licenseSha256 };
}

/** Upstream's release of `tag`, by `/releases/tags/<tag>` (the lead's call, 2026-11-26), or undefined when none. */
async function releaseByTag(tag: string): Promise<Release | undefined> {
  const raw = await api(`${UPSTREAM_REPO}/releases/tags/${encodeURIComponent(tag)}`, 'absent-allowed');
  return raw === undefined ? undefined : releaseOf(raw);
}

/**
 * A diff review's base candidates (the lead's implementation call, 2026-11-26): each `v*` tag, newest first by
 * git's creator date, looked up as a release, up to the first that is published and an ancestor of `commit`, or
 * BASE_LOOKUPS_MAX lookups.
 */
async function candidates(
  commit: string,
  env: Env,
): Promise<{ candidates: BaseCandidate[]; releases: Release[]; lookupsCapped: boolean }> {
  const tags = (
    await gitOut(['-C', 'V', 'for-each-ref', '--sort=-creatordate', '--format=%(refname:short)', 'refs/tags/v*'], env)
  )
    .toString('utf8')
    .split('\n')
    .filter((tag) => tag !== '');
  const found: BaseCandidate[] = [];
  const releases: Release[] = [];
  for (const tag of tags.slice(0, BASE_LOOKUPS_MAX)) {
    const release = await releaseByTag(tag);
    if (release === undefined || !isPublished(release)) continue;
    releases.push(release);
    const peeled = await revParse(`refs/tags/${tag}^{commit}`, env);
    if (peeled === undefined) throw new VerifyFailed(`git knows no commit for the tag ${tag} it listed`);
    const ancestor = await gitYes(['-C', 'V', 'merge-base', '--is-ancestor', peeled, commit], env);
    found.push({ tag, commit: peeled, ancestor });
    if (ancestor) return { candidates: found, releases, lookupsCapped: false };
  }
  return { candidates: found, releases, lookupsCapped: tags.length > BASE_LOOKUPS_MAX };
}

/** Each row of a diff's `## Files` table, its content's sha256 at the commit read through git (`-` when deleted). */
async function fileRows(commit: string, nameStatus: string, env: Env): Promise<FileRow[]> {
  const rows: FileRow[] = [];
  for (const { path, status } of nameStatusRows(nameStatus)) {
    const content = status === 'D' ? undefined : await gitOut(['-C', 'V', 'show', `${commit}:${path}`], env);
    rows.push({ path, status, sha256: content === undefined ? '-' : sha256(content) });
  }
  return rows;
}

/** Today's date where verify.mts runs, `YYYY-MM-DD`. */
function today(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

type Upstream = Extract<EngineToVerify['analysis'], { basis: 'upstream-release' }>;
type DiffReview = Extract<EngineToVerify['analysis'], { basis: 'diff-review' }>;
type Common = Awaited<ReturnType<typeof fetchCommon>>;

/** An upstream release checked against upstream: its record, or the first difference thrown. */
async function verifyUpstream(
  engine: EngineToVerify,
  analysis: Upstream,
  common: Common,
  env: Env,
  date: string,
): Promise<string> {
  const defaultBranch = defaultBranchOf(await api(UPSTREAM_REPO));
  const release = await releaseByTag(analysis.tag);
  const answers = {
    ...common,
    releases: release === undefined ? [] : [release],
    defaultBranch,
    tagObject: await revParse(`refs/tags/${analysis.tag}`, env),
    tagCommit: await revParse(`refs/tags/${analysis.tag}^{commit}`, env),
    ancestorOfDefaultBranch: await gitYes(
      ['-C', 'V', 'merge-base', '--is-ancestor', engine.commit, `refs/remotes/up/${defaultBranch}`],
      env,
    ),
  };
  const differs = upstreamDifference(engine, analysis, answers);
  if (differs !== undefined) throw new VerifyFailed(differs);
  return upstreamRecord(engine, analysis, answers, date);
}

/** The record now on disk, or undefined when there is none yet. */
function existingRecord(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A diff review checked against upstream: its record with `write` (else ''), or the first difference thrown. */
async function verifyReview(
  engine: EngineToVerify,
  analysis: DiffReview,
  common: Common,
  env: Env,
  date: string,
  write: boolean,
): Promise<string> {
  const base = analysis.base.commit;
  const answers = {
    ...common,
    ...(await candidates(engine.commit, env)),
    diffSha256: sha256(await gitOut(['-C', 'V', 'diff', '--binary', base, engine.commit], env)),
    nameStatus: (await gitOut(['-C', 'V', 'diff', '--name-status', base, engine.commit], env)).toString('utf8'),
  };
  const differs = diffReviewDifference(engine, analysis, answers);
  if (differs !== undefined) throw new VerifyFailed(differs);
  if (!write) return '';
  const rows = await fileRows(engine.commit, answers.nameStatus, env);
  return diffReviewRecord(engine, analysis, answers, rows, date, existingRecord(join(ROOT, engine.record)));
}

async function verify(id: string, write: boolean): Promise<string> {
  const file = join(ROOT, 'engines', `${id}.json`);
  const engineText = readFileSync(file, 'utf8');
  const engine = engineToVerify(JSON.parse(engineText), `engines/${id}.json`);
  if (engine.id !== id) throw new VerifyFailed(`id: engines/${id}.json names ${engine.id}`);
  const scratch = mkdtempSync(join(tmpdir(), 'asha-engine-verify-'));
  live.addDir(scratch);
  try {
    mkdirSync(join(scratch, 'home'));
    mkdirSync(join(scratch, 'tmp'));
    const env: Env = {
      cwd: scratch,
      vars: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: join(scratch, 'home'),
        TMPDIR: join(scratch, 'tmp'),
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    };
    const common = await fetchCommon(engine, env);
    const date = today();
    const record =
      engine.analysis.basis === 'upstream-release'
        ? await verifyUpstream(engine, engine.analysis, common, env, date)
        : await verifyReview(engine, engine.analysis, common, env, date, write);
    if (write) {
      writeFileSync(file, withVerified(engineText, date));
      mkdirSync(dirname(join(ROOT, engine.record)), { recursive: true });
      writeFileSync(join(ROOT, engine.record), record);
    }
    return `${engine.id} ${engine.commit} verified ${date}`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    live.dropDir(scratch);
  }
}

const [id, flag, ...rest] = process.argv.slice(2);
if (id === undefined || (flag !== undefined && flag !== '--write') || rest.length > 0) {
  console.error('usage: node --experimental-strip-types tools/engines/verify.mts <id> [--write]');
  process.exit(2);
}
// A stop ends every live git group and removes the scratch folder, then says so as a run that did not answer.
stopOnSignals(live, (signal) => {
  console.error(`${id}: network: stopped by ${signal} before it finished`);
  process.exit(1);
});
try {
  console.log(await verify(id, flag === '--write'));
} catch (error) {
  console.error(`${id}: ${error instanceof VerifyFailed ? error.message : String(error)}`);
  if (!(error instanceof VerifyFailed) && error instanceof Error && error.stack !== undefined)
    console.error(error.stack);
  process.exit(1);
}

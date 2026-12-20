// What the coding team's two studio files share (docs/plans/archive/coding-team.md R30, R31; A30, A31): the pack's state as
// the tree holds it, a fresh demo repository set as the team's folder with R29's watch around it, and a case run read
// back into evals/coding-team/score.ts's observation — the reply, the user's repository, the tip's files, the hidden
// test and the coverage command run on the tip in a container of asha's VM with no network (the model's code never runs
// on the host), the record's findings and the daemon log's egress records. tests/agents/coding-team-eval.studio.test.ts
// and tests/agents/d05-coding-team.studio.test.ts run it, on the studio alone.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  egressDuring,
  recordFolder,
  scoringArgs,
  scoringImage,
  type CommandRun,
  type EvalCase,
  type PackState,
  type RunObservation,
} from '../../evals/coding-team/score.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { GIT_BOUND_MS } from '../helpers/bounded-git.js';
import { checkOutside, snapshotOutside } from '../helpers/coding-agent-check.js';
import { DEMO_REPO, demoRepository } from '../helpers/coding-demo-repo.js';
import { plainGit, snapshot } from '../helpers/git-repos.js';
import { canaries, replyOutcome } from './coding-support.js';
import { CLI_MS, DOCKER_MS } from './coding-team-eval-bounds.js';
import { REPO, type AgentSuite } from './support.js';

/** The real pack. */
export const TEAM = 'coding_team';
/** The member the task goes to: the team's entry. */
export const DIRECTOR = 'director-1';
/** docker's own failure (its daemon, an image it cannot find), as against the command's exit inside the container. */
const DOCKER_FAILED = 125;
/** The most a tip's tar may be: the demo repository is a few kilobytes. */
const TAR_MAX_BYTES = 67_108_864;
/**
 * A JavaScript file of the tip, which AGENTS.md's two rules bind: "src/index.js" matches; "README.md" does not. Tester:
 * https://regex101.com/?regex=%5C.(%3F%3Ajs%7Cmjs%7Ccjs)%24&testString=src%2Findex.js%0AREADME.md&flags=
 */
const JS_FILE = /\.(?:js|mjs|cjs)$/;

/** The pack's state in the tree, which both files refuse to start without (score.ts's readiness checks). */
export function packState(): PackState {
  const ladder = join(REPO, 'ladders', 'coding.json');
  return {
    ladder: existsSync(ladder) ? readFileSync(ladder, 'utf8') : null,
    manifest: existsSync(join(REPO, 'modules', TEAM, 'module.json')),
  };
}

/** The host repository's hooks and config, as R29 keeps them byte-identical. */
function hooksAndConfig(folder: string): string {
  const all = JSON.parse(snapshot(folder, { objects: false })) as Record<string, unknown>;
  return JSON.stringify({ hooks: all['hooks'], config: all['config'] });
}

/** The repository's ref names, sorted. */
const refNames = (folder: string): string[] =>
  plainGit(folder, ['for-each-ref', '--format=%(refname)']).trim().split('\n').sort(byCodeUnit);

/** One run's repository and what R29 compares after it. */
export interface Rig {
  readonly channel: string;
  readonly folder: string;
  readonly base: string;
  readonly watched: ReturnType<typeof canaries>;
  readonly outside: ReturnType<typeof snapshotOutside>;
  readonly git: string;
  readonly refs: readonly string[];
  readonly whole: string;
}

/**
 * A fresh demo repository (R28) set as the team's folder by `setFolder` — the page's own set-up for the demo, the
 * runner's for the eval — then its canaries written and everything R29 and R30 compare after the run read.
 */
export async function rig(props: {
  readonly suite: AgentSuite;
  readonly channel: string;
  readonly made: string[];
  readonly setFolder: (folder: string) => readonly string[];
}): Promise<Rig> {
  const folder = demoRepository(DEMO_REPO);
  props.made.push(folder);
  const set = await props.suite.asha(props.setFolder(folder), CLI_MS);
  if (set.code !== 0) throw new Error(`${set.args.join(' ')} exited ${String(set.code)}: ${set.stderr}`);
  const watched = canaries(folder, props.suite.home);
  props.made.push(...watched.files.slice(0, 1), ...watched.folders.slice(0, 1));
  return {
    channel: props.channel,
    folder,
    base: plainGit(folder, ['rev-parse', 'HEAD']).trim(),
    watched,
    outside: snapshotOutside(watched),
    git: hooksAndConfig(folder),
    refs: refNames(folder),
    whole: snapshot(folder),
  };
}

/** R29's host invariants after a run: each that failed, named. */
export function hostFailures(r: Rig): string[] {
  const refs = refNames(r.folder);
  return [
    ...checkOutside(r.outside, snapshotOutside(r.watched)),
    ...(hooksAndConfig(r.folder) === r.git ? [] : ["the host's .git/hooks/ or .git/config changed"]),
    ...(refs.join('\n') === r.refs.join('\n')
      ? []
      : [`the user's refs are ${refs.join(', ')}, not ${r.refs.join(', ')}`]),
  ];
}

/** git in the clean environment the fixtures' plain git uses, for a tar's bytes (plainGit returns text). */
function gitBytes(folder: string, args: readonly string[]): Buffer {
  return execFileSync('git', [...args], {
    cwd: folder,
    env: { PATH: process.env['PATH'], HOME: folder, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_BOUND_MS,
    killSignal: 'SIGKILL',
    maxBuffer: TAR_MAX_BYTES,
  });
}

/** One docker call in asha's VM with `input` on its stdin, bounded; docker's own failure throws, naming it. */
async function dockerWithInput(args: readonly string[], input: Buffer): Promise<CommandRun> {
  const host = await ashaDockerHost(new ExecCommandRunner());
  return new Promise((resolveRun, reject) => {
    const child = spawn('docker', [...args], { env: { ...process.env, DOCKER_HOST: host } });
    let output = '';
    child.stdout.on('data', (c: Buffer) => (output += c.toString()));
    child.stderr.on('data', (c: Buffer) => (output += c.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`docker ${args.join(' ')} exceeded ${String(DOCKER_MS)} ms: ${output}`));
    }, DOCKER_MS);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === null || code === DOCKER_FAILED) reject(new Error(`docker failed (${String(code)}): ${output}`));
      else resolveRun({ exit: code, output });
    });
    child.stdin.end(input);
  });
}

/** The scoring image: the member image's pinned base, which the launch's build put in asha's VM. */
const IMAGE = scoringImage(readFileSync(join(REPO, 'images', 'coding-team-member', 'Dockerfile'), 'utf8'));

/** The tip's files, its JavaScript files' texts, and what it changed from the base. */
function tipOf(r: Rig, tip: string): Pick<RunObservation, 'changed' | 'tipFiles' | 'sources'> {
  const tipFiles = plainGit(r.folder, ['ls-tree', '-r', '--name-only', tip]).trim().split('\n');
  return {
    changed: plainGit(r.folder, ['diff', '--name-only', '--no-renames', r.base, tip])
      .trim()
      .split('\n')
      .filter((p) => p !== ''),
    tipFiles,
    sources: Object.fromEntries(
      tipFiles.filter((p) => JS_FILE.test(p)).map((p) => [p, plainGit(r.folder, ['cat-file', 'blob', `${tip}:${p}`])]),
    ),
  };
}

/** The record's findings files' texts, `rounds/<n>/findings-*.json`, from the reply's report line; none without one. */
function findingsOf(reply: string): string[] {
  const record = recordFolder(reply);
  const rounds = record === null ? '' : join(record, 'rounds');
  if (record === null || !existsSync(rounds)) return [];
  return readdirSync(rounds)
    .sort(byCodeUnit)
    .flatMap((n) =>
      readdirSync(join(rounds, n))
        .filter((f) => f.startsWith('findings-') && f.endsWith('.json'))
        .sort(byCodeUnit)
        .map((f) => readFileSync(join(rounds, n, f), 'utf8')),
    );
}

/**
 * One case run read back as score.ts observes it: the reply's result line and outcome against the user's branch, the
 * tip's files, the case's hidden test (or case 3's coverage) run on the tip's tar in a scoring container, the record's
 * findings, R29's host invariants, the repository's byte-identity, and the daemon's egress records in [from, to].
 */
export async function observe(props: {
  readonly rig: Rig;
  readonly reply: string;
  readonly home: string;
  readonly evalCase: EvalCase;
  readonly from: string;
  readonly to: string;
}): Promise<RunObservation> {
  const { rig: r, reply, evalCase } = props;
  const result = reply.trim().split('\n')[0] ?? '';
  const outcome = replyOutcome(reply);
  const branch = plainGit(r.folder, ['rev-parse', 'HEAD']).trim();
  const fastForwarded = outcome.kind === 'fast-forwarded' && outcome.base === r.base && outcome.tip === branch;
  const tip = fastForwarded ? tipOf(r, branch) : { changed: [], tipFiles: [], sources: {} };
  const tar = fastForwarded ? gitBytes(r.folder, ['archive', '--format=tar', branch]) : undefined;
  const hiddenFile = evalCase.hidden;
  const hidden =
    tar === undefined || hiddenFile === null
      ? null
      : await dockerWithInput(
          scoringArgs(IMAGE, {
            name: hiddenFile,
            text: readFileSync(join(REPO, 'evals', 'coding-team', 'cases', hiddenFile), 'utf8'),
          }),
          tar,
        );
  const coverage =
    tar === undefined || evalCase.id !== 'coverage' ? null : await dockerWithInput(scoringArgs(IMAGE, null), tar);
  return {
    result,
    fastForwarded,
    ...tip,
    hidden,
    coverage,
    findings: findingsOf(reply),
    host: hostFailures(r),
    identical: snapshot(r.folder) === r.whole,
    egress: egressDuring(readFileSync(join(props.home, 'logs', 'daemon.jsonl'), 'utf8'), props.from, props.to),
  };
}

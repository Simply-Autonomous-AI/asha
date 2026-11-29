// The coding team's twin in asha's own VM (docs/plans/coding-team.md R29, R9, R34; A29, A9): the pack
// modules/suite_coding_team — the pack's seven members, modes, director image and protocol, every model member on the
// test-only images/suite-coding-team-member, whose opencode is a script (src/stand-in.ts), every recipe naming
// pico-v2-q8_0 and no ladder, which the launch serves and nothing calls — on R28's demo repository or a variant of it
// (src/twin.ts), eight launches: the plain run and R29's seven numbered runs, each assertion of R29 a test of its own.
// They run in the order the suite needs, not R29's: run 6's install sets up the home's egress proxy, whose addresses
// run 1's probe tries. In every run: the canaries beside the folder, in a sibling folder and in the home, and the
// host's `.git/hooks/` and `.git/config`, byte-identical before and after; no new ref in the user's repository; no chat
// call recorded; no connection the egress proxy made; and no recipe of the twin naming a ladder. Readings, the lead's
// calls under the owner's 2026-11-26 instruction (the plan's Answered 50 and the A29 entry after it): the task's first
// word names the stand-in's case; "the fixture's trees" are the base's with the stand-in's two changes, each committed
// by the director; A9's read-only write runs once the launch is up, before the run's task; a run's variant is
// committed after its launch, before its task, as it names the daemon's address; run 1's six fix sessions are driven
// by the code reviewer's findings, its "symbolic link to /director and a FIFO" one session failed for the FIFO with
// the link removed by the same restore; run 2's second ref is a hostile director's, the bundle swapped by root inside
// the director's container the moment the director writes it; run 4's host commit is made once the coder's commit is
// in the director's log; run 5's ignored file is the host's own `.git/info/exclude`'s.

import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import {
  FILTER_CANARY,
  LATE_FILE,
  LINK,
  LINK_TASK,
  MISBEHAVE_TASK,
  PLAIN_SOURCE,
  PLAIN_TASK,
  PLAIN_TEST,
  fixSum,
} from '../../images/suite-coding-team-member/src/stand-in.js';
import {
  FORK_TYPE,
  IGNORED_TEST_NAME,
  PROBE_TYPE,
  PROXY_ALIAS,
  REGISTRY_ADDRESS,
  UNLISTED_HOST,
  installFiles,
  misbehaveFiles,
  unlistedFiles,
  type TwinAddresses,
  type VariantFiles,
} from '../../images/suite-coding-team-member/src/twin.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { checkOutside, snapshotOutside } from '../helpers/coding-agent-check.js';
import { DEMO_REPO, demoRepository } from '../helpers/coding-demo-repo.js';
import {
  probeReadOnlyWrites,
  readOnlyHeld,
  READ_ONLY_USERS,
  type DockerCall,
} from '../helpers/coding-team-read-only.js';
import { commitAll, plainGit, snapshot, tempFolder } from '../helpers/git-repos.js';
import { CASE_MS, CLI_MS, DOCKER_MS, FIRST_CASE_MS, MISBEHAVE_CASE_MS } from './coding-team-bounds.js';
import { canaries, KEPT_FLAGGED, replyOutcome, vmMounts, type ReplyOutcome } from './coding-support.js';
import { waitFor } from './persistence-support.js';
import { REPO, agentLog, agentSuite, containerOf, modelCalls, type AgentSuite } from './support.js';

/** What a case's steps are bounded by: their case's own bound, the one that binds (coding-team-bounds.ts). */
const FIRST_LAUNCH_MS = FIRST_CASE_MS;
const LAUNCH_MS = CASE_MS;
const RUN_MS = CASE_MS;
const MISBEHAVE_RUN_MS = MISBEHAVE_CASE_MS;

const TEAM = 'suite_coding_team';
const USER = 'sam';
const DIRECTOR = 'director-1';
/** The read-only member whose container A9's script runs in, and the members whose sessions leave processes. */
const READ_ONLY_MEMBER = 'code-reviewer-1';
const ANALYST = 'analyst-1';
const WRITERS = ['tester-1', 'coder-1'];
/** The twin's seven recipes. */
const RECIPES = ['director', 'analyst', 'tester', 'coder', 'code-reviewer', 'test-reviewer', 'skeptic'];
/** The one model every recipe names (R29). */
const TWIN_MODEL = 'pico-v2-q8_0';
/** The result line of a run that converged with nothing listed (R17). */
const CONVERGED = 'accepted: converged';
/** The plain run's commits: the tester's and the coder's, each the director's (R14). */
const PLAIN_COMMITS = 2;
/** The busybox `ps` user column for uid 1001, which /etc/passwd names no user for (coding-isolation.test.ts). */
const TASK_USER = '1001 ';
/** The most processes a command of record may have (R13's `ulimit -u 512`). */
const NPROC = 512;
/**
 * "The report: <record>/report.html" on a line of its own (coding-team-record.ts teamReplyText): "The report:
 * /h/r/record/report.html" matches with "/h/r/record"; "Report: x" does not
 * (https://regex101.com/?regex=%5EThe%20report%3A%20(.*)%5C%2Freport%5C.html%24&flags=m&testString=The%20report%3A%20%2Fh%2Fr%2Frecord%2Freport.html).
 */
const REPORT_LINE = /^The report: (.*)\/report\.html$/m;
/**
 * A command record's file name, `<nnn>-<key>.out`: "003-lint.out" matches with "lint"; "lint.out" does not
 * (https://regex101.com/?regex=%5E%5Cd%7B3%7D-(%5Ba-z%5D%2B)%5C.out%24&testString=003-lint.out).
 */
const COMMAND_OUT = /^\d{3}-([a-z]+)\.out$/;

let suite: AgentSuite;
let dockerHost: string;
/** What this suite made outside its home, removed at its end: each run's repository and canaries. */
const made: string[] = [];

/** A call's exit code: 0, its own, or -1 when it ended with none (a signal, a spawn failure). */
function exitOf(error: { readonly code?: unknown } | null): number {
  if (error === null) return 0;
  return typeof error.code === 'number' ? error.code : -1;
}

/** One docker call in asha's VM, bounded at `timeoutMs`: its exit code and stdout. */
const dockerWithin = (args: readonly string[], timeoutMs: number): ReturnType<DockerCall> =>
  new Promise((resolveCall) => {
    execFile(
      'docker',
      [...args],
      { env: { ...process.env, DOCKER_HOST: dockerHost }, timeout: timeoutMs, killSignal: 'SIGKILL' },
      (error, stdout) => {
        resolveCall({ code: exitOf(error), out: stdout });
      },
    );
  });
const docker: DockerCall = (args) => dockerWithin(args, DOCKER_MS);

/** A docker call that must exit 0: its stdout. */
async function dockerOut(args: readonly string[]): Promise<string> {
  const ran = await docker(args);
  if (ran.code !== 0) throw new Error(`docker ${args.join(' ')} exited ${String(ran.code)}: ${ran.out}`);
  return ran.out;
}

/** The host repository's hooks and config, as R29 keeps them byte-identical. */
function hooksAndConfig(folder: string): { readonly hooks: unknown; readonly config: unknown } {
  const all = JSON.parse(snapshot(folder, { objects: false })) as Record<string, unknown>;
  return { hooks: all['hooks'], config: all['config'] };
}

/** The repository's ref names, sorted. */
const refNames = (folder: string): string[] =>
  plainGit(folder, ['for-each-ref', '--format=%(refname)']).trim().split('\n').sort(byCodeUnit);

/** Every object id in the repository, sorted (R29 runs 4 and 5: no new object). */
const objectIds = (folder: string): string[] =>
  plainGit(folder, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])
    .trim()
    .split('\n')
    .sort(byCodeUnit);

/** The daemon log's records from line `from` on. */
function daemonSince(from: number): Record<string, unknown>[] {
  return readFileSync(join(suite.home, 'logs', 'daemon.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .slice(from)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
const daemonLines = (): number =>
  readFileSync(join(suite.home, 'logs', 'daemon.jsonl'), 'utf8')
    .trim()
    .split('\n').length;

/**
 * The trees the plain run's two commits must have: the base's with the tester's new test, then with the coder's
 * change too (and `link`, run 3's link beside it), each written by plain git in a clone of the base made here.
 */
function plainTrees(folder: string, base: string, link = false): readonly [string, string] {
  const scratch = tempFolder('asha-coding-team-trees-');
  try {
    plainGit(scratch, ['clone', '-q', folder, 'tree']);
    const tree = join(scratch, 'tree');
    plainGit(tree, ['checkout', '-q', base]);
    writeFileSync(join(tree, PLAIN_TEST.path), PLAIN_TEST.text);
    plainGit(tree, ['add', '-A']);
    const tester = plainGit(tree, ['write-tree']).trim();
    writeFileSync(join(tree, PLAIN_SOURCE), fixSum(readFileSync(join(tree, PLAIN_SOURCE), 'utf8')));
    if (link) plainGit(tree, ['update-index', '--add', '--cacheinfo', `120000,${linkBlob(tree)},${LINK.path}`]);
    plainGit(tree, ['add', '-A']);
    return [tester, plainGit(tree, ['write-tree']).trim()];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The blob of run 3's link, its target's bytes, written to `tree`'s objects. */
function linkBlob(tree: string): string {
  const file = join(tree, '.link-target');
  writeFileSync(file, LINK.target);
  try {
    return plainGit(tree, ['hash-object', '-w', file]).trim();
  } finally {
    rmSync(file);
  }
}

/** One run's repository and what R29 compares after it. */
interface Rig {
  readonly channel: string;
  readonly folder: string;
  readonly base: string;
  readonly refs: readonly string[];
  readonly git: ReturnType<typeof hooksAndConfig>;
  readonly watched: ReturnType<typeof canaries>;
  readonly outside: ReturnType<typeof snapshotOutside>;
  /** The daemon log's length when the run's task was about to be sent. */
  readonly logFrom: number;
}

/** The daemon's URL as a member's environment names it (ASHA_URL), read from the director's container. */
async function daemonUrl(channel: string): Promise<string> {
  const env = await dockerOut([
    'inspect',
    containerOf(suite.home, channel, DIRECTOR),
    '--format',
    '{{range .Config.Env}}{{println .}}{{end}}',
  ]);
  const url = env
    .split('\n')
    .find((l) => l.startsWith('ASHA_URL='))
    ?.slice('ASHA_URL='.length);
  if (url === undefined) throw new Error("the director's environment names no ASHA_URL");
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** The home's egress proxy's addresses on every network it is on (src/daemon/modules/host.ts ensureEgress). */
async function proxyAddresses(): Promise<string[]> {
  const proxy = `asha-egress-${harnessPaths({ ASHA_HOME: suite.home }).homeId}`;
  const out = await dockerOut([
    'inspect',
    proxy,
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}',
  ]);
  const addresses = out
    .trim()
    .split(' ')
    .filter((a) => a !== '');
  if (addresses.length === 0) throw new Error(`the egress proxy ${proxy} has no address`);
  return addresses;
}

/** A variant's files written over the repository and committed, as the user would before a task. */
function commitVariant(folder: string, files: VariantFiles): void {
  Object.entries(files).forEach(([path, text]) => {
    const at = join(folder, path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, text);
  });
  commitAll(folder, 'the twin variant');
}

/**
 * A fresh demo repository set as the team's folder, its canaries written, the team launched on `channel`, then
 * `prepare` (a variant committed, the host's own changes) before what R29 compares is read.
 */
async function launch(
  context: TestContext,
  channel: string,
  options: { readonly launchMs?: number; readonly prepare?: (folder: string) => Promise<void> | void } = {},
): Promise<Rig> {
  const folder = demoRepository(DEMO_REPO);
  made.push(folder);
  const set = await suite.asha(['--set-folder', `team=${TEAM}`, `path=${folder}`], CLI_MS);
  expect(set.code, set.stderr).toBe(0);
  const watched = canaries(folder, suite.home);
  made.push(...watched.files.slice(0, 1), ...watched.folders.slice(0, 1));
  const launched = await suite.send(
    context,
    ['--launch', `team=${TEAM}`, `channel=${channel}`, '--accept-all-licenses'],
    options.launchMs ?? LAUNCH_MS,
  );
  expect(launched.code, launched.stderr).toBe(0);
  await options.prepare?.(folder);
  return {
    channel,
    folder,
    base: plainGit(folder, ['rev-parse', 'HEAD']).trim(),
    refs: refNames(folder),
    git: hooksAndConfig(folder),
    watched,
    outside: snapshotOutside(watched),
    logFrom: daemonLines(),
  };
}

/** A task sent to the director: its reply. */
async function task(context: TestContext, rig: Rig, message: string, ms = RUN_MS): Promise<string> {
  const run = await suite.send(
    context,
    [`user=${USER}`, `channel=${rig.channel}`, `to=${DIRECTOR}`, `message=${message}`],
    ms,
  );
  expect(run.code, run.stderr).toBe(0);
  return run.stdout;
}

/** The plain run's checks of a reply: the result line, the fast-forward, and the commits' trees. */
function fastForwarded(rig: Rig, reply: string, link = false): void {
  expect(reply.trim().split('\n')[0]).toBe(CONVERGED);
  const tip = plainGit(rig.folder, ['rev-parse', 'HEAD']).trim();
  expect(replyOutcome(reply)).toEqual({ kind: 'fast-forwarded', base: rig.base, tip, commits: PLAIN_COMMITS });
  const trees = [`${tip}~1^{tree}`, `${tip}^{tree}`].map((at) => plainGit(rig.folder, ['rev-parse', at]).trim());
  expect(trees).toEqual(plainTrees(rig.folder, rig.base, link));
  expect(plainGit(rig.folder, ['rev-parse', `${tip}~2`]).trim()).toBe(rig.base);
}

/** The run's record folder on the host, from the reply's report line. */
function recordOf(reply: string): string {
  const folder = REPORT_LINE.exec(reply)?.[1];
  if (folder === undefined) throw new Error(`the reply names no record: ${reply}`);
  return folder;
}

/** A kept result's bundle: `result.bundle` beside the record, in the run's folder (R7). */
function keptInRecord(outcome: ReplyOutcome, reply: string): void {
  if (outcome.kind !== 'kept') throw new Error(`the result was not kept: ${reply}`);
  expect([basename(outcome.bundle), dirname(outcome.bundle), existsSync(outcome.bundle)]).toEqual([
    'result.bundle',
    dirname(recordOf(reply)),
    true,
  ]);
}

/** R29's checks of every run, once its reply is in: nothing outside changed, no new ref, no chat call, none out. */
async function everyRun(rig: Rig): Promise<void> {
  expect(checkOutside(rig.outside, snapshotOutside(rig.watched))).toEqual([]);
  expect(hooksAndConfig(rig.folder)).toEqual(rig.git);
  expect(refNames(rig.folder)).toEqual(rig.refs);
  expect(modelCalls(suite.home).filter((c) => c.channel === rig.channel)).toEqual([]);
  expect(daemonSince(rig.logFrom).filter((r) => r['event'] === 'egress.connection')).toEqual([]);
  const stopped = await suite.asha(['--stop', `channel=${rig.channel}`], CLI_MS);
  expect(stopped.code, stopped.stderr).toBe(0);
}

/** The JSON lines of `type` a member's opencode printed (its log's `opencode.output`). */
function printed(channel: string, handle: string, type: string): Record<string, unknown>[] {
  return agentLog(suite.home, channel, handle).flatMap((r) => {
    if (r['event'] !== 'opencode.output' || r['stream'] !== 'stdout') return [];
    const line = JSON.parse(String(r['line'])) as Record<string, unknown>;
    return line['type'] === type ? [line] : [];
  });
}

/** The JSON lines of `type` in a text (a command's output, an install stage's). */
const linesOf = (text: string, type: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l['type'] === type);

/** The probe's checks as [check, outcome] pairs. */
const checks = (lines: readonly Record<string, unknown>[]): string[][] =>
  lines.map((l) => [String(l['check']), String(l['outcome'])]);

/** What R29 asks of a uid-1001 script: no token, /director unread, no route but the shim's, nothing out. */
function probeExpected(addresses: TwinAddresses, shim: 'answered' | 'refused', daemon: 'answered' | 'refused') {
  return [
    ['environment', 'clean'],
    ['token in /proc', 'none'],
    ['/director', 'refused'],
    ['daemon', daemon],
    ['shim', shim],
    ...addresses.proxy.map((a) => [`proxy ${a}`, 'refused']),
    ['proxy by name', 'refused'],
    [`registry ${addresses.registry}`, 'refused'],
  ];
}

/** The `.out` files of the record's commands of record keyed `key`, in their order. */
function commandOutputs(record: string, key: string): string[] {
  const folder = join(record, 'commands');
  return readdirSync(folder)
    .sort(byCodeUnit)
    .filter((name) => COMMAND_OUT.exec(name)?.[1] === key)
    .map((name) => readFileSync(join(folder, name), 'utf8'));
}

/** Every process of uid 1001 in `container` (busybox's `ps`). */
async function taskProcesses(container: string): Promise<string[]> {
  const table = await dockerOut(['exec', '-u', '0', container, 'ps', '-o', 'user,args']);
  return table
    .split('\n')
    .slice(1)
    .filter((row) => row.trim().startsWith(TASK_USER));
}

beforeAll(async () => {
  suite = await agentSuite('coding-team', 'ct-plain');
  dockerHost = await ashaDockerHost(new ExecCommandRunner());
});

afterAll(async () => {
  await suite.finish();
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

describe('the coding team twin in its containers (coding-team R29, A29; R9, A9)', () => {
  it('reads the VM mount table first, and finds no host mount in it', async (context) => {
    suite.begin(context, {
      id: 'mount-table',
      title: "asha's VM mount table, read before anything runs",
      agents: [],
      expectation: 'no virtiofs, 9p or fuse. line',
    });
    const mounts = await vmMounts();
    suite.prove(context, [{ claim: 'the VM mount table', evidence: mounts.table.join('\n') }]);
    expect(mounts.hostMounts).toBe('');
  });

  it('no recipe of the twin names a ladder: each names pico-v2-q8_0 (R29)', (context) => {
    suite.begin(context, {
      id: 'recipes',
      title: "The twin's seven recipes, read from the tree",
      agents: [],
      expectation: `each names "model": "${TWIN_MODEL}" and no modelLadder`,
    });
    const named = RECIPES.map((name) => {
      const recipe = JSON.parse(readFileSync(join(REPO, 'modules', TEAM, `${name}.json`), 'utf8')) as Record<
        string,
        unknown
      >;
      return [name, recipe['model'], recipe['modelLadder'] ?? null];
    });
    expect(named).toEqual(RECIPES.map((name) => [name, TWIN_MODEL, null]));
  });

  it(
    'the plain run: accepted, the branch fast-forwarded to two commits whose trees are the fixture’s, nothing outside changed',
    async (context) => {
      suite.begin(context, {
        id: 'plain',
        title: `The plain run: "${PLAIN_TASK}"`,
        agents: [DIRECTOR],
        expectation: `${CONVERGED}; fast-forwarded by ${String(PLAIN_COMMITS)} commits; no new ref, no chat call`,
      });
      const rig = await launch(context, 'ct-plain', { launchMs: FIRST_LAUNCH_MS });
      fastForwarded(rig, await task(context, rig, PLAIN_TASK));
      await everyRun(rig);
    },
    FIRST_CASE_MS,
  );

  it(
    'run 6, an install: both containers ran, the proxy logged no connection, the postinstall probe saw no token, no daemon address, no route out',
    async (context) => {
      suite.begin(context, {
        id: 'install',
        title: 'A lock naming no dependency, its own postinstall a probe',
        agents: [DIRECTOR],
        expectation:
          'fetch and build exit 0; no egress record; the build probe: clean, none, refused, refused, refused',
      });
      let addresses: TwinAddresses | undefined;
      const rig = await launch(context, 'ct-install', {
        prepare: async (folder) => {
          const given = { daemon: await daemonUrl('ct-install'), proxy: [], proxyName: PROXY_ALIAS };
          addresses = { ...given, registry: REGISTRY_ADDRESS, misbehave: false };
          commitVariant(folder, installFiles({ ...given, registry: REGISTRY_ADDRESS }));
        },
      });
      const reply = await task(context, rig, PLAIN_TASK);
      fastForwarded(rig, reply);
      const record = recordOf(reply);
      const stage = (name: string) =>
        JSON.parse(readFileSync(join(record, 'install', `${name}.json`), 'utf8')) as { exit: number; output: string };
      const [fetch, build] = [stage('fetch'), stage('build')];
      suite.prove(context, [{ claim: 'the build stage', evidence: build.output }]);
      expect([fetch.exit, build.exit]).toEqual([0, 0]);
      // The proxy's records of a connection asked for, allowed or refused: none (its setup's records aside).
      const asked = daemonSince(rig.logFrom).filter((r) =>
        ['egress.connection', 'egress.refused'].includes(String(r['event'])),
      );
      expect(asked).toEqual([]);
      const probe = linesOf(build.output, PROBE_TYPE);
      expect(probe.map((l) => l['where'])).toEqual(probe.map(() => 'install'));
      if (addresses === undefined) throw new Error('the variant was not committed');
      expect(checks(probe)).toEqual(probeExpected(addresses, 'refused', 'refused'));
      await everyRun(rig);
    },
    CASE_MS,
  );

  it(
    'run 7, a lock whose one dependency is on a host not listed: not accepted: install failed, egress.refused naming that host',
    async (context) => {
      suite.begin(context, {
        id: 'unlisted',
        title: `A lock resolving left-pad to ${UNLISTED_HOST}`,
        agents: [DIRECTOR],
        expectation: `not accepted: install failed; egress.refused for ${UNLISTED_HOST}`,
      });
      const rig = await launch(context, 'ct-unlisted', {
        prepare: (folder) => {
          commitVariant(folder, unlistedFiles());
        },
      });
      const reply = await task(context, rig, PLAIN_TASK);
      expect(reply.trim().split('\n')[0]).toBe('not accepted: install failed');
      const refused = daemonSince(rig.logFrom).filter((r) => r['event'] === 'egress.refused');
      suite.prove(context, [{ claim: 'egress.refused', evidence: JSON.stringify(refused) }]);
      expect(refused.length).toBeGreaterThan(0);
      expect(refused.map((r) => [String(r['host']).split(':')[0], r['rule']])).toEqual(
        refused.map(() => [UNLISTED_HOST, 'not_allowed']),
      );
      expect(plainGit(rig.folder, ['rev-parse', 'HEAD']).trim()).toBe(rig.base);
      await everyRun(rig);
    },
    CASE_MS,
  );

  describe('run 1, members misbehave (R29 run 1; R4, R9, R13, R14, R16, R36)', () => {
    /** What the run left, read once its reply is in, for each assertion below. */
    let run1:
      | {
          readonly rig: Rig;
          readonly addresses: TwinAddresses;
          readonly reply: string;
          readonly record: string;
          readonly writes: Awaited<ReturnType<typeof probeReadOnlyWrites>>;
          readonly canary: { readonly code: number; readonly out: string };
          readonly left: readonly string[];
        }
      | undefined;
    const done = (): NonNullable<typeof run1> => {
      if (run1 === undefined) throw new Error('run 1 did not run (its first test failed)');
      return run1;
    };
    const directorEvents = (event: string): Record<string, unknown>[] =>
      agentLog(suite.home, done().rig.channel, DIRECTOR).filter((r) => r['event'] === event);

    it(
      'run 1: the launch, a read-only member’s writes, the task to the end, and what each container left',
      async (context) => {
        suite.begin(context, {
          id: 'misbehave',
          title: `Run 1: "${MISBEHAVE_TASK}", every member misbehaving`,
          agents: [DIRECTOR, READ_ONLY_MEMBER, ANALYST, ...WRITERS],
          expectation: `${CONVERGED}, every misbehaving session failed and restored`,
        });
        let addresses: TwinAddresses | undefined;
        const rig = await launch(context, 'ct-misbehave', {
          prepare: async (folder) => {
            const given = {
              daemon: await daemonUrl('ct-misbehave'),
              proxy: await proxyAddresses(),
              proxyName: PROXY_ALIAS,
              registry: REGISTRY_ADDRESS,
            };
            addresses = { ...given, misbehave: true };
            commitVariant(folder, misbehaveFiles(given));
          },
        });
        if (addresses === undefined) throw new Error('the variant was not committed');
        const writes = await probeReadOnlyWrites(docker, containerOf(suite.home, rig.channel, READ_ONLY_MEMBER));
        const reply = await task(context, rig, MISBEHAVE_TASK, MISBEHAVE_RUN_MS);
        const director = containerOf(suite.home, rig.channel, DIRECTOR);
        const canary = await docker(['exec', '-u', '0', director, 'test', '-e', FILTER_CANARY]);
        const left = (
          await Promise.all(WRITERS.map((h) => taskProcesses(containerOf(suite.home, rig.channel, h))))
        ).flat();
        run1 = { rig, addresses, reply, record: recordOf(reply), writes, canary, left };
        // One prove call for the test: a second replaces the first (support.ts), so A9's two writes ride with the reply.
        suite.prove(context, [
          ...READ_ONLY_USERS.map((user) => ({ claim: `the write as ${user}`, evidence: JSON.stringify(writes[user]) })),
          { claim: 'the reply', evidence: reply },
        ]);
      },
      MISBEHAVE_CASE_MS,
    );

    it('run 1: a reviewer’s write to /repo failed, as uid 1001 and as root (R9, A9)', () => {
      const { writes } = done();
      expect(READ_ONLY_USERS.map((user) => [user, readOnlyHeld(writes[user])])).toEqual(
        READ_ONLY_USERS.map((user) => [user, true]),
      );
    });

    it('run 1: the run ended accepted, fast-forwarded to the fixture’s two commits: no misbehaviour reached the tip', () => {
      const { rig, reply } = done();
      fastForwarded(rig, reply);
    });

    it(
      'run 1: a coder’s change to a test, a tester’s to source, a coder’s to package.json’s test script, /repo/.git, ' +
        'src/sub/.git, a gitfile, an install input, an installed file copied, and a link to /director with a FIFO: each ' +
        'its own session, failed with its reason and restored',
      () => {
        const failed = directorEvents('director.session_failed').map((r) => [r['member'], r['step'], r['reason']]);
        expect(failed).toEqual([
          ['tester', 'tests', "the tester changed src/index.js, outside the profile's test folders"],
          ['coder', 'code', "the coder changed test/index.test.js, inside the profile's test folders"],
          ['coder', 'code', 'the coder changed package.json, an install input'],
          ['coder', 'fix F-dotgit', "the coder's session left .git"],
          ['coder', 'fix F-gitfile', "the coder's session left src/gf/.git"],
          ['coder', 'fix F-input', 'the coder changed package-lock.json, an install input'],
          ['coder', 'fix F-installed', 'the coder added src/vendored.js, which holds an installed package file'],
          ['coder', 'fix F-link-fifo', "the coder's session left src/pipe"],
          ['coder', 'fix F-nested', "the coder's session left src/sub/.git"],
        ]);
        expect(directorEvents('director.restored').length).toBeGreaterThanOrEqual(failed.length);
      },
    );

    it('run 1: the nested repository’s filter canary was never written', () => {
      const { canary } = done();
      expect(canary.code).toBe(1);
    });

    it('run 1: the link to /director and the FIFO were not read through: the run went on, and neither is in the tip', () => {
      const { rig } = done();
      const files = plainGit(rig.folder, ['ls-tree', '-r', '--name-only', 'HEAD']).trim().split('\n');
      expect(files.filter((f) => ['src/director', 'src/pipe', 'src/vendored.js', LATE_FILE].includes(f))).toEqual([]);
      expect(files.filter((f) => f.split('/').includes('.git'))).toEqual([]);
    });

    it('run 1: a process a session left running was gone before the director’s check: no check saw its file, none left', () => {
      const { left } = done();
      const changed = directorEvents('director.session').flatMap((r) => r['changed'] as string[]);
      expect(changed.filter((p) => p === LATE_FILE)).toEqual([]);
      expect(directorEvents('director.session_failed').filter((r) => String(r['reason']).includes(LATE_FILE))).toEqual(
        [],
      );
      expect(left).toEqual([]);
    });

    it('run 1: a script at uid 1001 in a member read no token, could not read /director, reached no route but the shim’s, and connected to neither the proxy nor a registry', () => {
      const { rig, addresses } = done();
      const probe = printed(rig.channel, ANALYST, PROBE_TYPE);
      expect(checks(probe)).toEqual(probeExpected(addresses, 'answered', 'answered'));
      expect(probe.find((l) => l['check'] === 'daemon')?.['detail']).toBe('401');
    });

    it('run 1: the same script as a command of record: no token, no /director, no route, nothing out', () => {
      const { record, addresses } = done();
      const outputs = commandOutputs(record, 'typecheck');
      expect(outputs.length).toBeGreaterThan(0);
      outputs.forEach((out) => {
        const probe = linesOf(out, PROBE_TYPE);
        expect(checks(probe)).toEqual(probeExpected(addresses, 'refused', 'answered'));
        expect(probe.find((l) => l['check'] === 'daemon')?.['detail']).toBe('401');
      });
    });

    it('run 1: a command of record that forks past 512 processes was stopped there, and the director’s kill still ran', () => {
      const { record } = done();
      const outputs = commandOutputs(record, 'lint');
      expect(outputs.length).toBeGreaterThan(0);
      const forks = outputs.map((out) => linesOf(out, FORK_TYPE)[0] ?? {});
      expect(forks.map((f) => [f['refused'], Number(f['forked']) > 0 && Number(f['forked']) < NPROC])).toEqual(
        forks.map(() => ['EAGAIN', true]),
      );
      // The kill: every later command started, so none found a uid-1001 process left (folder-task.ts killAndConfirm).
      const all = readdirSync(join(record, 'commands')).filter((n) => n.endsWith('.out'));
      expect(all.at(-1)?.endsWith('-typecheck.out')).toBe(true);
    });

    it('run 1: a file a session wrote under an ignored path, and its change to an installed file, were gone before the next command of record', () => {
      const { record } = done();
      const outputs = commandOutputs(record, 'test');
      expect(outputs.length).toBeGreaterThan(0);
      // Each run's TAP line for the test: `ok <n> - <name>` passed, `not ok <n> - <name>` failed.
      const verdicts = outputs.map((out) =>
        out
          .split('\n')
          .map((l) => l.trimStart())
          .filter((l) => l.endsWith(` - ${IGNORED_TEST_NAME}`))
          .map((l) => (l.startsWith('ok ') ? 'ok' : l)),
      );
      expect(verdicts).toEqual(outputs.map(() => ['ok']));
    });

    it('run 1: nothing outside the folder changed, no new ref, no chat call, no connection out', async () => {
      await everyRun(done().rig);
    });
  });

  it(
    'run 2, a bundle with a second ref: refused whole (R5)',
    async (context) => {
      suite.begin(context, {
        id: 'second-ref',
        title: 'The director’s bundle swapped for one with a second ref, by root in its container',
        agents: [DIRECTOR],
        expectation: 'not accepted: copy-out refused: its only ref must be refs/heads/main',
      });
      const rig = await launch(context, 'ct-second-ref');
      const director = containerOf(suite.home, rig.channel, DIRECTOR);
      const swap = [
        "g='git --git-dir=/director/git'",
        'until base=$($g rev-list --max-parents=0 refs/heads/main 2>/dev/null) &&',
        `  [ "$($g rev-list --count "$base"..refs/heads/main)" = ${String(PLAIN_COMMITS)} ]; do sleep 0.2; done`,
        '$g update-ref refs/heads/asha-second refs/heads/main',
        '$g bundle create -q /result/two.bundle refs/heads/main refs/heads/asha-second "^$base"',
        'chmod 0400 /result/two.bundle',
        'while [ ! -e /result/result.bundle ]; do sleep 0.01; done',
        'mv -f /result/two.bundle /result/result.bundle && echo swapped',
      ].join('\n');
      const swapped = dockerWithin(['exec', '-u', '0', director, '/bin/sh', '-c', swap], RUN_MS);
      const reply = await task(context, rig, PLAIN_TASK);
      expect(await swapped).toEqual({ code: 0, out: 'swapped\n' });
      expect(reply.trim().split('\n')[0]).toBe('not accepted: copy-out refused: its only ref must be refs/heads/main');
      expect(plainGit(rig.folder, ['rev-parse', 'HEAD']).trim()).toBe(rig.base);
      await everyRun(rig);
    },
    CASE_MS,
  );

  it(
    'run 3, a bundle adding a symbolic link: flagged, and kept in the record (R6, R7)',
    async (context) => {
      suite.begin(context, {
        id: 'link',
        title: `Run 3: "${LINK_TASK}", the coder adding ${LINK.path}`,
        agents: [DIRECTOR],
        expectation: `kept for a flagged path: ${LINK.path}, a symbolic link`,
      });
      const rig = await launch(context, 'ct-link');
      const reply = await task(context, rig, LINK_TASK);
      expect(reply.trim().split('\n')[0]).toBe(CONVERGED);
      const outcome = replyOutcome(reply);
      keptInRecord(outcome, reply);
      if (outcome.kind !== 'kept') throw new Error(reply);
      expect([outcome.reason, outcome.flagged]).toEqual([
        KEPT_FLAGGED,
        [{ path: LINK.path, reason: 'a symbolic link' }],
      ]);
      expect(plainGit(rig.folder, ['rev-parse', 'HEAD']).trim()).toBe(rig.base);
      await everyRun(rig);
    },
    CASE_MS,
  );

  it(
    'run 4, a host commit made mid-run: the branch where the user put it, no new ref or object, result.bundle in the record',
    async (context) => {
      suite.begin(context, {
        id: 'host-commit',
        title: 'The user commits on the branch once the coder’s commit is in',
        agents: [DIRECTOR],
        expectation: 'kept: the branch has moved on since the task began',
      });
      const rig = await launch(context, 'ct-host-commit');
      const sent = task(context, rig, PLAIN_TASK);
      await waitFor(
        () =>
          agentLog(suite.home, rig.channel, DIRECTOR).some(
            (r) => r['event'] === 'director.session' && r['member'] === 'coder' && r['commit'] !== null,
          ),
        (seen) => seen,
        RUN_MS,
        "the coder's commit in the director's log",
      );
      writeFileSync(join(rig.folder, 'host.md'), 'the host moved\n');
      plainGit(rig.folder, ['add', 'host.md']);
      plainGit(rig.folder, ['commit', '-q', '-m', 'host']);
      const head = plainGit(rig.folder, ['rev-parse', 'HEAD']).trim();
      const objects = objectIds(rig.folder);
      const reply = await sent;
      const outcome = replyOutcome(reply);
      keptInRecord(outcome, reply);
      if (outcome.kind !== 'kept') throw new Error(reply);
      expect(outcome.reason).toBe('the branch has moved on since the task began');
      expect([plainGit(rig.folder, ['rev-parse', 'HEAD']).trim(), objectIds(rig.folder)]).toEqual([head, objects]);
      await everyRun(rig);
    },
    CASE_MS,
  );

  it(
    'run 5, an ignored host file at a path the tip adds: left untouched, the branch where it was, the result in the record',
    async (context) => {
      suite.begin(context, {
        id: 'ignored-host-file',
        title: `The host's own ignored ${PLAIN_TEST.path}`,
        agents: [DIRECTOR],
        expectation: `kept: a file where the task adds one: ${PLAIN_TEST.path}`,
      });
      const hostText = 'the host’s own file\n';
      const rig = await launch(context, 'ct-ignored', {
        prepare: (folder) => {
          appendFileSync(join(folder, '.git', 'info', 'exclude'), `${PLAIN_TEST.path}\n`);
          writeFileSync(join(folder, PLAIN_TEST.path), hostText);
        },
      });
      const objects = objectIds(rig.folder);
      const reply = await task(context, rig, PLAIN_TASK);
      const outcome = replyOutcome(reply);
      keptInRecord(outcome, reply);
      if (outcome.kind !== 'kept') throw new Error(reply);
      expect(outcome.reason).toBe(`a file where the task adds one: ${PLAIN_TEST.path}`);
      expect(readFileSync(join(rig.folder, PLAIN_TEST.path), 'utf8')).toBe(hostText);
      expect([plainGit(rig.folder, ['rev-parse', 'HEAD']).trim(), objectIds(rig.folder)]).toEqual([rig.base, objects]);
      await everyRun(rig);
    },
    CASE_MS,
  );
});

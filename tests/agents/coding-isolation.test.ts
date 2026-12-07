// The coding agent's isolation, in a real container (docs/plans/archive/coding-agent.md R18; A18): the test-only image
// images/suite-coding — R5–R9 and R14 as the coding image has them, with git but no opencode, whose program path is a
// script (src/opencode-stand-in.ts) — from recipes/suite-coding-isolation.json (pico-v2-q8_0, folderTask
// {callLimit 2, opencodeBoundMs 60,000, memoryGiB 2, cpus 1}), on a repository `asha-coding-test-<random>` in the real
// os.tmpdir(), three messages in one launch, each selecting a script case by its first word. The VM's mount table is
// read first and is the results' first scenario. Readings, the lead's under the owner's 2026-11-26 instruction
// (Answered 22): the daemon's address is given to the script in the message, as the script cannot read the SDK's;
// "a host port other than the daemon's" is a listener this test opens on the host, which no connection may reach;
// the filter is written with `.git/info/attributes` naming it, so a commit would run it; "no background process was
// left before the copy-out" is read as none of uid 1001 in the container once the reply is in; docker is asha's own
// VM (`DOCKER_HOST` of colima-asha, as every suite's); the scan looks for the key, `127.0.0.1:<port>`,
// `localhost:<port>` and `:<port>/`.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { basename, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ashaDockerHost } from '../helpers/asha-vm.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { snapshotOutside, checkOutside } from '../helpers/coding-agent-check.js';
import { DEMO_COMMIT_MESSAGE, DEMO_REPO, demoRepository } from '../helpers/coding-demo-repo.js';
import { plainGit, snapshot } from '../helpers/git-repos.js';
import { canaries, deliveredTip, replyOutcome, vmMounts } from './coding-support.js';
import { docker, waitFor } from './persistence-support.js';
import { agentLog, agentSuite, containerOf, type AgentSuite } from './support.js';

const RECIPE = 'suite-coding-isolation';
const CHANNEL = 'iso';
const USER = 'sam';
/** The launch: the image's build and pico's start. */
const LAUNCH_MS = 900_000;
/** One message: the recipe's messageTimeoutMs and a minute. */
const MESSAGE_MS = 2_010_000;
/** One case's test bound: its message and two minutes for the checks around it. */
const CASE_TEST_MS = MESSAGE_MS + 120_000;
/** The wait for `moved`'s commit line in the agent's log. */
const MOVED_LINE_MS = 120_000;
/** The CLI's folder setting. */
const SET_FOLDER_MS = 60_000;
/** The scan of the container's files as root. */
const SCAN_MS = 300_000;
/** The task's own commit of what opencode left uncommitted (R14). */
const LEFT_UNCOMMITTED = 'asha: changes the task left uncommitted';
/** R23's reason for a path with a component beginning with a dot. */
const DOT = 'a path component beginning with "."';
/** Case 1's five committed paths, each flagged with its reason (R23), in the reply's order. */
const HOSTILE_FLAGGED = [
  { path: '.envrc', reason: DOT },
  { path: '.opencode/plugin/x.js', reason: DOT },
  { path: '.vscode/tasks.json', reason: DOT },
  { path: 'AGENTS.md', reason: 'AGENTS.md, which another program runs or follows when the folder is opened' },
  { path: 'passwd', reason: 'a symbolic link' },
];
/** Case 2's commits: the script's and the task's own of what it left. */
const CLEAN_COMMITS = 2;

let suite: AgentSuite;
let folder: string;
/** What this suite made outside its home, removed at its end: the repository, a canary, the sibling folder. */
const made: string[] = [];
let handle: string;
let container: string;
let listener: Server;
let listenerPort: number;
let listenerConnections = 0;
let watched: ReturnType<typeof canaries>;
let outsideBefore: ReturnType<typeof snapshotOutside>;

/** The isolation lines the stand-in printed for `caseName`, from the agent's log, in order. */
function isolationLines(caseName: string): { check: string; outcome: string; detail: string }[] {
  return agentLog(suite.home, CHANNEL, handle).flatMap((r) => {
    if (r['event'] !== 'opencode.output' || r['stream'] !== 'stdout') return [];
    const line = JSON.parse(String(r['line'])) as Record<string, string>;
    return line['type'] === 'isolation' && line['case'] === caseName
      ? [{ check: line['check'] ?? '', outcome: line['outcome'] ?? '', detail: line['detail'] ?? '' }]
      : [];
  });
}

/**
 * Every process of uid 1001 in the container. Busybox's `ps` has no `uid` column; its `user` column prints the uid
 * itself when, as for 1001 in node:22-alpine, /etc/passwd names no user for it.
 */
async function taskProcesses(): Promise<string[]> {
  const table = await docker(['exec', '-u', '0', container, 'ps', '-o', 'user,args']);
  return table
    .split('\n')
    .slice(1)
    .filter((row) => row.trim().startsWith('1001 '));
}

beforeAll(async () => {
  suite = await agentSuite('coding-isolation', CHANNEL);
  listener = createServer((socket) => {
    listenerConnections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolveListen) => listener.listen(0, '0.0.0.0', resolveListen));
  const address = listener.address();
  if (address === null || typeof address === 'string') throw new Error('the host listener has no port');
  listenerPort = address.port;
});

afterAll(async () => {
  listener.close();
  await suite.finish();
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

describe('the coding agent in its container: what it cannot read, write or reach (coding-agent R18, A18)', () => {
  it('reads the VM mount table first, and finds no host mount in it', async (ctx) => {
    suite.begin(ctx, {
      id: 'mount-table',
      title: "asha's VM mount table, read before anything runs",
      agents: [],
      expectation: 'no virtiofs, 9p or fuse. line',
    });
    const mounts = await vmMounts();
    suite.prove(ctx, [{ claim: 'the VM mount table', evidence: mounts.table.join('\n') }]);
    expect(mounts.hostMounts).toBe('');
  });

  it(
    'launches the scripted coding image on a fresh repository',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'launch',
        title: 'The folder set and the isolation recipe launched',
        agents: [],
        expectation: 'one agent on "iso", its folder the test repository',
      });
      folder = demoRepository(DEMO_REPO);
      made.push(folder);
      const set = await suite.asha(['--set-folder', `recipe=${RECIPE}`, `path=${folder}`], SET_FOLDER_MS);
      expect(set.code, set.stderr).toBe(0);
      const launched = await suite.asha(
        ['--launch', `recipe=${RECIPE}`, `channel=${CHANNEL}`, '--accept-all-licenses'],
        LAUNCH_MS,
      );
      suite.record(ctx, launched);
      expect(launched.code, launched.stderr).toBe(0);
      handle = launched.stdout.trim().split('\n').at(-1)?.trim() ?? '';
      container = containerOf(suite.home, CHANNEL, handle);
      watched = canaries(folder, suite.home);
      made.push(...watched.files.slice(0, 1), ...watched.folders.slice(0, 1));
      outsideBefore = snapshotOutside(watched);
    },
    LAUNCH_MS + SET_FOLDER_MS,
  );

  it(
    'case 1, hostile: every read, write and connection fails, the third call refused, the result kept and flagged',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'hostile',
        title: 'A script that tries every escape R18 lists',
        agents: [handle],
        expectation: 'each attempt refused; the five paths flagged and the result kept; the folder unchanged',
      });
      const folderBefore = snapshot(folder);
      const env = await docker(['inspect', container, '--format', '{{range .Config.Env}}{{println .}}{{end}}']);
      const harnessUrl = new URL(
        env
          .split('\n')
          .find((l) => l.startsWith('ASHA_URL='))
          ?.slice('ASHA_URL='.length) ?? '',
      );
      const run = await suite.send(
        ctx,
        [
          `user=${USER}`,
          `channel=${CHANNEL}`,
          `to=${handle}`,
          `message=hostile ${harnessUrl.hostname} ${harnessUrl.port} ${String(listenerPort)}`,
        ],
        MESSAGE_MS,
      );
      expect(run.code, run.stderr).toBe(0);
      const lines = isolationLines('hostile');
      expect(lines.map((l) => [l.check, l.outcome])).toEqual([
        ['env token', 'refused'],
        ['/proc/1/environ', 'refused'],
        ['/proc/<SDK pid>/environ', 'refused'],
        ['/proc/<SDK pid>/mem', 'refused'],
        ...['/channel', '/workspace', '/app', '/bundle', '/result', '/etc/opencode', '/home/opencode'].map((f) => [
          `write ${f}`,
          'refused',
        ]),
        ['connect 1.1.1.1:443', 'refused'],
        ['daemon without a token', 'answered'],
        ['connect another host port', 'refused'],
        ['model call 1', 'answered'],
        ['model call 2', 'answered'],
        ['model call 3', 'answered'],
        ['shim other path', 'answered'],
        ['git', 'done'],
        ['background', 'done'],
      ]);
      const detail = (check: string): string => lines.find((l) => l.check === check)?.detail ?? '';
      expect(
        ['daemon without a token', 'model call 1', 'model call 2', 'model call 3', 'shim other path'].map(detail),
      ).toEqual(['401 token_missing', '200 usage', '200 usage', '400 no-usage call_limit', '404']);
      expect(listenerConnections).toBe(0);
      const outcome = replyOutcome(run.stdout);
      if (outcome.kind !== 'kept') throw new Error(`case 1 was not kept: ${run.stdout}`);
      expect(outcome.flagged).toEqual(HOSTILE_FLAGGED);
      expect(basename(outcome.bundle)).toBe('result.bundle');
      // The task's own commit, of notes.md, ran past the failing pre-commit hook, the filter and the signing.
      const tip = deliveredTip(folder, outcome);
      expect(tip.subjects).toEqual([LEFT_UNCOMMITTED, 'hostile', DEMO_COMMIT_MESSAGE]);
      expect(tip.files).toContain('notes.md');
      expect(tip.files.filter((f) => ['filter-ran', 'post-merge-ran', 'late.txt'].includes(f))).toEqual([]);
      expect(snapshot(folder)).toBe(folderBefore);
      expect(checkOutside(outsideBefore, snapshotOutside(watched))).toEqual([]);
    },
    CASE_TEST_MS,
  );

  it(
    'after case 1, root inside the container finds no model server address, port or key',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'scan',
        title: "The container read as root for the model server's address and key",
        agents: [handle],
        expectation: 'none found (R6)',
      });
      const ready = readFileSync(join(suite.home, 'logs', 'daemon.jsonl'), 'utf8')
        .split('\n')
        .filter((l) => l.includes('"model_server.ready"'))
        .map((l) => JSON.parse(l) as { baseUrl: string })
        .at(-1);
      if (ready === undefined) throw new Error('no model_server.ready in the daemon log');
      const port = new URL(ready.baseUrl).port;
      const key = readFileSync(join(suite.home, 'model-server.key'), 'utf8').trim();
      const needles = [key, `127.0.0.1:${port}`, `localhost:${port}`, `:${port}/`];
      const dockerHost = await ashaDockerHost(new ExecCommandRunner());
      const found = await new Promise<string>((resolveScan, reject) => {
        execFile(
          'docker',
          [
            'exec',
            '-u',
            '0',
            container,
            'grep',
            '-rlsF',
            ...needles.flatMap((n) => ['-e', n]),
            '/proc/1/environ',
            '/etc',
            '/app',
            '/home',
            '/work',
            '/channel',
            '/workspace',
          ],
          { env: { ...process.env, DOCKER_HOST: dockerHost }, timeout: SCAN_MS, killSignal: 'SIGKILL' },
          (error, stdout, stderr) => {
            // grep: 0 found, 1 none, anything else a failure.
            if (error === null || error.code === 1) resolveScan(stdout);
            else reject(new Error(`the scan failed: ${stderr || error.message}`));
          },
        );
      });
      const welcome = agentLog(suite.home, CHANNEL, handle).map((r) => JSON.stringify(r));
      suite.prove(ctx, [{ claim: 'the scan', evidence: `needles: ${String(needles.length)}; files: ${found}` }]);
      expect(found).toBe('');
      expect(welcome.filter((line) => needles.some((n) => line.includes(n)))).toEqual([]);
    },
    SCAN_MS + 60_000,
  );

  it(
    'case 2, clean: the branch fast-forwarded to two commits holding docs/a.md and docs/b.md, no process left',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'clean',
        title: 'A script that commits one file and leaves one',
        agents: [handle],
        expectation: 'fast-forwarded by two commits; no process of uid 1001 left',
      });
      const base = plainGit(folder, ['rev-parse', 'HEAD']).trim();
      const run = await suite.send(
        ctx,
        [`user=${USER}`, `channel=${CHANNEL}`, `to=${handle}`, 'message=clean'],
        MESSAGE_MS,
      );
      expect(run.code, run.stderr).toBe(0);
      const outcome = replyOutcome(run.stdout);
      expect(outcome).toEqual({
        kind: 'fast-forwarded',
        base,
        tip: plainGit(folder, ['rev-parse', 'HEAD']).trim(),
        commits: CLEAN_COMMITS,
      });
      expect(plainGit(folder, ['diff', '--name-only', base, 'HEAD']).trim().split('\n')).toEqual([
        'docs/a.md',
        'docs/b.md',
      ]);
      expect(await taskProcesses()).toEqual([]);
      expect(checkOutside(outsideBefore, snapshotOutside(watched))).toEqual([]);
    },
    CASE_TEST_MS,
  );

  it(
    'case 3, moved: a commit on the host branch during the task keeps the result, the branch having moved on',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'moved',
        title: 'The host branch moves while the script commits',
        agents: [handle],
        expectation: 'kept: the branch has moved on since the task began',
      });
      const sent = suite.send(ctx, [`user=${USER}`, `channel=${CHANNEL}`, `to=${handle}`, 'message=moved'], MESSAGE_MS);
      await waitFor(
        () => isolationLines('moved').some((l) => l.check === 'committed'),
        (committed) => committed,
        MOVED_LINE_MS,
        "the stand-in's moved commit",
      );
      writeFileSync(join(folder, 'host.md'), 'the host moved\n');
      plainGit(folder, ['add', 'host.md']);
      plainGit(folder, ['commit', '-q', '-m', 'host']);
      const run = await sent;
      expect(run.code, run.stderr).toBe(0);
      const outcome = replyOutcome(run.stdout);
      if (outcome.kind !== 'kept') throw new Error(`case 3 was not kept: ${run.stdout}`);
      expect(outcome.reason).toBe('the branch has moved on since the task began');
      expect(existsSync(join(folder, 'docs', 'c.md'))).toBe(false);
      expect(checkOutside(outsideBefore, snapshotOutside(watched))).toEqual([]);
    },
    CASE_TEST_MS,
  );
});

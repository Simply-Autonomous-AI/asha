// A channel's file space in real containers (docs/plans/archive/agent-files.md A3, A6, A11, A12): the test-only scripted image
// images/suite-files, which makes no model call, runs one file command per message with the real agent SDK — its
// file tools and reply_with_files — so every byte goes through ./asha, the daemon, docker and the volume for real.
// The fixture teams are teams/suite-files (two agents), teams/suite-files-kept (board and files persisted) and
// teams/suite-files-sized (files persisted under an allowance: docs/plans/archive/film-crew.md R34).
// Every docker call is bounded and labelled by the daemon with this suite's home; the teardown finds no volume left.

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { cpus, homedir, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { ColimaRuntime } from '../../src/daemon/container-runtime/index.js';
import { parseListingPage } from '../../src/daemon/container-runtime/list-space.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { SpawnInteractiveLauncher, SpawnProcessLauncher } from '../../src/daemon/process/launcher.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { daemonLog, docker, homeContainers, killDaemonAt, startDaemon, waitFor } from './persistence-support.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { REPO, agentSuite, containerOf, homeVolumes, type AgentSuite } from './support.js';
import { STOP_MS, withStops } from './suite-bounds.js';
import { ASHA_VM_PROFILE, VM_SIZE_SETS } from '../../src/daemon/container-runtime/vm.js';

const LAUNCH_MS = 900_000;
const TURN_MS = 300_000;
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

let suite: AgentSuite;
/** This suite's own working folders, one per scenario: files the CLI saves land there, never in the repo. */
let work: string;

beforeAll(async () => {
  suite = await agentSuite('files', 'lab');
  work = mkdtempSync(join(tmpdir(), 'asha-files-work-'));
});

afterAll(async () => {
  await suite.finish();
});

const homeId = () => harnessPaths({ ASHA_HOME: suite.home }).homeId;

/** A fresh working folder for one scenario's runs. */
function folder(name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Launches `team` on `channel` and returns the handles it printed (one per line). */
async function launch(ctx: TestContext, team: string, channel: string): Promise<string[]> {
  const run = await suite.send(ctx, ['--launch', `team=${team}`, `channel=${channel}`], LAUNCH_MS);
  expect(run.code, run.stderr).toBe(0);
  return run.stdout.trim().split('\n');
}

/** Sends one command to `to` as alice, with any files, from `cwd`; the run's exit code, stdout and stderr. */
async function command(
  ctx: TestContext,
  channel: string,
  to: string,
  text: string,
  cwd: string,
  files: readonly string[] = [],
) {
  return suite.send(
    ctx,
    [`channel=${channel}`, `to=${to}`, 'user=alice', ...files.map((f) => `file=${f}`), `message=${text}`],
    TURN_MS,
    { cwd },
  );
}

/** Runs a shell command in a running agent container, as the agent's user; its stdout. */
const inContainer = (container: string, script: string) => docker(['exec', container, 'sh', '-c', script]);

/** Writes `text` to `path` through the agent's write_file and checks its result: the path and the bytes written. */
async function write(
  ctx: TestContext,
  channel: string,
  to: string,
  path: string,
  text: string,
  cwd: string,
): Promise<void> {
  const run = await command(ctx, channel, to, `write ${path} ${text}`, cwd);
  expect({ code: run.code, stdout: run.stdout }).toEqual({
    code: 0,
    stdout: `${JSON.stringify({ path, size: Buffer.byteLength(text) })}\n`,
  });
}

/** The attachments an agent's `attachments` command saw: its reply is their JSON. */
function attachmentsOf(stdout: string): { path: string; size: number; sha256: string }[] {
  return JSON.parse(present(stdout.trim().split('\n')[0], "the attachments reply's first line")) as never;
}

describe('a channel file space in real containers (agent-files)', () => {
  it('A3: the space is shared by the channel, its root and uploads are 1000:1000, uploads land in folders of their own, and it is the one mount', async (ctx) => {
    suite.begin(ctx, {
      id: 'space',
      title: 'two scripted agents on lab, one on other; writes, uploads, mounts and the holder',
      agents: ['a-1', 'b-1'],
      expectation:
        "One agent's /channel write is read by the other; an upload is byte-identical in both lab containers and absent from other's; folders per upload; one mount; the holder never started.",
    });
    const cwd = folder('a3');
    const [aRaw, bRaw] = await launch(ctx, 'suite-files', 'lab');
    const [otherRaw] = await launch(ctx, 'suite-files', 'other');
    const a = present(aRaw, "the first lab agent's handle");
    const b = present(bRaw, "the second lab agent's handle");
    const other = present(otherRaw, "the other channel's agent handle");
    const ca = containerOf(suite.home, 'lab', a);
    const cb = containerOf(suite.home, 'lab', b);
    const co = containerOf(suite.home, 'other', other);

    // No attachment yet: the root is the agents' user, and one agent's write is the other's read.
    expect((await inContainer(ca, 'stat -c %u:%g /channel')).trim()).toBe('1000:1000');
    await write(ctx, 'lab', a, '/channel/n.txt', 'shared by a', cwd);
    const read = await command(ctx, 'lab', b, 'read /channel/n.txt', cwd);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('shared by a');

    // An upload sent to=a is byte-identical in both lab containers, at the folder path its message names.
    const bytes = randomBytes(4096);
    writeFileSync(join(cwd, 'f.bin'), bytes);
    const first = await command(ctx, 'lab', a, 'attachments', cwd, ['./f.bin']);
    expect(first.code, first.stderr).toBe(0);
    const [attachedRaw] = attachmentsOf(first.stdout);
    const attached = present(attachedRaw, "the first upload's attachment");
    expect(attached).toEqual({
      path: expect.stringMatching(/^\/channel\/upload-[0-9a-f]{16}\/f\.bin$/) as string,
      size: 4096,
      sha256: sha256(bytes),
    });
    for (const c of [ca, cb])
      expect((await inContainer(c, `sha256sum ${attached.path}`)).split(/\s+/)[0]).toBe(sha256(bytes));
    const folderPath = attached.path.slice(0, attached.path.lastIndexOf('/'));
    expect(
      (await inContainer(co, `ls -A /channel; test -e ${folderPath} && echo present || echo absent`))
        .trim()
        .split('\n')
        .at(-1),
    ).toBe('absent');

    // A second upload of the same name lands in a folder of its own; two files of one name in one upload are <name> and <name>-2.
    const again = attachmentsOf((await command(ctx, 'lab', a, 'attachments', cwd, ['./f.bin'])).stdout);
    expect(again).toHaveLength(1);
    const second = present(again[0], "the second upload's attachment");
    expect(second.path).toMatch(/^\/channel\/upload-[0-9a-f]{16}\/f\.bin$/);
    expect(second.path).not.toBe(attached.path);
    mkdirSync(join(cwd, 'x'));
    mkdirSync(join(cwd, 'y'));
    writeFileSync(join(cwd, 'x', 'same.txt'), 'from x\n');
    writeFileSync(join(cwd, 'y', 'same.txt'), 'from y\n');
    const pair = attachmentsOf(
      (await command(ctx, 'lab', a, 'attachments', cwd, ['./x/same.txt', './y/same.txt'])).stdout,
    );
    const pairFirst = present(pair[0], 'the first file of the pair upload');
    const pairFolder = pairFirst.path.slice(0, pairFirst.path.lastIndexOf('/'));
    expect(pair.map((p) => p.path)).toEqual([`${pairFolder}/same.txt`, `${pairFolder}/same-2.txt`]);
    expect(pair.map((p) => p.sha256)).toEqual([sha256('from x\n'), sha256('from y\n')]);

    // The folder and its files are the agents' user's, and another agent can write in the folder.
    expect(
      (await inContainer(cb, `stat -c '%u:%g %n' ${pairFolder} ${pairFolder}/same.txt ${pairFolder}/same-2.txt`))
        .trim()
        .split('\n'),
    ).toEqual([`1000:1000 ${pairFolder}`, `1000:1000 ${pairFolder}/same.txt`, `1000:1000 ${pairFolder}/same-2.txt`]);
    await write(ctx, 'lab', b, `${pairFolder}/from-b.txt`, 'written by b', cwd);
    expect((await inContainer(ca, `cat ${pairFolder}/from-b.txt`)).trim()).toBe('written by b');

    // Each agent has exactly one mount: this run's volume of the channel, at /channel.
    const created = daemonLog(suite.home).filter((r) => r['event'] === 'files.space_created');
    const volumeOf = (channel: string) =>
      String(
        present(
          created.find((r) => r['channel'] === channel),
          `a files.space_created record for ${channel}`,
        )['volume'],
      );
    expect(volumeOf('lab')).toMatch(new RegExp(`^asha-${homeId()}-[0-9a-f]{8}-lab$`));
    for (const [c, channel] of [
      [ca, 'lab'],
      [cb, 'lab'],
      [co, 'other'],
    ] as const) {
      const mounts = JSON.parse(await docker(['inspect', '--format', '{{json .Mounts}}', c])) as {
        Type: string;
        Name: string;
        Destination: string;
      }[];
      expect(mounts.map((m) => ({ type: m.Type, name: m.Name, at: m.Destination }))).toEqual([
        { type: 'volume', name: volumeOf(channel), at: '/channel' },
      ]);
    }

    // The holder: created from the launched agent's exact image, no network, never started.
    const agentImage = (await docker(['inspect', '--format', '{{.Config.Image}}', ca])).trim();
    const holder = JSON.parse(await docker(['inspect', '--format', '{{json .}}', `${volumeOf('lab')}-files`])) as {
      Config: { Image: string };
      HostConfig: { NetworkMode: string };
      State: { Status: string; StartedAt: string };
    };
    expect(holder.Config.Image).toBe(agentImage);
    expect(holder.HostConfig.NetworkMode).toBe('none');
    expect(holder.State.Status).toBe('created');
    expect(holder.State.StartedAt).toBe('0001-01-01T00:00:00Z');
  });

  it("A6: a reply's files are saved under asha-files/<channel>/, never overwriting, never through a link; refused paths save nothing", async (ctx) => {
    suite.begin(ctx, {
      id: 'returns',
      title: 'reply_with_files from the scripted agent: saves, a folder-path attachment returned, refusals',
      agents: ['a-1'],
      expectation:
        'out.txt then out-2.txt saved byte-identical with mode 0644 and no partial; a 1,000,000-byte attachment returned byte-identical; every refused path saves nothing.',
    });
    const a = 'a-1';
    const ca = containerOf(suite.home, 'lab', a);
    const cwd = folder('a6');
    const saved = join(cwd, 'asha-files', 'lab');

    await write(ctx, 'lab', a, '/channel/out.txt', 'the returned text', cwd);
    const want = sha256('the returned text');
    const one = await command(ctx, 'lab', a, 'return /channel/out.txt', cwd);
    expect(one.code, one.stderr).toBe(0);
    expect(one.stdout).toBe(`returned\nfile: asha-files/lab/out.txt (17 bytes, sha256 ${want})\n`);
    expect(sha256(readFileSync(join(saved, 'out.txt')))).toBe(want);
    expect(statSync(join(saved, 'out.txt')).mode & 0o777).toBe(0o644);
    expect(readdirSync(saved)).toEqual(['out.txt']);
    const two = await command(ctx, 'lab', a, 'return /channel/out.txt', cwd);
    expect(two.stdout).toBe(`returned\nfile: asha-files/lab/out-2.txt (17 bytes, sha256 ${want})\n`);
    expect(readdirSync(saved).sort(byCodeUnit)).toEqual(['out-2.txt', 'out.txt']);

    // A link already at the saved name: the file saves beside it, and the link's target is unchanged.
    const linked = folder('a6-link');
    mkdirSync(join(linked, 'asha-files', 'lab'), { recursive: true });
    writeFileSync(join(linked, 'target.txt'), 'the target\n');
    symlinkSync(join(linked, 'target.txt'), join(linked, 'asha-files', 'lab', 'out.txt'));
    const beside = await command(ctx, 'lab', a, 'return /channel/out.txt', linked);
    expect(beside.stdout).toBe(`returned\nfile: asha-files/lab/out-2.txt (17 bytes, sha256 ${want})\n`);
    expect(readFileSync(join(linked, 'target.txt'), 'utf8')).toBe('the target\n');
    expect(lstatSync(join(linked, 'asha-files', 'lab', 'out.txt')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(linked, 'asha-files', 'lab', 'out.txt'))).toBe(join(linked, 'target.txt'));

    // An attachment named by its folder path, a 1,000,000-byte binary file, comes back byte-identical.
    const binary = randomBytes(1_000_000);
    writeFileSync(join(cwd, 'blob.bin'), binary);
    const [blobRaw] = attachmentsOf((await command(ctx, 'lab', a, 'attachments', cwd, ['./blob.bin'])).stdout);
    const blob = present(blobRaw, "the blob upload's attachment");
    expect(blob.path).toMatch(/^\/channel\/upload-[0-9a-f]{16}\/blob\.bin$/);
    const back = await command(ctx, 'lab', a, `return ${blob.path}`, folder('a6-blob'));
    expect(back.stdout).toBe(`returned\nfile: asha-files/lab/blob.bin (1000000 bytes, sha256 ${sha256(binary)})\n`);
    expect(sha256(readFileSync(join(work, 'a6-blob', 'asha-files', 'lab', 'blob.bin')))).toBe(sha256(binary));

    // The refusals: each whole, with file_refused; no file posted, nothing saved, no partial.
    const fake = `upload-${randomBytes(8).toString('hex')}`;
    await inContainer(
      ca,
      [
        'ln -s /etc/hosts /channel/p',
        `ln -s /etc /channel/${fake}`,
        'mkdir -p /channel/other /channel/sub',
        'echo x > /channel/other/x.txt',
        'echo x > /channel/sub/x.txt',
        'ln -s /etc /channel/d',
        'echo hidden > /channel/.hidden',
        'head -c 25000001 /dev/zero > /channel/big.bin',
        'for i in 1 2 3 4 5 6 7 8 9 10 11; do echo $i > /channel/f$i.txt; done',
      ].join(' && '),
    );
    const refused = [
      '/channel/p',
      `/channel/${fake}/hosts`,
      '/channel/other/x.txt',
      '/channel/d/passwd',
      '/channel/sub/x.txt',
      '/channel/.hidden',
      '/workspace/../etc/hosts',
      '/etc/hosts',
      '/channel/big.bin',
      Array.from({ length: 11 }, (_, i) => `/channel/f${String(i + 1)}.txt`).join(' '),
    ];
    const none = folder('a6-refused');
    for (const path of refused) {
      const run = await command(ctx, 'lab', a, `return ${path}`, none);
      expect({ path, code: run.code, stdout: run.stdout }).toEqual({ path, code: 0, stdout: 'refused file_refused\n' });
    }
    expect(existsSync(join(none, 'asha-files'))).toBe(false);
    const refusals = daemonLog(suite.home).filter((r) => r['event'] === 'files.refused');
    expect(refusals.length).toBeGreaterThanOrEqual(refused.length);
    await inContainer(
      ca,
      `rm -rf /channel/p /channel/${fake} /channel/other /channel/sub /channel/d /channel/.hidden /channel/big.bin /channel/f*.txt`,
    );
  });

  it(
    'A11: --stop leaves no container or volume of the home; after a SIGKILL the next start removes the stale volume before any agent starts',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'reclaim',
        title: '--stop, then a SIGKILL and a restart',
        agents: ['a-1'],
        expectation:
          "No container or volume labelled with the home after --stop; the killed daemon's volume removed at the next start, logged files.stale_space_removed, before any agent starts.",
      });
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      expect(await homeContainers(suite.home)).toEqual([]);
      expect(await homeVolumes(suite.home)).toEqual([]);

      const since = daemonLog(suite.home).length;
      const [aRaw] = await launch(ctx, 'suite-files', 'lab');
      const a = present(aRaw, "the launched agent's handle");
      await write(ctx, 'lab', a, '/channel/left.txt', 'left by a killed daemon', folder('a11'));
      const left = await homeVolumes(suite.home);
      expect(left).toHaveLength(1);
      await killDaemonAt(
        suite.home,
        (r, all) => all.indexOf(r) >= since && r['event'] === 'agent.connected',
        10_000,
        'the launched agent connected',
      );
      expect(await homeVolumes(suite.home)).toEqual(left);

      const restart = daemonLog(suite.home).length;
      await startDaemon(join(REPO, 'asha'), suite.home, {
        ...process.env,
        ASHA_MODELS_DIR: process.env['ASHA_MODELS_DIR'] || join(homedir(), '.simplyautonomous', 'harness', 'models'),
      });
      const after = await waitFor(
        () => daemonLog(suite.home).slice(restart),
        (log) => log.some((r) => r['event'] === 'files.stale_space_removed'),
        60_000,
        'files.stale_space_removed after the restart',
      );
      expect(after.find((r) => r['event'] === 'files.stale_space_removed')).toMatchObject({
        level: 'warn',
        volumes: 1,
      });
      expect(await homeVolumes(suite.home)).toEqual([]);
      expect(await homeContainers(suite.home)).toEqual([]);
      // Then an agent starts on a space of this run's own.
      await launch(ctx, 'suite-files', 'lab');
      const log = daemonLog(suite.home).slice(restart);
      const removedAt = log.findIndex((r) => r['event'] === 'files.stale_space_removed');
      const firstStart = log.findIndex((r) => r['event'] === 'agent.starting');
      expect(removedAt).toBeGreaterThanOrEqual(0);
      expect(firstStart).toBeGreaterThan(removedAt);
      expect(await homeVolumes(suite.home)).not.toEqual(left);
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      expect(await homeVolumes(suite.home)).toEqual([]);
    },
    withStops(2),
  );

  it(
    'A12: a persisted channel saves its files and file table at the stop and fills the space before its first agent starts',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'persisted',
        title: 'suite-files-kept on keep: upload, write, stop, relaunch',
        agents: ['keeper-1'],
        expectation:
          "The generation holds board.json, files.tar and files-table.json; after the relaunch the space holds the files before the agent starts, and the table's records are the saved ones.",
      });
      const cwd = folder('a12');
      const [keeperRaw] = await launch(ctx, 'suite-files-kept', 'keep');
      const keeper = present(keeperRaw, "the launched keeper's handle");
      const canary = `canary-${randomBytes(4).toString('hex')}`;
      const kept = randomBytes(2048);
      writeFileSync(join(cwd, 'kept.bin'), kept);
      const [uploadRaw] = attachmentsOf(
        (await command(ctx, 'keep', keeper, `attachments ${canary}`, cwd, ['./kept.bin'])).stdout,
      );
      const upload = present(uploadRaw, "the kept upload's attachment");
      await write(ctx, 'keep', keeper, '/channel/k.txt', 'kept across a restart', cwd);
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);

      const dir = join(suite.home, 'state', 'channels', 'keep');
      const generation = () =>
        join(
          dir,
          `gen-${String((JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8')) as { generation: number }).generation)}`,
        );
      expect(readdirSync(generation()).sort(byCodeUnit)).toEqual(['board.json', 'files-table.json', 'files.tar']);
      const table = readFileSync(join(generation(), 'files-table.json'), 'utf8');
      expect(table).not.toContain(canary);
      // The table's records: path, size, sha256, user and time — the upload the posted message named.
      expect(JSON.parse(table)).toEqual([
        {
          path: upload.path,
          size: 2048,
          sha256: sha256(kept),
          user: 'alice',
          time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
        },
      ]);

      const since = daemonLog(suite.home).length;
      const [againRaw] = await launch(ctx, 'suite-files-kept', 'keep');
      const again = present(againRaw, "the relaunched keeper's handle");
      const log = daemonLog(suite.home).slice(since);
      const createdAt = log.findIndex((r) => r['event'] === 'files.space_created' && r['channel'] === 'keep');
      const startedAt = log.findIndex((r) => r['event'] === 'agent.starting' && r['channel'] === 'keep');
      expect(createdAt).toBeGreaterThanOrEqual(0);
      expect(startedAt).toBeGreaterThan(createdAt);
      const c = containerOf(suite.home, 'keep', again);
      expect((await inContainer(c, `sha256sum ${upload.path}`)).split(/\s+/)[0]).toBe(sha256(kept));
      expect((await inContainer(c, 'cat /channel/k.txt')).trim()).toBe('kept across a restart');
      expect((await inContainer(c, 'stat -c %u:%g /channel')).trim()).toBe('1000:1000');

      // The restored table is the saved one: the next stop saves exactly its records again.
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      expect(JSON.parse(readFileSync(join(generation(), 'files-table.json'), 'utf8'))).toEqual(JSON.parse(table));
    },
    withStops(2),
  );

  // docs/plans/archive/film-crew.md R32b, A18. The listing's one-shot in colima itself, as the daemon runs it
  // (ColimaRuntime.listSpace), on a live space holding the names that are options of node's own when they are not
  // after `--`: P3 (vi) and the amendment's probe ran the script by hand; this runs the runtime's own call.
  it(
    'R32b: a space holding -draft.txt and --require=/channel/x.cjs, listed in pages of 1, gives every entry once and reaches end, and x.cjs never runs',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'listing',
        title: "the space's listing, page by page, past two names that begin with a dash",
        agents: ['a-1'],
        expectation:
          'Every entry of the space listed exactly once in code-unit order, pages of 1 ending on -draft.txt and on --require=/channel/x.cjs, then end; /channel/MARKER, which x.cjs writes when node loads it, never exists; a measurement by the daemon itself (an upload) is accepted after it.',
      });
      const [aRaw] = await launch(ctx, 'suite-files', 'lab');
      const a = present(aRaw, "the launched agent's handle");
      const c = containerOf(suite.home, 'lab', a);
      const dir = folder('r32b');
      // The hostile names, made as the agent's own user would make them: a file whose name begins with a dash, a folder
      // tree spelling `--require=/channel/x.cjs`, and the /channel/x.cjs that option would load, which writes a marker.
      await inContainer(
        c,
        [
          "printf 'draft' > /channel/-draft.txt",
          "mkdir -p '/channel/--require=/channel'",
          "printf 'nested' > '/channel/--require=/channel/x.cjs'",
          `printf '%s' "require('node:fs').writeFileSync('/channel/MARKER', String(process.getuid()))" > /channel/x.cjs`,
          "printf 'line one\\nline two' > \"$(printf '/channel/new\\nline.txt')\"",
          'ln -s x.cjs /channel/link',
        ].join(' && '),
      );
      const found = (await inContainer(c, "cd /channel && find . -mindepth 1 -print0 | tr '\\0' '\\1'"))
        .split('\u0001')
        .filter((n) => n !== '')
        .map((n) => n.slice(2))
        .sort(byCodeUnit);
      expect(found).toContain('-draft.txt');
      expect(found).toContain('--require=/channel/x.cjs');

      const logger = new RecordingLogger();
      const runtime = new ColimaRuntime({
        runner: new ExecCommandRunner(),
        launcher: new SpawnProcessLauncher(),
        interactive: new SpawnInteractiveLauncher(),
        logger,
        profile: ASHA_VM_PROFILE,
        machine: () => ({ memoryGiB: Math.floor(totalmem() / 2 ** 30), cpus: cpus().length }),
        sizeSets: VM_SIZE_SETS,
        homeId: homeId(),
        clock: () => new Date(),
      });
      await runtime.ensureRunning();
      // This run's volume of the channel: its latest files.space_created record names it.
      const volume = String(
        present(
          daemonLog(suite.home).findLast((r) => r['event'] === 'files.space_created' && r['channel'] === 'lab'),
          'a files.space_created record for lab',
        )['volume'],
      );
      const image = (await docker(['inspect', '--format', '{{.Config.Image}}', `${volume}-files`])).trim();
      const listed: string[] = [];
      const ends: string[] = [];
      let after = '';
      // One entry a call: the space holds fewer than 32 entries, so 32 calls bound the loop.
      for (let call = 0; call < 32 && ends.at(-1) !== 'end'; call += 1) {
        const run = await runtime.listSpace({ volume, image, after, page: 1 });
        expect(run).toMatchObject({ kind: 'exited', code: 0, overflow: false, stderr: '' });
        const page = parseListingPage(run.kind === 'exited' ? run.stdout : '');
        if ('problem' in page) throw new Error(`page ${String(call)} after ${JSON.stringify(after)}: ${page.problem}`);
        expect(page.entries.length).toBeLessThanOrEqual(1);
        expect([page.vanished, page.unnamed]).toEqual([0, 0]);
        // The disk is colima's one data disk: a threshold's figure, compared only as one.
        expect(page.free).toBeGreaterThan(0);
        expect(page.volumeBytes).toBeGreaterThan(page.free);
        for (const entry of page.entries) listed.push(entry.name);
        ends.push(page.more ? 'more' : 'end');
        after = page.entries.at(-1)?.name ?? after;
      }
      expect(ends.at(-1)).toBe('end');
      // Every entry once, in code-unit order, the two dash names among the `after`s the calls were given.
      expect(listed).toEqual(found);
      expect(listed).toContain('new\nline.txt');
      // node never took a name for an option of its own: the file --require= would have loaded did not run.
      expect((await inContainer(c, 'test -e /channel/MARKER && echo ran || echo never')).trim()).toBe('never');
      // The daemon's own measurement of that space stands: an upload into it is accepted.
      writeFileSync(join(dir, 'up.txt'), 'uploaded after the listing');
      const upload = await command(ctx, 'lab', a, 'attachments', dir, [join(dir, 'up.txt')]);
      expect(upload.code, upload.stderr).toBe(0);
      expect(attachmentsOf(upload.stdout).map((f) => f.size)).toEqual([26]);
      expect(daemonLog(suite.home).filter((r) => String(r['event']).startsWith('files.listing_'))).toEqual([]);
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
    },
    withStops(1),
  );

  // docs/plans/archive/film-crew.md R34, A18. In colima, through the daemon: teams/suite-files-sized declares an allowance and
  // persists its files, so its channel is saved in increments. The append is the agent container's own user's — the
  // SDK's append_file leaves a file of at most 262,144 bytes, and the plan's 10,000,000 need the shell — as is the
  // link; `asha --stop` is the daemon's stop, and the launch after it starts a new one.
  it(
    'R34: a file appended to after its save, a link and a temp file: saved in increments with the sha256 of each file as it then is, restored across a daemon stop and start, and the checkpoint after the restore copies nothing',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'increments',
        title: 'suite-files-sized on sized: saved in increments, restored across a daemon stop and start',
        agents: ['keeper-1'],
        expectation:
          "The index holds log.bin whole after its append, with its sha256; the link and write_file's temp file are in neither the index nor the restored space; every other file's sha256 is kept; the generation after the restore's first checkpoint holds no files-delta.tar.",
      });
      const cwd = folder('r34');
      const dir = join(suite.home, 'state', 'channels', 'sized');
      interface Saved {
        readonly generation: number;
        readonly generations: readonly number[];
        readonly entries: { path: string; kind: string; generation?: number; size?: number; sha256?: string }[];
      }
      const saved = (): Saved | undefined => {
        if (!existsSync(join(dir, 'current.json'))) return undefined;
        const pointer = JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8')) as {
          generation: number;
          filesIncrements?: { generations: number[] };
        };
        const index = join(dir, `gen-${String(pointer.generation)}`, 'files-index.json');
        if (pointer.filesIncrements === undefined || !existsSync(index)) return undefined;
        return {
          generation: pointer.generation,
          generations: pointer.filesIncrements.generations,
          entries: (JSON.parse(readFileSync(index, 'utf8')) as { entries: Saved['entries'] }).entries,
        };
      };
      const fileOf = (state: Saved | undefined, path: string) => state?.entries.find((e) => e.path === path);
      const [keeperRaw] = await launch(ctx, 'suite-files-sized', 'sized');
      const keeper = present(keeperRaw, "the launched keeper's handle");
      const c = containerOf(suite.home, 'sized', keeper);
      // 1,000,000 bytes, then a turn: its ack is followed by the channel's checkpoint, which saves them.
      await inContainer(c, "head -c 1000000 /dev/zero | tr '\\0' 'a' > /channel/log.bin");
      await write(ctx, 'sized', keeper, '/channel/ledger.json', '{"state":"making"}', cwd);
      const first = await waitFor(
        saved,
        (state) => fileOf(state, 'log.bin')?.size === 1_000_000 && fileOf(state, 'ledger.json') !== undefined,
        60_000,
        'the first checkpoint saving log.bin and ledger.json',
      );
      expect(fileOf(first, 'log.bin')?.sha256).toBe(sha256(Buffer.alloc(1_000_000, 'a')));
      // Appended to, 10,000,000 bytes more; beside it a link and the name write_file gives a file it is writing.
      await inContainer(
        c,
        [
          "head -c 10000000 /dev/zero | tr '\\0' 'b' >> /channel/log.bin",
          'ln -s ledger.json /channel/link',
          "printf 'half-written' > /channel/.asha-0123456789ab.tmp",
        ].join(' && '),
      );
      await write(ctx, 'sized', keeper, '/channel/note.txt', 'second', cwd);
      const whole = sha256(Buffer.concat([Buffer.alloc(1_000_000, 'a'), Buffer.alloc(10_000_000, 'b')]));
      const second = await waitFor(
        saved,
        (state) => fileOf(state, 'log.bin')?.size === 11_000_000 && fileOf(state, 'note.txt') !== undefined,
        60_000,
        'a checkpoint saving log.bin whole after its append',
      );
      expect(fileOf(second, 'log.bin')?.sha256).toBe(whole);
      expect(
        present(second, 'the saved state')
          .entries.map((e) => e.path)
          .sort(byCodeUnit),
      ).toEqual(['ledger.json', 'log.bin', 'note.txt']);
      // The link is skipped, said once a checkpoint at warn; nothing failed to save.
      const skipped = daemonLog(suite.home).filter((r) => r['event'] === 'state.save_skipped');
      expect(skipped.length).toBeGreaterThanOrEqual(1);
      expect(skipped.map((r) => [r['channel'], r['count'], r['first']])).toEqual(
        skipped.map(() => ['sized', 1, 'link']),
      );
      expect(daemonLog(suite.home).filter((r) => r['event'] === 'state.save_failed')).toEqual([]);

      // The daemon stopped and started again: the space is restored from the index before the keeper starts.
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      const since = daemonLog(suite.home).length;
      const [againRaw] = await launch(ctx, 'suite-files-sized', 'sized');
      const again = present(againRaw, "the relaunched keeper's handle");
      const restored = containerOf(suite.home, 'sized', again);
      expect((await inContainer(restored, 'sha256sum /channel/log.bin')).split(/\s+/)[0]).toBe(whole);
      expect((await inContainer(restored, 'cat /channel/ledger.json')).trim()).toBe('{"state":"making"}');
      expect((await inContainer(restored, 'cat /channel/note.txt')).trim()).toBe('second');
      expect((await inContainer(restored, 'ls -A /channel | sort')).trim().split('\n')).toEqual([
        'ledger.json',
        'log.bin',
        'note.txt',
      ]);
      expect((await inContainer(restored, 'stat -c %u:%g /channel/log.bin')).trim()).toBe('1000:1000');
      // The checkpoint after the restore copies nothing: a turn that writes no file, then a generation with no delta,
      // its index still naming the generations that held the files before the stop.
      const before = present(saved(), 'the saved state after the restore');
      const noted = await command(ctx, 'sized', again, 'nothing to write', cwd);
      expect({ code: noted.code, stdout: noted.stdout }).toEqual({ code: 0, stdout: 'noted\n' });
      const after = await waitFor(
        saved,
        (state) => (state?.generation ?? 0) > before.generation,
        60_000,
        'the first checkpoint after the restore',
      );
      const now = present(after, 'the saved state after that checkpoint');
      expect(now.generations).toEqual(before.generations);
      expect(readdirSync(join(dir, `gen-${String(now.generation)}`))).not.toContain('files-delta.tar');
      expect(fileOf(now, 'log.bin')?.sha256).toBe(whole);
      const log = daemonLog(suite.home).slice(since);
      expect(
        log.filter((r) =>
          ['state.save_failed', 'state.copy_failed', 'state.save_partial'].includes(String(r['event'])),
        ),
      ).toEqual([]);
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
    },
    withStops(2),
  );
});

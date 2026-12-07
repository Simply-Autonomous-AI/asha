// The repository services as the daemon makes them (src/daemon/repo/services.ts; docs/plans/archive/coding-agent.md R10–R12):
// the shape's folders and the temporary root under ASHA_HOME/repo made fresh, mode 0700, nothing an earlier daemon
// left in them kept; the results folder made and kept; and the folder gate running R11 on a set folder with the
// shape's git, its every git call under the shape's own HOME and hooks folders.

import { cp, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { Definitions } from '../../src/daemon/definitions/index.js';
import type { CommandResult, RunOptions, StreamOptions, StreamResult } from '../../src/daemon/process/index.js';
import type { RepoAgent, RepoRuntime } from '../../src/daemon/repo/routes.js';
import { makeRepoServices } from '../../src/daemon/repo/services.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { gitArguments, gitCommand, makeRepo, plainGit, RecordingRunner, tempFolder } from '../helpers/git-repos.js';

const MODE_BITS = 0o777;

/** A RecordingRunner that also keeps the signal each call was given. */
class SignalRunner extends RecordingRunner {
  readonly signals: (AbortSignal | undefined)[] = [];
  override run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.signals.push(options.signal);
    return super.run(command, args, options);
  }
  override stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    this.signals.push(options.signal);
    return super.stream(command, args, options);
  }
}

/** The runtime's copy-in, recorded; the copy-out is not reached here. */
function recordingRuntime(copies: [string, string][]): RepoRuntime {
  return {
    copyBundleIn: (name, bundle) => {
      copies.push([name, bundle]);
      return Promise.resolve();
    },
    copyOut: () => Promise.reject(new Error('the copy-out is not reached here')),
  };
}

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'ladders');

/** A tree of the ladder fixture's catalogue: recipe coder on a folder image and a local model, hosted on a provider's. */
async function tree(): Promise<string> {
  const root = tempFolder('cars-root-');
  await cp(FIXTURE, root, { recursive: true });
  const write = async (path: string, text: string): Promise<void> => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await write('images/folder-image/image.json', JSON.stringify({ tools: [], folder: true }));
  await write('images/folder-image/Dockerfile', 'FROM scratch\n');
  const recipe = (id: string, model: string): string =>
    JSON.stringify({
      id,
      image: 'folder-image',
      description: `The ${id}.`,
      prompt: 'You code.',
      model,
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 600_000,
      chat: {},
      tools: [],
    });
  await write('recipes/coder.json', recipe('coder', 'small-model'));
  await write('recipes/hosted.json', recipe('hosted', 'cloud/big'));
  return root;
}

/** A repository at `path` inside the user's home, made by plain git. */
async function repoAt(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  plainGit(path, ['init', '-q', '-b', 'main']);
  await writeFile(join(path, 'README.md'), '# fixture\n');
  plainGit(path, ['add', 'README.md']);
  plainGit(path, ['commit', '-q', '-m', 'base']);
  return realpath(path);
}

async function made(
  ashaHome: string,
  runner = new RecordingRunner(),
  userHome = tempFolder('cars-user-home-'),
  over: { readonly agent?: (token: string) => RepoAgent | undefined; readonly runtime?: RepoRuntime } = {},
) {
  const root = await tree();
  return {
    runner,
    services: await makeRepoServices({
      ashaHome,
      root,
      definitions: new Definitions(root, []),
      runner,
      path: process.env['PATH'] ?? '',
      userHome,
      xdgConfigHome: undefined,
      secrets: () => [],
      scanner: () => ({ push: () => undefined, found: false }),
      runtime: over.runtime ?? recordingRuntime([]),
      agent: over.agent ?? (() => undefined),
      logger: new RecordingLogger(),
    }),
  };
}

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

describe('makeRepoServices (coding-agent R10–R12)', () => {
  it("makes the shape's folders fresh, mode 0700, and keeps the results folder", async () => {
    const ashaHome = tempFolder('cars-asha-home-');
    await mkdir(join(ashaHome, 'repo', 'tmp', 'stale'), { recursive: true });
    await mkdir(join(ashaHome, 'repo', 'git-hooks'), { recursive: true });
    await writeFile(join(ashaHome, 'repo', 'git-hooks', 'pre-commit'), '#!/bin/sh\n');
    await mkdir(join(ashaHome, 'folder-results', 'recipe-coder', 'kept'), { recursive: true });
    await made(ashaHome);
    const folders = ['repo/git-home', 'repo/git-hooks', 'repo/git-lookup', 'repo/tmp'];
    expect(await Promise.all(folders.map(async (f) => (await stat(join(ashaHome, f))).mode & MODE_BITS))).toEqual([
      0o700, 0o700, 0o700, 0o700,
    ]);
    expect([
      existsSync(join(ashaHome, 'repo', 'tmp', 'stale')),
      existsSync(join(ashaHome, 'repo', 'git-hooks', 'pre-commit')),
      existsSync(join(ashaHome, 'folder-results', 'recipe-coder', 'kept')),
    ]).toEqual([false, false, true]);
  });

  it("runs R11 on a set folder through the shape's git, under its own HOME and hooks folders", async () => {
    const ashaHome = await realpath(tempFolder('cars-asha-home-'));
    const userHome = tempFolder('cars-user-home-');
    const repo = await repoAt(join(userHome, 'work', 'app'));
    await writeFile(join(ashaHome, 'folders.json'), JSON.stringify({ recipes: { coder: repo }, teams: {} }));
    const { runner, services } = await made(ashaHome, new RecordingRunner(), userHome);
    const checked = await services.folders.check({ kind: 'recipe', id: 'coder' });
    expect(checked).toEqual({ ok: true, folder: repo });
    // A fresh home's results folder is made 0700 too.
    expect((await stat(join(ashaHome, 'folder-results'))).mode & MODE_BITS).toBe(0o700);
    // The global ignore file's lookup runs as the user, under their HOME, in the shape's empty lookup folder; every
    // other call is the shape's, under its own HOME and hooks folders.
    const isLookup = (args: readonly string[]) => args.includes('core.excludesFile');
    const lookups = runner.calls.filter((c) => isLookup(c.args));
    expect(lookups.map((c) => c.args.filter((a) => !a.startsWith('PATH=')))).toEqual([
      [
        '-i',
        `HOME=${userHome}`,
        'GIT_CONFIG_NOSYSTEM=1',
        'git',
        '-C',
        join(ashaHome, 'repo', 'git-lookup'),
        'config',
        '--global',
        '--get',
        '--path',
        'core.excludesFile',
      ],
    ]);
    const shaped = runner.calls.filter((c) => !isLookup(c.args));
    // R11 in full, in its order 1, 2, 3, 8, 9, 5, 6, 7, 4: nothing but these runs on the folder.
    expect(shaped.map((c) => gitArguments(c.args))).toEqual([
      ['--version'],
      ['rev-parse', '--is-bare-repository'],
      ['rev-parse', '--show-toplevel'],
      ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
      ['rev-parse', '--symbolic-full-name', 'HEAD'],
      ['config', '--file', '.git/config', '--no-includes', '--list', '--null'],
      ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'],
      [
        'rev-parse',
        '--git-path',
        'MERGE_HEAD',
        '--git-path',
        'CHERRY_PICK_HEAD',
        '--git-path',
        'REVERT_HEAD',
        '--git-path',
        'BISECT_LOG',
        '--git-path',
        'rebase-merge',
        '--git-path',
        'rebase-apply',
        '--git-path',
        'sequencer',
      ],
      ['rev-parse', '--is-shallow-repository'],
      ['check-attr', '--cached', '--stdin', '-z', 'filter'],
      ['status', '--porcelain=v2', '--untracked-files=all', '-z'],
      ['ls-files', '-v', '-z'],
    ]);
    for (const call of shaped) {
      expect(call.args).toContain(`HOME=${join(ashaHome, 'repo', 'git-home')}`);
      expect(call.args).toContain(`core.hooksPath=${join(ashaHome, 'repo', 'git-hooks')}`);
    }
  });

  it("runs the copy-in's R11 on the agent's own folder, under the request's stop, then copies the bundle into its container", async () => {
    const ashaHome = await realpath(tempFolder('cars-asha-home-'));
    const repo = await realpath(makeRepo());
    const decoy = await realpath(makeRepo());
    const copies: [string, string][] = [];
    const agent: RepoAgent = {
      container: 'asha-coder-1',
      gone: new AbortController().signal,
      held: [{ deliveryId: 'd-1', traceparent: `00-${TRACE}-${SPAN}-01` }],
      folder: { owner: { kind: 'recipe', id: 'coder' }, path: repo },
    };
    const runner = new SignalRunner();
    const { services } = await made(ashaHome, runner, tempFolder('cars-user-home-'), {
      agent: (token) => (token === 'tok' ? agent : undefined),
      runtime: recordingRuntime(copies),
    });
    // folders.json naming another repository: the routes' preflight reads the agent's launch folder, not the file.
    await writeFile(join(ashaHome, 'folders.json'), JSON.stringify({ recipes: { coder: decoy }, teams: {} }));
    const closed = new AbortController();
    const answer = await services.routes.copyIn('tok', { traceId: TRACE, spanId: SPAN }, closed.signal);
    expect(answer).toMatchObject({ ok: true, branch: 'main' });
    expect(copies).toEqual([['asha-coder-1', join(ashaHome, 'folder-results', 'coder', 'd-1', 'base.bundle')]]);
    // Every git call on a folder ran on the agent's folder, none on the decoy; the shape's lookup ran in its own.
    const folders = new Set(runner.calls.map((c) => c.args[c.args.indexOf('git') + 2]));
    expect(folders.has(repo)).toBe(true);
    expect(folders.has(decoy)).toBe(false);
    // The preflight's calls (status among them) were given a signal the request's close aborts.
    const status = runner.calls.findIndex((c) => gitCommand(c.args) === 'status');
    expect(status).toBeGreaterThan(-1);
    const signal = runner.signals[status];
    expect(signal?.aborted).toBe(false);
    closed.abort(new Error('closed'));
    expect(signal?.aborted).toBe(true);
    await services.routes.close();
  });

  it("runs R10's checks at the launch on the definitions as they are: a recipe on a provider's model is refused by R10's rule, before R11", async () => {
    const ashaHome = await realpath(tempFolder('cars-asha-home-'));
    const userHome = tempFolder('cars-user-home-');
    const repo = await repoAt(join(userHome, 'work', 'app'));
    // As if hosted's folder was set while it named a local model, and its recipe moved to a provider's since.
    await writeFile(join(ashaHome, 'folders.json'), JSON.stringify({ recipes: { hosted: repo }, teams: {} }));
    const { runner, services } = await made(ashaHome, new RecordingRunner(), userHome);
    expect(await services.folders.check({ kind: 'recipe', id: 'hosted' })).toEqual({
      ok: false,
      reason: 'recipe hosted names a model that is not a catalogue chat model served locally, so it may have no folder',
    });
    expect(runner.calls).toEqual([]);
  });

  it("runs R10's places at the launch from the daemon's own home: a folder outside it is refused naming the rule", async () => {
    const ashaHome = await realpath(tempFolder('cars-asha-home-'));
    const userHome = tempFolder('cars-user-home-');
    const repo = await realpath(makeRepo());
    await writeFile(join(ashaHome, 'folders.json'), JSON.stringify({ recipes: { coder: repo }, teams: {} }));
    const { runner, services } = await made(ashaHome, new RecordingRunner(), userHome);
    expect(await services.folders.check({ kind: 'recipe', id: 'coder' })).toEqual({
      ok: false,
      reason: `${repo} is not inside the home folder ${userHome}, nor a folder asha-coding-test-* directly inside ${await realpath(tmpdir())}`,
    });
    expect(runner.calls).toEqual([]);
  });

  it('gives a held folder back only once the copy-out of it settles', async () => {
    const ashaHome = await realpath(tempFolder('cars-asha-home-'));
    const userHome = tempFolder('cars-user-home-');
    const repo = await repoAt(join(userHome, 'work', 'app'));
    await writeFile(join(ashaHome, 'folders.json'), JSON.stringify({ recipes: { coder: repo }, teams: {} }));
    const { services } = await made(ashaHome, new RecordingRunner(), userHome);
    const held = await services.folders.hold({ kind: 'recipe', id: 'coder' }, 'recipe coder on main');
    expect(held.ok).toBe(true);
    if (held.ok) held.release();
    await services.routes.settled(repo);
    await Promise.resolve();
    expect(await services.folders.check({ kind: 'recipe', id: 'coder' })).toEqual({ ok: true, folder: repo });
  });
});

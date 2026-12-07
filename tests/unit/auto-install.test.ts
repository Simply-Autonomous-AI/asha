// The daemon start's auto-install of the repository tree's own modules (extension-modules R4 as amended; the
// owner's direction of 2026-10-28: running asha is simple — a team's launch never needs a manual
// `--install-module` first): a module the home lacks is installed, one whose installed copy matches the tree's is
// left alone, one that differs is installed again, a folder without a manifest is no module, and a manifest that
// does not parse fails loudly; a FIFO, a link or an oversized file is never read as a manifest, nor a FIFO hashed
// (the code review's R5-DESIGN-005). The installer is injected; the tree comparison runs on real files.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ensureTreeModules, type EnsureTreeModulesProps } from '../../src/daemon/modules/auto-install.js';
import { hostPackMissing, packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import { readHandle, type InstallProps, type PackRuntime } from '../../src/daemon/modules/install.js';
import { ladderBudgetGiB } from '../../src/daemon/modules/ladder.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import { hostBundleOf } from '../../src/daemon/python/bundle.js';
import { FakeRunner, ok } from '../helpers/fakes.js';
import {
  pluginManifest,
  providerManifest,
  pythonEnv as env,
  pythonPackFiles as files,
  pythonPackManifest as pack,
  sha256,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';

/** The tree: its catalogue/ holds the chat model the laddered fixture pack's member names. */
const REPO = fileURLToPath(new URL('../..', import.meta.url));

const roots: string[] = [];

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-auto-install-'));
  roots.push(dir);
  return dir;
}

/** A tree module folder: its manifest (the fixture ToolModule, per-file sha256 included) and its files. */
async function treeModule(
  root: string,
  name: string,
  files: Record<string, string> = { 'index.mjs': 'export async function call() {}\n' },
): Promise<string> {
  const dir = join(root, 'modules', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'module.json'), JSON.stringify(toolModuleManifest({ id: name }, files), null, 2));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

/** Everything the ensure hands out: each install's props and its confirmation, io's lines, and the log. */
interface Recorded {
  readonly installs: InstallProps[];
  readonly confirms: boolean[];
  readonly progress: string[];
  readonly warns: string[];
  readonly logs: { level: 'info' | 'warn' | 'error'; event: string; fields: Record<string, unknown> }[];
}

const VM: InstallProps['vm'] = {
  ensureRunning: () => Promise.resolve('ready'),
  vmArchitecture: () => Promise.resolve('arm64'),
};

/**
 * The ensure's props over a scratch home, every double recording into `rec`. `install` (default: resolves {}) runs
 * after the call is recorded; it never records itself.
 */
function harness(
  root: string,
  modulesDir: string,
  install: (installProps: InstallProps) => Promise<unknown> = () => Promise.resolve({}),
): { readonly props: EnsureTreeModulesProps; readonly rec: Recorded } {
  const rec: Recorded = { installs: [], confirms: [], progress: [], warns: [], logs: [] };
  const log =
    (level: 'info' | 'warn' | 'error') =>
    (event: string, fields: Record<string, unknown> = {}) => {
      rec.logs.push({ level, event, fields });
    };
  const props: EnsureTreeModulesProps = {
    root,
    paths: { home: join(modulesDir, '..'), modulesDir },
    logger: { info: log('info'), warn: log('warn'), error: log('error') },
    io: {
      progress: (line) => {
        rec.progress.push(line);
      },
      warn: (line) => {
        rec.warns.push(line);
      },
    },
    vm: VM,
    which: 'all',
    install: async (installProps: InstallProps) => {
      rec.installs.push(installProps);
      rec.confirms.push(await installProps.io.confirm('summary'));
      return install(installProps);
    },
  };
  return { props, rec };
}

/**
 * What each install was handed, by its stable fields: the tree folder, no archive, this home, the ensure's own
 * logger, io lines and vm, the installer's archive reader, and the pack runtime (none unless the test passes one).
 */
function handed(
  h: { readonly props: EnsureTreeModulesProps; readonly rec: Recorded },
  packRuntime?: PackRuntime,
): Record<string, unknown>[] {
  return h.rec.installs.map((p) => ({
    source: p.source,
    archive: p.archive,
    home: p.home,
    modulesDir: p.modulesDir,
    sameLogger: p.logger === h.props.logger,
    sameProgress: p.io.progress === h.props.io.progress,
    sameWarn: p.io.warn === h.props.io.warn,
    sameVm: p.vm === VM,
    readHandle: p.readArchive === readHandle,
    samePackRuntime: p.packRuntime === packRuntime,
  }));
}

/** handed()'s value for an install of `source` into `modulesDir`'s home. */
function expected(source: string, modulesDir: string): Record<string, unknown> {
  return {
    source,
    archive: undefined,
    home: join(modulesDir, '..'),
    modulesDir,
    sameLogger: true,
    sameProgress: true,
    sameWarn: true,
    sameVm: true,
    readHandle: true,
    samePackRuntime: true,
  };
}

const notInstalled = (id: string) => `module ${id}: not installed; installing the repository's copy\n`;
const changed = (id: string) => `module ${id}: the repository's copy changed; installing it again\n`;

describe('the daemon start ensures the tree modules are installed (extension-modules R4 as amended)', () => {
  it('installs a tree module the home lacks, confirmed without asking, handing the installer this home and its own io', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(dir, modulesDir)]);
    expect(h.rec.confirms).toEqual([true]);
    expect([h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([[notInstalled('fixture_tool')], [], []]);
  });

  it('leaves an installed copy whose files match the tree alone', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    await mkdir(modulesDir, { recursive: true });
    await mkdir(join(modulesDir, 'fixture_tool'), { recursive: true });
    for (const name of ['module.json', 'index.mjs'])
      await writeFile(join(modulesDir, 'fixture_tool', name), await readFile(join(dir, name)));
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: [], unchanged: ['fixture_tool'], failed: [] });
    expect([h.rec.installs, h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([[], [], [], []]);
  });

  it('installs again when the installed copy differs from the tree — a pull changed what ships', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    await mkdir(modulesDir, { recursive: true });
    await mkdir(join(modulesDir, 'fixture_tool'), { recursive: true });
    for (const name of ['module.json', 'index.mjs'])
      await writeFile(join(modulesDir, 'fixture_tool', name), await readFile(join(dir, name)));
    await writeFile(join(dir, 'index.mjs'), 'export async function call() { return 2; }\n');
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(dir, modulesDir)]);
    expect([h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([[changed('fixture_tool')], [], []]);
  });

  it('installs every tree module, in folder order, and skips a folder with no module.json', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const tool = await treeModule(root, 'fixture_tool');
    const other = await treeModule(root, 'fixture_other', { 'index.mjs': 'export const x = 1;\n' });
    await mkdir(join(root, 'modules', 'not_a_module'), { recursive: true });
    await writeFile(join(root, 'modules', 'not_a_module', 'README.md'), 'nothing here\n');
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['fixture_other', 'fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(other, modulesDir), expected(tool, modulesDir)]);
    expect([h.rec.progress, h.rec.logs]).toEqual([[notInstalled('fixture_other'), notInstalled('fixture_tool')], []]);
  });

  it('skips a CommandTool — its install needs a release archive the tree does not carry (R28) — and a ModelProvider, whose install may want keys', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const tool = await treeModule(root, 'fixture_tool');
    await mkdir(join(root, 'modules', 'fixture_cli'), { recursive: true });
    await writeFile(join(root, 'modules', 'fixture_cli', 'module.json'), JSON.stringify(pluginManifest()));
    await writeModuleDir(
      providerManifest(),
      {
        'index.mjs': 'export async function chat() {}\n',
        'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
      },
      join(root, 'modules'),
    );
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(tool, modulesDir)]);
    expect([h.rec.progress, h.rec.logs]).toEqual([[notInstalled('fixture_tool')], []]);
  });

  it('a root with no modules/ ships none: nothing installed, nothing logged', async () => {
    const root = await scratch();
    const h = harness(root, join(await scratch(), 'modules'));
    expect(await ensureTreeModules(h.props)).toEqual({ installed: [], unchanged: [], failed: [] });
    expect([h.rec.installs, h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([[], [], [], []]);
  });

  it('resolves the vm and pack-runtime thunks once per install, and never when everything is current', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const a = await treeModule(root, 'a_tool');
    const b = await treeModule(root, 'b_tool');
    const runtime = {} as PackRuntime;
    const asked = { vm: 0, packRuntime: 0 };
    const ensure = async () => {
      const h = harness(root, modulesDir, async (installProps) => {
        // The installer writes the module, so the next ensure finds it current.
        await cp(installProps.source, join(modulesDir, basename(installProps.source)), { recursive: true });
        return {};
      });
      const ensured = await ensureTreeModules({
        ...h.props,
        vm: () => {
          asked.vm += 1;
          return VM;
        },
        packRuntime: () => {
          asked.packRuntime += 1;
          return runtime;
        },
      });
      return { h, ensured };
    };
    const first = await ensure();
    expect(first.ensured).toEqual({ installed: ['a_tool', 'b_tool'], unchanged: [], failed: [] });
    expect(handed(first.h, runtime)).toEqual([expected(a, modulesDir), expected(b, modulesDir)]);
    expect(asked).toEqual({ vm: 2, packRuntime: 2 });
    const second = await ensure();
    expect(second.ensured).toEqual({ installed: [], unchanged: ['a_tool', 'b_tool'], failed: [] });
    expect(asked).toEqual({ vm: 2, packRuntime: 2 });
    // Everything current: the second ensure installed, confirmed, announced, warned and logged nothing.
    const r = second.h.rec;
    expect([r.installs, r.confirms, r.progress, r.warns, r.logs]).toEqual([[], [], [], [], []]);
  });

  it('installs a pack with a host environment like any other, and `which` picks the stage: others, hosts, or all (host-pack-auto-install R1–R3; A1, A2)', async () => {
    const root = await scratch();
    const tool = await treeModule(root, 'fixture_tool');
    const container = await writeModuleDir(
      pack('pack_c', [env('c', 'container')]),
      files(['c']),
      join(root, 'modules'),
    );
    const host = await writeModuleDir(
      pack('pack_h', [env('c', 'container'), env('h', 'host')]),
      files(['c', 'h']),
      join(root, 'modules'),
    );
    const run = async (which: EnsureTreeModulesProps['which']) => {
      const modulesDir = join(await scratch(), 'modules');
      const h = harness(root, modulesDir);
      const ensured = await ensureTreeModules({ ...h.props, which });
      const r = h.rec;
      return {
        ensured,
        handed: handed(h),
        confirms: r.confirms,
        progress: r.progress,
        warns: r.warns,
        logs: r.logs,
        modulesDir,
      };
    };
    const all = await run('all');
    expect(all).toEqual({
      ensured: { installed: ['fixture_tool', 'pack_c', 'pack_h'], unchanged: [], failed: [] },
      handed: [expected(tool, all.modulesDir), expected(container, all.modulesDir), expected(host, all.modulesDir)],
      confirms: [true, true, true],
      progress: [notInstalled('fixture_tool'), notInstalled('pack_c'), notInstalled('pack_h')],
      warns: [],
      logs: [],
      modulesDir: all.modulesDir,
    });
    // The CLI's auto-start and the boot's first stage: the host pack is not looked at at all — not installed, not
    // announced.
    const others = await run('others');
    expect(others).toEqual({
      ensured: { installed: ['fixture_tool', 'pack_c'], unchanged: [], failed: [] },
      handed: [expected(tool, others.modulesDir), expected(container, others.modulesDir)],
      confirms: [true, true],
      progress: [notInstalled('fixture_tool'), notInstalled('pack_c')],
      warns: [],
      logs: [],
      modulesDir: others.modulesDir,
    });
    // The boot's second stage: the host pack alone, the others neither installed nor announced.
    const hosts = await run('hosts');
    expect(hosts).toEqual({
      ensured: { installed: ['pack_h'], unchanged: [], failed: [] },
      handed: [expected(host, hosts.modulesDir)],
      confirms: [true],
      progress: [notInstalled('pack_h')],
      warns: [],
      logs: [],
      modulesDir: hosts.modulesDir,
    });
  });

  it("an installed host pack whose tree is the tree's is current only when it works: hostMissing's answer installs it again (R7; A8)", async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const tool = await treeModule(root, 'fixture_tool');
    const tree = await writeModuleDir(pack('pack_h', [env('h', 'host')]), files(['h']), join(root, 'modules'));
    await mkdir(modulesDir, { recursive: true });
    await cp(tree, join(modulesDir, 'pack_h'), { recursive: true });
    await cp(tool, join(modulesDir, 'fixture_tool'), { recursive: true });
    const asked: string[] = [];
    let missing: string | undefined = 'model m is not in the cache';
    const h = harness(root, modulesDir);
    const ensure = () =>
      ensureTreeModules({
        ...h.props,
        hostMissing: (installedDir, manifest) => {
          asked.push(`${manifest.id} ${installedDir}`);
          return Promise.resolve(missing);
        },
      });
    expect(await ensure()).toEqual({ installed: ['pack_h'], unchanged: ['fixture_tool'], failed: [] });
    expect(h.rec.progress).toEqual(['module pack_h: model m is not in the cache; installing it again\n']);
    missing = undefined;
    expect(await ensure()).toEqual({ installed: [], unchanged: ['fixture_tool', 'pack_h'], failed: [] });
    // The second ensure, everything current, announced nothing: the progress is still the first's one line.
    expect([h.rec.progress, h.rec.warns, h.rec.confirms]).toEqual([
      ['module pack_h: model m is not in the cache; installing it again\n'],
      [],
      [true],
    ]);
    // Asked of the host pack alone, at its installed folder, once per ensure.
    expect(asked).toEqual([`pack_h ${join(modulesDir, 'pack_h')}`, `pack_h ${join(modulesDir, 'pack_h')}`]);
    expect(handed(h)).toEqual([expected(tree, modulesDir)]);
    expect(h.rec.logs).toEqual([]);
  });

  it("a laddered host pack on a 96 GiB machine is current with only its fitting rungs' models cached, and installed again when one of them is gone — never for a rung that does not fit (image-generation R6; A5)", async () => {
    const root = await scratch();
    const home = await scratch();
    const modulesDir = join(home, 'modules');
    const modelsDir = join(home, 'models');
    const revision = 'f'.repeat(40);
    const entry = (id: string) => ({
      kind: 'hosted',
      id,
      repo: `fixture/${id}`,
      revision,
      weights: 'w.safetensors',
      files: [
        { path: 'README.md', size: 2, sha256: sha256('r\n') },
        { path: 'w.safetensors', size: 4, sha256: sha256(id.slice(0, 4)) },
      ],
      license: {
        id: 'mit',
        source: `https://huggingface.co/fixture/${id}/blob/${revision}/README.md`,
        verified: '2026-11-05',
      },
      serve: { env: 'h' },
    });
    const rung = (value: string, peakGiB: number, models: string[]) => ({
      value,
      peakGiB,
      benchmarkSeconds: 30,
      steps: 4,
      summary: `${value}, a fixture pipeline`,
      models,
    });
    const lock = `numpy==2.4.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    const tree = await writeModuleDir(
      {
        ...pack('pack_l', [{ ...env('h', 'host'), memoryGiB: 10 }]),
        commands: [
          {
            name: 'draw',
            description: 'Draws.',
            classes: [],
            timeoutMs: 60_000,
            env: 'h',
            prefix: [],
            arguments: {
              pipeline: { type: 'enum', values: ['small', 'huge'], description: 'The rung.' },
              out: { type: 'path', mode: 'write', description: 'The output folder.' },
            },
            ladder: {
              argument: 'pipeline',
              default: 'small',
              rungs: [rung('small', 9.6, ['m-small']), rung('huge', 70, ['m-huge'])],
            },
          },
        ],
      },
      {
        'team.json': JSON.stringify({
          id: 'pack_l',
          description: 'A test pack.',
          entry: 'designer',
          members: [{ name: 'designer', recipe: 'designer.json' }],
        }),
        'designer.json': JSON.stringify({
          id: 'designer',
          image: 'default-image',
          description: 'The designer.',
          prompt: 'Design.',
          model: 'qwen3-8b-q4_k_m',
          startupTimeoutMs: 60_000,
          messageTimeoutMs: 300_000,
          chat: {},
          tools: [],
          modules: ['pack_l/draw'],
        }),
        'python/h/requirements.lock': lock,
        'python/h/licences.json': '[]',
        'python/h/serve.py': 'serve',
        'catalogue/m-small.json': JSON.stringify(entry('m-small')),
        'catalogue/m-huge.json': JSON.stringify(entry('m-huge')),
      },
      join(root, 'modules'),
    );
    await mkdir(modulesDir, { recursive: true });
    await cp(tree, join(modulesDir, 'pack_l'), { recursive: true });
    // This home's venv and bundle are whole and verify; the bundle admits the venv alone, as no engine tool is wanted.
    const venv = join(modelsDir, `python-${createHash('sha256').update(lock).digest('hex').slice(0, 12)}`);
    await mkdir(venv, { recursive: true });
    await mkdir((await hostBundleOf(venv, home, 'pack_l', 'h')).bundle, { recursive: true });
    const runner = new FakeRunner()
      .on('/usr/bin/codesign --verify', ok())
      .on('/usr/bin/codesign -d --entitlements :-', ok('PRINTED'))
      .on(
        '/usr/bin/plutil -convert json -o -',
        ok(
          JSON.stringify({
            'com.apple.security.app-sandbox': true,
            'com.apple.security.temporary-exception.files.absolute-path.read-only': [`${venv}/`],
            'com.apple.security.temporary-exception.files.absolute-path.read-write': ['/w/'],
          }),
        ),
      );
    // m-small cached whole, as the store promotes it; m-huge, which only the unfit rung names, never.
    const smallDir = join(modelsDir, `sha256-${treeDigest(entry('m-small').files)}`);
    await mkdir(smallDir, { recursive: true });
    for (const file of entry('m-small').files) {
      await writeFile(join(smallDir, file.path), '');
      await truncate(join(smallDir, file.path), file.size);
    }
    // The budget as the daemon computes it (compose's installBudgetGiB) on a fake 96 GiB machine, colima at 8,
    // beside the designer's 14.9: 96 − 4 − 8 − 14.9 = 69.1, so huge (70) does not fit.
    const budgets: number[] = [];
    const machine = { hwMemsizeBytes: 96 * 2 ** 30, colimaGiB: 8, otherVmsGiB: 0 };
    const h = harness(root, modulesDir);
    const ensure = () =>
      ensureTreeModules({
        ...h.props,
        hostMissing: (installedDir, manifest) =>
          hostPackMissing(installedDir, manifest, {
            modelsDir,
            root: REPO,
            home,
            runner,
            engineTools: () => Promise.resolve([]),
            installBudgetGiB: async (dir, m) => {
              const budget = ladderBudgetGiB(machine, await packTeamResidents(dir, m, REPO, machine));
              budgets.push(budget);
              return budget;
            },
          }),
      });
    expect(await ensure()).toEqual({ installed: [], unchanged: ['pack_l'], failed: [] });
    await rm(smallDir, { recursive: true });
    expect(await ensure()).toEqual({ installed: ['pack_l'], unchanged: [], failed: [] });
    expect([budgets, h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([
      [69.1, 69.1],
      ['module pack_l: model m-small is not in the cache; installing it again\n'],
      [],
      [],
    ]);
    expect(handed(h)).toEqual([expected(tree, modulesDir)]);
  });

  it('a module whose install fails is logged and named in failed, and the next is still installed (R1; A1)', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const a = await treeModule(root, 'a_tool');
    const b = await treeModule(root, 'b_tool');
    const failure = new Error('the Hub did not answer');
    const h = harness(root, modulesDir, (installProps) =>
      installProps.source === a ? Promise.reject(failure) : Promise.resolve({}),
    );
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['b_tool'], unchanged: [], failed: [{ id: 'a_tool', error: failure }] });
    expect(handed(h)).toEqual([expected(a, modulesDir), expected(b, modulesDir)]);
    expect(h.rec.logs).toEqual([
      { level: 'error', event: 'module.install_failed', fields: { id: 'a_tool', error: failure } },
    ]);
    expect(h.rec.progress).toEqual([notInstalled('a_tool'), notInstalled('b_tool')]);
  });

  it('compares nested folders and links: an identical nested copy is current, a link or an extra file differs', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const toolFiles = { 'index.mjs': 'export async function call() {}\n', 'lib/a.mjs': 'export const a = 1;\n' };
    const dir = await treeModule(root, 'fixture_tool', toolFiles);
    await mkdir(modulesDir, { recursive: true });
    const target = join(modulesDir, 'fixture_tool');
    await cp(dir, target, { recursive: true });
    const h = harness(root, modulesDir);
    const ensure = () => ensureTreeModules(h.props);
    expect(await ensure()).toEqual({ installed: [], unchanged: ['fixture_tool'], failed: [] });
    await rm(join(target, 'lib', 'a.mjs'));
    await symlink(join(dir, 'lib', 'a.mjs'), join(target, 'lib', 'a.mjs'));
    expect(await ensure()).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    await rm(target, { recursive: true });
    await cp(dir, target, { recursive: true });
    await writeFile(join(target, 'extra.txt'), 'left by hand\n');
    expect(await ensure()).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(dir, modulesDir), expected(dir, modulesDir)]);
    expect(h.rec.logs).toEqual([]);
  });

  it('skips a plain file under modules/, and installs with no git-tree check and nothing before staging', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    await writeFile(join(root, 'modules', 'README.md'), 'the modules\n');
    const h = harness(root, modulesDir);
    const ensured = await ensureTreeModules(h.props);
    expect(ensured).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(dir, modulesDir)]);
    const [seen] = h.rec.installs;
    await expect(seen?.insideGitTree('/any')).resolves.toBe(false);
    await expect(seen?.beforeStaging()).resolves.toBeUndefined();
  });

  it('fails the start when a tree module folder cannot be read for any reason but its absence (EACCES), naming it', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    await treeModule(root, 'fixture_tool');
    // r-- on modules/: the listing reads, but a stat of the folder inside it is refused EACCES.
    await chmod(join(root, 'modules'), 0o444);
    const h = harness(root, modulesDir);
    try {
      await expect(ensureTreeModules(h.props)).rejects.toMatchObject({
        code: 'EACCES',
        syscall: 'stat',
        path: join(root, 'modules', 'fixture_tool'),
      });
    } finally {
      await chmod(join(root, 'modules'), 0o755);
    }
    expect([h.rec.installs, h.rec.logs]).toEqual([[], []]);
  });

  it('a FIFO or a link as a tree module.json fails the start naming it, never waiting on the FIFO (R5-DESIGN-005)', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    const manifest = join(dir, 'module.json');
    const h = harness(root, modulesDir);
    await rename(manifest, join(root, 'manifest.json'));
    execFileSync('mkfifo', [manifest]);
    await expect(ensureTreeModules(h.props)).rejects.toThrow(`${manifest} is not a regular file`);
    await rm(manifest);
    await symlink(join(root, 'manifest.json'), manifest);
    await expect(ensureTreeModules(h.props)).rejects.toThrow(`${manifest} is not a regular file`);
    expect([h.rec.installs, h.rec.logs]).toEqual([[], []]);
  });

  it("a tree module.json over the installer's 16 MiB cap fails the start naming it", async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    const manifest = join(dir, 'module.json');
    await writeFile(manifest, ' '.repeat(16 * 1024 * 1024 + 1));
    const h = harness(root, modulesDir);
    await expect(ensureTreeModules(h.props)).rejects.toThrow(
      `${manifest} is 16777217 bytes, over the cap of 16777216 bytes`,
    );
    expect([h.rec.installs, h.rec.logs]).toEqual([[], []]);
  });

  it('a FIFO in a module tree is never opened: one where the other has a file, or in one tree only, differs (R5-DESIGN-005)', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    await mkdir(modulesDir, { recursive: true });
    const target = join(modulesDir, 'fixture_tool');
    await cp(dir, target, { recursive: true });
    const h = harness(root, modulesDir);
    const ensure = () => ensureTreeModules(h.props);
    await rm(join(target, 'index.mjs'));
    execFileSync('mkfifo', [join(target, 'index.mjs')]);
    expect(await ensure()).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    await rm(target, { recursive: true });
    await cp(dir, target, { recursive: true });
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    expect(await ensure()).toEqual({ installed: ['fixture_tool'], unchanged: [], failed: [] });
    expect(handed(h)).toEqual([expected(dir, modulesDir), expected(dir, modulesDir)]);
    expect(h.rec.logs).toEqual([]);
  });

  it('an entry of an installed copy that cannot be read fails that module with the error, naming its path, logged (R1)', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const dir = await treeModule(root, 'fixture_tool');
    await mkdir(modulesDir, { recursive: true });
    const target = join(modulesDir, 'fixture_tool');
    await cp(dir, target, { recursive: true });
    await chmod(join(target, 'index.mjs'), 0o000);
    const h = harness(root, modulesDir);
    try {
      const ensured = await ensureTreeModules(h.props);
      const [failure] = ensured.failed;
      const error: NodeJS.ErrnoException | undefined = failure?.error;
      expect([ensured.installed, ensured.unchanged, ensured.failed.length, failure?.id]).toEqual([
        [],
        [],
        1,
        'fixture_tool',
      ]);
      expect([error?.code, error?.syscall, error?.path]).toEqual(['EACCES', 'open', join(target, 'index.mjs')]);
      expect(h.rec.logs).toEqual([
        { level: 'error', event: 'module.install_failed', fields: { id: 'fixture_tool', error } },
      ]);
      expect([h.rec.installs, h.rec.progress]).toEqual([[], []]);
    } finally {
      await chmod(join(target, 'index.mjs'), 0o644);
    }
  });

  it("once the daemon's stop aborts it, the ensure installs no further module, and an install in flight stages nothing; no failure is logged (R5-DESIGN-001; host-pack-auto-install A1)", async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const a = await treeModule(root, 'a_tool');
    await treeModule(root, 'b_tool');
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    const staged: string[] = [];
    const first = harness(root, modulesDir, async (installProps) => {
      // The stop arrives while the first install is under way, before it stages.
      stop.abort(reason);
      await installProps.beforeStaging();
      staged.push(installProps.source);
      return {};
    });
    await expect(ensureTreeModules({ ...first.props, signal: stop.signal })).rejects.toBe(reason);
    expect(staged).toEqual([]);
    expect(handed(first)).toEqual([expected(a, modulesDir)]);
    expect([first.rec.progress, first.rec.logs]).toEqual([[notInstalled('a_tool')], []]);
    const second = harness(root, modulesDir);
    await expect(ensureTreeModules({ ...second.props, signal: stop.signal })).rejects.toBe(reason);
    expect([second.rec.installs, second.rec.progress, second.rec.logs]).toEqual([[], [], []]);
  });

  describe("the boot's two stages over a host pack, a container pack and a tool module, the host pack first in folder order (host-pack-auto-install R1; A1)", () => {
    /** The tree: `a_host` (a host environment), `b_container` (a container one) and `c_tool`, so in folder order. */
    async function tree(root: string): Promise<{ host: string; container: string; tool: string }> {
      const modules = join(root, 'modules');
      return {
        host: await writeModuleDir(pack('a_host', [env('h', 'host')]), files(['h']), modules),
        container: await writeModuleDir(pack('b_container', [env('c', 'container')]), files(['c']), modules),
        tool: await treeModule(root, 'c_tool'),
      };
    }

    /**
     * The boot's ensure as compose runs it (src/daemon/compose.ts, startBootEnsure and runStage): the `others` stage,
     * then, once it has settled, the `hosts` stage, over the one set of props. Compose skips the second once the stop
     * has aborted the first; here it runs whatever the first did, so what keeps a host pack out after a stop is the
     * ensure's own signal, not this helper.
     */
    async function stages(props: EnsureTreeModulesProps) {
      const stage = async (which: 'others' | 'hosts') => {
        try {
          return { ensured: await ensureTreeModules({ ...props, which }) };
        } catch (error) {
          return { rejected: error };
        }
      };
      const others = await stage('others');
      return { others, hosts: await stage('hosts') };
    }

    it('installs all three, the host pack last whatever its folder place, and logs nothing: no module.host_pack_deferred', async () => {
      const root = await scratch();
      const modulesDir = join(await scratch(), 'modules');
      const { host, container, tool } = await tree(root);
      const h = harness(root, modulesDir);
      expect(await stages(h.props)).toEqual({
        others: { ensured: { installed: ['b_container', 'c_tool'], unchanged: [], failed: [] } },
        hosts: { ensured: { installed: ['a_host'], unchanged: [], failed: [] } },
      });
      // The installer handed the three in that order: the host pack last.
      expect(handed(h)).toEqual([
        expected(container, modulesDir),
        expected(tool, modulesDir),
        expected(host, modulesDir),
      ]);
      expect([h.rec.confirms, h.rec.progress, h.rec.warns]).toEqual([
        [true, true, true],
        [notInstalled('b_container'), notInstalled('c_tool'), notInstalled('a_host')],
        [],
      ]);
      expect(h.rec.logs).toEqual([]);
    });

    it('installs again a host pack whose installed copy differs from the tree, the other two current', async () => {
      const root = await scratch();
      const modulesDir = join(await scratch(), 'modules');
      const { host, container, tool } = await tree(root);
      await mkdir(modulesDir, { recursive: true });
      await Promise.all(
        [host, container, tool].map(async (dir) => cp(dir, join(modulesDir, basename(dir)), { recursive: true })),
      );
      await writeFile(join(modulesDir, 'a_host', 'python', 'h', 'serve.py'), '# an older server\n');
      const h = harness(root, modulesDir);
      expect(await stages(h.props)).toEqual({
        others: { ensured: { installed: [], unchanged: ['b_container', 'c_tool'], failed: [] } },
        hosts: { ensured: { installed: ['a_host'], unchanged: [], failed: [] } },
      });
      expect(handed(h)).toEqual([expected(host, modulesDir)]);
      expect([h.rec.confirms, h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([[true], [changed('a_host')], [], []]);
    });

    it("with the tool module's install throwing boom, the other two still install and failed is exactly the tool's, logged", async () => {
      const root = await scratch();
      const modulesDir = join(await scratch(), 'modules');
      const { host, container, tool } = await tree(root);
      const boom = new Error('boom');
      const h = harness(root, modulesDir, (installProps) =>
        installProps.source === tool ? Promise.reject(boom) : Promise.resolve({}),
      );
      expect(await stages(h.props)).toEqual({
        others: { ensured: { installed: ['b_container'], unchanged: [], failed: [{ id: 'c_tool', error: boom }] } },
        hosts: { ensured: { installed: ['a_host'], unchanged: [], failed: [] } },
      });
      expect(handed(h)).toEqual([
        expected(container, modulesDir),
        expected(tool, modulesDir),
        expected(host, modulesDir),
      ]);
      expect([h.rec.confirms, h.rec.progress, h.rec.warns]).toEqual([
        [true, true, true],
        [notInstalled('b_container'), notInstalled('c_tool'), notInstalled('a_host')],
        [],
      ]);
      expect(h.rec.logs).toEqual([
        { level: 'error', event: 'module.install_failed', fields: { id: 'c_tool', error: boom } },
      ]);
    });

    it("with the stop aborted during the container pack's install, the ensure rejects with the abort, the host pack is not installed and no failure is logged", async () => {
      const root = await scratch();
      const modulesDir = join(await scratch(), 'modules');
      const { container } = await tree(root);
      const stop = new AbortController();
      const reason = new Error('the daemon is stopping');
      const staged: string[] = [];
      const h = harness(root, modulesDir, async (installProps) => {
        // The stop arrives while the container pack's install is under way, before it stages.
        if (installProps.source === container) stop.abort(reason);
        await installProps.beforeStaging();
        staged.push(installProps.source);
        return {};
      });
      // Both stages reject with the stop's own reason: the second, which compose would not even start, installs nothing.
      expect(await stages({ ...h.props, signal: stop.signal })).toEqual({
        others: { rejected: reason },
        hosts: { rejected: reason },
      });
      expect(handed(h)).toEqual([expected(container, modulesDir)]);
      expect([staged, h.rec.confirms, h.rec.progress, h.rec.warns, h.rec.logs]).toEqual([
        [],
        [true],
        [notInstalled('b_container')],
        [],
        [],
      ]);
    });
  });

  it('fails the start on a manifest that does not parse, naming the file, its JSON error the cause', async () => {
    const root = await scratch();
    const modulesDir = join(await scratch(), 'modules');
    const file = join(root, 'modules', 'broken', 'module.json');
    await mkdir(join(root, 'modules', 'broken'), { recursive: true });
    await writeFile(file, '{not json');
    const h = harness(root, modulesDir);
    const error: unknown = await ensureTreeModules(h.props).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const { message, cause } = error as Error;
    expect(cause).toBeInstanceOf(SyntaxError);
    expect(message).toBe(`${file} does not read as JSON: ${(cause as SyntaxError).message}`);
    expect([h.rec.installs, h.rec.logs]).toEqual([[], []]);
  });
});

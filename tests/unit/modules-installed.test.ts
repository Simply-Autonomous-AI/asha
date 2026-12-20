// The daemon's start reading the installed modules (docs/plans/archive/extension-modules.md R2, R3, R18a, R38; A2, A3, A18,
// A34): src/daemon/modules/installed.ts — manifests only, never a name beginning with ".", an interrupted upgrade
// logged, an invalid manifest failing the start naming the module and the field, and the metered modules' approved
// caps over $50 refused, a command plugin's outside that sum. Every test compares the loaded map and the log whole.

import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { APPROVED_CAP_TOTAL_USD, CapsOverApproval, loadInstalledModules } from '../../src/daemon/modules/index.js';
import type { InstalledModule } from '../../src/daemon/modules/images.js';
import { ManifestInvalid, parseModuleManifest } from '../../src/shared/modules.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  cloudToolManifest,
  PLUGIN_DOCKERFILE,
  pluginManifest,
  providerManifest,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';

/** The install command the loader names for a module the tree ships (host-pack-auto-install R5). */
const TREE_COMMAND = (id: string): string => `asha --install-module path=modules/${id} --yes`;
/** No module ships in the tree: every installed manifest that fails, fails the start. */
const NO_TREE: ReadonlySet<string> = new Set();

const FILES = {
  'index.mjs': 'export async function call() {}\n',
  'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
};
const metered = (id: string, capUsd: number) =>
  cloudToolManifest({
    id,
    cost: {
      model: 'metered',
      perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
      approved: { by: 'the owner', date: '2026-09-27', capUsd },
    },
  });
/** A command plugin, `id`, whose external-unmetered cost the owner approved up to `capUsd` a month (R18c). */
const approvedPlugin = (id: string, capUsd: number) =>
  pluginManifest({
    id,
    cost: { model: 'external-unmetered', approved: { by: 'the owner', date: '2026-10-01', capUsd } },
  });

async function home(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'asha-installed-'));
}

/** The module installed as `<dir>/<id>/`, as the shared parser reads its module.json: what the loader must return. */
async function installedAt(dir: string, id: string): Promise<[string, InstalledModule]> {
  const file = join(dir, id, 'module.json');
  return [
    id,
    { manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, id), dir: join(dir, id) },
  ];
}

/** The rejection of `promise`, or a failure of the test if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('the load resolved; it was to fail the start');
    },
    (error: unknown) => error,
  );
}

describe('loadInstalledModules (R3, R38)', () => {
  it('with no modules directory reads, logs and creates nothing', async () => {
    const h = await home();
    const logger = new RecordingLogger();
    expect(await loadInstalledModules(join(h, 'modules'), logger, TREE_COMMAND, NO_TREE)).toEqual(new Map());
    expect(logger.entries).toEqual([]);
    expect(await readdir(h)).toEqual([]);
  });

  // Only an absent modules directory is benign (R3): any other failure to read it fails the start (PRINCIPLES §9).
  it('fails the start with its own error when the modules directory cannot be read, logging nothing', async () => {
    const h = await home();
    const modules = join(h, 'modules');
    await writeFile(modules, 'not a directory');
    const logger = new RecordingLogger();
    expect(await rejection(loadInstalledModules(modules, logger, TREE_COMMAND, NO_TREE))).toStrictEqual(
      Object.assign(new Error(`ENOTDIR: not a directory, scandir '${modules}'`), {
        errno: -20,
        code: 'ENOTDIR',
        syscall: 'scandir',
        path: modules,
      }),
    );
    expect(logger.entries).toEqual([]);
  });

  it("loads each installed module's manifest, never a name beginning with '.', and logs which", async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await writeModuleDir(toolModuleManifest(), FILES, dir);
    // A leftover staging directory and a replaced one beside its module: their (broken) manifests are never read.
    for (const name of ['.staging-1a2b', '.replaced-fixture_tool-3c4d']) {
      await mkdir(join(dir, name));
      await writeFile(join(dir, name, 'module.json'), '{ not json');
    }
    const logger = new RecordingLogger();
    expect(await loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE)).toEqual(
      new Map([await installedAt(dir, 'fixture_tool')]),
    );
    expect(logger.entries).toEqual([{ level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_tool'] } }]);
  });

  it('logs an interrupted upgrade — a .replaced-<id>-* with no <id>/ — at error, naming the id and the repair', async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await mkdir(join(dir, '.replaced-fixture_tool-9f9f'), { recursive: true });
    const logger = new RecordingLogger();
    expect(await loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE)).toEqual(new Map());
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'module.upgrade_interrupted',
        fields: {
          module: 'fixture_tool',
          leftover: '.replaced-fixture_tool-9f9f',
          error: new Error(
            'an upgrade of module fixture_tool was interrupted, and it is not installed now; repair it by installing it again: asha --install-module path=modules/fixture_tool --yes',
          ),
        },
      },
    ]);
  });

  it('fails the start on an invalid manifest, naming the module and the field (A2)', async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await writeModuleDir(toolModuleManifest({ hosts: ['*.com'] }), FILES, dir);
    const logger = new RecordingLogger();
    const error = await rejection(loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE));
    expect(error).toBeInstanceOf(ManifestInvalid);
    expect((error as Error).message).toBe(
      'module fixture_tool: hosts: "*.com" a wildcard needs at least three labels after "*.", and "*.com" has 1',
    );
    expect(logger.entries).toEqual([]);
  });

  it('fails the start on a module.json that is not JSON, naming the module (B-27)', async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await writeModuleDir(toolModuleManifest(), FILES, dir);
    await writeFile(join(dir, 'fixture_tool', 'module.json'), '{ not json');
    const logger = new RecordingLogger();
    const error = await rejection(loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE));
    expect(error).toBeInstanceOf(ManifestInvalid);
    // JSON.parse's own message for "{ not json", V8's as Node 22.13.1 gives it.
    expect((error as Error).message).toBe(
      `module fixture_tool: module.json: ${join(dir, 'fixture_tool', 'module.json')} does not read as JSON (Expected property name or '}' in JSON at position 2 (line 1 column 3))`,
    );
    expect(logger.entries).toEqual([]);
  });

  // The studio, 2026-11-05: R26 renamed a rung's `seconds`, and the home's copy of image_generation, written by the
  // older tree, failed every start before the start's ensure could install the tree's copy over it.
  it("leaves out a tree module's installed copy whose manifest no longer parses, said; a module not in the tree still fails the start", async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await writeModuleDir(toolModuleManifest({ seconds: 1 }), FILES, dir);
    const logger = new RecordingLogger();
    expect(await loadInstalledModules(dir, logger, TREE_COMMAND, new Set(['fixture_tool']))).toEqual(new Map());
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        event: 'module.installed_stale',
        fields: {
          module: 'fixture_tool',
          reason: 'module fixture_tool: seconds: unknown field',
          remedy: "the start installs the repository's copy over it",
        },
      },
    ]);
    await writeFile(join(dir, 'fixture_tool', 'module.json'), '{ not json');
    const notJson = new RecordingLogger();
    expect(await loadInstalledModules(dir, notJson, TREE_COMMAND, new Set(['fixture_tool']))).toEqual(new Map());
    expect(notJson.entries.map((e) => e.event)).toEqual(['module.installed_stale']);
    const elsewhere = await rejection(
      loadInstalledModules(dir, new RecordingLogger(), TREE_COMMAND, new Set(['other'])),
    );
    expect(elsewhere).toBeInstanceOf(ManifestInvalid);
  });

  // The start's failure is logged and printed: a manifest's text in it is shown with its escapes, never raw (the
  // modules-install fix's leftovers: a security fix). Each expected message holds its escapes as text.
  it("fails the start naming an installed manifest's key, and JSON's excerpt of one that does not parse, with their escapes shown", async () => {
    const h = await home();
    const dir = join(h, 'modules');
    await writeModuleDir(toolModuleManifest({ 'x\u001b[2J': 1 }), FILES, dir);
    const logger = new RecordingLogger();
    const invalid = await rejection(loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE));
    expect(invalid).toBeInstanceOf(ManifestInvalid);
    expect((invalid as Error).message).toBe('module fixture_tool: x\\u001b[2J: unknown field');
    await writeFile(join(dir, 'fixture_tool', 'module.json'), '\u001b[2J');
    const notJson = await rejection(loadInstalledModules(dir, logger, TREE_COMMAND, NO_TREE));
    expect(notJson).toBeInstanceOf(ManifestInvalid);
    expect((notJson as Error).message).toBe(
      `module fixture_tool: module.json: ${join(dir, 'fixture_tool', 'module.json')} does not read as JSON (Unexpected token '\\u001b', "\\u001b[2J" is not valid JSON)`,
    );
    expect(logger.entries).toEqual([]);
  });

  it('fails the start when the approved caps sum to 51, naming 51; 50 starts (R18a, A18)', async () => {
    expect(APPROVED_CAP_TOTAL_USD).toBe(50);
    const over = join(await home(), 'modules');
    await writeModuleDir(metered('one', 25), FILES, over);
    await writeModuleDir(metered('two', 26), FILES, over);
    const refused = new RecordingLogger();
    const error = await rejection(loadInstalledModules(over, refused, TREE_COMMAND, NO_TREE));
    expect(error).toBeInstanceOf(CapsOverApproval);
    expect((error as Error).message).toBe(
      "the installed metered modules' approved caps (cost.approved.capUsd) sum to 51 USD a month, over the 50 the owner approved for them (docs/plans/archive/extension-modules.md R18a)",
    );
    expect(refused.entries).toEqual([]);
    const at = join(await home(), 'modules');
    await writeModuleDir(metered('one', 25), FILES, at);
    await writeModuleDir(
      providerManifest({ id: 'two' }),
      {
        'index.mjs': 'export async function chat() {}\n',
        'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
      },
      at,
    );
    const started = new RecordingLogger();
    expect(await loadInstalledModules(at, started, TREE_COMMAND, NO_TREE)).toEqual(
      new Map([await installedAt(at, 'one'), await installedAt(at, 'two')]),
    );
    expect(started.entries).toEqual([{ level: 'info', event: 'modules.loaded', fields: { modules: ['one', 'two'] } }]);
  });

  // R18a: the $50 is "for the two reference modules together", and a command plugin, external-unmetered, "is not
  // covered by this approval"; its own cap is approved apart, with its estimate and its vendor-side limit (R18c). So
  // the reference modules' 25 + 25 beside a plugin approved up to 5 start, and 25 + 26 beside it are refused naming 51.
  it("leaves a command plugin's approved cap out of the sum: 25 + 25 beside a plugin's 5 starts, 25 + 26 beside it fails naming 51 (R18a, R18c)", async () => {
    const at = join(await home(), 'modules');
    await writeModuleDir(metered('one', 25), FILES, at);
    await writeModuleDir(metered('two', 25), FILES, at);
    await writeModuleDir(approvedPlugin('three', 5), { Dockerfile: PLUGIN_DOCKERFILE }, at);
    const started = new RecordingLogger();
    expect(await loadInstalledModules(at, started, TREE_COMMAND, NO_TREE)).toEqual(
      new Map([await installedAt(at, 'one'), await installedAt(at, 'three'), await installedAt(at, 'two')]),
    );
    expect(started.entries).toEqual([
      { level: 'info', event: 'modules.loaded', fields: { modules: ['one', 'three', 'two'] } },
    ]);
    const over = join(await home(), 'modules');
    await writeModuleDir(metered('one', 25), FILES, over);
    await writeModuleDir(metered('two', 26), FILES, over);
    await writeModuleDir(approvedPlugin('three', 5), { Dockerfile: PLUGIN_DOCKERFILE }, over);
    const refused = new RecordingLogger();
    const error = await rejection(loadInstalledModules(over, refused, TREE_COMMAND, NO_TREE));
    expect(error).toBeInstanceOf(CapsOverApproval);
    expect({ message: (error as CapsOverApproval).message, total: (error as CapsOverApproval).total }).toEqual({
      message:
        "the installed metered modules' approved caps (cost.approved.capUsd) sum to 51 USD a month, over the 50 the owner approved for them (docs/plans/archive/extension-modules.md R18a)",
      total: 51,
    });
    expect(refused.entries).toEqual([]);
  });
});

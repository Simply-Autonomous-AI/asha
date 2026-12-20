// A launch's modules, checked before any container starts (docs/plans/archive/extension-modules.md R9, R18b, R18c, R19, R20,
// R25, R29, R30, R34; A18, A19, A22, A27, A28's roots, A32's bounds): src/daemon/modules/launch.ts.

import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  checkLaunchModules,
  comparableRoot,
  isCloudGrantedRecipe,
  ModuleRefused,
  sharedRootRefusal,
  TURN_OVERHEAD_MS,
  type GrantedTool,
  type InstalledModule,
  type LaunchModules,
  type ModuleChecksProps,
} from '../../src/daemon/modules/index.js';
import type { Recipe, RootSpec } from '../../src/daemon/definitions/index.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { AGENT_CHAT_TIMEOUT_MS } from '../../src/shared/protocol.js';
import {
  cloudToolManifest,
  PROVIDER_MODEL,
  pluginManifest,
  providerManifest,
  toolModuleManifest,
} from '../helpers/modules.js';

/** The install command for a module the tree ships, as the daemon composes it (host-pack-auto-install R5). */
const TREE_COMMAND = (id: string): string => `asha --install-module path=modules/${id} --yes`;

const installed = (raw: Record<string, unknown>): InstalledModule => ({
  manifest: parseModuleManifest(raw, 'module.json', String(raw['id'])),
  dir: `/m/${String(raw['id'])}`,
});

/** A provider whose second model is an embedding model, its chat model the fixture's. */
const EMBEDDING_PROVIDER = {
  ...providerManifest(),
  id: 'vec_provider',
  cost: { model: 'free' },
  models: [
    PROVIDER_MODEL,
    {
      ...PROVIDER_MODEL,
      name: 'vec',
      kind: 'embedding',
      id: 'vendor.vec-model-v1',
      chat: undefined,
      dimensions: 1024,
    },
  ],
};

const MODULES = new Map<string, InstalledModule>(
  [
    installed(toolModuleManifest()),
    installed(cloudToolManifest()),
    installed(providerManifest()),
    installed({ ...providerManifest(), id: 'free_provider', cost: { model: 'free' } }),
    installed(EMBEDDING_PROVIDER),
    installed(pluginManifest()),
    installed({ ...pluginManifest(), id: 'unapproved_cli', cost: { model: 'external-unmetered' } }),
    installed(
      cloudToolManifest({
        id: 'metered_search',
        cost: {
          model: 'metered',
          perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
          approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 },
        },
      }),
    ),
  ].map((m) => [m.manifest.id, m]),
);

/** An installed fixture module, by id. */
const mod = (id: string): InstalledModule => present(MODULES.get(id), `fixture module ${id}`);

const RECIPE: Recipe = {
  ladder: null,
  id: 'r',
  image: 'default-image',
  description: 'x',
  prompt: 'x',
  model: 'qwen3-8b-q4_k_m',
  startupTimeoutMs: 10_000,
  messageTimeoutMs: 75_000 + TURN_OVERHEAD_MS,
  chat: {},
  embeddingModel: null,
  tools: [],
  documents: [],
  persist: [],
  modules: [],
  roots: [],
};

async function homes() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-launch-')));
  const home = join(base, 'home');
  const ashaHome = join(home, '.simplyautonomous', 'harness');
  await mkdir(ashaHome, { recursive: true });
  return { base, home, ashaHome };
}

type CheckOptions = {
  teamRoots?: RootSpec[];
  keepsMemory?: boolean;
  enabled?: string[];
  corruptMeter?: boolean;
  home?: string;
  ashaHome?: string;
  installed?: ReadonlyMap<string, InstalledModule>;
};

function meterState(moduleId: string, options: CheckOptions): 'enabled' | 'disabled' | 'unavailable' {
  if (options.corruptMeter === true) return 'unavailable';
  return (options.enabled ?? []).includes(moduleId) ? 'enabled' : 'disabled';
}

/** The checks' injected probes, each recording its calls. */
function probes(options: CheckOptions = {}) {
  return {
    meter: vi.fn((m: string) => meterState(m, options)),
    imagePresent: vi.fn<ModuleChecksProps['imagePresent']>(() => Promise.resolve(false)),
    vmResources: vi.fn<ModuleChecksProps['vmResources']>(() => Promise.resolve({ memoryGiB: 8, cpus: 4 })),
    hostBundlePresent: vi.fn<ModuleChecksProps['hostBundlePresent']>(() => Promise.resolve(false)),
    installCommand: vi.fn(TREE_COMMAND),
    installFailure: vi.fn<ModuleChecksProps['installFailure']>(() => undefined),
    loadRefusal: vi.fn<ModuleChecksProps['loadRefusal']>(() => undefined),
    missingSecrets: vi.fn<ModuleChecksProps['missingSecrets']>(() => Promise.resolve([])),
  };
}

/**
 * What the probes were asked: the meter and the install-failure and install-command lookups, by module id, in order;
 * and that no grant here (none is a pack's) probed an image, the VM or a host bundle.
 */
function expectAsked(
  p: ReturnType<typeof probes>,
  asked: { meter?: string[]; installFailure?: string[]; installCommand?: string[] } = {},
): void {
  expect({
    meter: p.meter.mock.calls,
    installFailure: p.installFailure.mock.calls,
    installCommand: p.installCommand.mock.calls,
    imagePresent: p.imagePresent.mock.calls,
    vmResources: p.vmResources.mock.calls,
    hostBundlePresent: p.hostBundlePresent.mock.calls,
  }).toEqual({
    meter: (asked.meter ?? []).map((id) => [id]),
    installFailure: (asked.installFailure ?? []).map((id) => [id]),
    installCommand: (asked.installCommand ?? []).map((id) => [id]),
    imagePresent: [],
    vmResources: [],
    hostBundlePresent: [],
  });
}

async function check(recipe: Partial<Recipe>, options: CheckOptions = {}, p = probes(options)) {
  const h =
    options.home === undefined
      ? await homes()
      : { home: options.home, ashaHome: present(options.ashaHome, 'options.ashaHome') };
  return checkLaunchModules(
    { installed: options.installed ?? MODULES, ashaHome: h.ashaHome, home: h.home, ...p },
    { ...RECIPE, ...recipe },
    'recipes/r.json',
    options.teamRoots ?? [],
    options.keepsMemory ?? false,
    'default-image',
  );
}

const refusal = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'launched',
    (e: unknown) => (e instanceof ModuleRefused ? e.message : `not ModuleRefused: ${String(e)}`),
  );

/** A launch's modules with nothing granted, `over` in place. */
const launched = (over: Partial<LaunchModules> = {}): LaunchModules => ({
  grants: [],
  tools: new Map(),
  acquire: [],
  cloudGranted: false,
  cloud: [],
  chat: undefined,
  embedding: undefined,
  roots: [],
  untrustedInput: false,
  off: [],
  ...over,
});

/** The fixture ToolModule's `lookup` (or the cloud fixture's `search`) as a launch grants it, from module `m`. */
function lookupTool(m: InstalledModule, name = 'lookup', classes: string[] = []): GrantedTool {
  const declaration = present(
    m.manifest.kind === 'ToolModule' ? m.manifest.tools.find((t) => t.name === name) : undefined,
    `${m.manifest.id}'s ${name}`,
  );
  return {
    wire: `${m.manifest.id}__${name}`,
    module: m.manifest.id,
    tool: name,
    installed: m,
    classes,
    timeoutMs: declaration.timeoutMs,
    description: 'Look a word up.',
    parameters: {
      type: 'object',
      properties: { word: { type: 'string', description: 'The word' } },
      required: ['word'],
    },
    kind: 'tool',
    declaration,
  };
}

describe('grants (R29, A27)', () => {
  it("resolves exactly the granted tool and command, in the recipe's order, by wire name, probing nothing", async () => {
    const p = probes();
    const out = await check({ modules: ['fixture_cli/retry_stage', 'fixture_tool/lookup'] }, {}, p);
    const cli = mod('fixture_cli');
    const retry = present(
      cli.manifest.kind === 'CommandTool' ? cli.manifest.commands.find((c) => c.name === 'retry_stage') : undefined,
      'retry_stage',
    );
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({
        grants: [
          { module: 'fixture_cli', command: 'retry_stage' },
          { module: 'fixture_tool', command: 'lookup' },
        ],
        acquire: ['fixture_cli', 'fixture_tool'],
        // The command plugin lists a host: it is cloud (R11); the ToolModule lists none.
        cloudGranted: true,
        cloud: ['fixture_cli'],
      }),
      tools: [
        [
          'fixture_cli__retry_stage',
          {
            wire: 'fixture_cli__retry_stage',
            module: 'fixture_cli',
            tool: 'retry_stage',
            installed: cli,
            classes: ['egress', 'consequential'],
            timeoutMs: 30_000,
            description: 'Retry a pipeline stage.',
            parameters: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'The pipeline' },
                stage: { type: 'string', enum: ['build', 'deploy'], description: 'The stage' },
              },
              required: ['name', 'stage'],
            },
            kind: 'command',
            declaration: retry,
          },
        ],
        ['fixture_tool__lookup', lookupTool(mod('fixture_tool'))],
      ],
    });
    expectAsked(p);
  });

  it('marks the launch untrusted-input when a granted tool is classed so, and only then (R15)', async () => {
    const p = probes();
    const out = await check({ modules: ['fixture_search/search'] }, {}, p);
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({
        grants: [{ module: 'fixture_search', command: 'search' }],
        acquire: ['fixture_search'],
        cloudGranted: true,
        cloud: ['fixture_search'],
        untrustedInput: true,
        off: [],
      }),
      tools: [['fixture_search__search', lookupTool(mod('fixture_search'), 'search', ['untrusted-input', 'egress'])]],
    });
    expectAsked(p);
  });

  it("refuses a grant of a pack the daemon's load refused, naming the pack and the load's error, before any other check (model-builds R27; the second short review's R1-RELIABILITY-001)", async () => {
    const p = probes();
    const error = new Error(
      '/m/fixture_search/module.json: commands[0].arguments.q.tool: the engine x lists no tool quantize',
    );
    p.loadRefusal.mockImplementation((id) => (id === 'fixture_search' ? error : undefined));
    expect(await refusal(check({ modules: ['fixture_search/search'] }, {}, p))).toBe(
      `recipes/r.json: it grants fixture_search/search, and pack fixture_search was refused when the daemon loaded it, so none of its tools is granted: ${error.message}`,
    );
    expect(p.loadRefusal.mock.calls).toEqual([['fixture_search']]);
    expectAsked(p);
  });

  it('refuses a command the module does not declare, a module not installed, and a granted ModelProvider, naming both', async () => {
    const undeclared = probes();
    expect(await refusal(check({ modules: ['fixture_cli/delete_pipeline'] }, {}, undeclared))).toBe(
      'recipes/r.json: it grants fixture_cli/delete_pipeline, and module fixture_cli declares no tool delete_pipeline',
    );
    expectAsked(undeclared);
    const absent = probes();
    expect(await refusal(check({ modules: ['nope/x'] }, {}, absent))).toBe(
      'recipes/r.json: it grants nope/x, and module nope is not installed: asha --install-module path=modules/nope --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)',
    );
    expectAsked(absent, { installFailure: ['nope'], installCommand: ['nope'] });
    const provider = probes();
    expect(await refusal(check({ modules: ['fixture_provider/chat'] }, {}, provider))).toBe(
      'recipes/r.json: it grants fixture_provider/chat, and fixture_provider is a ModelProvider: a recipe uses one by naming its model (R29)',
    );
    expectAsked(provider);
  });
});

describe('the message bound (R34, A32)', () => {
  it('refuses timeoutMs + 4,444,999 ms over messageTimeoutMs, naming both values and the rule; launches at + 4,445,000 ms', async () => {
    // Two model calls at their bound, 2,220,000 ms each (film-crew decision 86), and the SDK's 5,000 ms margin.
    expect(TURN_OVERHEAD_MS).toBe(2 * AGENT_CHAT_TIMEOUT_MS + 5_000);
    expect(TURN_OVERHEAD_MS).toBe(4_445_000);
    const over = probes();
    expect(
      await refusal(check({ modules: ['fixture_tool/lookup'], messageTimeoutMs: 5_000 + 4_444_999 }, {}, over)),
    ).toBe(
      "recipes/r.json: it grants fixture_tool/lookup, whose timeoutMs 5000 + 4445000 ms (two model calls and the SDK's margin) is over its messageTimeoutMs 4449999: a turn using it would be stopped (R34)",
    );
    expectAsked(over);
    const at = probes();
    const out = await check({ modules: ['fixture_tool/lookup'], messageTimeoutMs: 5_000 + 4_445_000 }, {}, at);
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({ grants: [{ module: 'fixture_tool', command: 'lookup' }], acquire: ['fixture_tool'] }),
      tools: [['fixture_tool__lookup', lookupTool(mod('fixture_tool'))]],
    });
    expectAsked(at);
  });

  it('launches a tool of timeoutMs 1 with messageTimeoutMs 4,445,001', async () => {
    const tiny = new Map(MODULES);
    const t = installed(
      toolModuleManifest({
        id: 'tiny',
        tools: [{ ...(toolModuleManifest()['tools'] as Record<string, unknown>[])[0], timeoutMs: 1 }],
      }),
    );
    tiny.set('tiny', t);
    const p = probes();
    const out = await check({ modules: ['tiny/lookup'], messageTimeoutMs: 4_445_001 }, { installed: tiny }, p);
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({ grants: [{ module: 'tiny', command: 'lookup' }], acquire: ['tiny'] }),
      tools: [['tiny__lookup', lookupTool(t)]],
    });
    expect(present(out.tools.get('tiny__lookup'), 'tiny__lookup tool').timeoutMs).toBe(1);
    expectAsked(p);
  });
});

describe('cost (R18b, R18c, A18)', () => {
  it("refuses a command plugin whose manifest lacks the owner's approval, and a metered module not enabled", async () => {
    const unapproved = probes();
    expect(await refusal(check({ modules: ['unapproved_cli/get_state'] }, {}, unapproved))).toBe(
      "recipes/r.json: it grants unapproved_cli/get_state, and command plugin unapproved_cli has no owner's approval of its cost (cost.approved) in its manifest (R18c)",
    );
    expectAsked(unapproved);
    const disabled = probes();
    expect(await refusal(check({ modules: ['metered_search/search'] }, {}, disabled))).toBe(
      'recipes/r.json: it grants metered_search/search, and module metered_search is metered and not enabled: asha --enable-module id=metered_search conversation=<usd> day=<usd> month=<usd>',
    );
    expectAsked(disabled, { meter: ['metered_search'] });
    const options = { enabled: ['metered_search'] };
    const enabled = probes(options);
    const out = await check({ modules: ['metered_search/search'] }, options, enabled);
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({
        grants: [{ module: 'metered_search', command: 'search' }],
        acquire: ['metered_search'],
        cloudGranted: true,
        cloud: ['metered_search'],
        untrustedInput: true,
        off: [],
      }),
      tools: [['metered_search__search', lookupTool(mod('metered_search'), 'search', ['untrusted-input', 'egress'])]],
    });
    expectAsked(enabled, { meter: ['metered_search'] });
    const corruptOptions = { enabled: ['metered_search'], corruptMeter: true };
    const corrupt = probes(corruptOptions);
    expect(await refusal(check({ modules: ['metered_search/search'] }, corruptOptions, corrupt))).toBe(
      'recipes/r.json: it grants metered_search/search, and module metered_search is metered, and metering.json does not parse: every metered call is refused until it is repaired or removed (budget_meter_unavailable)',
    );
    expectAsked(corrupt, { meter: ['metered_search'] });
  });
});

describe('provider models (R19, R20, A19)', () => {
  /** A provider's model as its module declares it. */
  const declaredModel = (id: string, name: string) => {
    const m = mod(id);
    return present(
      m.manifest.kind === 'ModelProvider' ? m.manifest.models.find((x) => x.name === name) : undefined,
      `${id}/${name}`,
    );
  };

  it("resolves a provider model with the recipe's chat over the model's, and marks it cloud", async () => {
    const options = { enabled: ['fixture_provider'] };
    const p = probes(options);
    const out = await check({ model: 'fixture_provider/small', chat: { top_p: 0.9 } }, options, p);
    expect(out).toEqual(
      launched({
        acquire: ['fixture_provider'],
        cloudGranted: true,
        cloud: ['fixture_provider/small'],
        chat: {
          module: 'fixture_provider',
          installed: mod('fixture_provider'),
          model: declaredModel('fixture_provider', 'small'),
          settings: { temperature: 0, top_p: 0.9 },
        },
      }),
    );
    expect(present(out.chat, 'out.chat').model.id).toBe('vendor.small-model-v1');
    expectAsked(p, { meter: ['fixture_provider'] });
  });

  it("resolves a provider embedding model without the recipe's chat, acquired and cloud beside the chat model", async () => {
    const p = probes();
    const out = await check(
      { model: 'vec_provider/small', embeddingModel: 'vec_provider/vec', chat: { top_p: 0.5 } },
      {},
      p,
    );
    expect(out).toEqual(
      launched({
        acquire: ['vec_provider'],
        cloudGranted: true,
        cloud: ['vec_provider/small', 'vec_provider/vec'],
        chat: {
          module: 'vec_provider',
          installed: mod('vec_provider'),
          model: declaredModel('vec_provider', 'small'),
          settings: { temperature: 0, top_p: 0.5 },
        },
        embedding: {
          module: 'vec_provider',
          installed: mod('vec_provider'),
          model: declaredModel('vec_provider', 'vec'),
          settings: {},
        },
      }),
    );
    expectAsked(p);
  });

  it('refuses a chat key the provider does not translate (top_k), a value not a number, a model not declared, a module not installed, and a metered provider not enabled', async () => {
    const options = { enabled: ['fixture_provider'] };
    const topK = probes(options);
    expect(await refusal(check({ model: 'fixture_provider/small', chat: { top_k: 40 } }, options, topK))).toBe(
      'recipes/r.json: chat.top_k is not one of temperature, top_p, the settings provider fixture_provider translates (R19)',
    );
    expectAsked(topK);
    const text = probes(options);
    expect(await refusal(check({ model: 'fixture_provider/small', chat: { temperature: '0' } }, options, text))).toBe(
      'recipes/r.json: chat.temperature must be a number',
    );
    expectAsked(text);
    const large = probes(options);
    expect(await refusal(check({ model: 'fixture_provider/large' }, options, large))).toBe(
      'recipes/r.json: module fixture_provider declares no model large',
    );
    expectAsked(large);
    const gone = probes();
    expect(await refusal(check({ model: 'gone/small' }, {}, gone))).toBe(
      'recipes/r.json: its model gone/small names module gone, which is not installed',
    );
    expect(await refusal(check({ embeddingModel: 'gone/vec' }, {}, gone))).toBe(
      'recipes/r.json: its embeddingModel gone/vec names module gone, which is not installed',
    );
    expectAsked(gone);
    const disabled = probes();
    expect(await refusal(check({ model: 'fixture_provider/small' }, {}, disabled))).toBe(
      'recipes/r.json: module fixture_provider is metered and not enabled: asha --enable-module id=fixture_provider conversation=<usd> day=<usd> month=<usd>',
    );
    expectAsked(disabled, { meter: ['fixture_provider'] });
    const tool = probes();
    expect(await refusal(check({ model: 'fixture_tool/small' }, {}, tool))).toBe(
      'recipes/r.json: fixture_tool/small names module fixture_tool, which is a ToolModule, not a ModelProvider',
    );
    expectAsked(tool);
  });
});

describe('memory never leaves the machine (R25, A22)', () => {
  it('refuses an image that keeps memory when cloud-granted, by a module or by a hosted model, naming the image and what', async () => {
    const p = probes();
    expect(await refusal(check({ modules: ['fixture_search/search'] }, { keepsMemory: true }, p))).toBe(
      'recipes/r.json: its image default-image keeps memory, and it is cloud-granted (fixture_search): memory never leaves the machine (R25)',
    );
    expect(await refusal(check({ model: 'free_provider/small' }, { keepsMemory: true }, p))).toBe(
      'recipes/r.json: its image default-image keeps memory, and it is cloud-granted (free_provider/small): memory never leaves the machine (R25)',
    );
    expect(await refusal(check({ embeddingModel: 'free_provider/small' }, { keepsMemory: true }, p))).toBe(
      'recipes/r.json: free_provider/small is a chat model, not an embedding model',
    );
    expectAsked(p);
  });

  it('a module with no host is not cloud: an image that keeps memory may be granted it', async () => {
    const p = probes();
    const out = await check({ modules: ['fixture_tool/lookup'] }, { keepsMemory: true }, p);
    expect({ ...out, tools: [...out.tools] }).toEqual({
      ...launched({ grants: [{ module: 'fixture_tool', command: 'lookup' }], acquire: ['fixture_tool'] }),
      tools: [['fixture_tool__lookup', lookupTool(mod('fixture_tool'))]],
    });
    expectAsked(p);
    expect(isCloudGrantedRecipe({ ...RECIPE, modules: ['fixture_tool/lookup'] }, MODULES)).toBe(false);
    expect(isCloudGrantedRecipe({ ...RECIPE, modules: ['fixture_search/search'] }, MODULES)).toBe(true);
    expect(isCloudGrantedRecipe({ ...RECIPE, model: 'fixture_provider/small' }, MODULES)).toBe(true);
    expect(isCloudGrantedRecipe({ ...RECIPE, embeddingModel: 'fixture_provider/small' }, MODULES)).toBe(true);
    // A catalogue model's id never has a slash; a recipe naming a module not installed is not cloud (its launch fails).
    expect(isCloudGrantedRecipe({ ...RECIPE, modules: ['gone/x'] }, MODULES)).toBe(false);
  });

  /** R25's refusal of `launched`'s root `a` against `other`'s root `b`, as sharedRootRefusal words it. */
  const sharedRoot = (a: { name: string; host: string }, other: string, b: { name: string; host: string }): string =>
    `root ${a.name} (${a.host}) is also reached by ${other} (root ${b.name}, ${b.host}), and one of the two keeps memory while the other is cloud-granted: memory never leaves the machine (R25)`;

  it('the R25 refusal covers a memory-keeper against a cloud member and lets the same kind share; a recipe of neither kind is never refused (the s2 review R1-COVERAGE-011)', () => {
    const memory = {
      file: 'recipes/memory.json',
      keepsMemory: true,
      cloudGranted: false,
      roots: [{ name: 'a', host: '/Users/u/a' }],
    };
    // A memory keeper itself: its own kind checks the other's cloud side.
    const memory2 = {
      file: 'recipes/memory2.json',
      keepsMemory: true,
      cloudGranted: false,
      roots: [{ name: 'b', host: '/Users/u/a/nested' }],
    };
    expect(sharedRootRefusal(memory, [memory2])).toBeUndefined();
    expect(sharedRootRefusal(memory, [{ ...memory2, cloudGranted: true }])).toBe(
      sharedRoot({ name: 'a', host: '/Users/u/a' }, 'recipes/memory2.json', { name: 'b', host: '/Users/u/a/nested' }),
    );
    // The same file is skipped (a team member's own root list against itself).
    expect(sharedRootRefusal(memory, [{ ...memory, cloudGranted: true }])).toBeUndefined();
    // The launched side's kind selects what the other must be: from a keeper, the other's cloud side; from a
    // cloud one, the other's memory side. A cloud-granted keeper (its own launch would refuse elsewhere) still
    // refuses an overlapping cloud member.
    const cloudKeeper = { ...memory, cloudGranted: true, roots: [{ name: 'c', host: '/Users/u/a/nested' }] };
    expect(sharedRootRefusal(cloudKeeper, [{ ...memory2, cloudGranted: true }])).toBe(
      sharedRoot({ name: 'c', host: '/Users/u/a/nested' }, 'recipes/memory2.json', {
        name: 'b',
        host: '/Users/u/a/nested',
      }),
    );
    // A recipe of neither kind, on the same overlapping root, against either kind: never refused.
    const neither = { ...memory, file: 'recipes/neither.json', keepsMemory: false, cloudGranted: false };
    expect(sharedRootRefusal(neither, [{ ...memory2, cloudGranted: true }, memory2])).toBeUndefined();
  });

  it('comparableRoot resolves an existing root, keeps a missing one as written, and refuses an unreadable one (the s2 review R1-COVERAGE-011)', async () => {
    const h = await homes();
    await mkdir(join(h.base, 'real'), { recursive: true });
    await symlink(join(h.base, 'real'), join(h.base, 'link'));
    expect(await comparableRoot(join(h.base, 'link'), h.home)).toBe(await realpath(join(h.base, 'real')));
    expect(await comparableRoot(join(h.base, 'gone'), h.home)).toBe(resolve(join(h.base, 'gone')));
    expect(await comparableRoot('~/notes', h.home)).toBe(resolve(join(h.home, 'notes')));
    // Not a directory: the comparison keeps the path as written, the launch will fail on it.
    await writeFile(join(h.base, 'plain'), 'x');
    expect(await comparableRoot(join(h.base, 'plain/sub'), h.home)).toBe(resolve(join(h.base, 'plain/sub')));
    // Unreadable for any other reason — two links naming each other, which realpath cannot resolve — is refused: the
    // host's own error, code and path, not a path kept as written.
    await symlink(join(h.base, 'loop-b'), join(h.base, 'loop-a'));
    await symlink(join(h.base, 'loop-a'), join(h.base, 'loop-b'));
    await expect(comparableRoot(join(h.base, 'loop-a'), h.home)).rejects.toMatchObject({
      code: 'ELOOP',
      syscall: 'realpath',
      path: join(h.base, 'loop-a'),
    });
  });

  it('refuses a memory recipe and a cloud-granted recipe that reach one root, naming both; allows two of one kind', () => {
    const memory = {
      file: 'recipes/memory.json',
      keepsMemory: true,
      cloudGranted: false,
      roots: [{ name: 'notes', host: '/Users/u/notes' }],
    };
    const cloudRecipe = {
      file: 'teams/t/team.json#searcher',
      keepsMemory: false,
      cloudGranted: true,
      roots: [{ name: 'n', host: '/Users/u/notes/sub' }],
    };
    const other = {
      file: 'recipes/plain.json',
      keepsMemory: false,
      cloudGranted: false,
      roots: [{ name: 'notes', host: '/Users/u/notes' }],
    };
    expect(sharedRootRefusal(cloudRecipe, [memory, other])).toBe(
      'root n (/Users/u/notes/sub) is also reached by recipes/memory.json (root notes, /Users/u/notes), and one of the two keeps memory while the other is cloud-granted: memory never leaves the machine (R25)',
    );
    expect(sharedRootRefusal(memory, [cloudRecipe])).toBe(
      sharedRoot({ name: 'notes', host: '/Users/u/notes' }, 'teams/t/team.json#searcher', {
        name: 'n',
        host: '/Users/u/notes/sub',
      }),
    );
    expect(sharedRootRefusal(other, [memory, cloudRecipe])).toBeUndefined();
    expect(sharedRootRefusal(cloudRecipe, [other])).toBeUndefined();
    // Case-folded, as APFS compares.
    expect(sharedRootRefusal({ ...cloudRecipe, roots: [{ name: 'n', host: '/USERS/U/NOTES' }] }, [memory])).toBe(
      sharedRoot({ name: 'n', host: '/USERS/U/NOTES' }, 'recipes/memory.json', {
        name: 'notes',
        host: '/Users/u/notes',
      }),
    );
  });
});

describe('roots (R30, A28)', () => {
  it('refuses the home folder, ASHA_HOME, a folder inside it, ~/Library/x and a folder named .ssh, naming the root and the rule', async () => {
    const h = await homes();
    await mkdir(join(h.home, 'Library', 'x'), { recursive: true });
    await mkdir(join(h.home, 'work', '.ssh'), { recursive: true });
    await mkdir(join(h.ashaHome, 'inside'), { recursive: true });
    const root = (path: string): RootSpec => ({ name: 'r', path, mode: 'read' });
    const cases: [string, string][] = [
      [h.home, `it is or contains the home folder ${h.home}`],
      [h.ashaHome, `it is, contains or lies inside ASHA_HOME (${h.ashaHome})`],
      [join(h.ashaHome, 'inside'), `it is, contains or lies inside ASHA_HOME (${h.ashaHome})`],
      ['~/Library/x', 'it is or lies under ~/Library'],
      ['~/work/.ssh', 'it matches the credential deny list (a path component .ssh)'],
      ['/', 'it is /'],
    ];
    for (const [path, rule] of cases) {
      const p = probes();
      expect(await refusal(check({ roots: [root(path)] }, { home: h.home, ashaHome: h.ashaHome }, p))).toBe(
        `recipes/r.json: root r (${path}) is refused: ${rule}`,
      );
      expectAsked(p);
    }
    // A path neither absolute nor under ~/ is refused before it is resolved.
    const relative = probes();
    expect(
      await refusal(check({ roots: [root('relative/x')] }, { home: h.home, ashaHome: h.ashaHome }, relative)),
    ).toBe('root path relative/x is not absolute');
    expectAsked(relative);
  });

  it('resolves a root through a symbolic link before checking it: a link to the home folder is refused', async () => {
    const h = await homes();
    await symlink(h.home, join(h.base, 'innocent'));
    const p = probes();
    expect(
      await refusal(
        check(
          { roots: [{ name: 'r', path: join(h.base, 'innocent'), mode: 'read' }] },
          { home: h.home, ashaHome: h.ashaHome },
          p,
        ),
      ),
    ).toBe(
      `recipes/r.json: root r (${join(h.base, 'innocent')}) is refused: it is or contains the home folder ${h.home}`,
    );
    expectAsked(p);
  });

  it('allows a project folder, read or read-write, from the recipe and its team file; refuses one name used by both', async () => {
    const h = await homes();
    await mkdir(join(h.home, 'project'));
    await mkdir(join(h.home, 'shared'));
    const p = probes();
    const out = await check(
      { roots: [{ name: 'project', path: '~/project', mode: 'read' }] },
      {
        home: h.home,
        ashaHome: h.ashaHome,
        teamRoots: [{ name: 'shared', path: join(h.home, 'shared'), mode: 'read-write' }],
      },
      p,
    );
    expect(out).toEqual(
      launched({
        roots: [
          { name: 'project', host: join(h.home, 'project'), mode: 'read' },
          { name: 'shared', host: join(h.home, 'shared'), mode: 'read-write' },
        ],
      }),
    );
    expectAsked(p);
    const twice = probes();
    expect(
      await refusal(
        check(
          { roots: [{ name: 'p', path: '~/project', mode: 'read' }] },
          { home: h.home, ashaHome: h.ashaHome, teamRoots: [{ name: 'p', path: '~/shared', mode: 'read' }] },
          twice,
        ),
      ),
    ).toBe('recipes/r.json: root p is named by both the recipe and its team file');
    expectAsked(twice);
    const missing = probes();
    expect(
      await refusal(
        check(
          { roots: [{ name: 'p', path: '~/missing', mode: 'read' }] },
          { home: h.home, ashaHome: h.ashaHome },
          missing,
        ),
      ),
    ).toBe('root path ~/missing does not resolve: ENOENT');
    expectAsked(missing);
  });
});

describe('the grants come from the recipe alone (R9, M15; A9)', () => {
  it('AgentSupervisorProps has no moduleGrants', async () => {
    const { expectTypeOf } = await import('vitest');
    type Props = import('../../src/daemon/agents/index.js').AgentSupervisorProps;
    expectTypeOf<Props>().not.toHaveProperty('moduleGrants');
    expectTypeOf<Props>().toHaveProperty('modules');
  });
});

describe('optional modules (docs/plans/chat.md, "Capabilities")', () => {
  const searchGranted = (p: ReturnType<typeof probes>, options: CheckOptions) =>
    check({ modules: ['metered_search/search'], optionalModules: ['metered_search'] }, options, p);

  /** What an off tool is: offered with the words that it is off, answered by the daemon, nothing of it acquired. */
  const OFF_WORDS =
    "This tool is disabled on this server: its provider is not set up. Tell the person it is disabled, and that the server's owner can turn it on from the application's page.";
  const offLaunch = (out: Awaited<ReturnType<typeof check>>) => ({
    acquire: out.acquire,
    cloud: out.cloud,
    off: out.off,
    tools: [...out.tools.values()].map((t) => ({ wire: t.wire, off: t.off, description: t.description.slice(0, 19) })),
  });

  it('offers a metered optional module that is not enabled as off: its tools offered with the words, nothing acquired or metered', async () => {
    const p = probes();
    const out = await searchGranted(p, {});
    expect(offLaunch(out)).toEqual({
      acquire: [],
      cloud: [],
      off: ['metered_search'],
      tools: [{ wire: 'metered_search__search', off: OFF_WORDS, description: 'OFF ON THIS SERVER:' }],
    });
    // The secret is not asked: the meter already said it is not set up.
    expect(p.missingSecrets.mock.calls).toEqual([]);
  });

  it('offers an enabled optional module whose declared secret is not stored as off too', async () => {
    const options = { enabled: ['metered_search'] };
    const p = probes(options);
    p.missingSecrets.mockImplementation(() => Promise.resolve(['SEARCH_KEY']));
    const out = await searchGranted(p, options);
    expect(offLaunch(out)).toMatchObject({ acquire: [], off: ['metered_search'] });
    expect(p.missingSecrets.mock.calls).toEqual([['metered_search']]);
  });

  it('grants an optional module that is set up, as any grant', async () => {
    const options = { enabled: ['metered_search'] };
    const p = probes(options);
    const out = await searchGranted(p, options);
    expect(out.off).toEqual([]);
    expect(offLaunch(out)).toEqual({
      acquire: ['metered_search'],
      cloud: ['metered_search'],
      off: [],
      tools: [
        {
          wire: 'metered_search__search',
          off: undefined,
          description: present(out.tools.get('metered_search__search'), 'the tool').description.slice(0, 19),
        },
      ],
    });
  });

  it('still refuses an optional module while the meter file does not parse: that is a fault to repair, not a setting', async () => {
    const options = { corruptMeter: true };
    expect(await refusal(searchGranted(probes(options), options))).toBe(
      'recipes/r.json: it grants metered_search/search, and module metered_search is metered, and metering.json does not parse: every metered call is refused until it is repaired or removed (budget_meter_unavailable)',
    );
  });

  it('refuses a module that is not optional and not enabled, as before', async () => {
    expect(await refusal(check({ modules: ['metered_search/search'] }))).toContain('is metered and not enabled');
  });
});

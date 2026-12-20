// The module manifest's closed schema (docs/plans/archive/extension-modules.md R2, R10 (b), R11, R20, R28, R31; A2, A6, A10,
// A11, A20, A26), RFC 8785 (R12), and the visible escapes (R12 (b)).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { canonicalJson, NotCanonicalizable } from '../../src/shared/jcs.js';
import {
  type CommandToolManifest,
  hostAllowed,
  hostProblem,
  licencesOffAllowlist,
  ManifestInvalid,
  offeredTools,
  parseModuleManifest,
  providerModelIdProblem,
} from '../../src/shared/modules.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ModuleToolNameInvalid, moduleToolWireName, parseToolParameters } from '../../src/shared/tools.js';
import { hasInvisible, invisibleIn, visible } from '../../src/shared/visible.js';
import {
  cloudToolManifest,
  PLUGIN_DOCKERFILE,
  pluginManifest,
  PROVIDER_MODEL,
  providerManifest,
  sha256,
  toolModuleManifest,
} from '../helpers/modules.js';
import {
  CHECKER_ONLY_ENTRIES,
  PACK_IN_PROGRESS_FILES,
  checkerOnlyEntries,
  packInProgressFiles,
} from '../helpers/module-folders.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { moduleWireNames, referenceModuleIds } from '../helpers/tree-tables.js';

function refused(raw: unknown, expectedId?: string): ManifestInvalid {
  try {
    parseModuleManifest(raw, 'module.json', expectedId);
  } catch (error) {
    if (error instanceof ManifestInvalid) return error;
    throw error;
  }
  throw new Error('the manifest was accepted');
}

/** A refusal whole: the module and the field it names (R2), and its message, which the CLI prints and the daemon logs. */
function refusal(raw: unknown, expectedId?: string): { module: string; field: string; message: string } {
  const error = refused(raw, expectedId);
  return { module: error.module, field: error.field, message: error.message };
}

/** The refusal expected of a fixture module: the field it names and its whole message, written out. */
const expected = (module: string) => (field: string, message: string) => ({ module, field, message });
const TOOL = expected('fixture_tool');
const CLOUD = expected('fixture_search');
const PROVIDER = expected('fixture_provider');
const CLI = expected('fixture_cli');

/** What R2 says of a name the host process or the harness sets (review of 2026-10-02, H1). */
const RESERVED =
  "is a name the host process or the harness sets (PATH, HOME, DOCKER_*, DYLD_*, LD_*, NODE_*, *_PROXY and the like): it may not be a module's variable";
const NOT_A_DATE = 'does not match /^\\d{4}-\\d{2}-\\d{2}$/';

// What the parse of each fixture gives, written out: every field the installer, the loader, the plugin runner and the
// provider read (arguments.ts the prefix and fixed, plugins.ts executable.env, install.ts and images.ts the archives,
// paths.ts a path's recursive, provider.ts a model's chat and dimensions), with every default filled in.
const LOOKUP = {
  name: 'lookup',
  description: 'Look a word up.',
  classes: [],
  timeoutMs: 5_000,
  parameters: { type: 'object', properties: { word: { type: 'string', description: 'The word' } }, required: ['word'] },
};
const TOOL_MODULE = {
  id: 'fixture_tool',
  kind: 'ToolModule',
  version: '1.0.0',
  entry: 'index.mjs',
  files: {
    'index.mjs': sha256('export async function call() {}\n'),
    'package-lock.json': sha256('{"lockfileVersion":3,"packages":{"":{}}}\n'),
  },
  licence: { id: 'MIT', url: 'https://example.test/LICENSE', read: '2026-10-01' },
  dependencies: {},
  hosts: [],
  secrets: [],
  cost: { model: 'free' },
  tools: [LOOKUP],
};
const CLOUD_MODULE = {
  ...TOOL_MODULE,
  id: 'fixture_search',
  hosts: ['api.search.example'],
  secrets: ['SEARCH_KEY'],
  tools: [{ ...LOOKUP, name: 'search', classes: ['untrusted-input', 'egress'] }],
};
const SMALL_MODEL = {
  name: 'small',
  kind: 'chat',
  id: 'vendor.small-model-v1',
  card: { url: 'https://vendor.example/cards/small', read: '2026-10-01' },
  launched: '2025-12-02',
  prices: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.15, url: 'https://vendor.example/pricing', read: '2026-10-01' },
  terms: { url: 'https://vendor.example/terms', read: '2026-10-01' },
  retention: { url: 'https://vendor.example/retention', read: '2026-10-01' },
  chat: { temperature: 0 },
};
const PROVIDER_MODULE = {
  id: 'fixture_provider',
  kind: 'ModelProvider',
  version: '1.0.0',
  entry: 'index.mjs',
  files: {
    'index.mjs': sha256('export async function chat() {}\n'),
    'package-lock.json': sha256('{"lockfileVersion":3,"packages":{"":{}}}\n'),
  },
  licence: { id: 'MIT', url: 'https://example.test/LICENSE', read: '2026-10-01' },
  dependencies: {},
  hosts: ['api.vendor.example'],
  secrets: ['VENDOR_KEY'],
  cost: { model: 'metered', approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 } },
  models: [SMALL_MODEL],
};
const PIPELINE_NAME = {
  type: 'string',
  pattern: '^[a-z][a-z0-9-]{0,63}$',
  option: '--name',
  description: 'The pipeline',
};
const GET_STATE = {
  name: 'get_state',
  description: "Read a pipeline's state.",
  classes: ['egress'],
  timeoutMs: 30_000,
  prefix: ['pipeline', 'get-state'],
  fixed: ['--region', 'us-east-1'],
  arguments: { name: PIPELINE_NAME },
  required: ['name'],
};
const RETRY_STAGE = {
  name: 'retry_stage',
  description: 'Retry a pipeline stage.',
  classes: ['egress', 'consequential'],
  timeoutMs: 30_000,
  prefix: ['pipeline', 'retry-stage'],
  fixed: [],
  arguments: {
    name: PIPELINE_NAME,
    stage: { type: 'enum', values: ['build', 'deploy'], option: '--stage', description: 'The stage' },
  },
  required: ['name', 'stage'],
};
const PLUGIN = {
  id: 'fixture_cli',
  kind: 'CommandTool',
  version: '1.0.0',
  entry: 'Dockerfile',
  files: { Dockerfile: sha256(PLUGIN_DOCKERFILE) },
  licence: { id: 'Apache-2.0', url: 'https://example.test/LICENSE', read: '2026-10-01' },
  dependencies: {},
  hosts: ['api.pipeline.example'],
  secrets: ['PIPELINE_KEY'],
  cost: { model: 'external-unmetered', approved: { by: 'the owner', date: '2026-10-01', capUsd: 5 } },
  executable: {
    name: 'fixture-cli',
    version: '1.0.0',
    licence: { id: 'Apache-2.0', url: 'https://example.test/cli/LICENSE', read: '2026-10-01' },
    signature: { method: 'sha256 only (fixture)', fingerprint: 'none', verifiedBy: 'the test', date: '2026-10-01' },
    archives: {
      aarch64: { url: 'https://example.test/cli-aarch64.tar', sha256: 'a'.repeat(64), file: 'cli-aarch64.tar' },
      x86_64: { url: 'https://example.test/cli-x86_64.tar', sha256: 'b'.repeat(64), file: 'cli-x86_64.tar' },
    },
    env: { CLI_CONFIG_FILE: '/dev/null' },
  },
  commands: [GET_STATE, RETRY_STAGE],
};

describe('module manifest (R2)', () => {
  it('accepts a valid manifest of each kind, giving every field back with its defaults', () => {
    expect(parseModuleManifest(toolModuleManifest(), 'm')).toStrictEqual(TOOL_MODULE);
    expect(parseModuleManifest(cloudToolManifest(), 'm')).toStrictEqual(CLOUD_MODULE);
    expect(parseModuleManifest(providerManifest(), 'm')).toStrictEqual(PROVIDER_MODULE);
    expect(parseModuleManifest(pluginManifest(), 'm')).toStrictEqual(PLUGIN);
  });

  // Before the id is read the file names the module; after, the id does.
  for (const [field, refusedAs] of Object.entries({
    id: {
      module: 'module.json',
      field: 'id',
      message: 'module module.json: id: undefined does not match /^[a-z][a-z0-9_]{0,31}$/',
    },
    kind: {
      module: 'module.json',
      field: 'kind',
      message:
        'module module.json: kind: must be "ToolModule", "ModelProvider", "CommandTool", "TeamPack" or "Application"',
    },
    version: TOOL('version', 'module fixture_tool: version: missing'),
    entry: TOOL('entry', 'module fixture_tool: entry: missing'),
    files: TOOL('files', 'module fixture_tool: files: missing'),
    licence: TOOL('licence', 'module fixture_tool: licence: missing'),
    hosts: TOOL('hosts', 'module fixture_tool: hosts: missing'),
    secrets: TOOL('secrets', 'module fixture_tool: secrets: missing'),
    cost: TOOL('cost', 'module fixture_tool: cost: missing'),
    tools: TOOL('tools', 'module fixture_tool: tools: missing'),
  })) {
    it(`refuses a manifest missing ${field}, naming the module and the field`, () => {
      const raw = toolModuleManifest();
      Reflect.deleteProperty(raw, field);
      expect(refusal(raw)).toEqual(refusedAs);
    });
  }

  it('refuses an unknown field, naming it', () => {
    expect(refusal(toolModuleManifest({ services: [] }))).toEqual(
      TOOL('services', 'module fixture_tool: services: unknown field'),
    );
    expect(refusal(toolModuleManifest({ cost: { model: 'free', capUsd: 1 } }))).toEqual(
      TOOL('cost.capUsd', 'module fixture_tool: cost.capUsd: unknown field'),
    );
  });

  // .asha-install.json, the installer's own record (R28), is refused by its leading "." as every such name is: the
  // refusal that named it was never reached, and is gone (the modules-install fix's leftovers).
  it('refuses a per-file list that names module.json, or .asha-install.json or any path beginning with "." by that "."', () => {
    const named = (path: string) =>
      refused({
        ...toolModuleManifest(),
        files: { ...(toolModuleManifest()['files'] as object), [path]: 'c'.repeat(64) },
      }).message;
    const notPlain = (path: string, part: string) =>
      `module fixture_tool: files["${path}"]: component "${part}" is not a plain name (/^[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$/; never beginning with ".")`;
    expect({
      'module.json': named('module.json'),
      '.asha-install.json': named('.asha-install.json'),
      'node_modules/.package-lock.json': named('node_modules/.package-lock.json'),
      '../x': named('../x'),
    }).toEqual({
      'module.json': 'module fixture_tool: files["module.json"]: names module.json, which the list never holds',
      '.asha-install.json': notPlain('.asha-install.json', '.asha-install.json'),
      'node_modules/.package-lock.json': notPlain('node_modules/.package-lock.json', '.package-lock.json'),
      '../x': notPlain('../x', '..'),
    });
  });

  it("names the module and the field with a manifest's escapes shown, never raw: an unknown key", () => {
    const error = refused(toolModuleManifest({ 'x\u001b[2J\u009b1m\u202e': 1 }));
    expect({ message: error.message, module: error.module, field: error.field }).toEqual({
      message: 'module fixture_tool: x\\u001b[2J\\u009b1m\\u202e: unknown field',
      module: 'fixture_tool',
      field: 'x\\u001b[2J\\u009b1m\\u202e',
    });
  });

  it('refuses a URL holding an invisible or control character, naming each escaped', () => {
    const licence = { id: 'MIT', url: 'https://example.test/LI\u001b[2JCENSE\u202e', read: '2026-10-01' };
    expect(refused(toolModuleManifest({ licence })).message).toBe(
      'module fixture_tool: licence.url: holds an invisible or direction-changing character (\\u001b, \\u202e)',
    );
  });

  it("refuses an id holding '-' (tavily-search), naming the field, and an id whose directory differs", () => {
    expect(refusal(toolModuleManifest({ id: 'tavily-search' }))).toEqual({
      module: 'module.json',
      field: 'id',
      message: 'module module.json: id: "tavily-search" does not match /^[a-z][a-z0-9_]{0,31}$/',
    });
    expect(refusal(toolModuleManifest(), 'other')).toEqual({
      module: 'other',
      field: 'id',
      message: 'module other: id: "fixture_tool" does not match its directory\'s name "other"',
    });
  });

  it('refuses a module id Docker refuses in an image name: a trailing "_", or "___" (R5-DESIGN-008)', () => {
    for (const id of ['tavily_', 'a___b'])
      expect(refusal(toolModuleManifest({ id }))).toEqual({
        module: 'module.json',
        field: 'id',
        message: `module module.json: id: ${JSON.stringify(id)} cannot be part of the Docker image name asha-module-${id}: it must end in a letter or digit and hold no "___"`,
      });
    // What Docker admits passes: one "_" or "__" between alphanumerics.
    for (const id of ['a_b', 'a__b', 'fixture_tool9'])
      expect(parseModuleManifest(toolModuleManifest({ id }), id).id).toBe(id);
  });

  it('refuses the id cloud, reserved for Cloud Connect’s binding, at install and at load (cloud-connect-binding)', () => {
    const message =
      'id: "cloud" is reserved for the harness\'s own use (Cloud Connect\'s binding): no module may use it';
    expect(refusal(toolModuleManifest({ id: 'cloud' }))).toEqual({
      module: 'module.json',
      field: 'id',
      message: `module module.json: ${message}`,
    });
    expect(refusal(toolModuleManifest({ id: 'cloud' }), 'cloud')).toEqual({
      module: 'cloud',
      field: 'id',
      message: `module cloud: ${message}`,
    });
    expect(parseModuleManifest(toolModuleManifest({ id: 'cloudy' }), 'cloudy').id).toBe('cloudy');
  });

  it("gives every reference module's tool and plugin command the public export ships its wire name, <id>__<name>, and refuses a module name holding '-' (R24, R27; finding 1)", () => {
    const MODULES = join(import.meta.dirname, '../../modules');
    // Every directory is a module, and one without a module.json fails here, but NOT_MODULES: the retired
    // Non-neural 3D Modeler's checker (docs/plans/archive/nonneural-3d-modeler-removal.md R4) and each pack in progress
    // (tests/helpers/module-folders.ts), no modules, each asserted below to hold its exact contents. Those the public
    // export ships, image_generation among them from 0.2.11; the ones it leaves out, video_generation and its suite variant, are
    // tests/unit/modules-manifest-tree.test.ts's (docs/plans/archive/oss-release.md R12; the owner's answer to oss-0-2-8-film-crew).
    const wire = moduleWireNames(
      MODULES,
      referenceModuleIds(MODULES).filter((id) => shipsPublicly(`modules/${id}/`)),
    );
    expect(wire).toEqual([
      'aws_cli__codepipeline_get_state',
      'aws_cli__codepipeline_retry_stage',
      'aws_cli__s3_upload',
      'image_generation__generate',
      'image_generation__edit',
      'image_generation__crops',
      'suite_app_stage__ok',
      'suite_app_stage__fail',
      'suite_app_stage__edit',
      'suite_image_generation__generate',
      'suite_image_generation__edit',
      'suite_image_generation__crops',
      'suite_jobs__count',
      'suite_jobs__checkpointed',
      'suite_jobs__gpu',
      'suite_jobs__where',
      'suite_jobs__inside',
      'suite_jobs__intrude',
      'suite_jobs__rung',
      'suite_model_training__inspect',
      'suite_model_training__import_rows',
      'suite_model_training__export_rows',
      'suite_model_training__review_data',
      'suite_model_training__leak',
      'suite_model_training__screen',
      'suite_model_training__adapt_dataset',
      'suite_model_training__export_evals',
      'suite_model_training__validate_evals',
      'suite_model_training__parity',
      'suite_model_training__train',
      'suite_model_training__fuse',
      'suite_model_training__quantise',
      'suite_model_training__measure',
      'suite_model_training__score',
      'suite_model_training__defects',
      'suite_model_training__influence',
      'suite_model_training__delta',
      'suite_model_training__card',
      'tavily__search',
      'tavily__extract',
    ]);
    expect(checkerOnlyEntries(MODULES)).toEqual(CHECKER_ONLY_ENTRIES);
    expect(packInProgressFiles(MODULES)).toEqual(PACK_IN_PROGRESS_FILES);
    let thrown: unknown;
    try {
      moduleToolWireName('tavily-search', 'search');
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof ModuleToolNameInvalid)) throw new Error('moduleToolWireName accepted "tavily-search"');
    expect({ module: thrown.module, command: thrown.command, message: thrown.message }).toEqual({
      module: 'tavily-search',
      command: 'search',
      message: 'module tool tavily-search/search: the module name must match /^[a-z][a-z0-9_]*$/',
    });
  });
});

describe('tool classes (R11, A11)', () => {
  it('refuses a cloud module whose tool lacks egress, naming the tool', () => {
    const raw = cloudToolManifest();
    present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]')['classes'] = ['untrusted-input'];
    expect(refusal(raw)).toEqual(
      CLOUD(
        'tools[0].classes',
        'module fixture_search: tools[0].classes: tool search of a module that lists hosts must carry "egress" (R11)',
      ),
    );
  });

  it('refuses a class outside the closed set, naming it', () => {
    const raw = toolModuleManifest();
    present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]')['classes'] = ['dangerous'];
    expect(refusal(raw)).toEqual(
      TOOL(
        'tools[0].classes',
        'module fixture_tool: tools[0].classes: "dangerous" is not one of untrusted-input, egress, consequential',
      ),
    );
  });

  it('refuses a consequential tool of a module that lists no host, naming the tool', () => {
    const raw = toolModuleManifest();
    present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]')['classes'] = ['consequential'];
    expect(refusal(raw)).toEqual(
      TOOL(
        'tools[0].classes',
        'module fixture_tool: tools[0].classes: tool lookup is "consequential" but the module lists no host: a consequential tool changes something outside the machine (R11)',
      ),
    );
  });
});

describe('descriptions enter the prompt (R10 (b), A10)', () => {
  const withTool = (patch: Record<string, unknown>) => {
    const raw = toolModuleManifest();
    const tool = present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]');
    (raw['tools'] as Record<string, unknown>[])[0] = { ...tool, ...patch };
    return raw;
  };
  const params = (d: string) => ({
    parameters: { type: 'object', properties: { word: { type: 'string', description: d } } },
  });

  // R10 (b) bounds them in UTF-8 bytes: 'é' (U+00E9) is two, so 257 of them are 514 bytes in 257 UTF-16 units — a
  // bound counted in units would let them through.
  it('refuses a 513-byte tool description and accepts 512, counted in UTF-8 bytes', () => {
    expect(refusal(withTool({ description: 'a'.repeat(513) }))).toEqual(
      TOOL(
        'tools[0].description',
        'module fixture_tool: tools[0].description: is 513 bytes, over the 512 a description may hold',
      ),
    );
    expect(refusal(withTool({ description: '\u00e9'.repeat(257) }))).toEqual(
      TOOL(
        'tools[0].description',
        'module fixture_tool: tools[0].description: is 514 bytes, over the 512 a description may hold',
      ),
    );
    for (const description of ['a'.repeat(512), '\u00e9'.repeat(256)])
      expect(parseModuleManifest(withTool({ description }), 'm')).toStrictEqual({
        ...TOOL_MODULE,
        tools: [{ ...LOOKUP, description }],
      });
  });

  it('refuses a 201-byte parameter description and accepts 200, counted in UTF-8 bytes', () => {
    const field = 'tools[0].parameters.properties.word.description';
    expect(refusal(withTool(params('b'.repeat(201))))).toEqual(
      TOOL(field, `module fixture_tool: ${field}: is 201 bytes, over the 200 a description may hold`),
    );
    expect(refusal(withTool(params('\u00e9'.repeat(101))))).toEqual(
      TOOL(field, `module fixture_tool: ${field}: is 202 bytes, over the 200 a description may hold`),
    );
    for (const description of ['b'.repeat(200), '\u00e9'.repeat(100)])
      expect(parseModuleManifest(withTool(params(description)), 'm')).toStrictEqual({
        ...TOOL_MODULE,
        tools: [{ ...LOOKUP, parameters: { type: 'object', properties: { word: { type: 'string', description } } } }],
      });
  });

  it('refuses a description holding U+202E or U+200B, naming the character', () => {
    expect(refusal(withTool({ description: 'Look up\u202e.' }))).toEqual(
      TOOL(
        'tools[0].description',
        'module fixture_tool: tools[0].description: holds an invisible or direction-changing character (\\u202e)',
      ),
    );
    expect(refusal(withTool({ description: 'Look\u200bup.' }))).toEqual(
      TOOL(
        'tools[0].description',
        'module fixture_tool: tools[0].description: holds an invisible or direction-changing character (\\u200b)',
      ),
    );
  });
});

describe('hosts (R6 (c), A6)', () => {
  it('refuses *.amazonaws.com and *.com and accepts *.s3.us-east-1.amazonaws.com', () => {
    expect(hostProblem('*.amazonaws.com')).toBe(
      'a wildcard needs at least three labels after "*.", and "*.amazonaws.com" has 2',
    );
    expect(hostProblem('*.com')).toBe('a wildcard needs at least three labels after "*.", and "*.com" has 1');
    expect(hostProblem('*.s3.us-east-1.amazonaws.com')).toBeUndefined();
    expect(refusal(cloudToolManifest({ hosts: ['*.amazonaws.com'] }))).toEqual(
      CLOUD(
        'hosts',
        'module fixture_search: hosts: "*.amazonaws.com" a wildcard needs at least three labels after "*.", and "*.amazonaws.com" has 2',
      ),
    );
  });

  it('matches a wildcard against exactly one more label, and a name exactly', () => {
    const entries = ['*.s3.us-east-1.amazonaws.com', 'api.tavily.com'];
    expect(hostAllowed('bucket.s3.us-east-1.amazonaws.com', entries)).toBe(true);
    expect(hostAllowed('a.b.s3.us-east-1.amazonaws.com', entries)).toBe(false);
    expect(hostAllowed('s3.us-east-1.amazonaws.com', entries)).toBe(false);
    expect(hostAllowed('API.TAVILY.COM', entries)).toBe(true);
    expect(hostAllowed('evil-api.tavily.com', entries)).toBe(false);
  });

  it('refuses an address in place of a name', () => {
    expect(hostProblem('1.1.1.1')).toBe('is an address, not a name');
  });
});

describe('provider models (R20, A20)', () => {
  const PINNED = "a provider model is pinned by the vendor's exact id (R20)";
  for (const [id, problem] of [
    ['latest', 'is an alias that moves ("latest")'],
    ['mistral.latest', 'is an alias that moves ("latest")'],
    [
      'us.mistral.ministral-3-8b-instruct',
      'is an inference-profile id (a us., eu., apac., in., au. or global. prefix)',
    ],
    ['global.x', 'is an inference-profile id (a us., eu., apac., in., au. or global. prefix)'],
    // R5-DESIGN-009: the Sydney and India geographies' profiles passed as pins.
    ['au.anthropic.claude-x', 'is an inference-profile id (a us., eu., apac., in., au. or global. prefix)'],
    ['in.anthropic.claude-x', 'is an inference-profile id (a us., eu., apac., in., au. or global. prefix)'],
    ['arn:aws:bedrock:us-east-1::foundation-model/x', 'is an ARN'],
  ] as const) {
    it(`refuses the id ${id}, naming the field and why it is no pin`, () => {
      expect(refusal(providerManifest({ models: [{ ...PROVIDER_MODEL, id }] }))).toEqual(
        PROVIDER('models[0].id', `module fixture_provider: models[0].id: "${id}" ${problem}; ${PINNED}`),
      );
    });
  }

  it('accepts mistral.ministral-3-8b-instruct', () => {
    expect(providerModelIdProblem('mistral.ministral-3-8b-instruct')).toBeUndefined();
  });

  for (const field of ['card', 'launched', 'terms', 'retention', 'prices']) {
    it(`refuses a model lacking ${field}`, () => {
      const model: Record<string, unknown> = { ...PROVIDER_MODEL };
      Reflect.deleteProperty(model, field);
      expect(refusal(providerManifest({ models: [model] }))).toEqual(
        PROVIDER(`models[0].${field}`, `module fixture_provider: models[0].${field}: missing`),
      );
    });
  }

  it('refuses a model whose terms or retention lacks its date', () => {
    expect(
      refusal(providerManifest({ models: [{ ...PROVIDER_MODEL, terms: { url: 'https://x.example/t' } }] })),
    ).toEqual(PROVIDER('models[0].terms.read', 'module fixture_provider: models[0].terms.read: missing'));
    expect(
      refusal(providerManifest({ models: [{ ...PROVIDER_MODEL, retention: { url: 'https://x.example/r' } }] })),
    ).toEqual(PROVIDER('models[0].retention.read', 'module fixture_provider: models[0].retention.read: missing'));
  });

  it('refuses a chat default outside temperature and top_p', () => {
    expect(refusal(providerManifest({ models: [{ ...PROVIDER_MODEL, chat: { top_k: 5 } }] }))).toEqual(
      PROVIDER(
        'models[0].chat.top_k',
        'module fixture_provider: models[0].chat.top_k: is not one of temperature, top_p, the fields a provider translates (R19)',
      ),
    );
  });
});

describe('command plugins (R28, R31, A26)', () => {
  it('refuses a manifest without the archives map, or an entry lacking its URL, sha256 or file name', () => {
    const p = pluginManifest();
    const ex = p['executable'] as Record<string, unknown>;
    const without = (patch: Record<string, unknown>) => refusal({ ...p, executable: { ...ex, ...patch } });
    const noArchives = { ...ex };
    delete noArchives['archives'];
    expect(refusal({ ...p, executable: noArchives })).toEqual(
      CLI('executable.archives', 'module fixture_cli: executable.archives: missing'),
    );
    expect(
      ['url', 'sha256', 'file'].map((key) => {
        const entry: Record<string, unknown> = { url: 'https://example.test/a', sha256: 'a'.repeat(64), file: 'a.tar' };
        Reflect.deleteProperty(entry, key);
        return without({ archives: { aarch64: entry } });
      }),
    ).toEqual([
      CLI('executable.archives.aarch64.url', 'module fixture_cli: executable.archives.aarch64.url: missing'),
      CLI('executable.archives.aarch64.sha256', 'module fixture_cli: executable.archives.aarch64.sha256: missing'),
      CLI('executable.archives.aarch64.file', 'module fixture_cli: executable.archives.aarch64.file: missing'),
    ]);
    expect(
      without({ archives: { riscv64: { url: 'https://example.test/a', sha256: 'a'.repeat(64), file: 'a.tar' } } }),
    ).toEqual(
      CLI(
        'executable.archives.riscv64',
        'module fixture_cli: executable.archives.riscv64: is not one of aarch64, x86_64',
      ),
    );
  });

  it('refuses a manifest without the signature record', () => {
    const p = pluginManifest();
    const ex = { ...(p['executable'] as Record<string, unknown>) };
    delete ex['signature'];
    expect(refusal({ ...p, executable: ex })).toEqual(
      CLI('executable.signature', 'module fixture_cli: executable.signature: missing'),
    );
  });

  for (const [file, detail] of [
    ['../x', '"../x" does not match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/'],
    ['Dockerfile', '"Dockerfile" is a path in the per-file list'],
    ['module.json', '"module.json" is module.json, which the module\'s directory holds itself'],
  ] as const) {
    it(`refuses the archive file name ${file}, naming the field`, () => {
      const p = pluginManifest();
      const ex = p['executable'] as Record<string, unknown>;
      expect(
        refusal({
          ...p,
          executable: { ...ex, archives: { aarch64: { url: 'https://example.test/a', sha256: 'a'.repeat(64), file } } },
        }),
      ).toEqual(
        CLI('executable.archives.aarch64.file', `module fixture_cli: executable.archives.aarch64.file: ${detail}`),
      );
    });
  }

  it('refuses a command without a schema, or with a timeoutMs over 21,600,000, and accepts 21,600,000 (text-to-image R6, video-generation R6)', () => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    const command0 = present(commands[0], 'commands[0]');
    const noSchema = { ...command0 };
    delete noSchema['arguments'];
    expect(refusal({ ...p, commands: [noSchema] })).toEqual(
      CLI('commands[0].arguments', 'module fixture_cli: commands[0].arguments: missing'),
    );
    expect(refusal({ ...p, commands: [{ ...command0, timeoutMs: 21_600_001 }] })).toEqual(
      CLI('commands[0].timeoutMs', 'module fixture_cli: commands[0].timeoutMs: must be an integer in 1..21600000'),
    );
    expect(parseModuleManifest({ ...p, commands: [{ ...command0, timeoutMs: 21_600_000 }] }, 'm')).toStrictEqual({
      ...PLUGIN,
      commands: [{ ...GET_STATE, timeoutMs: 21_600_000 }],
    });
    // The image pack's own 30-minute bound still parses: the cap rose, the pack did not.
    expect(parseModuleManifest({ ...p, commands: [{ ...command0, timeoutMs: 1_800_000 }] }, 'm')).toStrictEqual({
      ...PLUGIN,
      commands: [{ ...GET_STATE, timeoutMs: 1_800_000 }],
    });
  });

  it('refuses a string pattern that is not anchored or matches a leading "-"', () => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    const command0 = present(commands[0], 'commands[0]');
    const withPattern = (pattern: string) => ({
      ...p,
      commands: [{ ...command0, arguments: { name: { type: 'string', pattern, description: 'x' } } }],
    });
    const field = 'commands[0].arguments.name.pattern';
    expect(refusal(withPattern('[a-z]+'))).toEqual(
      CLI(field, `module fixture_cli: ${field}: must be anchored: begin with ^ and end with $`),
    );
    expect(refusal(withPattern('^.*$'))).toEqual(
      CLI(field, `module fixture_cli: ${field}: matches a value beginning with "-" (R31)`),
    );
  });

  it('refuses a cost model other than external-unmetered', () => {
    expect(refusal(pluginManifest({ cost: { model: 'free' } }))).toEqual(
      CLI(
        'cost.model',
        'module fixture_cli: cost.model: a command plugin\'s cost model is "external-unmetered" (R18c)',
      ),
    );
  });

  it('offers each command as one tool, its arguments as JSON Schema: an enum with its values, an integer with its minimum and maximum, and a string, remote or path as a string', () => {
    const GET_STATE_OFFER = {
      name: 'get_state',
      description: "Read a pipeline's state.",
      classes: ['egress'],
      timeoutMs: 30_000,
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'The pipeline' } },
        required: ['name'],
      },
    };
    const RETRY_STAGE_OFFER = {
      name: 'retry_stage',
      description: 'Retry a pipeline stage.',
      classes: ['egress', 'consequential'],
      timeoutMs: 30_000,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The pipeline' },
          stage: { type: 'string', enum: ['build', 'deploy'], description: 'The stage' },
        },
        required: ['name', 'stage'],
      },
    };
    expect(offeredTools(parseModuleManifest(pluginManifest(), 'm'))).toStrictEqual([
      GET_STATE_OFFER,
      RETRY_STAGE_OFFER,
    ]);
    // A command of every other type: an integer with bounds, a remote, a recursive read path and a write path (whose
    // recursive is false by default), its required list defaulting to every argument.
    const p = pluginManifest();
    const copy = {
      name: 'copy_logs',
      description: 'Copy the logs.',
      classes: ['egress'],
      timeoutMs: 60_000,
      prefix: ['logs', 'copy'],
      arguments: {
        count: { type: 'integer', minimum: 1, maximum: 10, option: '--count', description: 'How many' },
        bucket: { type: 'remote', pattern: '^s3://asha-demo-[a-z0-9-]{1,40}/[a-z]{1,9}$', description: 'The object' },
        from: { type: 'path', mode: 'read', recursive: true, description: 'What to send' },
        to: { type: 'path', mode: 'write', option: '--to', description: 'Where to write' },
      },
    };
    const parsed = parseModuleManifest({ ...p, commands: [...(p['commands'] as unknown[]), copy] }, 'm');
    expect(parsed).toStrictEqual({
      ...PLUGIN,
      commands: [
        GET_STATE,
        RETRY_STAGE,
        {
          ...copy,
          fixed: [],
          arguments: { ...copy.arguments, to: { ...copy.arguments.to, recursive: false } },
          required: ['count', 'bucket', 'from', 'to'],
        },
      ],
    });
    // The whole offer: the integer with both its bounds, as R10's "R31's types as JSON Schema" has an "integer (with
    // bounds)" (the cleanup review's R2-SEM-104); the call checks them again (arguments.ts).
    expect(offeredTools(parsed)).toStrictEqual([
      GET_STATE_OFFER,
      RETRY_STAGE_OFFER,
      {
        name: 'copy_logs',
        description: 'Copy the logs.',
        classes: ['egress'],
        timeoutMs: 60_000,
        parameters: {
          type: 'object',
          properties: {
            count: { type: 'integer', minimum: 1, maximum: 10, description: 'How many' },
            bucket: { type: 'string', description: 'The object' },
            from: { type: 'string', description: 'What to send' },
            to: { type: 'string', description: 'Where to write' },
          },
          required: ['count', 'bucket', 'from', 'to'],
        },
      },
    ]);
    // Each offer is inside the subset the agent SDK parses a welcome's offer with (src/agent-sdk/index.ts), unchanged.
    expect(offeredTools(parsed).map((t) => parseToolParameters(t.parameters))).toStrictEqual(
      offeredTools(parsed).map((t) => t.parameters),
    );
  });
});

describe('RFC 8785 (R12)', () => {
  /** Why `value` has no canonical form: the message of the NotCanonicalizable it throws. */
  const failure = (value: unknown): string => {
    try {
      canonicalJson(value);
    } catch (error) {
      if (error instanceof NotCanonicalizable) return error.message;
      throw error;
    }
    throw new Error('the value was canonicalized');
  };

  it('sorts members by UTF-16 code units, prints numbers as ECMAScript does, and escapes as JSON', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x\u001b'], '€': 1e21, '😀': 0.1, A: -0 })).toBe(
      '{"A":0,"a":[true,null,"x\\u001b"],"b":1,"€":1e+21,"😀":0.1}',
    );
    expect(canonicalJson({ amount_cents: 1250, to: 'acct-1' })).toBe('{"amount_cents":1250,"to":"acct-1"}');
    // RFC 8785 section 3.2.3's own case: U+1F600 (code units D83D DE00) sorts before U+FB33 (FB33), though its code
    // point is greater — a sort by code point puts them the other way (review of 2026-10-02, B-32).
    expect(canonicalJson({ '\ufb33': 1, '\u{1f600}': 2 })).toBe('{"\u{1f600}":2,"\ufb33":1}');
  });

  it('refuses a lone surrogate, high or low, in a value or a key, and a non-finite number; a surrogate pair is kept', () => {
    const LONE = 'not canonicalizable (RFC 8785): a string holds a lone surrogate';
    expect({
      high: failure('\ud800'),
      highBeforeALetter: failure('\ud800a'),
      highLast: failure('a\udbff'),
      low: failure('\udc00'),
      lowInside: failure('a\udc00b'),
      lowBeforeHigh: failure('\udfff\ud800'),
      key: failure({ '\udc00': 1 }),
      nested: failure([{ k: '\ud83d' }]),
      nan: failure(Number.NaN),
      infinity: failure(Number.POSITIVE_INFINITY),
      negativeInfinity: failure(Number.NEGATIVE_INFINITY),
    }).toEqual({
      high: LONE,
      highBeforeALetter: LONE,
      highLast: LONE,
      low: LONE,
      lowInside: LONE,
      lowBeforeHigh: LONE,
      key: LONE,
      nested: LONE,
      nan: 'not canonicalizable (RFC 8785): the number NaN',
      infinity: 'not canonicalizable (RFC 8785): the number Infinity',
      negativeInfinity: 'not canonicalizable (RFC 8785): the number -Infinity',
    });
    expect(canonicalJson('\ud83d\ude00')).toBe('"\u{1f600}"');
  });

  it('refuses a value JSON cannot hold at all — undefined, a function, a symbol, a bigint — naming its type', () => {
    // A bare undefined (a member's undefined is dropped, but a bare value, an array slot or a nested one is not).
    expect({
      undefined: failure(undefined),
      slot: failure([undefined]),
      function: failure(() => 1),
      symbol: failure(Symbol('s')),
      bigint: failure(1n),
      nested: failure({ nested: () => 1 }),
    }).toEqual({
      undefined: 'not canonicalizable (RFC 8785): a undefined',
      slot: 'not canonicalizable (RFC 8785): a undefined',
      function: 'not canonicalizable (RFC 8785): a function',
      symbol: 'not canonicalizable (RFC 8785): a symbol',
      bigint: 'not canonicalizable (RFC 8785): a bigint',
      nested: 'not canonicalizable (RFC 8785): a function',
    });
  });

  it('prints booleans both ways and null, and drops an object member whose value is undefined', () => {
    expect(canonicalJson({ t: true, f: false, n: null, gone: undefined })).toBe('{"f":false,"n":null,"t":true}');
  });
});

describe('visible escapes (R12 (b))', () => {
  // R12 (b)'s set: Cc, Cf, Co, Cn, Zl, Zp, Zs but U+0020, and U+034F, U+115F, U+1160, U+3164, U+FFA0, U+180B–U+180F,
  // U+FE00–U+FE0F, U+E0100–U+E01EF. Their categories as Node 22.13.1 (Unicode 16.0) has them, checked 2026-10-23:
  // U+E000 Co, U+0378 Cn, U+2029 Zp; U+115F, U+1160 and U+FFA0 letters and U+180B, U+180F, U+FE00, U+E0100 and
  // U+E01EF marks, so only the listed ranges catch them; U+180A and U+FE10, punctuation beside two ranges, are shown.
  it('prints every invisible or direction-changing character as its escape, and a letter as itself', () => {
    const raw = [
      '\u001b[2J \u009b \u202e \u200b \u00ad \u2028 \u{e0041} \ufe0f \u3164 \u00a0 \u034f é',
      '\ue000 \u0378 \u2029 \u115f \u1160 \uffa0 \u180b \u180f \ufe00 \u{e0100} \u{e01ef} \u180a \ufe10',
    ].join(' ');
    expect(visible(raw)).toBe(
      [
        '\\u001b[2J \\u009b \\u202e \\u200b \\u00ad \\u2028 \\u{e0041} \\ufe0f \\u3164 \\u00a0 \\u034f é',
        '\\ue000 \\u0378 \\u2029 \\u115f \\u1160 \\uffa0 \\u180b \\u180f \\ufe00 \\u{e0100} \\u{e01ef} \u180a \ufe10',
      ].join(' '),
    );
    expect(hasInvisible('plain text, accents é ü')).toBe(false);
  });

  it('names each invisible character once, in the order it first appears', () => {
    expect(invisibleIn('\u202e a \u001b \u202e \u{e0100} \u001b')).toEqual(['\\u202e', '\\u001b', '\\u{e0100}']);
    expect(invisibleIn('plain text')).toEqual([]);
  });
});

describe('names the host uses, and who may be unmetered (review of 2026-10-02, H1, H4)', () => {
  // Every name reservedVariableName lists, one name of each prefix it refuses, and two of the "_PROXY" suffix.
  const RESERVED_NAMES = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'USER',
    'LOGNAME',
    'SHELL',
    'PWD',
    'IFS',
    'ENV',
    'BASH_ENV',
    'CDPATH',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NO_PROXY',
    'DOCKER_CONFIG',
    'DYLD_INSERT_LIBRARIES',
    'LD_PRELOAD',
    'NODE_OPTIONS',
    'NPM_CONFIG_PREFIX',
    'COLIMA_HOME',
    'LIMA_HOME',
    'BUILDKIT_HOST',
    'COMPOSE_FILE',
    'ASHA_HOME',
    'GIT_SSH_COMMAND',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ];
  const withEnv = (env: Record<string, unknown>) => {
    const plugin = pluginManifest();
    return { ...plugin, executable: { ...(plugin['executable'] as Record<string, unknown>), env } };
  };

  it('refuses a secret or a fixed variable the host process or the harness sets, naming it: every listed name, each prefix and the _PROXY suffix', () => {
    expect(
      RESERVED_NAMES.map((name) => [
        refusal(cloudToolManifest({ secrets: [name] })),
        refusal(withEnv({ [name]: '/x' })),
      ]),
    ).toEqual(
      RESERVED_NAMES.map((name) => [
        CLOUD(`secrets.${name}`, `module fixture_search: secrets.${name}: ${RESERVED}`),
        CLI(`executable.env.${name}`, `module fixture_cli: executable.env.${name}: ${RESERVED}`),
      ]),
    );
  });

  it('accepts a name that only looks like one: a prefix without its "_", a name holding one, PROXY not at the end', () => {
    for (const name of [
      'TAVILY_API_KEY',
      'LDAP_URL',
      'GITHUB_TOKEN',
      'NODEJS_FLAGS',
      'PATHS',
      'MY_HOME',
      'PROXY_URL',
    ]) {
      expect(parseModuleManifest(cloudToolManifest({ secrets: [name] }), 'm')).toStrictEqual({
        ...CLOUD_MODULE,
        secrets: [name],
      });
      expect(parseModuleManifest(withEnv({ [name]: '/x' }), 'm')).toStrictEqual({
        ...PLUGIN,
        executable: { ...PLUGIN.executable, env: { [name]: '/x' } },
      });
    }
  });

  it('refuses external-unmetered for a tool module and a provider: only a command plugin is billed outside the meter', () => {
    const ONLY = 'only a command plugin is "external-unmetered" (R18c): a module that spends is "metered"';
    expect(refusal(cloudToolManifest({ cost: { model: 'external-unmetered' } }))).toEqual(
      CLOUD('cost.model', `module fixture_search: cost.model: ${ONLY}`),
    );
    expect(refusal(providerManifest({ cost: { model: 'external-unmetered' } }))).toEqual(
      PROVIDER('cost.model', `module fixture_provider: cost.model: ${ONLY}`),
    );
  });
});

describe('cost models (R18b, R18c), every refusal arm', () => {
  it('free, local and metered each refuse a command plugin, and an unknown model is named', () => {
    const R18C = 'module fixture_cli: cost.model: a command plugin\'s cost model is "external-unmetered" (R18c)';
    expect(['free', 'local', 'metered'].map((model) => refusal(pluginManifest({ cost: { model } })))).toEqual([
      CLI('cost.model', R18C),
      CLI('cost.model', R18C),
      CLI('cost.model', R18C),
    ]);
    expect(refusal(toolModuleManifest({ cost: { model: 'barter' } }))).toEqual(
      TOOL('cost.model', 'module fixture_tool: cost.model: must be one of free, local, metered, external-unmetered'),
    );
  });

  it('a metered ToolModule names its per-call price: unit, units, unitUsd, url, read; its approval: closed keys, by, date and a positive cap', () => {
    const PER_CALL = { unit: 'call', units: 1, unitUsd: 0.01, url: 'https://example.test/p', read: '2026-10-01' };
    const APPROVED = { by: 'o', date: '2026-10-01', capUsd: 5 };
    const metered = (perCall: Record<string, unknown>, approved?: Record<string, unknown>) =>
      toolModuleManifest({
        cost: { model: 'metered', perCall, ...(approved === undefined ? {} : { approved }) },
      });
    const noUnit: Record<string, unknown> = { ...PER_CALL };
    delete noUnit['unit'];
    const noBy: Record<string, unknown> = { ...APPROVED };
    delete noBy['by'];
    expect({
      noUnit: refusal(metered(noUnit)),
      emptyUnit: refusal(metered({ ...PER_CALL, unit: '' })),
      units: refusal(metered({ ...PER_CALL, units: 0 })),
      unitUsd: refusal(metered({ ...PER_CALL, unitUsd: -1 })),
      url: refusal(metered({ ...PER_CALL, url: 'http://example.test/p' })),
      read: refusal(metered({ ...PER_CALL, read: 'yesterday' })),
      unknownKey: refusal(metered(PER_CALL, { ...APPROVED, note: 'x' })),
      noBy: refusal(metered(PER_CALL, noBy)),
      date: refusal(metered(PER_CALL, { ...APPROVED, date: 'today' })),
      capUsd: refusal(metered(PER_CALL, { ...APPROVED, capUsd: -1 })),
      zeroCap: refusal(metered(PER_CALL, { ...APPROVED, capUsd: 0 })),
    }).toEqual({
      noUnit: TOOL('cost.perCall.unit', 'module fixture_tool: cost.perCall.unit: missing'),
      emptyUnit: TOOL('cost.perCall.unit', 'module fixture_tool: cost.perCall.unit: must be a non-empty string'),
      units: TOOL('cost.perCall.units', 'module fixture_tool: cost.perCall.units: must be a positive number'),
      unitUsd: TOOL('cost.perCall.unitUsd', 'module fixture_tool: cost.perCall.unitUsd: must be a price, at least 0'),
      url: TOOL('cost.perCall.url', 'module fixture_tool: cost.perCall.url: must be an https URL'),
      read: TOOL('cost.perCall.read', `module fixture_tool: cost.perCall.read: "yesterday" ${NOT_A_DATE}`),
      unknownKey: TOOL('cost.approved.note', 'module fixture_tool: cost.approved.note: unknown field'),
      noBy: TOOL('cost.approved.by', 'module fixture_tool: cost.approved.by: missing'),
      date: TOOL('cost.approved.date', `module fixture_tool: cost.approved.date: "today" ${NOT_A_DATE}`),
      capUsd: TOOL(
        'cost.approved.capUsd',
        'module fixture_tool: cost.approved.capUsd: must be a positive number of USD',
      ),
      zeroCap: TOOL(
        'cost.approved.capUsd',
        'module fixture_tool: cost.approved.capUsd: must be a positive number of USD',
      ),
    });
    expect(parseModuleManifest(metered(PER_CALL), 'm')).toStrictEqual({
      ...TOOL_MODULE,
      cost: { model: 'metered', perCall: PER_CALL },
    });
    expect(parseModuleManifest(metered(PER_CALL, APPROVED), 'm')).toStrictEqual({
      ...TOOL_MODULE,
      cost: { model: 'metered', perCall: PER_CALL, approved: APPROVED },
    });
    // A metered ToolModule without perCall, and a provider that names one, are refused.
    expect(refusal(toolModuleManifest({ cost: { model: 'metered' } }))).toEqual(
      TOOL('cost.perCall', 'module fixture_tool: cost.perCall: a metered ToolModule names its price per call'),
    );
    expect(refusal(providerManifest({ cost: { model: 'metered', perCall: { unit: 'call' } } }))).toEqual(
      PROVIDER('cost.perCall', "module fixture_provider: cost.perCall: a ModelProvider's prices are its models'"),
    );
  });

  it('a provider is metered with its approval alone; free and local need nothing', () => {
    expect(parseModuleManifest(providerManifest(), 'm').cost).toEqual({
      model: 'metered',
      approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 },
    });
    expect(parseModuleManifest(toolModuleManifest(), 'm').cost).toEqual({ model: 'free' });
    expect(parseModuleManifest(toolModuleManifest({ cost: { model: 'local' } }), 'm').cost).toEqual({
      model: 'local',
    });
  });
});

describe('dependencies (R4, R26)', () => {
  it('a lockfile path off node_modules/<name>, a licence record short of url or read, or a missing version is named', () => {
    const deps = (d: Record<string, unknown>) => toolModuleManifest({ dependencies: d });
    const X = 'dependencies["node_modules/x"]';
    expect({
      path: refusal(deps({ 'requirements.txt': { id: 'MIT', url: 'https://x/L', read: '2026-10-01', version: '1' } })),
      url: refusal(deps({ 'node_modules/x': { id: 'MIT', url: 'example.test/L', read: '2026-10-01', version: '1' } })),
      noUrl: refusal(deps({ 'node_modules/x': { id: 'MIT', read: '2026-10-01', version: '1' } })),
      noRead: refusal(deps({ 'node_modules/x': { id: 'MIT', url: 'https://x/L', version: '1' } })),
      read: refusal(deps({ 'node_modules/x': { id: 'MIT', url: 'https://x/L', read: 'yesterday', version: '1' } })),
      version: refusal(deps({ 'node_modules/x': { id: 'MIT', url: 'https://x/L', read: '2026-10-01' } })),
    }).toEqual({
      path: TOOL(
        'dependencies["requirements.txt"]',
        'module fixture_tool: dependencies["requirements.txt"]: must be a lockfile path, node_modules/<name>',
      ),
      url: TOOL(`${X}.url`, `module fixture_tool: ${X}.url: must be an https URL`),
      noUrl: TOOL(`${X}.url`, `module fixture_tool: ${X}.url: missing`),
      noRead: TOOL(`${X}.read`, `module fixture_tool: ${X}.read: missing`),
      read: TOOL(`${X}.read`, `module fixture_tool: ${X}.read: "yesterday" ${NOT_A_DATE}`),
      version: TOOL(`${X}.version`, `module fixture_tool: ${X}.version: missing`),
    });
    // The parse keeps id, url, read and version, in the record.
    const parsed = parseModuleManifest(
      deps({ 'node_modules/x': { id: 'MIT', url: 'https://x/L', read: '2026-10-01', version: '1.0' } }),
      'm',
    );
    expect(parsed.kind, 'the fixture is a ToolModule').toBe('ToolModule');
    expect(parsed.kind === 'ToolModule' ? parsed.dependencies : undefined).toStrictEqual({
      'node_modules/x': { id: 'MIT', url: 'https://x/L', read: '2026-10-01', version: '1.0' },
    });
  });

  it('a command plugin declares no lockfile, and an off-allowlist licence is named by what it covers', () => {
    expect(
      refusal(
        pluginManifest({
          dependencies: { 'node_modules/x': { id: 'MIT', url: 'https://x/L', read: '2026-10-01', version: '1' } },
        }),
      ),
    ).toEqual(
      CLI(
        'dependencies',
        "module fixture_cli: dependencies: a command plugin declares only its executable's own licence (R26)",
      ),
    );
    expect(
      licencesOffAllowlist(
        parseModuleManifest(
          toolModuleManifest({
            licence: { id: 'GPL-3.0', url: 'https://x/L', read: '2026-10-01' },
            dependencies: {
              'node_modules/x': { id: 'AGPL-3.0', url: 'https://x/L', read: '2026-10-01', version: '1' },
            },
          }),
          'm',
        ),
      ),
    ).toEqual(['the module fixture_tool: GPL-3.0', 'node_modules/x: AGPL-3.0']);
    expect(
      licencesOffAllowlist(
        parseModuleManifest(
          pluginManifest({ licence: { id: 'GPL-3.0', url: 'https://x/L', read: '2026-10-01' } }),
          'm',
        ),
      ),
    ).toEqual(['the module fixture_cli: GPL-3.0']);
  });
});

describe('hosts and secrets (R6 (c), R24)', () => {
  it('a twice-named host or secret, a bad secret name or a reserved one, and a provider with no host are named', () => {
    expect({
      hostTwice: refusal(cloudToolManifest({ hosts: ['api.search.example', 'api.search.example'] })),
      badName: refusal(toolModuleManifest({ secrets: ['A B'] })),
      reserved: refusal(toolModuleManifest({ secrets: ['PATH'] })),
      secretTwice: refusal(toolModuleManifest({ secrets: ['K', 'K'] })),
      reservedSecond: refusal(cloudToolManifest({ secrets: ['K', 'PATH'] })),
      providerNoHost: refusal(providerManifest({ hosts: [] })),
    }).toEqual({
      hostTwice: CLOUD('hosts', 'module fixture_search: hosts: names a host twice'),
      badName: TOOL(
        'secrets',
        'module fixture_tool: secrets: must be a list of names matching /^[A-Z][A-Z0-9_]{0,63}$/',
      ),
      reserved: TOOL('secrets.PATH', `module fixture_tool: secrets.PATH: ${RESERVED}`),
      secretTwice: TOOL('secrets', 'module fixture_tool: secrets: names a secret twice'),
      reservedSecond: CLOUD('secrets.PATH', `module fixture_search: secrets.PATH: ${RESERVED}`),
      providerNoHost: PROVIDER(
        'hosts',
        "module fixture_provider: hosts: a provider serves models from a vendor, so it lists the vendor's hosts",
      ),
    });
  });
});

describe('CommandTool extras (R28, R31, R33), every refusal arm', () => {
  it('prefix and fixed are checked: empty, non-word, non-option first fixed, a fixed holding a newline', () => {
    const p = pluginManifest();
    const command0 = present(p['commands'] as Record<string, unknown>[], 'commands')[0] as Record<string, unknown>;
    const set = (patchCommand: Record<string, unknown>) => ({ ...p, commands: [{ ...command0, ...patchCommand }] });
    const WORDS = 'must be a list of words matching /^[a-z0-9][a-z0-9-]*$/, non-empty';
    expect({
      empty: refusal(set({ prefix: [] })),
      nonWord: refusal(set({ prefix: ['Get State'] })),
      nonOption: refusal(set({ fixed: ['value'] })),
      newline: refusal(set({ fixed: ['--x\ny'] })),
    }).toEqual({
      empty: CLI('commands[0].prefix', `module fixture_cli: commands[0].prefix: ${WORDS}`),
      nonWord: CLI('commands[0].prefix', `module fixture_cli: commands[0].prefix: ${WORDS}`),
      nonOption: CLI(
        'commands[0].fixed',
        'module fixture_cli: commands[0].fixed: must begin with an option (/^--[a-z0-9][a-z0-9-]*$/)',
      ),
      newline: CLI('commands[0].fixed', 'module fixture_cli: commands[0].fixed: must be a list of non-empty strings'),
    });
    // A well-formed fixed list passes, kept as it is.
    expect(parseModuleManifest(set({ fixed: ['--ok'] }), 'm')).toStrictEqual({
      ...PLUGIN,
      commands: [{ ...GET_STATE, fixed: ['--ok'] }],
    });
  });

  it('arguments are checked by name, type and their option conflicts', () => {
    const p = pluginManifest();
    const command0 = present(p['commands'] as Record<string, unknown>[], 'commands')[0] as Record<string, unknown>;
    const withArgs = (args: Record<string, unknown>) => ({ ...p, commands: [{ ...command0, arguments: args }] });
    const withArg = (arg: Record<string, unknown>) => refusal(withArgs({ name: arg }));
    const NAME = 'commands[0].arguments.name';
    expect({
      badName: refusal(withArgs({ 'Bad Name': { type: 'string', pattern: '^a$', description: 'x' } })),
      type: withArg({ type: 'list', pattern: '^a$', description: 'x' }),
      noValues: withArg({ type: 'enum', values: [], description: 'x' }),
      dashValue: withArg({ type: 'enum', values: ['-a'], description: 'x' }),
      negative: withArg({ type: 'integer', minimum: -1, maximum: 5, description: 'x' }),
      reversed: withArg({ type: 'integer', minimum: 5, maximum: 1, description: 'x' }),
      mode: withArg({ type: 'path', mode: 'rw', description: 'x' }),
      recursiveWrite: withArg({ type: 'path', mode: 'write', recursive: true, description: 'x' }),
      recursiveYes: withArg({ type: 'path', mode: 'read', recursive: 'yes', description: 'x' }),
      // V8's own message follows (Node 22.13.1, read 2026-10-23).
      unregexable: withArg({ type: 'string', pattern: '^[a-z+$', description: 'x' }),
      twice: refusal(
        withArgs({
          a: { type: 'string', pattern: '^a$', description: 'x', option: '--same' },
          b: { type: 'string', pattern: '^b$', description: 'x', option: '--same' },
        }),
      ),
    }).toEqual({
      badName: CLI(
        'commands[0].arguments.Bad Name',
        'module fixture_cli: commands[0].arguments.Bad Name: is not an argument name (^[a-z][a-z0-9_]{0,31}$)',
      ),
      type: CLI(
        `${NAME}.type`,
        `module fixture_cli: ${NAME}.type: must be one of enum, integer, string, remote, path, paths`,
      ),
      noValues: CLI(
        `${NAME}.values`,
        `module fixture_cli: ${NAME}.values: must be a non-empty list of strings, none beginning with "-"`,
      ),
      dashValue: CLI(
        `${NAME}.values`,
        `module fixture_cli: ${NAME}.values: must be a non-empty list of strings, none beginning with "-"`,
      ),
      negative: CLI(
        `${NAME}.minimum`,
        `module fixture_cli: ${NAME}.minimum: must be at least 0, so no value begins with "-" (R31)`,
      ),
      reversed: CLI(`${NAME}.maximum`, `module fixture_cli: ${NAME}.maximum: must be a safe integer at least 5`),
      mode: CLI(`${NAME}.mode`, `module fixture_cli: ${NAME}.mode: must be "read" or "write"`),
      recursiveWrite: CLI(
        `${NAME}.recursive`,
        `module fixture_cli: ${NAME}.recursive: only a read path is read recursively`,
      ),
      recursiveYes: CLI(`${NAME}.recursive`, `module fixture_cli: ${NAME}.recursive: must be true or false`),
      unregexable: CLI(
        `${NAME}.pattern`,
        `module fixture_cli: ${NAME}.pattern: is not a regular expression: Invalid regular expression: /^[a-z+$/u: Unterminated character class`,
      ),
      twice: CLI('commands[0].arguments', 'module fixture_cli: commands[0].arguments: option --same is declared twice'),
    });
    // A well-formed argument passes, kept as it is.
    const name = { type: 'string', pattern: '^[a-z]*$', description: 'x', option: '--name' };
    expect(parseModuleManifest(withArgs({ name }), 'm')).toStrictEqual({
      ...PLUGIN,
      commands: [{ ...GET_STATE, arguments: { name } }],
    });
  });

  // docs/plans/archive/film-crew.md R24b: a list of channel files, read, 1 <= min <= max <= 64.
  it('a paths argument is a read list of min to max files (1 <= min <= max <= 64), offered as an array of strings with minItems and maxItems', () => {
    const p = pluginManifest();
    const command0 = present(p['commands'] as Record<string, unknown>[], 'commands')[0] as Record<string, unknown>;
    const withArg = (arg: Record<string, unknown>) => ({ ...p, commands: [{ ...command0, arguments: { name: arg } }] });
    const NAME = 'commands[0].arguments.name';
    const paths = (over: Record<string, unknown>) => ({
      type: 'paths',
      mode: 'read',
      min: 1,
      max: 64,
      description: 'x',
      ...over,
    });
    expect({
      minZero: refusal(withArg(paths({ min: 0 }))),
      minFraction: refusal(withArg(paths({ min: 1.5 }))),
      maxOver: refusal(withArg(paths({ max: 65 }))),
      minOverMax: refusal(withArg(paths({ min: 5, max: 4 }))),
      write: refusal(withArg(paths({ mode: 'write' }))),
      noMode: refusal(withArg({ type: 'paths', min: 1, max: 2, description: 'x' })),
      recursive: refusal(withArg(paths({ recursive: true }))),
    }).toEqual({
      minZero: CLI(`${NAME}.min`, `module fixture_cli: ${NAME}.min: must be an integer in 1..64`),
      minFraction: CLI(`${NAME}.min`, `module fixture_cli: ${NAME}.min: must be an integer in 1..64`),
      maxOver: CLI(`${NAME}.max`, `module fixture_cli: ${NAME}.max: must be an integer in 1..64, at least min`),
      minOverMax: CLI(`${NAME}.max`, `module fixture_cli: ${NAME}.max: must be an integer in 5..64, at least min`),
      write: CLI(`${NAME}.mode`, `module fixture_cli: ${NAME}.mode: must be "read": a list of paths is only ever read`),
      // The closed object's own two refusals: a missing required key, and a key the type does not have.
      noMode: CLI(`${NAME}.mode`, `module fixture_cli: ${NAME}.mode: missing`),
      recursive: CLI(`${NAME}.recursive`, `module fixture_cli: ${NAME}.recursive: unknown field`),
    });
    // The bounds themselves parse, kept as written, with and without an option.
    const widest = { type: 'paths', mode: 'read', min: 1, max: 64, description: 'The reels', option: '--reel' };
    const one = { type: 'paths', mode: 'read', min: 64, max: 64, description: 'Exactly 64' };
    for (const arg of [widest, one]) {
      const parsed = parseModuleManifest(withArg(arg), 'm');
      expect(parsed).toStrictEqual({ ...PLUGIN, commands: [{ ...GET_STATE, arguments: { name: arg } }] });
    }
    expect(offeredTools(parseModuleManifest(withArg(widest), 'm')).map((t) => t.parameters)).toStrictEqual([
      {
        type: 'object',
        properties: {
          name: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'The reels' },
        },
        required: ['name'],
      },
    ]);
  });

  it('executable.env is checked: a bad name, a reserved one, a secret named, a non-string value', () => {
    const p = pluginManifest();
    const ex = p['executable'] as Record<string, unknown>;
    const withEnv = (e: Record<string, unknown>) => ({ ...p, executable: { ...ex, env: e } });
    expect({
      badName: refusal(withEnv({ 'A B': 'x' })),
      reserved: refusal(withEnv({ PATH: 'x' })),
      secret: refusal(withEnv({ PIPELINE_KEY: 'x' })),
      number: refusal(withEnv({ X: 1 })),
      object: refusal(withEnv({ X: {} })),
      notAnObject: refusal(withEnv(['X=1'] as unknown as Record<string, unknown>)),
    }).toEqual({
      badName: CLI(
        'executable.env.A B',
        'module fixture_cli: executable.env.A B: is not a variable name (/^[A-Z][A-Z0-9_]{0,63}$/)',
      ),
      reserved: CLI('executable.env.PATH', `module fixture_cli: executable.env.PATH: ${RESERVED}`),
      secret: CLI(
        'executable.env.PIPELINE_KEY',
        'module fixture_cli: executable.env.PIPELINE_KEY: is a secret: its value comes from the store, never the manifest',
      ),
      number: CLI('executable.env.X', 'module fixture_cli: executable.env.X: must be a string'),
      object: CLI('executable.env.X', 'module fixture_cli: executable.env.X: must be a string'),
      notAnObject: CLI('executable.env', 'module fixture_cli: executable.env: must be an object of name → value'),
    });
    // The fixture's own env passes, and no env at all is none.
    expect(parseModuleManifest(p, 'm')).toStrictEqual(PLUGIN);
    const noEnv = { ...ex };
    delete noEnv['env'];
    expect(parseModuleManifest({ ...p, executable: noEnv }, 'm')).toStrictEqual({
      ...PLUGIN,
      executable: { ...PLUGIN.executable, env: {} },
    });
  });

  it('refuses the archive file name .asha-install.json by its leading ".", as its pattern refuses every such name', () => {
    const p = pluginManifest();
    const ex = p['executable'] as Record<string, unknown>;
    const error = refused({
      ...p,
      executable: {
        ...ex,
        archives: { aarch64: { url: 'https://example.test/a', sha256: 'a'.repeat(64), file: '.asha-install.json' } },
      },
    });
    expect(error.message).toBe(
      'module fixture_cli: executable.archives.aarch64.file: ".asha-install.json" does not match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/',
    );
  });

  it('a duplicate command name, and archives whose file collides with the per-file list, are named', () => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    const ex = p['executable'] as Record<string, unknown>;
    const archive = (file: string) => ({
      ...p,
      executable: { ...ex, archives: { aarch64: { url: 'https://example.test/a', sha256: 'a'.repeat(64), file } } },
    });
    const FILE = 'executable.archives.aarch64.file';
    expect({
      twice: refusal({ ...p, commands: [commands[0], commands[0]] }),
      // The archive file the per-file list already holds (the Dockerfile is in both).
      listed: refusal(archive('Dockerfile')),
      // The archive file module.json is refused for what the directory holds itself.
      manifest: refusal(archive('module.json')),
    }).toEqual({
      twice: CLI('commands', 'module fixture_cli: commands: declares a name twice'),
      listed: CLI(FILE, `module fixture_cli: ${FILE}: "Dockerfile" is a path in the per-file list`),
      manifest: CLI(
        FILE,
        `module fixture_cli: ${FILE}: "module.json" is module.json, which the module's directory holds itself`,
      ),
    });
  });

  it('a tool with a parameter name off ^[a-z][a-z0-9_]{0,31}$ or an invisible parameter description is named', () => {
    const tool = (parameters: unknown) => {
      const raw = toolModuleManifest();
      (raw['tools'] as Record<string, unknown>[])[0] = {
        ...present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]'),
        parameters,
      };
      return refusal(raw);
    };
    expect({
      name: tool({ type: 'object', properties: { 'Bad Name': { type: 'string' } } }),
      invisible: tool({ type: 'object', properties: { word: { type: 'string', description: 'w\u200bord' } } }),
      // A parameter schema outside ToolParameters is wrapped into the manifest's field.
      outside: tool('nope'),
    }).toEqual({
      name: TOOL(
        'tools[0].parameters.properties.Bad Name',
        'module fixture_tool: tools[0].parameters.properties.Bad Name: is not a parameter name (^[a-z][a-z0-9_]{0,31}$)',
      ),
      invisible: TOOL(
        'tools[0].parameters.properties.word.description',
        'module fixture_tool: tools[0].parameters.properties.word.description: holds an invisible or direction-changing character (\\u200b)',
      ),
      outside: TOOL('tools[0].parameters', 'module fixture_tool: tools[0].parameters: parameters must be an object'),
    });
  });

  it('a ToolModule declares no tool twice, and a provider no model twice', () => {
    const raw = toolModuleManifest();
    const tools = raw['tools'] as Record<string, unknown>[];
    const pm = providerManifest();
    expect({
      toolTwice: refusal({ ...raw, tools: [tools[0], tools[0]] }),
      modelTwice: refusal({ ...pm, models: [PROVIDER_MODEL, { ...PROVIDER_MODEL, id: 'vendor.other-v1' }] }),
      noModel: refusal({ ...pm, models: [] }),
      noTool: refusal({ ...raw, tools: [] }),
    }).toEqual({
      toolTwice: TOOL('tools', 'module fixture_tool: tools: declares a name twice'),
      modelTwice: PROVIDER('models', 'module fixture_provider: models: declares a name twice'),
      noModel: PROVIDER('models', 'module fixture_provider: models: must be a non-empty list'),
      noTool: TOOL('tools', 'module fixture_tool: tools: must be a non-empty list'),
    });
  });

  it('a chat model with dimensions, an embedding with chat defaults or without dimensions, and a bad chat default are named; an embedding without chat defaults is accepted', () => {
    const embedding: Record<string, unknown> = {
      ...PROVIDER_MODEL,
      kind: 'embedding',
      id: 'vendor.embed-v1',
      dimensions: 3,
    };
    Reflect.deleteProperty(embedding, 'chat');
    const noDimensions = { ...embedding };
    delete noDimensions['dimensions'];
    const model = (m: Record<string, unknown>) => refusal(providerManifest({ models: [m] }));
    expect({
      chatWithDimensions: model({ ...PROVIDER_MODEL, dimensions: 4 }),
      embeddingWithChat: model({ ...embedding, chat: { temperature: 0 } }),
      embeddingWithUnknownChat: model({ ...embedding, chat: { top_k: 1 } }),
      embeddingWithoutDimensions: model(noDimensions),
      embeddingWithZeroDimensions: model({ ...embedding, dimensions: 0 }),
      unknownChatDefault: model({ ...PROVIDER_MODEL, chat: { top_k: 1 } }),
      negativeChatDefault: model({ ...PROVIDER_MODEL, chat: { temperature: -1 } }),
    }).toEqual({
      chatWithDimensions: PROVIDER(
        'models[0].dimensions',
        'module fixture_provider: models[0].dimensions: only an embedding model has dimensions',
      ),
      embeddingWithChat: PROVIDER(
        'models[0].chat',
        'module fixture_provider: models[0].chat: an embedding model has no chat defaults',
      ),
      embeddingWithUnknownChat: PROVIDER(
        'models[0].chat',
        'module fixture_provider: models[0].chat: an embedding model has no chat defaults',
      ),
      embeddingWithoutDimensions: PROVIDER(
        'models[0].dimensions',
        'module fixture_provider: models[0].dimensions: must be a positive integer',
      ),
      embeddingWithZeroDimensions: PROVIDER(
        'models[0].dimensions',
        'module fixture_provider: models[0].dimensions: must be a positive integer',
      ),
      unknownChatDefault: PROVIDER(
        'models[0].chat.top_k',
        'module fixture_provider: models[0].chat.top_k: is not one of temperature, top_p, the fields a provider translates (R19)',
      ),
      negativeChatDefault: PROVIDER(
        'models[0].chat.temperature',
        'module fixture_provider: models[0].chat.temperature: must be a number, at least 0',
      ),
    });
    // Its chat defaults are none, and its dimensions kept.
    expect(parseModuleManifest(providerManifest({ models: [embedding] }), 'm')).toStrictEqual({
      ...PROVIDER_MODULE,
      models: [{ ...SMALL_MODEL, kind: 'embedding', id: 'vendor.embed-v1', chat: {}, dimensions: 3 }],
    });
  });
});

describe("what an agent's value and the model's schema meet (the cleanup review's R2-SECURITY-006, R2-SECURITY-007, R2-DESIGN-024)", () => {
  /** The fixture plugin with its first command's `name` argument replaced. */
  const withName = (name: Record<string, unknown>): Record<string, unknown> => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    return { ...p, commands: [{ ...present(commands[0], 'commands[0]'), arguments: { name } }, commands[1]] };
  };
  /** The fixture plugin with its second command's `stage` enum given `values`. */
  const withStageValues = (values: unknown[]): Record<string, unknown> => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    const retry = present(commands[1], 'commands[1]');
    const args = retry['arguments'] as Record<string, Record<string, unknown>>;
    return {
      ...p,
      commands: [commands[0], { ...retry, arguments: { ...args, stage: { ...args['stage'], values } } }],
    };
  };
  /** The fixture ToolModule with its `word` parameter given `values` as its enum. */
  const withWordEnum = (values: unknown[]): Record<string, unknown> => {
    const raw = toolModuleManifest();
    const tool = present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]');
    return {
      ...raw,
      tools: [
        {
          ...tool,
          parameters: {
            type: 'object',
            properties: { word: { type: 'string', description: 'The word', enum: values } },
            required: ['word'],
          },
        },
      ],
    };
  };
  const LINEAR = 'so that the daemon matches a value in time linear in its length (R31)';

  it("refuses the finding's nested pattern and adjacent repeats that overlap, naming the argument, and keeps every shipped pattern", () => {
    const pattern = (p: string) => ({ type: 'string', pattern: p, option: '--name', description: 'The pipeline' });
    expect({
      nested: refused(withName(pattern('^([a-z0-9]+-?)+$'))).message,
      overlapping: refused(withName(pattern('^\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*!$'))).message,
      remote: refused(withName({ ...pattern('^s3://[a-z]+[a-z0-9]*$'), type: 'remote' })).message,
    }).toEqual({
      nested: `module fixture_cli: commands[0].arguments.name.pattern: "(": a group or an alternation is refused, ${LINEAR}`,
      overlapping: `module fixture_cli: commands[0].arguments.name.pattern: "\\w*" repeats a varying number of times and "\\w*", which can follow it, matches a character it matches: refused ${LINEAR}`,
      remote: `module fixture_cli: commands[0].arguments.name.pattern: "[a-z]+" repeats a varying number of times and "[a-z0-9]*", which can follow it, matches a character it matches: refused ${LINEAR}`,
    });
    // The shipped AWS CLI plugin's four patterns pass as they are.
    const shipped = parseModuleManifest(
      JSON.parse(readFileSync(join(import.meta.dirname, '../../modules/aws_cli/module.json'), 'utf8')),
      'module.json',
      'aws_cli',
    ) as CommandToolManifest;
    expect(
      [
        ...new Set(
          shipped.commands.flatMap((c) =>
            Object.values(c.arguments).flatMap((a) => ('pattern' in a ? [a.pattern] : [])),
          ),
        ),
      ].sort(byCodeUnit),
    ).toEqual([
      '^[0-9a-f-]{36}$',
      '^[A-Za-z0-9][A-Za-z0-9.@_-]{0,99}$',
      '^s3://asha-demo-[a-z0-9-]{1,40}/[A-Za-z0-9._/-]{1,200}$',
    ]);
  });

  it('refuses a pattern over 256 bytes or holding an invisible character, and accepts 256 bytes', () => {
    const pattern = (p: string) => ({ type: 'string', pattern: p, description: 'x' });
    const long = (bytes: number) => `^${'a'.repeat(bytes - 2)}$`;
    expect({
      over: refused(withName(pattern(long(257)))).message,
      invisible: refused(withName(pattern('^a\u202eb$'))).message,
    }).toEqual({
      over: 'module fixture_cli: commands[0].arguments.name.pattern: is 257 bytes, over the 256 a pattern may hold',
      invisible:
        'module fixture_cli: commands[0].arguments.name.pattern: holds an invisible or direction-changing character (\\u202e)',
    });
    const parsed = parseModuleManifest(withName(pattern(long(256))), 'm') as CommandToolManifest;
    expect(present(parsed.commands[0], 'commands[0]').arguments['name']).toEqual(pattern(long(256)));
  });

  it("holds a command's enum values as a parameter's description: 200 bytes, no invisible character, at most 64", () => {
    expect({
      long: refused(withStageValues(['build', 'd'.repeat(201)])).message,
      invisible: refused(withStageValues(['build', 'deploy\u202e\u200b'])).message,
      many: refused(withStageValues(Array.from({ length: 65 }, (_, i) => `s${String(i)}`))).message,
    }).toEqual({
      long: 'module fixture_cli: commands[1].arguments.stage.values[1]: is 201 bytes, over the 200 an enum value may hold',
      invisible:
        'module fixture_cli: commands[1].arguments.stage.values[1]: holds an invisible or direction-changing character (\\u202e, \\u200b)',
      many: 'module fixture_cli: commands[1].arguments.stage.values: lists 65 values, over the 64 an enum may hold',
    });
    const most = Array.from({ length: 64 }, (_, i) => `${String(i).padStart(2, '0')}${'v'.repeat(198)}`);
    const parsed = parseModuleManifest(withStageValues(most), 'm');
    expect(present(offeredTools(parsed)[1], 'tools[1]').parameters.properties['stage']).toEqual({
      type: 'string',
      enum: most,
      description: 'The stage',
    });
  });

  it("holds a ToolModule parameter's enum values the same way", () => {
    expect({
      long: refused(withWordEnum(['w'.repeat(201)])).message,
      invisible: refused(withWordEnum(['a', 'b\u2066'])).message,
      many: refused(withWordEnum(Array.from({ length: 65 }, (_, i) => `w${String(i)}`))).message,
    }).toEqual({
      long: 'module fixture_tool: tools[0].parameters.properties.word.enum[0]: is 201 bytes, over the 200 an enum value may hold',
      invisible:
        'module fixture_tool: tools[0].parameters.properties.word.enum[1]: holds an invisible or direction-changing character (\\u2066)',
      many: 'module fixture_tool: tools[0].parameters.properties.word.enum: lists 65 values, over the 64 an enum may hold',
    });
    const most = Array.from({ length: 64 }, (_, i) => `${String(i).padStart(2, '0')}${'w'.repeat(198)}`);
    expect(present(offeredTools(parseModuleManifest(withWordEnum(most), 'm'))[0], 'tools[0]').parameters).toEqual({
      type: 'object',
      properties: { word: { type: 'string', description: 'The word', enum: most } },
      required: ['word'],
    });
  });

  it("holds an array parameter's element to the same limits, its description and enum values (the code review's R1-DOCS-001)", () => {
    const withItems = (items: unknown): Record<string, unknown> => {
      const raw = toolModuleManifest();
      const tool = present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]');
      const parameters = { type: 'object', properties: { words: { type: 'array', items } } };
      return { ...raw, tools: [{ ...tool, parameters }] };
    };
    const field = 'tools[0].parameters.properties.words.items';
    expect({
      long: refused(withItems({ type: 'string', description: 'b'.repeat(201) })).message,
      hidden: refused(withItems({ type: 'string', description: 'b\u200b' })).message,
      value: refused(withItems({ type: 'string', enum: ['w'.repeat(201)] })).message,
      many: refused(withItems({ type: 'string', enum: Array.from({ length: 65 }, (_, i) => `w${String(i)}`) })).message,
    }).toEqual({
      long: `module fixture_tool: ${field}.description: is 201 bytes, over the 200 a description may hold`,
      hidden: `module fixture_tool: ${field}.description: holds an invisible or direction-changing character (\\u200b)`,
      value: `module fixture_tool: ${field}.enum[0]: is 201 bytes, over the 200 an enum value may hold`,
      many: `module fixture_tool: ${field}.enum: lists 65 values, over the 64 an enum may hold`,
    });
    const items = { type: 'string', description: 'b'.repeat(200), enum: ['w'.repeat(200)] };
    expect(present(offeredTools(parseModuleManifest(withItems(items), 'm'))[0], 'tools[0]').parameters).toEqual({
      type: 'object',
      properties: { words: { type: 'array', items } },
    });
  });

  it("refuses a required list naming Object.prototype's names, in a command and in a tool, and accepts its own", () => {
    const p = pluginManifest();
    const commands = p['commands'] as Record<string, unknown>[];
    const command0 = present(commands[0], 'commands[0]');
    const requiring = (required: string[]) => ({ ...p, commands: [{ ...command0, required }, commands[1]] });
    const raw = toolModuleManifest();
    const tool = present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]');
    const toolRequiring = (required: string[]) => ({
      ...raw,
      tools: [{ ...tool, parameters: { ...(tool['parameters'] as object), required } }],
    });
    const names = ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf'];
    expect(names.map((n) => [refused(requiring([n])).message, refused(toolRequiring([n])).message])).toEqual(
      names.map(() => [
        'module fixture_cli: commands[0].required: must list arguments it declares',
        'module fixture_tool: tools[0].parameters: parameters.required must list properties it declares',
      ]),
    );
    expect(
      present(offeredTools(parseModuleManifest(requiring(['name']), 'm'))[0], 'tools[0]').parameters.required,
    ).toEqual(['name']);
    expect(
      present(offeredTools(parseModuleManifest(toolRequiring(['word']), 'm'))[0], 'tools[0]').parameters.required,
    ).toEqual(['word']);
  });

  it("takes a ToolModule integer parameter's maximum as its minimum is, offers both, and names one on a string or a boolean, one not a number, and one below its minimum (the cleanup review's R2-SEM-104)", () => {
    const raw = toolModuleManifest();
    const tool = present((raw['tools'] as Record<string, unknown>[])[0], 'tools[0]');
    /** The fixture ToolModule with a `limit` parameter of `limit`'s schema beside its `word`. */
    const withLimit = (limit: Record<string, unknown>): Record<string, unknown> => ({
      ...raw,
      tools: [
        {
          ...tool,
          parameters: {
            type: 'object',
            properties: { word: { type: 'string', description: 'The word' }, limit },
            required: ['word'],
          },
        },
      ],
    });
    const parameters = (limit: Record<string, unknown>) => ({
      type: 'object',
      properties: { word: { type: 'string', description: 'The word' }, limit },
      required: ['word'],
    });
    const parsed = parseModuleManifest(
      withLimit({ type: 'integer', minimum: 1, maximum: 5, description: 'How many' }),
      'm',
    );
    expect(parsed).toStrictEqual({
      ...TOOL_MODULE,
      tools: [
        { ...LOOKUP, parameters: parameters({ type: 'integer', minimum: 1, maximum: 5, description: 'How many' }) },
      ],
    });
    expect(offeredTools(parsed)).toStrictEqual([
      { ...LOOKUP, parameters: parameters({ type: 'integer', minimum: 1, maximum: 5, description: 'How many' }) },
    ]);
    // A maximum alone, one equal to its minimum, and one on a number are taken too.
    expect(
      [
        { type: 'integer', maximum: 5 },
        { type: 'integer', minimum: 3, maximum: 3 },
        { type: 'number', minimum: 0.5, maximum: 0.75 },
      ].map((limit) => present(offeredTools(parseModuleManifest(withLimit(limit), 'm'))[0], 'tools[0]').parameters),
    ).toStrictEqual([
      parameters({ type: 'integer', maximum: 5 }),
      parameters({ type: 'integer', minimum: 3, maximum: 3 }),
      parameters({ type: 'number', minimum: 0.5, maximum: 0.75 }),
    ]);
    const FIELD = 'tools[0].parameters';
    const AT = `module fixture_tool: ${FIELD}: parameters.properties.limit.maximum`;
    expect({
      string: refusal(withLimit({ type: 'string', maximum: 5 })),
      boolean: refusal(withLimit({ type: 'boolean', maximum: 5 })),
      text: refusal(withLimit({ type: 'integer', maximum: '5' })),
      below: refusal(withLimit({ type: 'integer', minimum: 5, maximum: 4 })),
    }).toStrictEqual({
      string: TOOL(FIELD, `${AT} must be a number, on an integer or number`),
      boolean: TOOL(FIELD, `${AT} must be a number, on an integer or number`),
      text: TOOL(FIELD, `${AT} must be a number, on an integer or number`),
      below: TOOL(FIELD, `${AT} must be at least its minimum, 5`),
    });
  });
});

describe('job commands and the job argument (docs/plans/archive/resource-scheduler.md R14, R15; A13)', () => {
  type Raw = Record<string, unknown>;
  const FILES = [
    'team.json',
    'python/train/requirements.lock',
    'python/train/licences.json',
    'python/train/serve.py',
    'python/train/job.py',
    'python/box/requirements.lock',
    'python/box/licences.json',
  ];

  /** The build notes' manifest: a host environment `train` with a job entry, its `train` and `fuse` jobs, and a container environment `box`. */
  function pack(): Raw {
    return {
      id: 'model_training',
      kind: 'TeamPack',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      python: [
        {
          id: 'train',
          mode: 'host',
          python: '3.14',
          lock: 'python/train/requirements.lock',
          licences: 'python/train/licences.json',
          memoryGiB: 4,
          serve: { entry: 'python/train/serve.py' },
          job: { entry: 'python/train/job.py' },
        },
        {
          id: 'box',
          mode: 'container',
          python: '3.14',
          lock: 'python/box/requirements.lock',
          licences: 'python/box/licences.json',
        },
      ],
      commands: [
        {
          name: 'train',
          env: 'train',
          description: 'Trains.',
          classes: [],
          timeoutMs: 64_800_000,
          prefix: [],
          fixed: [],
          job: { gpu: true, resumable: true, diskGiB: 40, floorGiB: 24, peakGiB: 330.0 },
          arguments: {
            data: { type: 'path', mode: 'read', recursive: true, description: 'The data.' },
          },
        },
        {
          name: 'fuse',
          env: 'train',
          description: 'Fuses.',
          classes: [],
          timeoutMs: 7_200_000,
          prefix: [],
          fixed: [],
          job: { gpu: true, resumable: false, diskGiB: 40, floorGiB: 24, peakGiB: 60.0 },
          arguments: { adapter: { type: 'job', command: 'train', description: 'The adapter.' } },
        },
      ],
      files: Object.fromEntries(FILES.map((path) => [path, sha256(path)])),
    };
  }

  const python = (raw: Raw, i: number): Raw => present((raw['python'] as Raw[])[i], `python[${String(i)}]`);
  const command = (raw: Raw, i: number): Raw => present((raw['commands'] as Raw[])[i], `commands[${String(i)}]`);
  const job = (raw: Raw, i: number): Raw => command(raw, i)['job'] as Raw;
  function refusal(change: (raw: Raw) => void): string {
    const raw = pack();
    change(raw);
    return refused(raw).message;
  }

  it("loads the build notes' manifest: the environment's job entry, each command's job, and the job argument", () => {
    const manifest = parseModuleManifest(pack(), 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(manifest.python[0]?.job).toEqual({ entry: 'python/train/job.py' });
    expect(manifest.python[1]?.job).toBeUndefined();
    expect(manifest.commands.map((c) => c.job)).toEqual([
      { gpu: true, resumable: true, diskGiB: 40, floorGiB: 24, peakGiB: 330 },
      { gpu: true, resumable: false, diskGiB: 40, floorGiB: 24, peakGiB: 60 },
    ]);
    expect(manifest.commands[1]?.arguments['adapter']).toEqual({
      type: 'job',
      command: 'train',
      description: 'The adapter.',
    });
  });

  it('loads a floorGiB above the peak, and a job command bounded at 259,200,000 ms', () => {
    const raw = pack();
    Object.assign(job(raw, 1), { floorGiB: 200, peakGiB: 0.5 });
    command(raw, 0)['timeoutMs'] = 259_200_000;
    const manifest = parseModuleManifest(raw, 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(manifest.commands[0]?.timeoutMs).toBe(259_200_000);
    expect(manifest.commands[1]?.job).toEqual({
      gpu: true,
      resumable: false,
      diskGiB: 40,
      floorGiB: 200,
      peakGiB: 0.5,
    });
  });

  it('refuses 259,200,001 ms for a job command, and 21,600,001 ms for any other', () => {
    expect(refusal((raw) => (command(raw, 0)['timeoutMs'] = 259_200_001))).toBe(
      'module model_training: commands[0].timeoutMs: must be an integer in 1..259200000',
    );
    expect(
      refusal((raw) => {
        delete command(raw, 0)['job'];
        command(raw, 0)['timeoutMs'] = 21_600_001;
        command(raw, 1)['arguments'] = {};
      }),
    ).toBe('module model_training: commands[0].timeoutMs: must be an integer in 1..21600000');
  });

  it.each([
    ['gpu', 'commands[0].job.gpu: missing'],
    ['resumable', 'commands[0].job.resumable: missing'],
    ['diskGiB', 'commands[0].job.diskGiB: missing'],
    ['floorGiB', 'commands[0].job.floorGiB: missing'],
    ['peakGiB', 'commands[0].job.peakGiB: is required: the command has no ladder (R14)'],
  ])('refuses a job without its required %s, naming the field', (key, message) => {
    const without = (raw: Raw): void => {
      command(raw, 0)['job'] = Object.fromEntries(Object.entries(job(raw, 0)).filter(([k]) => k !== key));
    };
    expect(refusal(without)).toBe(`module model_training: ${message}`);
  });

  it.each([
    ['an unknown key', (raw: Raw) => (job(raw, 0)['priority'] = 1), 'commands[0].job.priority: unknown field'],
    [
      'diskGiB 4097',
      (raw: Raw) => (job(raw, 0)['diskGiB'] = 4_097),
      'commands[0].job.diskGiB: must be an integer in 0..4096',
    ],
    [
      'floorGiB 0',
      (raw: Raw) => (job(raw, 0)['floorGiB'] = 0),
      'commands[0].job.floorGiB: must be an integer in 1..256',
    ],
    [
      'floorGiB 257',
      (raw: Raw) => (job(raw, 0)['floorGiB'] = 257),
      'commands[0].job.floorGiB: must be an integer in 1..256',
    ],
    [
      'peakGiB 1024.1',
      (raw: Raw) => (job(raw, 0)['peakGiB'] = 1_024.1),
      'commands[0].job.peakGiB: must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'peakGiB 0',
      (raw: Raw) => (job(raw, 0)['peakGiB'] = 0),
      'commands[0].job.peakGiB: must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'peakGiB with two decimals',
      (raw: Raw) => (job(raw, 0)['peakGiB'] = 9.65),
      'commands[0].job.peakGiB: must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'a job in an environment without job.entry',
      (raw: Raw) => delete python(raw, 0)['job'],
      'commands[0].job: environment "train" declares no job.entry, so none of its commands is a job (R14)',
    ],
    [
      'a job in a container environment',
      (raw: Raw) => {
        Object.assign(command(raw, 0), { env: 'box', prefix: ['python', 'x.py'] });
      },
      'commands[0].job: a command of container environment "box" is not a job (R14)',
    ],
    [
      "a container environment's job entry",
      (raw: Raw) => (python(raw, 1)['job'] = { entry: 'python/train/job.py' }),
      'python[1].job: a container environment runs no job (docs/plans/archive/resource-scheduler.md R14)',
    ],
    [
      'a job entry not in files',
      (raw: Raw) => (python(raw, 0)['job'] = { entry: 'python/train/other.py' }),
      'python[0].job.entry: "python/train/other.py" is not in files',
    ],
    [
      'consequential classes on a job command',
      (raw: Raw) => (command(raw, 0)['classes'] = ['consequential']),
      'commands[0].classes',
    ],
    [
      'a job argument on a command that is no job',
      (raw: Raw) => {
        delete command(raw, 1)['job'];
        command(raw, 1)['timeoutMs'] = 60_000;
      },
      'commands[1].arguments.adapter: is a job argument, and fuse is not a job (R15)',
    ],
    [
      'a job argument naming a command that is no job',
      (raw: Raw) => (((command(raw, 1)['arguments'] as Raw)['adapter'] as Raw)['command'] = 'nothing'),
      'commands[1].arguments.adapter.command: "nothing" is not a job command of this pack (R15)',
    ],
  ])('refuses %s, naming the field', (_case, change, message) => {
    expect(refusal(change)).toContain(`module model_training: ${message}`);
  });

  // model-training-team Answered 27, resource-scheduler Answered 15: a host environment may run only jobs.
  it('loads a host environment with job.entry and no serve, which names no server and declares no memoryGiB (Answered 17)', () => {
    const raw = pack();
    delete python(raw, 0)['serve'];
    delete python(raw, 0)['memoryGiB'];
    const manifest = parseModuleManifest(raw, 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(manifest.python[0]).toEqual({
      id: 'train',
      mode: 'host',
      python: '3.14',
      lock: 'python/train/requirements.lock',
      licences: 'python/train/licences.json',
      job: { entry: 'python/train/job.py' },
    });
  });

  // resource-scheduler Answered 17: nothing is counted that no process holds; each job is counted when it starts.
  it('refuses memoryGiB on a host environment with no server, naming the field (resource-scheduler Answered 17, A30)', () => {
    expect(refusal((raw) => delete python(raw, 0)['serve'])).toBe(
      'module model_training: python[0].memoryGiB: an environment that runs jobs alone starts no server, so it declares no memoryGiB; each of its jobs is counted when it starts (resource-scheduler R14)',
    );
  });

  it("a laddered job command of an environment with no server loads with no memoryGiB, its floor 0; with a server the ladders' floor still binds (Answered 17, A30)", () => {
    /** Both jobs laddered over `pipeline`, the least rung 10 GiB: the job's peak is then its called rung's (R14). */
    const laddered = (raw: Raw): void => {
      for (const i of [0, 1]) {
        const c = command(raw, i);
        delete (c['job'] as Raw)['peakGiB'];
        (c['arguments'] as Raw)['pipeline'] = { type: 'enum', values: ['s', 'l'], description: 'The pipeline.' };
        c['ladder'] = {
          argument: 'pipeline',
          default: 's',
          rungs: [
            { value: 's', peakGiB: 10, benchmarkSeconds: 60, steps: 1, summary: 'small', models: [] },
            { value: 'l', peakGiB: 80, benchmarkSeconds: 600, steps: 1, summary: 'large', models: [] },
          ],
        };
      }
    };
    expect(refusal(laddered)).toContain(
      "module model_training: python[0].memoryGiB: is 4, and must be the ladders' floor 10",
    );
    const raw = pack();
    laddered(raw);
    delete python(raw, 0)['serve'];
    delete python(raw, 0)['memoryGiB'];
    const manifest = parseModuleManifest(raw, 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect([manifest.python[0]?.memoryGiB, manifest.commands.map((c) => c.ladder?.default)]).toEqual([
      undefined,
      ['s', 's'],
    ]);
  });

  it('still requires memoryGiB on a host environment with a server, naming the field', () => {
    expect(refusal((raw) => delete python(raw, 0)['memoryGiB'])).toContain(
      'module model_training: python[0].memoryGiB',
    );
  });

  it('refuses a command that is no job in a host environment with no server, naming its job field', () => {
    expect(
      refusal((raw) => {
        delete python(raw, 0)['serve'];
        delete python(raw, 0)['memoryGiB'];
        delete command(raw, 1)['job'];
        command(raw, 1)['timeoutMs'] = 60_000;
        command(raw, 1)['arguments'] = {};
      }),
    ).toBe(
      'module model_training: commands[1].job: is required: environment "train" runs no server, so each of its commands is a job (R14)',
    );
  });

  it('still refuses a host environment with neither serve nor job.entry, naming serve', () => {
    expect(
      refusal((raw) => {
        delete python(raw, 0)['serve'];
        delete python(raw, 0)['job'];
        command(raw, 0)['job'] = undefined;
        command(raw, 1)['job'] = undefined;
      }),
    ).toBe('module model_training: python[0].serve: a host environment names the pack code its server runs (R7)');
  });

  it("refuses a laddered job's own peakGiB, and takes its rung's", () => {
    const ladder = (raw: Raw): void => {
      python(raw, 0)['memoryGiB'] = 60;
      Object.assign(command(raw, 1), {
        arguments: {
          adapter: { type: 'job', command: 'train', description: 'The adapter.' },
          size: { type: 'enum', values: ['s'], description: 'The rung.' },
        },
        ladder: {
          argument: 'size',
          default: 's',
          rungs: [{ value: 's', peakGiB: 60, benchmarkSeconds: 9, steps: 1, summary: 's: one rung', models: [] }],
        },
      });
      Object.assign(command(raw, 0), {
        arguments: { size: { type: 'enum', values: ['s'], description: 'The rung.' } },
        ladder: {
          argument: 'size',
          default: 's',
          rungs: [{ value: 's', peakGiB: 60, benchmarkSeconds: 9, steps: 1, summary: 's: one rung', models: [] }],
        },
      });
      delete job(raw, 0)['peakGiB'];
    };
    expect(refusal(ladder)).toBe(
      "module model_training: commands[1].job.peakGiB: a laddered job's peak is its called rung's peakGiB, so it declares none (R14)",
    );
    const raw = pack();
    ladder(raw);
    delete job(raw, 1)['peakGiB'];
    const manifest = parseModuleManifest(raw, 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(manifest.commands.map((c) => c.job)).toEqual([
      { gpu: true, resumable: true, diskGiB: 40, floorGiB: 24 },
      { gpu: true, resumable: false, diskGiB: 40, floorGiB: 24 },
    ]);
  });

  it('offers a job argument as a string, and refuses it in an ordinary call', async () => {
    const manifest = parseModuleManifest(pack(), 'module.json');
    const fuse = offeredTools(manifest).find((t) => t.name === 'fuse');
    expect(fuse?.parameters.properties['adapter']).toEqual({ type: 'string', description: 'The adapter.' });
    const { buildArguments } = await import('../../src/daemon/modules/arguments.js');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    expect(buildArguments(present(manifest.commands[1], 'fuse'), { adapter: '9f3c2a7b1d4e5f60' })).toEqual({
      ok: false,
      field: 'adapter',
      problem: 'is a job argument: it is given to a job, started with jobs',
    });
  });

  it("at a job's start, a job argument is a job id kept apart from the argv; anything else is refused (R15, R16)", async () => {
    const manifest = parseModuleManifest(pack(), 'module.json');
    if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
    const { buildArguments } = await import('../../src/daemon/modules/arguments.js');
    const fuse = present(manifest.commands[1], 'fuse');
    expect(buildArguments(fuse, { adapter: '9f3c2a7b1d4e5f60' }, new Map(), { forJob: true })).toEqual({
      ok: true,
      argv: [],
      paths: [],
      jobs: [{ name: 'adapter', id: '9f3c2a7b1d4e5f60', command: 'train' }],
    });
    for (const bad of ['9F3C2A7B1D4E5F60', '9f3c', 42, '../9f3c2a7b1d4e5f'])
      expect(buildArguments(fuse, { adapter: bad }, new Map(), { forJob: true })).toEqual({
        ok: false,
        field: 'adapter',
        problem: 'must be a job id: 16 lower-case hex characters',
      });
  });

  // model-training-team Answered 93: a host job environment may declare the catalogue models its jobs are given.
  describe("a host job environment's models (model-training-team Answered 93)", () => {
    it('loads a declared list, in its order, and leaves it out when absent', () => {
      const raw = pack();
      python(raw, 0)['models'] = ['qwen3-8b-q4_k_m', 'a.b_c-1'];
      const manifest = parseModuleManifest(raw, 'module.json');
      if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
      expect(manifest.python[0]?.models).toEqual(['qwen3-8b-q4_k_m', 'a.b_c-1']);
      const bare = parseModuleManifest(pack(), 'module.json');
      if (bare.kind !== 'TeamPack') throw new Error('not a pack');
      expect(bare.python[0]).not.toHaveProperty('models');
    });

    it.each([
      [
        'an id that is no catalogue id',
        (raw: Raw) => (python(raw, 0)['models'] = ['Qwen3']),
        'python[0].models: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice',
      ],
      [
        'an id named twice',
        (raw: Raw) => (python(raw, 0)['models'] = ['qwen3-8b-q4_k_m', 'qwen3-8b-q4_k_m']),
        'python[0].models: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice',
      ],
      [
        'an empty list',
        (raw: Raw) => (python(raw, 0)['models'] = []),
        'python[0].models: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice',
      ],
      [
        'nine ids',
        (raw: Raw) => (python(raw, 0)['models'] = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']),
        'python[0].models: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice',
      ],
      [
        'a string for the list',
        (raw: Raw) => (python(raw, 0)['models'] = 'qwen3-8b-q4_k_m'),
        'python[0].models: must be a list of 1 to 8 catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/, none twice',
      ],
      [
        'a host environment with no job entry',
        (raw: Raw) => {
          delete python(raw, 0)['job'];
          delete command(raw, 0)['job'];
          delete command(raw, 1)['job'];
          command(raw, 0)['timeoutMs'] = 60_000;
          command(raw, 1)['timeoutMs'] = 60_000;
          command(raw, 1)['arguments'] = {};
          python(raw, 0)['models'] = ['qwen3-8b-q4_k_m'];
        },
        "python[0].models: only a host environment that declares job.entry declares models: they are its jobs' (Answered 93)",
      ],
      [
        'a container environment',
        (raw: Raw) => (python(raw, 1)['models'] = ['qwen3-8b-q4_k_m']),
        'python[1].models: a container environment loads no catalogue model (Answered 93)',
      ],
    ])('refuses %s, naming python[i].models', (_name, change, message) => {
      expect(refusal(change)).toBe(`module model_training: ${message}`);
    });
  });

  // resource-scheduler Answered 18, model-training-team Answered 49: a list of succeeded jobs of one command.
  describe('the jobs argument (resource-scheduler R15a; Answered 18)', () => {
    const SETS = { type: 'jobs', command: 'train', min: 1, max: 64, description: 'The frozen sets.' };
    /** fuse's arguments become `sets` alone, or `sets` beside its `adapter` with `both`. */
    const withSets = (raw: Raw, sets: Raw = SETS, both = false): void => {
      const kept: Raw = both ? (command(raw, 1)['arguments'] as Raw) : {};
      command(raw, 1)['arguments'] = { ...kept, sets };
    };
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => i.toString(16).padStart(16, '0'));

    it('loads a jobs argument with its command, min and max, and offers it as a list of 1 to 64 strings', () => {
      const raw = pack();
      withSets(raw, { ...SETS, option: '--set' });
      const manifest = parseModuleManifest(raw, 'module.json');
      if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
      expect(manifest.commands[1]?.arguments['sets']).toEqual({
        type: 'jobs',
        command: 'train',
        min: 1,
        max: 64,
        option: '--set',
        description: 'The frozen sets.',
      });
      expect(offeredTools(manifest).find((t) => t.name === 'fuse')?.parameters.properties['sets']).toEqual({
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 64,
        description: 'The frozen sets.',
      });
    });

    it.each([
      ['a min of 0', { min: 0 }, 'commands[1].arguments.sets.min: must be an integer in 1..64'],
      [
        'a max of 65, past the bound',
        { max: 65 },
        'commands[1].arguments.sets.max: must be an integer in 1..64, at least min',
      ],
      [
        'a max below its min',
        { min: 3, max: 2 },
        'commands[1].arguments.sets.max: must be an integer in 3..64, at least min',
      ],
      ['no command', { command: undefined }, 'commands[1].arguments.sets.command: missing'],
      [
        'a command that is no job',
        { command: 'nothing' },
        'commands[1].arguments.sets.command: "nothing" is not a job command of this pack (R15)',
      ],
      ['a mode', { mode: 'read' }, 'commands[1].arguments.sets.mode: unknown field'],
    ])('refuses %s, naming the field', (_case, change, message) => {
      const sets: Raw = { ...SETS, ...change };
      if ('command' in change && change.command === undefined) delete sets['command'];
      expect(
        refusal((raw) => {
          withSets(raw, sets);
        }),
      ).toContain(`module model_training: ${message}`);
    });

    it('refuses a jobs argument outside a pack, as a type it may not declare', () => {
      const p = pluginManifest();
      const command0 = present(p['commands'] as Raw[], 'commands')[0] as Raw;
      expect(refused({ ...p, commands: [{ ...command0, arguments: { sets: SETS } }] }).message).toBe(
        'module fixture_cli: commands[0].arguments.sets.type: must be one of enum, integer, string, remote, path, paths',
      );
    });

    it('refuses a jobs argument on a command that is no job', () => {
      expect(
        refusal((raw) => {
          command(raw, 1)['arguments'] = { sets: SETS };
          delete command(raw, 1)['job'];
          command(raw, 1)['timeoutMs'] = 60_000;
        }),
      ).toContain('module model_training: commands[1].arguments.sets: is a job argument, and fuse is not a job (R15)');
    });

    it('refuses it in an ordinary call, as a job argument is', async () => {
      const raw = pack();
      withSets(raw);
      const manifest = parseModuleManifest(raw, 'module.json');
      if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
      const { buildArguments } = await import('../../src/daemon/modules/arguments.js');
      expect(buildArguments(present(manifest.commands[1], 'fuse'), { sets: ids(2) })).toEqual({
        ok: false,
        field: 'sets',
        problem: 'is a job argument: it is given to a job, started with jobs',
      });
    });

    it("at a job's start, each id is kept apart with its place in the list; 64 load, 65 are refused naming the bound", async () => {
      const raw = pack();
      withSets(raw, SETS, true);
      const manifest = parseModuleManifest(raw, 'module.json');
      if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
      const { buildArguments } = await import('../../src/daemon/modules/arguments.js');
      const fuse = present(manifest.commands[1], 'fuse');
      expect(buildArguments(fuse, { adapter: '9f3c2a7b1d4e5f60', sets: ids(2) }, new Map(), { forJob: true })).toEqual({
        ok: true,
        argv: [],
        paths: [],
        jobs: [
          { name: 'adapter', id: '9f3c2a7b1d4e5f60', command: 'train' },
          { name: 'sets', id: '0000000000000000', command: 'train', index: 0 },
          { name: 'sets', id: '0000000000000001', command: 'train', index: 1 },
        ],
      });
      const adapter = '9f3c2a7b1d4e5f60';
      const all = buildArguments(fuse, { adapter, sets: ids(64) }, new Map(), { forJob: true });
      expect(all.ok && all.jobs?.map((j) => j.index)).toEqual([undefined, ...Array.from({ length: 64 }, (_, i) => i)]);
      expect(buildArguments(fuse, { adapter, sets: ids(65) }, new Map(), { forJob: true })).toEqual({
        ok: false,
        field: 'sets',
        problem: 'must be a list of 1 to 64 job ids, not 65',
      });
    });

    it.each([
      ['an empty list', [], 'must be a list of 1 to 64 job ids, not 0'],
      ['one id, not a list', '9f3c2a7b1d4e5f60', 'must be a list of 1 to 64 job ids'],
      [
        'an id in upper case',
        ['9f3c2a7b1d4e5f60', '9F3C2A7B1D4E5F60'],
        '[1] must be a job id: 16 lower-case hex characters',
      ],
      ['a number', [42], '[0] must be a job id: 16 lower-case hex characters'],
      [
        'an id twice',
        ['9f3c2a7b1d4e5f60', '0000000000000001', '9f3c2a7b1d4e5f60'],
        '[2] is the job [0] names: each job is given once',
      ],
    ])("refuses %s at a job's start, naming the item", async (_case, value, problem) => {
      const raw = pack();
      withSets(raw);
      const manifest = parseModuleManifest(raw, 'module.json');
      if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
      const { buildArguments } = await import('../../src/daemon/modules/arguments.js');
      expect(
        buildArguments(present(manifest.commands[1], 'fuse'), { sets: value }, new Map(), { forJob: true }),
      ).toEqual({ ok: false, field: 'sets', problem });
    });
  });
});

describe('a ToolModule\'s capability (docs/plans/chat.md, "Capabilities")', () => {
  const SECRET = { kind: 'secret', name: 'SEARCH_KEY', label: 'Search key', help: 'From your account.' };
  const CAPABILITY = {
    id: 'web-search',
    title: 'Web search',
    enables: 'Search the web.',
    offWords: 'Web search is off on this server.',
    settings: [SECRET],
    test: { tool: 'search', arguments: { word: 'news' }, label: 'Test the key', says: 'One search.' },
  };
  const withCapability = (capability: unknown) => cloudToolManifest({ capability });

  it('reads a capability, its fields and its test', () => {
    const manifest = parseModuleManifest(withCapability(CAPABILITY), 'm');
    expect(manifest.kind === 'ToolModule' ? manifest.capability : undefined).toEqual({
      ...CAPABILITY,
      settings: [SECRET],
    });
  });

  it.each([
    ['an id that is not lower-case words', { ...CAPABILITY, id: 'Web_Search' }, 'capability.id'],
    [
      'a field of a secret the module does not declare',
      { ...CAPABILITY, settings: [{ ...SECRET, name: 'OTHER' }] },
      'capability.settings[0].name',
    ],
    ['no field for a secret it declares', { ...CAPABILITY, settings: [] }, 'capability.settings'],
    [
      'a limit on a module with no meter',
      {
        ...CAPABILITY,
        settings: [
          SECRET,
          {
            kind: 'limit',
            cap: 'day',
            label: 'Per day',
            unit: 'search',
            units: 'searches',
            min: 0,
            max: 10,
            step: 1,
            default: 5,
          },
        ],
      },
      'capability.settings[1]',
    ],
    [
      'a test of a tool it does not have',
      { ...CAPABILITY, test: { ...CAPABILITY.test, tool: 'other' } },
      'capability.test.tool',
    ],
    ['a field of its own', { ...CAPABILITY, colour: 'red' }, 'capability.colour'],
  ])('refuses %s, naming the field', (_, capability, field) => {
    expect(refusal(withCapability(capability)).field).toBe(field);
  });

  /** The tree's Tavily with its capability changed by `change`: a metered module with limits to hold. */
  const tavilyWith = (change: (capability: Record<string, unknown>) => Record<string, unknown>): unknown => {
    const raw = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../modules/tavily/module.json'), 'utf8'),
    ) as Record<string, unknown>;
    return { ...raw, capability: change(raw['capability'] as Record<string, unknown>) };
  };
  const withMonth = (month: Record<string, unknown>) =>
    tavilyWith((capability) => ({
      ...capability,
      settings: (capability['settings'] as Record<string, unknown>[]).map((field) =>
        field['cap'] === 'month' ? { ...field, ...month } : field,
      ),
    }));

  it.each([
    [
      'a limit whose most passes the approved cap at its price (review m3)',
      withMonth({ max: 3_150 }),
      'capability.settings[3].max',
    ],
    [
      'a limit whose range is no whole number of steps (review m2)',
      withMonth({ max: 3_120, step: 25 }),
      'capability.settings[3].max',
    ],
    ['a default between steps', withMonth({ default: 1_010 }), 'capability.settings[3].default'],
    [
      'a test whose arguments its tool refuses (review m3)',
      tavilyWith((capability) => ({ ...capability, test: { ...(capability['test'] as object), arguments: { q: 1 } } })),
      'capability.test.arguments',
    ],
  ])('refuses %s', (_, raw, field) => {
    expect(refusal(raw, 'tavily').field).toBe(field);
  });

  it("holds the tree's Tavily to a capability with a field for its key and each of the meter's caps", () => {
    const raw = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../modules/tavily/module.json'), 'utf8'),
    ) as unknown;
    const tavily = parseModuleManifest(raw, 'modules/tavily/module.json', 'tavily');
    const capability = tavily.kind === 'ToolModule' ? tavily.capability : undefined;
    expect(capability?.settings.map((f) => (f.kind === 'secret' ? f.name : f.cap))).toEqual([
      'TAVILY_API_KEY',
      'conversation',
      'day',
      'month',
    ]);
    expect(capability?.test?.arguments).toEqual({ query: "today's news headlines", max_results: 5 });
  });
});

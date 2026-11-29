// A pack command's `engineTool` argument (docs/plans/archive/model-builds.md R26, R27; A28, A29): what the manifest's parser
// admits and refuses — the argument itself, where it may stand, and a pack's own `engines/` files — and how
// buildArguments places the absolute path the daemon supplies, refusing a call that supplies one. Which engines an
// argument may name, and the engine files' own rules, are read where the engines are (tests/unit/engines.test.ts).

import { describe, expect, it } from 'vitest';

import { buildArguments } from '../../src/daemon/modules/arguments.js';
import { present } from '../../src/shared/assert-present.js';
import {
  ManifestInvalid,
  offeredTools,
  parseModuleManifest,
  type CommandDeclaration,
} from '../../src/shared/modules.js';
import { pluginManifest, sha256 } from '../helpers/modules.js';

type Raw = Record<string, unknown>;

const QUANTIZER = '/Users/u/.simplyautonomous/harness/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize';

/** The host environment's memory, and the command's bound: any values the parser admits. */
const MEMORY_GIB = 4;
const TIMEOUT_MS = 3_600_000;

const FILES = [
  'team.json',
  'python/quant/requirements.lock',
  'python/quant/licences.json',
  'python/quant/serve.py',
  'python/box/requirements.lock',
  'python/box/licences.json',
];

/** A pack whose host environment `quant` runs `quantise`, which names the harness's quantiser by one argument. */
function pack(): Raw {
  return {
    id: 'trainer',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'quant',
        mode: 'host',
        python: '3.14',
        lock: 'python/quant/requirements.lock',
        licences: 'python/quant/licences.json',
        memoryGiB: MEMORY_GIB,
        serve: { entry: 'python/quant/serve.py' },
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
        name: 'quantise',
        env: 'quant',
        description: 'Quantises a model.',
        classes: [],
        timeoutMs: TIMEOUT_MS,
        prefix: [],
        fixed: [],
        arguments: {
          input: { type: 'path', mode: 'read', description: 'The model.' },
          quantizer: {
            type: 'engineTool',
            engine: 'llama-cpp-1.0.0',
            tool: 'quantize',
            option: '--quantizer',
            description: 'The quantiser.',
          },
          type: { type: 'enum', values: ['Q4_K_M', 'Q8_0'], description: 'The type.' },
        },
      },
    ],
    files: Object.fromEntries(FILES.map((path) => [path, sha256(path)])),
  };
}

const command = (raw: Raw): Raw => present((raw['commands'] as Raw[])[0], 'commands[0]');
const argumentsOf = (raw: Raw): Raw => command(raw)['arguments'] as Raw;
const quantizer = (raw: Raw): Raw => argumentsOf(raw)['quantizer'] as Raw;
const files = (raw: Raw): Raw => raw['files'] as Raw;

function refusal(change: (raw: Raw) => void, start: () => Raw = pack): string {
  const raw = start();
  change(raw);
  try {
    parseModuleManifest(raw, 'module.json');
  } catch (error) {
    if (error instanceof ManifestInvalid) return error.message;
    throw error;
  }
  throw new Error('the manifest parsed');
}

function declaration(raw: Raw = pack()): CommandDeclaration {
  const manifest = parseModuleManifest(raw, 'module.json');
  if (manifest.kind !== 'TeamPack') throw new Error('not a pack');
  return present(manifest.commands[0], 'commands[0]');
}

/** The pack, shipping its own engine `tools-1.0.0`, named by the argument, with its record. */
function withPackEngine(raw: Raw = pack()): Raw {
  const [first, ...rest] = raw['commands'] as Raw[];
  const named = { ...present(first, 'commands[0]') };
  named['arguments'] = { ...argumentsOf(raw), quantizer: { ...quantizer(raw), engine: 'tools-1.0.0' } };
  return {
    ...raw,
    commands: [named, ...rest],
    files: {
      ...files(raw),
      'engines/tools-1.0.0.json': sha256('engine'),
      'engines/analyses/tools-1.0.0.md': sha256('record'),
    },
  };
}

describe('the engineTool argument in a pack manifest (model-builds R26, A28)', () => {
  it('engineTool: parses, is not required by default, and is not offered to the model', () => {
    const parsed = declaration();
    expect(parsed.arguments['quantizer']).toEqual({
      type: 'engineTool',
      engine: 'llama-cpp-1.0.0',
      tool: 'quantize',
      option: '--quantizer',
      description: 'The quantiser.',
    });
    expect(parsed.required).toEqual(['input', 'type']);
    const manifest = parseModuleManifest(pack(), 'module.json');
    expect(present(offeredTools(manifest)[0], 'the offered tool').parameters).toEqual({
      type: 'object',
      properties: {
        input: { type: 'string', description: 'The model.' },
        type: { type: 'string', enum: ['Q4_K_M', 'Q8_0'], description: 'The type.' },
      },
      required: ['input', 'type'],
    });
  });

  it('engineTool: "convert" parses; "server", "bench" and a missing tool are refused naming it', () => {
    const raw = pack();
    quantizer(raw)['tool'] = 'convert';
    expect(declaration(raw).arguments['quantizer']).toMatchObject({ type: 'engineTool', tool: 'convert' });
    const rule = 'module trainer: commands[0].arguments.quantizer.tool: must be "quantize" or "convert"';
    expect(refusal((r) => (quantizer(r)['tool'] = 'server'))).toBe(rule);
    expect(refusal((r) => (quantizer(r)['tool'] = 'bench'))).toBe(rule);
    expect(
      refusal((r) => {
        delete quantizer(r)['tool'];
      }),
    ).toBe('module trainer: commands[0].arguments.quantizer.tool: missing');
  });

  it('engineTool: an engine outside the id pattern, a repository, a commit or an unknown key is refused naming it', () => {
    expect(refusal((r) => (quantizer(r)['engine'] = 'Llama'))).toBe(
      'module trainer: commands[0].arguments.quantizer.engine: "Llama" does not match /^[a-z0-9][a-z0-9._-]{0,63}$/',
    );
    expect(refusal((r) => (quantizer(r)['engine'] = 'ggml-org/llama.cpp'))).toBe(
      'module trainer: commands[0].arguments.quantizer.engine: "ggml-org/llama.cpp" does not match /^[a-z0-9][a-z0-9._-]{0,63}$/',
    );
    expect(refusal((r) => (quantizer(r)['commit'] = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28'))).toBe(
      'module trainer: commands[0].arguments.quantizer.commit: unknown field',
    );
  });

  it('engineTool: listed in required is refused, since the daemon supplies its value and a call never does', () => {
    expect(refusal((r) => (command(r)['required'] = ['input', 'quantizer']))).toBe(
      'module trainer: commands[0].required: "quantizer" is an engineTool argument, whose value the daemon supplies and a call never does (model-builds R26)',
    );
  });

  it("engineTool: a container environment's command is refused, since the path names a file of this host", () => {
    expect(
      refusal((r) => {
        command(r)['env'] = 'box';
        command(r)['prefix'] = ['python3'];
      }),
    ).toBe(
      "module trainer: commands[0].arguments.quantizer: an engineTool argument stands only in a host environment's command: its value is a path on this host (model-builds R26)",
    );
  });

  it('engineTool: a CommandTool command is refused the type, which only a pack may declare', () => {
    const plugin = pluginManifest();
    const [first] = plugin['commands'] as Raw[];
    const withTool = {
      ...plugin,
      commands: [{ ...first, arguments: { quantizer: quantizer(pack()) } }],
    };
    // The whole message, not a part of it: a list that went on to name job or engineTool would fail (R1-ASSERT-002).
    const refused = (() => {
      try {
        parseModuleManifest(withTool, 'module.json');
      } catch (error) {
        return (error as Error).message;
      }
      return 'it parsed';
    })();
    expect(refused).toBe(
      'module fixture_cli: commands[0].arguments.quantizer.type: must be one of enum, integer, string, remote, path, paths',
    );
  });
});

describe("a pack's own engine files in the manifest (model-builds R27, A29)", () => {
  it('pack engine: engines/<id>.json and its record, named by an engineTool argument, parse', () => {
    expect(declaration(withPackEngine()).arguments['quantizer']).toMatchObject({ engine: 'tools-1.0.0' });
  });

  it('pack engine: an engine file no engineTool argument names is refused naming the file and the rule', () => {
    expect(refusal((r) => (quantizer(r)['engine'] = 'llama-cpp-1.0.0'), withPackEngine)).toBe(
      'module trainer: files["engines/tools-1.0.0.json"]: is named by no engineTool argument of this pack (model-builds R27)',
    );
  });

  it('pack engine: an engine file without its record, or a record without its file, is refused naming it', () => {
    expect(
      refusal((r) => {
        delete files(r)['engines/analyses/tools-1.0.0.md'];
      }, withPackEngine),
    ).toBe(
      'module trainer: files["engines/tools-1.0.0.json"]: its record engines/analyses/tools-1.0.0.md is not in files (model-builds R27)',
    );
    expect(
      refusal((r) => {
        delete files(r)['engines/tools-1.0.0.json'];
      }, withPackEngine),
    ).toBe(
      'module trainer: files["engines/analyses/tools-1.0.0.md"]: its engine engines/tools-1.0.0.json is not in files (model-builds R27)',
    );
  });

  it('pack engine: any other file under engines/ is refused naming it', () => {
    const paths = ['engines/README.md', 'engines/x/tools-1.0.0.json', 'engines/Tools.json'];
    expect(
      paths.map((path) =>
        refusal((r) => {
          files(r)[path] = sha256(path);
        }),
      ),
    ).toEqual(
      paths.map(
        (path) =>
          `module trainer: files["${path}"]: a pack's engines/ holds only engines/<id>.json and engines/analyses/<id>.md (model-builds R27)`,
      ),
    );
  });
});

describe('buildArguments and an engineTool argument (model-builds R26, A28)', () => {
  const tools = new Map([['quantizer', QUANTIZER]]);

  it("engineTool: the absolute path the daemon supplies stands at the argument's place, after its option", () => {
    expect(buildArguments(declaration(), { input: '/channel/model.gguf', type: 'Q4_K_M' }, tools)).toEqual({
      ok: true,
      argv: ['/channel/model.gguf', '--quantizer', QUANTIZER, 'Q4_K_M'],
      paths: [{ name: 'input', value: '/channel/model.gguf', mode: 'read', recursive: false }],
    });
  });

  it('engineTool: a call that supplies a value for the argument is refused, naming it', () => {
    expect(
      buildArguments(
        declaration(),
        { input: '/channel/model.gguf', type: 'Q4_K_M', quantizer: '/usr/bin/true' },
        tools,
      ),
    ).toEqual({
      ok: false,
      field: 'quantizer',
      problem: "is an engineTool argument: its value is the daemon's, never a call's (model-builds R26)",
    });
  });

  it('engineTool: a path the daemon did not supply is thrown, never a call run without its tool', () => {
    expect(() => buildArguments(declaration(), { input: '/channel/model.gguf', type: 'Q4_K_M' })).toThrow(
      new Error(
        "quantise's engineTool argument quantizer was given no path: the daemon resolves each before it builds a call",
      ),
    );
  });
});

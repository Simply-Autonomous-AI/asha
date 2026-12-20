// `parseRecipe`, `parseCatalogueEntry` (with `license.id` and `license.source` refused as
// `docs/plans/archive/licence-agreement.md` R8 and A8 say, and every module's catalogue entry parsed), `Definitions` ; since
// film-crew step 6 (2026-11-17, decision 48) an image manifest's `scripted`, only `true`, and a scripted image's
// recipe of 4 selected and 9 granted tools resolved, refused at 13 on any other image; a recipe naming neither `model`
// nor `modelLadder` read as naming no model, fixed to model null (stage-e2e G3)

import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  fixedRecipe,
  DefinitionError,
  Definitions,
  DocumentsNeedFileTools,
  ToolSelectionInvalid,
  UnknownImage,
  UnknownRecipe,
  TeamDefinitionError,
  parseCatalogueEntry,
  type HostedModelEntry,
  checkPersistence,
  parseRecipe,
  resolveTools,
} from '../../src/daemon/definitions/index.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import { TURN_OVERHEAD_MS } from '../../src/daemon/modules/index.js';
import { SAVE_FACTS, SAVE_PROCEDURES } from '../../images/memory/src/memory/extract.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  COMMON_TOOL_NAMES,
  ImageManifestInvalid,
  ModuleToolNameInvalid,
  moduleToolWireName,
  parseImageManifest,
  type ImageManifest,
} from '../../src/shared/tools.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { moduleCatalogueFiles } from '../helpers/tree-tables.js';

/** default-image's one image tool (docs/plans/archive/patterns-phase-2.md R7), as its image.json declares it. */
const HOLD_DECLARATION = {
  name: 'hold',
  description: 'Hold the question: this call waits until it is stopped and returns no result.',
  parameters: { type: 'object', properties: {} },
  class: 'files',
  timeoutMs: 60_000,
};

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
/** The longest license.id R8 allows (licence-agreement R8). */
const LICENCE_ID_MAX = 64;

/** The id pattern a definition's ids, images and catalogue ids match, as its refusals print it. */
const ID_RULE = '/^[a-z0-9][a-z0-9._-]*$/';

/** Every temporary root a test made, removed after it. */
const tempRoots: string[] = [];
afterEach(async () => {
  for (const dir of tempRoots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A new temporary folder, removed after the test. */
async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

/** Writes each file under `root`, an object as its JSON, making the folders it needs. */
async function write(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** What `run` threw; the test fails when it threw nothing. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw, and nothing was thrown');
}

/** What `promise` rejected with; the test fails when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection, and the promise resolved');
}

/** `error` is of exactly class `type` — no subclass, no sibling — and its message is exactly `message`. */
function expectError(error: unknown, type: new (...args: never[]) => Error, message: string): void {
  expect(error).toBeInstanceOf(type);
  expect((error as Error).constructor).toBe(type);
  expect((error as Error).message).toBe(message);
}

/** `error` is the filesystem's own error, rethrown as it is: a plain Error with this code, syscall and path. */
function expectErrno(error: unknown, errno: { code: string; syscall: string; path?: string }): void {
  expect((error as Error).constructor).toBe(Error);
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  expect({ code, syscall, path }).toEqual({ path: undefined, ...errno });
}

/** The message JSON.parse gives for `text`: the runtime's own words, which a "not valid JSON" problem carries. */
function jsonParseMessage(text: string): string {
  const error = thrownBy((): unknown => JSON.parse(text) as unknown);
  expect(error).toBeInstanceOf(SyntaxError);
  return (error as SyntaxError).message;
}

/** A ToolSelection whole, its allowed set sorted: what the welcome carries, the granted wire names, what the gateway accepts. */
function whole(selection: ReturnType<typeof resolveTools>): {
  selected: readonly string[];
  granted: readonly string[];
  allowed: string[];
} {
  return { selected: selection.selected, granted: selection.granted, allowed: [...selection.allowed].sort(byCodeUnit) };
}

/** A team pack's root (3d-modeler R3) at modules/<id>/ under `root`; the loader reads only its id and folder. */
function packAt(root: string, id: string): PackRoot {
  return {
    id,
    dir: join(root, 'modules', id),
    manifest: {
      id,
      version: '1.0.0',
      files: {},
      licence: { id: 'mit', url: 'https://example.com/LICENSE', read: '2026-10-26' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      kind: 'TeamPack',
      python: [],
      commands: [],
    },
  };
}

const validRecipe = {
  id: 'hello-world',
  image: 'default-image',
  description: 'Says things.',
  prompt: 'you say things.',
  model: 'm-1',
  startupTimeoutMs: 1000,
  messageTimeoutMs: 2000,
  chat: { temperature: 0 },
  tools: [] as string[],
};

/** A recipe as parseRecipe returns `raw`, a recipe naming none of the optional fields: each at its default. */
const withDefaults = (raw: Record<string, unknown>): Record<string, unknown> => ({
  ...raw,
  modelLadder: null,
  persist: [],
  embeddingModel: null,
  documents: [],
  modules: [],
  roots: [],
});

const validEntry = (): {
  kind: string;
  id: string;
  repo: string;
  revision: string;
  weights: string;
  files: { path: string; size: number; sha256: string }[];
  license: { id: string; source: string; verified: string };
  serve: { contextSize: number; residentPeakGiB?: number };
  chat: { [key: string]: unknown };
  toolCallStart?: string;
} => ({
  kind: 'chat',
  id: 'm-1',
  repo: 'Org/Model-GGUF',
  revision: 'a'.repeat(40),
  weights: 'model.gguf',
  files: [
    { path: 'model.gguf', size: 10, sha256: 'b'.repeat(64) },
    { path: 'LICENSE', size: 2, sha256: 'c'.repeat(64) },
  ],
  license: {
    id: 'apache-2.0',
    source: `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE`,
    verified: '2026-09-26',
  },
  serve: { contextSize: 2048, residentPeakGiB: 3.5 },
  chat: { temperature: 0.7 },
  toolCallStart: '<tool_call>\n',
});

describe('parseRecipe: model or modelLadder (docs/plans/archive/model-ladder.md R2, A2)', () => {
  const withoutModel = { ...validRecipe, model: undefined };
  it('reads modelLadder, its model null; a recipe naming a model has modelLadder null', () => {
    expect(parseRecipe({ ...withoutModel, modelLadder: 'coding' }, 'r.json')).toMatchObject({
      model: null,
      modelLadder: 'coding',
    });
    expect(parseRecipe(validRecipe, 'r.json')).toMatchObject({ model: 'm-1', modelLadder: null });
  });

  it('reads a recipe naming neither as naming no model, which fixes to model null (stage-e2e G3)', () => {
    const parsed = parseRecipe(withoutModel, 'r.json');
    const { model, modelLadder, ...fields } = parsed;
    expect([model, modelLadder]).toEqual([null, null]);
    expect(fixedRecipe(parsed)).toEqual({ ...fields, model: null, ladder: null });
  });

  it.each([
    [{ ...validRecipe, modelLadder: 'coding' }, 'names both model and modelLadder'],
    [{ ...withoutModel, modelLadder: 'other/coding' }, 'modelLadder "other/coding" does not match'],
  ])('refuses %j: %s', (raw, problem) => {
    expect(() => parseRecipe(raw, 'r.json')).toThrow(problem);
  });

  it('resolves a recipe naming a model to itself with ladder null; one naming a ladder has no model to fix', () => {
    const { model, modelLadder, ...fields } = parseRecipe(validRecipe, 'r.json');
    expect(modelLadder).toBeNull();
    expect(fixedRecipe(parseRecipe(validRecipe, 'r.json'))).toEqual({ ...fields, model, ladder: null });
    expect(() => fixedRecipe(parseRecipe({ ...withoutModel, modelLadder: 'coding' }, 'r.json'))).toThrow(
      'fixedRecipe: recipe hello-world names model ladder coding, not a model',
    );
  });
});

describe('parseRecipe', () => {
  it('returns every field of a valid recipe; with no embeddingModel, it has none', () => {
    expect(parseRecipe(validRecipe, 'r.json')).toEqual({
      ...validRecipe,
      modelLadder: null,
      persist: [],
      embeddingModel: null,
      documents: [],
      modules: [],
      roots: [],
    });
  });

  // extension-modules R20: a model is a catalogue id, or a provider model `<module>/<name>` (module up to 32
  // characters, name up to 64).
  it('reads a model and an embeddingModel as a catalogue id or a provider model, and refuses any other', () => {
    const longest = `m${'o'.repeat(31)}/n${'a'.repeat(63)}`;
    expect(parseRecipe({ ...validRecipe, model: 'web/gpt-x', embeddingModel: 'web/emb-1.5_q8' }, 'r.json')).toEqual({
      ...withDefaults(validRecipe),
      model: 'web/gpt-x',
      embeddingModel: 'web/emb-1.5_q8',
    });
    expect(parseRecipe({ ...validRecipe, model: longest, embeddingModel: longest }, 'r.json')).toEqual({
      ...withDefaults(validRecipe),
      model: longest,
      embeddingModel: longest,
    });
    const refusedRef = (key: 'model' | 'embeddingModel', value: string): void => {
      expectError(
        thrownBy(() => parseRecipe({ ...validRecipe, [key]: value }, 'r.json')),
        DefinitionError,
        `r.json: ${key} "${value}" is neither a catalogue id (${ID_RULE}) nor a provider model, <module>/<name>`,
      );
    };
    for (const key of ['model', 'embeddingModel'] as const) {
      for (const value of [
        'Not An Id',
        '../x',
        `m${'o'.repeat(32)}/name`, // a module of 33 characters
        `web/n${'a'.repeat(64)}`, // a name of 65 characters
        'Web/x',
        '1web/x',
        'web/.x',
        'web/X',
        'web/',
        'a/b/c',
      ])
        refusedRef(key, value);
    }
  });

  it('reads an embeddingModel, and refuses one that is not an id', () => {
    expect(parseRecipe({ ...validRecipe, embeddingModel: 'emb-1' }, 'r.json')).toEqual({
      ...withDefaults(validRecipe),
      embeddingModel: 'emb-1',
    });
    expectError(
      thrownBy(() => parseRecipe({ ...validRecipe, embeddingModel: 'Not An Id' }, 'r.json')),
      DefinitionError,
      `r.json: embeddingModel "Not An Id" is neither a catalogue id (${ID_RULE}) nor a provider model, <module>/<name>`,
    );
  });

  it.each([
    ['unknown field', { ...validRecipe, extra: 1 }, 'r.json: unknown field extra'],
    [
      'missing field',
      { id: 'x', image: 'y', description: 'd', prompt: 'p', model: 'z', startupTimeoutMs: 1, chat: {} },
      'r.json: missing field messageTimeoutMs',
    ],
    // collaborating-agents R1: the recipe carries the agent's system prompt; no image does.
    [
      'a recipe with no prompt',
      Object.fromEntries(Object.entries(validRecipe).filter(([key]) => key !== 'prompt')),
      'r.json: missing field prompt',
    ],
    ['a recipe with an empty prompt', { ...validRecipe, prompt: '' }, 'r.json: prompt must be a non-empty string'],
    [
      'a recipe with no image',
      { id: 'x', description: 'd', model: 'z', startupTimeoutMs: 1, messageTimeoutMs: 1, chat: {} },
      'r.json: missing field image',
    ],
    [
      'a recipe with no description',
      { id: 'x', image: 'y', model: 'z', startupTimeoutMs: 1, messageTimeoutMs: 1, chat: {} },
      'r.json: missing field description',
    ],
    [
      'a recipe with no chat block',
      { id: 'x', image: 'y', description: 'd', prompt: 'p', model: 'z', startupTimeoutMs: 1, messageTimeoutMs: 1 },
      'r.json: missing field chat',
    ],
    [
      'a chat block setting stream',
      { ...validRecipe, chat: { stream: true } },
      'r.json: chat.stream is set by the harness, not the definition',
    ],
    // The conversation the harness sends: a definition never overwrites it.
    [
      'a chat block setting messages',
      { ...validRecipe, chat: { messages: [] } },
      'r.json: chat.messages is set by the harness, not the definition',
    ],
    // Every other field the harness writes, and llama-server's other names for the generation bound: n_predict
    // overwrites max_tokens there (llama.cpp 7fe450e19), so it would lift maxTokens (the code review's R5-DESIGN-003).
    ...(
      ['n_predict', 'max_completion_tokens', 'tools', 'tool_choice', 'stream_options', 'return_progress'] as const
    ).map((key): [string, unknown, string] => [
      `a chat block setting ${key}`,
      { ...validRecipe, chat: { [key]: -1 } },
      `r.json: chat.${key} is set by the harness, not the definition`,
    ]),
    // prompt-prefix R9: the per-request fields that change prompt caching or slot choice (llama.cpp 7fe450e19).
    [
      'a chat block setting cache_prompt',
      { ...validRecipe, chat: { cache_prompt: false } },
      "r.json: chat.cache_prompt changes the model server's prompt caching or slot choice, which the harness sets, not the definition",
    ],
    [
      'a chat block setting n_cache_reuse',
      { ...validRecipe, chat: { n_cache_reuse: 256 } },
      "r.json: chat.n_cache_reuse changes the model server's prompt caching or slot choice, which the harness sets, not the definition",
    ],
    [
      'a chat block setting id_slot',
      { ...validRecipe, chat: { id_slot: 0 } },
      "r.json: chat.id_slot changes the model server's prompt caching or slot choice, which the harness sets, not the definition",
    ],
    [
      'a chat block setting message_delimiters',
      { ...validRecipe, chat: { message_delimiters: [] } },
      "r.json: chat.message_delimiters changes the model server's prompt caching or slot choice, which the harness sets, not the definition",
    ],
    ['a chat block that is not an object', { ...validRecipe, chat: [] }, 'r.json: chat must be an object'],
    ['id with a path separator', { ...validRecipe, id: '../x' }, `r.json: id "../x" does not match ${ID_RULE}`],
    [
      'an image with a path separator',
      { ...validRecipe, image: 'a/b' },
      `r.json: image "a/b" does not match ${ID_RULE}`,
    ],
    ['zero timeout', { ...validRecipe, startupTimeoutMs: 0 }, 'r.json: startupTimeoutMs must be a positive integer'],
    [
      'fractional timeout',
      { ...validRecipe, messageTimeoutMs: 1.5 },
      'r.json: messageTimeoutMs must be a positive integer',
    ],
    ['not an object', [], 'r.json: top level must be an object'],
  ])('rejects %s', (_, raw, message) => {
    expectError(
      thrownBy(() => parseRecipe(raw, 'r.json')),
      DefinitionError,
      message,
    );
  });
});

describe("parseRecipe, a recipe's modules and roots (docs/plans/archive/extension-modules.md R29, R30)", () => {
  const notes = { name: 'notes', path: '/data/notes', mode: 'read' };
  const root = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...notes, ...over });

  it('reads modules and roots, each in its order', () => {
    const listed = [notes, { name: 'home-docs', path: '~/docs', mode: 'read-write' }];
    expect(parseRecipe({ ...validRecipe, modules: ['web/search', 'aws/s3_list'], roots: listed }, 'r.json')).toEqual({
      ...validRecipe,
      modelLadder: null,
      persist: [],
      embeddingModel: null,
      documents: [],
      modules: ['web/search', 'aws/s3_list'],
      roots: [
        { name: 'notes', path: '/data/notes', mode: 'read' },
        { name: 'home-docs', path: '~/docs', mode: 'read-write' },
      ],
    });
  });

  const MODULES_RULE =
    'r.json: modules must be a list of <module>/<tool> grants, each matching /^([a-z][a-z0-9_]{0,31})\\/([a-z][a-z0-9_]{0,31})$/';
  it.each([
    ['not a list', 'web/search', MODULES_RULE],
    ['a grant with a capital', ['Web/search'], MODULES_RULE],
    ['a grant with no tool', ['web'], MODULES_RULE],
    ['a grant that is not a string', [7], MODULES_RULE],
    ['a grant named twice', ['web/search', 'aws/s3_list', 'web/search'], 'r.json: modules names "web/search" twice'],
  ])('refuses modules that are %s', (_, modules, message) => {
    expectError(
      thrownBy(() => parseRecipe({ ...validRecipe, modules }, 'r.json')),
      DefinitionError,
      message,
    );
  });

  it('reads optionalModules, each a module one of its grants names (docs/plans/chat.md, "Capabilities")', () => {
    const recipe = parseRecipe(
      { ...validRecipe, modules: ['web/search', 'web/extract', 'aws/s3_list'], optionalModules: ['web'] },
      'r.json',
    );
    expect(recipe.optionalModules).toEqual(['web']);
    expect(parseRecipe({ ...validRecipe, modules: ['web/search'] }, 'r.json')).not.toHaveProperty('optionalModules');
  });

  it.each([
    [
      'not a list',
      'web',
      'r.json: optionalModules must be a list of module ids, each matching /^[a-z][a-z0-9_]{0,31}$/',
    ],
    [
      'a grant, not a module',
      ['web/search'],
      'r.json: optionalModules must be a list of module ids, each matching /^[a-z][a-z0-9_]{0,31}$/',
    ],
    ['a module named twice', ['web', 'web'], 'r.json: optionalModules names "web" twice'],
    ['a module no grant names', ['aws'], 'r.json: optionalModules names "aws", which no grant of its modules names'],
  ])('refuses optionalModules that are %s', (_, optionalModules, message) => {
    expectError(
      thrownBy(() => parseRecipe({ ...validRecipe, modules: ['web/search'], optionalModules }, 'r.json')),
      DefinitionError,
      message,
    );
  });

  const NAME_RULE = (i: number) => `r.json: roots[${String(i)}].name must match /^[a-z][a-z0-9-]{0,31}$/`;
  const PATH_RULE = (i: number) =>
    `r.json: roots[${String(i)}].path must be an absolute path, or one under the home folder as ~/…`;
  const OBJECT_RULE = (i: number) => `r.json: roots[${String(i)}] must be an object {"name", "path", "mode"}`;
  it.each([
    ['not a list', notes, 'r.json: roots must be a list of {"name", "path", "mode"}'],
    ['an entry that is a string', ['notes'], OBJECT_RULE(0)],
    ['an entry that is null', [notes, null], OBJECT_RULE(1)],
    ['an entry that is a list', [[]], OBJECT_RULE(0)],
    ['an entry with an unknown field', [root({ extra: 1 })], 'r.json: unknown field roots[0].extra'],
    ['a name with a capital', [root({ name: 'Notes' })], NAME_RULE(0)],
    ['a name that is not a string', [root({ name: 1 })], NAME_RULE(0)],
    ['an entry with no name', [{ path: '/data/notes', mode: 'read' }], NAME_RULE(0)],
    ['a name used twice', [notes, root({ path: '/data/other' })], 'r.json: roots names "notes" twice'],
    ['a relative path', [notes, root({ name: 'other', path: 'data/other' })], PATH_RULE(1)],
    ["a path under another user's home", [root({ path: '~bob/notes' })], PATH_RULE(0)],
    ['a path holding a NUL', [root({ path: '/data/\0notes' })], PATH_RULE(0)],
    ['a path that is not a string', [root({ path: 7 })], PATH_RULE(0)],
    ['a mode of write', [root({ mode: 'write' })], 'r.json: roots[0].mode must be "read" or "read-write"'],
    [
      'an entry with no mode',
      [{ name: 'notes', path: '/data/notes' }],
      'r.json: roots[0].mode must be "read" or "read-write"',
    ],
  ])('refuses roots with %s', (_, listed, message) => {
    expectError(
      thrownBy(() => parseRecipe({ ...validRecipe, roots: listed }, 'r.json')),
      DefinitionError,
      message,
    );
  });
});

describe("parseRecipe, a recipe's optional fields: documents, persist, restart, launch and its flags", () => {
  const fileTools = ['list_files', 'read_file', 'write_file', 'append_file'];
  const refusedRecipe = (over: Record<string, unknown>, message: string): void => {
    expectError(
      thrownBy(() => parseRecipe({ ...validRecipe, ...over }, 'r.json')),
      DefinitionError,
      message,
    );
  };

  it('reads each optional field it names, and the flags only as true', () => {
    const documents = [
      { path: 'guide.md', fullText: true },
      { path: `docs/${'a'.repeat(92)}.md`, fullText: false },
    ];
    expect(
      parseRecipe(
        {
          ...validRecipe,
          tools: fileTools,
          documents,
          persist: ['workspace', 'memory'],
          launch: { recipes: ['a', 'b.c', 'd-e'], maxPerConversation: 3 },
          nestedCalls: true,
          singleConsult: true,
          selfDelivery: true,
          progressBound: true,
        },
        'r.json',
      ),
    ).toEqual({
      ...validRecipe,
      modelLadder: null,
      tools: ['list_files', 'read_file', 'write_file', 'append_file'],
      embeddingModel: null,
      // A path of exactly 100 bytes is the longest a document's may be.
      documents: [
        { path: 'guide.md', fullText: true },
        { path: `docs/${'a'.repeat(92)}.md`, fullText: false },
      ],
      persist: ['workspace', 'memory'],
      modules: [],
      roots: [],
      launch: { recipes: ['a', 'b.c', 'd-e'], maxPerConversation: 3 },
      nestedCalls: true,
      singleConsult: true,
      // docs/plans/archive/film-crew.md R3a: kept only when true, as each flag is.
      selfDelivery: true,
      // docs/plans/archive/coding-team.md R27: messageTimeoutMs bounds the time between its statuses.
      progressBound: true,
    });
    expect('selfDelivery' in parseRecipe(validRecipe, 'r.json')).toBe(false);
    expect('progressBound' in parseRecipe(validRecipe, 'r.json')).toBe(false);
    for (const restart of [
      { max: 1, withinMs: 1_000 },
      { max: 5, withinMs: 3_600_000 },
    ]) {
      expect(parseRecipe({ ...validRecipe, restart }, 'r.json')).toEqual({ ...withDefaults(validRecipe), restart });
    }
    expect(parseRecipe({ ...validRecipe, launch: { recipes: ['a'], maxPerConversation: 1 } }, 'r.json')).toEqual({
      ...withDefaults(validRecipe),
      launch: { recipes: ['a'], maxPerConversation: 1 },
    });
  });

  it('refuses documents without the four file tools, naming the recipe and each tool it does not select (collaborating-agents R3)', () => {
    const error = thrownBy(() =>
      parseRecipe(
        { ...validRecipe, tools: ['read_file'], documents: [{ path: 'guide.md', fullText: true }] },
        'r.json',
      ),
    );
    expectError(
      error,
      DocumentsNeedFileTools,
      'r.json: recipe hello-world names documents, so it must select the four file tools; it does not select list_files, write_file, append_file',
    );
    expect(error).toBeInstanceOf(DefinitionError);
    expect([
      (error as DocumentsNeedFileTools).recipe,
      (error as DocumentsNeedFileTools).missing,
      (error as DocumentsNeedFileTools).file,
    ]).toEqual(['hello-world', ['list_files', 'write_file', 'append_file'], 'r.json']);
  });

  const PATH_RULE = (path: string) =>
    `r.json: documents[0].path "${path}" must be a relative path to a .md file inside the recipe's folder, each part a name starting with a letter or digit, at most 100 bytes`;
  it.each([
    [
      'not a list',
      { path: 'guide.md', fullText: true },
      'r.json: documents must be a list of {"path", "fullText"} (omit it for none)',
    ],
    ['an entry that is no object', ['guide.md'], 'r.json: documents[0]. must be an object'],
    [
      'an entry with an unknown field',
      [{ path: 'guide.md', fullText: true, x: 1 }],
      'r.json: unknown field documents[0].x',
    ],
    ['an entry with no fullText', [{ path: 'guide.md' }], 'r.json: missing field documents[0].fullText'],
    ['an empty path', [{ path: '', fullText: true }], 'r.json: documents[0].path must be a non-empty string'],
    ['a path out of the folder', [{ path: '../guide.md', fullText: true }], PATH_RULE('../guide.md')],
    ['an absolute path', [{ path: '/guide.md', fullText: true }], PATH_RULE('/guide.md')],
    ['a hidden file', [{ path: '.guide.md', fullText: true }], PATH_RULE('.guide.md')],
    ['a file that is no .md', [{ path: 'guide.txt', fullText: true }], PATH_RULE('guide.txt')],
    [
      'a path of 101 bytes',
      [{ path: `docs/${'a'.repeat(93)}.md`, fullText: true }],
      PATH_RULE(`docs/${'a'.repeat(93)}.md`),
    ],
    [
      'a fullText that is no boolean',
      [{ path: 'guide.md', fullText: 'yes' }],
      'r.json: documents[0].fullText must be true or false',
    ],
    [
      'a path named twice',
      [
        { path: 'guide.md', fullText: true },
        { path: 'guide.md', fullText: false },
      ],
      'r.json: documents names "guide.md" twice',
    ],
  ])('refuses documents that are %s', (_, documents, message) => {
    refusedRecipe({ tools: fileTools, documents }, message);
  });

  it.each([
    ['not a list', 'memory', 'r.json: persist must be a list naming any of "memory" and "workspace"'],
    [
      'a thing no recipe persists',
      ['memory', 'board'],
      'r.json: persist names "board", which a recipe cannot persist: it names any of "memory" and "workspace"',
    ],
    ['a thing named twice', ['memory', 'memory'], 'r.json: persist names "memory" twice'],
  ])('refuses persist that is %s', (_, persist, message) => {
    refusedRecipe({ persist }, message);
  });

  const RESTART_RULE = 'r.json: restart must be {"max": <1–5>, "withinMs": <1000–3600000>}, each a whole number';
  it.each([
    ['a list', []],
    ['null', null],
    ['a number', 3],
    ['missing withinMs', { max: 1 }],
    ['with a third key', { max: 1, withinMs: 1_000, x: 1 }],
    ['two keys, not max', { most: 1, withinMs: 1_000 }],
    ['two keys, not withinMs', { max: 1, within: 1_000 }],
    ['a max of 0', { max: 0, withinMs: 1_000 }],
    ['a max of 6', { max: 6, withinMs: 1_000 }],
    ['a fractional max', { max: 1.5, withinMs: 1_000 }],
    ['a max that is a string', { max: '1', withinMs: 1_000 }],
    ['a withinMs of 999', { max: 1, withinMs: 999 }],
    ['a withinMs of 3,600,001', { max: 1, withinMs: 3_600_001 }],
  ])('refuses a restart that is %s (patterns-phase-3 R10)', (_, restart) => {
    refusedRecipe({ restart }, RESTART_RULE);
  });

  const LAUNCH_RULE = 'r.json: launch must be {"recipes": [<1–3 distinct recipe ids>], "maxPerConversation": <1–3>}';
  it.each([
    ['a list', []],
    ['null', null],
    ['a string', 'a'],
    ['missing maxPerConversation', { recipes: ['a'] }],
    ['with a third key', { recipes: ['a'], maxPerConversation: 1, x: 1 }],
    ['two keys, not recipes', { recipe: ['a'], maxPerConversation: 1 }],
    ['two keys, not maxPerConversation', { recipes: ['a'], max: 1 }],
    ['recipes that are no list', { recipes: 'a', maxPerConversation: 1 }],
    ['no recipes', { recipes: [], maxPerConversation: 1 }],
    ['four recipes', { recipes: ['a', 'b', 'c', 'd'], maxPerConversation: 1 }],
    ['a recipe that is no id', { recipes: ['A'], maxPerConversation: 1 }],
    ['a recipe that is no string', { recipes: [1], maxPerConversation: 1 }],
    ['a recipe named twice', { recipes: ['a', 'a'], maxPerConversation: 1 }],
    ['a maxPerConversation that is a string', { recipes: ['a'], maxPerConversation: '1' }],
    ['a fractional maxPerConversation', { recipes: ['a'], maxPerConversation: 1.5 }],
    ['a maxPerConversation of 0', { recipes: ['a'], maxPerConversation: 0 }],
    ['a maxPerConversation of 4', { recipes: ['a'], maxPerConversation: 4 }],
  ])('refuses a launch grant that is %s (patterns-phase-3 R29)', (_, launch) => {
    refusedRecipe({ launch }, LAUNCH_RULE);
  });

  it('reads a recipe’s maxTokens in 1..32,768 and refuses one outside it, never clamping (nonneural-3d-modeler R26(e))', () => {
    for (const maxTokens of [1, 4_096, 32_768])
      expect(parseRecipe({ ...validRecipe, maxTokens }, 'r.json')).toEqual({ ...withDefaults(validRecipe), maxTokens });
    expect(parseRecipe(validRecipe, 'r.json')).not.toHaveProperty('maxTokens');
    for (const [maxTokens, shown] of [
      [0, '0'],
      [32_769, '32769'],
      [1.5, '1.5'],
      ['8192', '"8192"'],
      [null, 'null'],
    ] as const)
      refusedRecipe({ maxTokens }, `r.json: maxTokens must be an integer in 1..32768 when given, not ${shown}`);
  });

  it('reads a recipe’s maxConsultsPerCallee in 1..32 and refuses one outside it, never clamping (PAT-0, D41)', () => {
    for (const maxConsultsPerCallee of [1, 3, 32])
      expect(parseRecipe({ ...validRecipe, maxConsultsPerCallee }, 'r.json')).toEqual({
        ...withDefaults(validRecipe),
        maxConsultsPerCallee,
      });
    expect(parseRecipe(validRecipe, 'r.json')).not.toHaveProperty('maxConsultsPerCallee');
    for (const [maxConsultsPerCallee, shown] of [
      [0, '0'],
      [33, '33'],
      [2.5, '2.5'],
      ['3', '"3"'],
      [null, 'null'],
      [true, 'true'],
    ] as const)
      refusedRecipe(
        { maxConsultsPerCallee },
        `r.json: maxConsultsPerCallee must be an integer in 1..32 when given, not ${shown}`,
      );
  });

  it('refuses a flag that is not true, and restart beside persist (patterns-phase-3 R10, R33; 3d-modeler R15a)', () => {
    refusedRecipe({ nestedCalls: false }, 'r.json: nestedCalls must be true when given, not false');
    refusedRecipe({ singleConsult: 'yes' }, 'r.json: singleConsult must be true when given, not "yes"');
    refusedRecipe({ selfDelivery: false }, 'r.json: selfDelivery must be true when given, not false');
    refusedRecipe({ selfDelivery: 1 }, 'r.json: selfDelivery must be true when given, not 1');
    refusedRecipe({ progressBound: false }, 'r.json: progressBound must be true when given, not false');
    refusedRecipe(
      { restart: { max: 1, withinMs: 1_000 }, persist: ['workspace'] },
      "r.json: restart cannot be named beside persist: a persisted agent's deliveries are re-sent from its saved record (agent-persistence R9), never by a restart",
    );
  });
});

describe("checkPersistence: a recipe's persist against its image (agent-persistence R1, R2, R12, R16)", () => {
  const image = (over: Partial<ImageManifest> = {}) => ({
    name: 'memory',
    dir: '/images/memory',
    repository: 'asha-image-memory',
    manifest: { tools: [], answerTools: [], keepsMemory: true, eraseUser: true, stateSchema: 1, ...over },
  });
  const recipe = (id: string, persist: string[]) => fixedRecipe(parseRecipe({ ...validRecipe, id, persist }, 'r.json'));
  const check = (props: { id?: string; persist: string[]; solo?: boolean; over?: Partial<ImageManifest> }): void => {
    checkPersistence({
      recipe: recipe(props.id ?? 'helper', props.persist),
      recipeFile: 'recipes/helper.json',
      image: image(props.over),
      solo: props.solo ?? true,
    });
  };

  it('passes a recipe that persists nothing, or only its workspace, whatever its image declares', () => {
    // checkPersistence returns nothing: a recipe that passes is one it does not throw for.
    const none = { keepsMemory: false, eraseUser: false, stateSchema: null };
    expect(() => {
      check({ id: 'my.agent', persist: [], over: none });
    }).not.toThrow();
    expect(() => {
      check({ persist: ['workspace'], over: none });
    }).not.toThrow();
    expect(() => {
      check({ persist: ['memory', 'workspace'] });
    }).not.toThrow();
    // A team member's saved state is named by the team and its member, so its id need not be a channel name.
    expect(() => {
      check({ id: 'my.agent', persist: ['workspace'], solo: false });
    }).not.toThrow();
  });

  it.each([
    [
      'a solo recipe whose id is no channel name',
      { id: 'my.agent', persist: ['workspace'] },
      'recipes/helper.json: persists state, and a recipe launched alone names its saved state by its id, which must match /^[a-z][a-z0-9-]{0,31}$/',
    ],
    [
      'memory on an image that keeps none',
      { persist: ['memory'], over: { keepsMemory: false } },
      'recipes/helper.json: persists "memory", but its image "memory" does not declare "keepsMemory": true in images/memory/image.json',
    ],
    [
      'memory on an image with no erase mode',
      { persist: ['memory'], over: { eraseUser: false } },
      'recipes/helper.json: persists "memory", but its image "memory" does not declare "eraseUser": true in images/memory/image.json (the per-user erase mode, R16)',
    ],
    [
      'memory on an image with no state schema',
      { persist: ['memory'], over: { stateSchema: null } },
      'recipes/helper.json: persists "memory", but its image "memory" does not declare a "stateSchema" in images/memory/image.json',
    ],
  ])('refuses %s, naming the recipe file and the image', (_, props, message) => {
    expectError(
      thrownBy(() => {
        check(props);
      }),
      DefinitionError,
      message,
    );
  });
});

// Step 3a's four figures, measured on the studio (evals/probes/resource-scheduler-2026-11-26/peaks/records/<id>.json).
const PEAK_06B = 13.1;
const PEAK_17B = 10.3;
const PEAK_4B = 11.2;
const PEAK_EMBED = 1.8;

const validEmbedding = () => ({
  kind: 'embedding',
  id: 'emb-1',
  repo: 'Org/Emb-GGUF',
  revision: 'a'.repeat(40),
  weights: 'emb.gguf',
  files: [
    { path: 'emb.gguf', size: 10, sha256: 'b'.repeat(64) },
    { path: 'README.md', size: 2, sha256: 'c'.repeat(64) },
  ],
  license: {
    id: 'apache-2.0',
    source: `https://huggingface.co/Org/Emb-GGUF/blob/${'a'.repeat(40)}/README.md`,
    verified: '2026-09-26',
  },
  serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: 1.2 },
  embed: { dimensions: 1024, queryTemplate: 'Instruct: find\nQuery:{text}' },
});

describe('parseCatalogueEntry, embedding models', () => {
  it('returns every field of a valid embedding entry', () => {
    expect(parseCatalogueEntry(validEmbedding(), 'e.json')).toEqual(validEmbedding());
  });

  it('resident peak: refuses a chat entry and an embedding entry with no serve.residentPeakGiB, naming the field (resource-scheduler R6, A29)', () => {
    const missing = new DefinitionError(
      'e.json',
      'serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
    );
    expect(() =>
      parseCatalogueEntry({ ...validEmbedding(), serve: { contextSize: 8192, pooling: 'last' } }, 'e.json'),
    ).toThrow(missing);
    expect(() => parseCatalogueEntry({ ...validEntry(), serve: { contextSize: 2048 } }, 'e.json')).toThrow(missing);
  });

  it.each([
    ['qwen3-0.6b-q8_0', PEAK_06B],
    ['qwen3-1.7b-q8_0', PEAK_17B],
    ['qwen3-4b-q4_k_m', PEAK_4B],
    ['qwen3-embedding-0.6b-q8_0', PEAK_EMBED],
  ])('resident peak: catalogue/%s.json parses with the figure step 3a measured, %s GiB (A29)', (id, peak) => {
    const file = `catalogue/${id}.json`;
    const entry = parseCatalogueEntry(JSON.parse(readFileSync(file, 'utf8')) as unknown, file);
    expect(entry.kind === 'chat' || entry.kind === 'embedding' ? entry.serve.residentPeakGiB : undefined).toBe(peak);
  });

  it('resident peak: reads serve.residentPeakGiB on an embedding entry, and refuses one that is no positive number of GiB (resource-scheduler R6, Answered 14)', () => {
    const peaked = { ...validEmbedding(), serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: 1.2 } };
    expect(parseCatalogueEntry(peaked, 'e.json')).toEqual(peaked);
    for (const peak of [0, -1, '1.2', Number.NaN, Number.POSITIVE_INFINITY])
      expect(() =>
        parseCatalogueEntry(
          { ...validEmbedding(), serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: peak } },
          'e.json',
        ),
      ).toThrow(new DefinitionError('e.json', 'serve.residentPeakGiB must be a positive number of GiB'));
  });

  it.each([
    [
      'no kind',
      Object.fromEntries(Object.entries(validEmbedding()).filter(([key]) => key !== 'kind')),
      'e.json: kind must be "chat", "embedding", "decider", "decider-base" or "hosted"',
    ],
    [
      'an unknown kind',
      { ...validEmbedding(), kind: 'rerank' },
      'e.json: kind must be "chat", "embedding", "decider", "decider-base" or "hosted"',
    ],
    ['chat settings on an embedding model', { ...validEmbedding(), chat: {} }, 'e.json: unknown field chat'],
    [
      'a toolCallStart on an embedding model',
      { ...validEmbedding(), toolCallStart: '<tool_call>\n' },
      'e.json: unknown field toolCallStart',
    ],
    [
      'an unknown pooling',
      { ...validEmbedding(), serve: { contextSize: 1, pooling: 'max', residentPeakGiB: 1.2 } },
      'e.json: serve.pooling must be "last", "mean" or "cls"',
    ],
    [
      'a query template without {text}',
      { ...validEmbedding(), embed: { dimensions: 1, queryTemplate: 'Query:' } },
      'e.json: embed.queryTemplate must contain {text}',
    ],
    [
      'no dimensions',
      { ...validEmbedding(), embed: { queryTemplate: '{text}' } },
      'e.json: missing field embed.dimensions',
    ],
  ])('rejects %s', (_, raw, message) => {
    expectError(
      thrownBy(() => parseCatalogueEntry(raw, 'e.json')),
      DefinitionError,
      message,
    );
  });
});

describe('parseCatalogueEntry', () => {
  it('returns every field of a valid entry', () => {
    expect(parseCatalogueEntry(validEntry(), 'c.json')).toEqual(validEntry());
  });

  // A projector is an optional file of the entry's own, pinned like every file (docs/plans/archive/nonneural-3d-modeler.md R9).
  it('reads mmproj, and serve.contextReason beside it', () => {
    const entry = validEntry();
    entry.files.push({ path: 'mmproj.gguf', size: 10, sha256: 'd'.repeat(64) });
    entry.serve = { contextSize: 8192, residentPeakGiB: 3.5 };
    expect(parseCatalogueEntry({ ...entry, mmproj: 'mmproj.gguf' }, 'c.json')).toEqual({
      ...entry,
      mmproj: 'mmproj.gguf',
    });
    expect(
      parseCatalogueEntry(
        {
          ...entry,
          mmproj: 'mmproj.gguf',
          serve: { contextSize: 4096, contextReason: 'small hosts', residentPeakGiB: 3.5 },
        },
        'c.json',
      ),
    ).toEqual({
      ...entry,
      mmproj: 'mmproj.gguf',
      serve: { contextSize: 4096, contextReason: 'small hosts', residentPeakGiB: 3.5 },
    });
  });

  // docs/plans/archive/film-crew.md R35: a model hears through its projector; `serve.audio` says it does.
  it('reads serve.audio true beside an mmproj, and has none when the entry names none', () => {
    const entry = validEntry();
    entry.files.push({ path: 'mmproj.gguf', size: 10, sha256: 'd'.repeat(64) });
    expect(
      parseCatalogueEntry(
        { ...entry, mmproj: 'mmproj.gguf', serve: { contextSize: 8192, audio: true, residentPeakGiB: 3.5 } },
        'c.json',
      ),
    ).toEqual({ ...entry, mmproj: 'mmproj.gguf', serve: { contextSize: 8192, audio: true, residentPeakGiB: 3.5 } });
    // Strictly: no `audio` key at all, not one holding undefined.
    expect(parseCatalogueEntry(validEntry(), 'c.json')).toStrictEqual(validEntry());
    expect(Object.hasOwn(validEntry().serve, 'audio')).toBe(false);
  });

  it.each([
    [
      'serve.audio without an mmproj',
      { contextSize: 2048, audio: true, residentPeakGiB: 3.5 },
      false,
      'c.json: serve.audio needs mmproj: llama-server hears through the multimodal projector (docs/plans/archive/film-crew.md R35)',
    ],
    [
      'serve.audio false',
      { contextSize: 8192, audio: false, residentPeakGiB: 3.5 },
      true,
      'c.json: serve.audio must be true; a model that hears nothing names no serve.audio (docs/plans/archive/film-crew.md R35)',
    ],
    [
      'serve.audio as a string',
      { contextSize: 8192, audio: 'yes', residentPeakGiB: 3.5 },
      true,
      'c.json: serve.audio must be true; a model that hears nothing names no serve.audio (docs/plans/archive/film-crew.md R35)',
    ],
  ])('refuses %s, naming the rule', (_name, serve, withMmproj, message) => {
    const e = validEntry();
    e.files.push({ path: 'mmproj.gguf', size: 10, sha256: 'd'.repeat(64) });
    expectError(
      thrownBy(() => parseCatalogueEntry({ ...e, ...(withMmproj ? { mmproj: 'mmproj.gguf' } : {}), serve }, 'c.json')),
      DefinitionError,
      message,
    );
  });

  // 3d-modeler R11: a launch sums the peaks it would hold resident against the machine's memory.
  it('reads serve.residentPeakGiB, and refuses one that is no positive number of GiB', () => {
    expect(
      parseCatalogueEntry({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 11.5 } }, 'c.json'),
    ).toEqual({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 11.5 } });
    for (const peak of [0, -1, '11', Number.POSITIVE_INFINITY, Number.NaN, null]) {
      expectError(
        thrownBy(() =>
          parseCatalogueEntry({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: peak } }, 'c.json'),
        ),
        DefinitionError,
        'c.json: serve.residentPeakGiB must be a positive number of GiB',
      );
    }
  });

  it('keeps toolParameters "flat" on a chat entry, and has none when the entry names none', () => {
    expect(parseCatalogueEntry({ ...validEntry(), toolParameters: 'flat' }, 'c.json')).toEqual({
      ...validEntry(),
      toolParameters: 'flat',
    });
    expect(Object.hasOwn(parseCatalogueEntry(validEntry(), 'c.json'), 'toolParameters')).toBe(false);
  });

  it.each([
    [
      'an mmproj that is no file of the entry',
      (e: ReturnType<typeof validEntry>) => ({ ...e, mmproj: 'other.gguf' }),
      'c.json: mmproj "other.gguf" is not listed in files',
    ],
    [
      'an mmproj with a context that is not 8,192 and no contextReason',
      (e: ReturnType<typeof validEntry>) => ({
        ...e,
        mmproj: 'mmproj.gguf',
        serve: { contextSize: 4096, residentPeakGiB: 3.5 },
      }),
      'c.json: serve.contextSize 4096 with mmproj must be 8,192 or carry serve.contextReason (docs/plans/archive/nonneural-3d-modeler.md R9)',
    ],
  ])('refuses %s, naming the rule', (_name, raw, message) => {
    const e = validEntry();
    e.files.push({ path: 'mmproj.gguf', size: 10, sha256: 'd'.repeat(64) });
    e.serve = { contextSize: 8192, residentPeakGiB: 3.5 };
    expectError(
      thrownBy(() => parseCatalogueEntry(raw(e), 'c.json')),
      DefinitionError,
      message,
    );
  });

  const mutate = (f: (e: ReturnType<typeof validEntry>) => unknown) => {
    const e = validEntry();
    return f(e) ?? e;
  };

  it.each([
    [
      'a branch name as revision',
      mutate((e) => {
        e.revision = 'main';
      }),
      'c.json: revision "main" does not match /^[0-9a-f]{40}$/',
    ],
    [
      'a short sha256',
      mutate((e) => {
        present(e.files[0], 'e.files[0]').sha256 = 'abc';
      }),
      'c.json: files[0].sha256 "abc" does not match /^[0-9a-f]{64}$/',
    ],
    [
      'a pickle weights file',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'pytorch_model.bin';
      }),
      'c.json: files[1].path "pytorch_model.bin" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a path escaping the repo',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = '../etc/passwd';
      }),
      'c.json: files[1].path "../etc/passwd" must be a relative path inside the repo',
    ],
    // Each escape clause alone (recipes.md: not starting / or ., no ..), and every pickle extension in any case.
    [
      'a .. segment inside the path',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'gguf/../../etc/passwd';
      }),
      'c.json: files[1].path "gguf/../../etc/passwd" must be a relative path inside the repo',
    ],
    [
      'a hidden file',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = '.gitattributes';
      }),
      'c.json: files[1].path ".gitattributes" must be a relative path inside the repo',
    ],
    [
      'a pickle file, model.pt',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'model.pt';
      }),
      'c.json: files[1].path "model.pt" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a pickle file, model.pth',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'model.pth';
      }),
      'c.json: files[1].path "model.pth" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a pickle file, model.pkl',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'model.pkl';
      }),
      'c.json: files[1].path "model.pkl" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a pickle file, model.ckpt',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'model.ckpt';
      }),
      'c.json: files[1].path "model.ckpt" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a pickle file, MODEL.BIN',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'MODEL.BIN';
      }),
      'c.json: files[1].path "MODEL.BIN" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'a pickle file, weights/Model.Ckpt',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'weights/Model.Ckpt';
      }),
      'c.json: files[1].path "weights/Model.Ckpt" is a pickle format; only GGUF or safetensors weights are allowed',
    ],
    [
      'an absolute path',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = '/etc/passwd';
      }),
      'c.json: files[1].path "/etc/passwd" must be a relative path inside the repo',
    ],
    [
      'weights not among the files',
      mutate((e) => {
        e.weights = 'other.gguf';
      }),
      'c.json: weights "other.gguf" is not listed in files',
    ],
    [
      'a duplicate file path',
      mutate((e) => {
        present(e.files[1], 'e.files[1]').path = 'model.gguf';
      }),
      'c.json: files contains a duplicate path',
    ],
    [
      'no files',
      mutate((e) => {
        e.files = [];
      }),
      'c.json: files must be a non-empty array',
    ],
    [
      'chat setting max_tokens',
      mutate((e) => {
        e.chat = { max_tokens: 5 };
      }),
      'c.json: chat.max_tokens is set by the harness, not the definition',
    ],
    [
      'chat setting model',
      mutate((e) => {
        e.chat = { model: 'x' };
      }),
      'c.json: chat.model is set by the harness, not the definition',
    ],
    [
      'an unknown license field',
      mutate((e) => {
        Object.assign(e.license, { note: 1 });
      }),
      'c.json: unknown field license.note',
    ],
    [
      'a malformed verified date',
      mutate((e) => {
        e.license.verified = 'yesterday';
      }),
      'c.json: license.verified "yesterday" does not match /^\\d{4}-\\d{2}-\\d{2}$/',
    ],
    // licence-agreement R8: license.id and license.source, each refusal naming its field (A8).
    [
      'a license.id with a space',
      mutate((e) => {
        e.license.id = 'apache 2.0';
      }),
      'c.json: license.id "apache 2.0" does not match /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/',
    ],
    [
      'a license.id with an escape character, shown escaped',
      mutate((e) => {
        e.license.id = 'mit\u001b[2J';
      }),
      'c.json: license.id "mit\\u001b[2J" does not match /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/',
    ],
    [
      'a license.id of 65 characters',
      mutate((e) => {
        e.license.id = 'a'.repeat(LICENCE_ID_MAX + 1);
      }),
      `c.json: license.id "${'a'.repeat(LICENCE_ID_MAX + 1)}" does not match /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/`,
    ],
    [
      'an http: license.source',
      mutate((e) => {
        e.license.source = 'http://host.test/Org/x/blob/main/LICENSE';
      }),
      'c.json: license.source "http://host.test/Org/x/blob/main/LICENSE" is not an https: URL',
    ],
    [
      'a javascript: license.source',
      mutate((e) => {
        e.license.source = 'javascript:alert(1)';
      }),
      'c.json: license.source "javascript:alert(1)" is not an https: URL',
    ],
    [
      'a license.source that is no URL',
      mutate((e) => {
        e.license.source = 'LICENSE';
      }),
      'c.json: license.source "LICENSE" is not an https: URL',
    ],
    [
      'a license.source with a direction-changing character',
      mutate((e) => {
        e.license.source = 'https://huggingface.co/Org/x/blob/main/\u202eESNECIL';
      }),
      'c.json: license.source holds a control, invisible or direction-changing character (\\u202e)',
    ],
    // licence-agreement R1: the source is the model's own repository at its pinned revision, naming its licence file
    // (pinned) or its card — the step-2 code review's R1-DESIGN-001 and R1-DESIGN-002.
    ...(
      [
        ['on another host', `https://example.invalid/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE`],
        ['in another repository', `https://huggingface.co/someone/else/blob/${'a'.repeat(40)}/LICENSE`],
        ['at another revision', `https://huggingface.co/Org/Model-GGUF/blob/${'c'.repeat(40)}/LICENSE`],
        ['at a branch', 'https://huggingface.co/Org/Model-GGUF/blob/main/LICENSE'],
        ['naming no licence file or card', `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE.txt`],
        ['naming a folder', `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/docs/LICENSE`],
        ['with a query', `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE?raw=1`],
      ] as const
    ).map(([where, source]): [string, unknown, string] => [
      `a license.source ${where}`,
      mutate((e) => {
        e.license.source = source;
      }),
      `c.json: license.source "${source}" is not https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/ followed by LICENSE, LICENSE.md or README.md: a licence is read from the model's own repository at its pinned revision (docs/plans/archive/licence-agreement.md R1)`,
    ]),
    // The unit-test review's R2-SEM-007: the entry's repo, a free string, is shown with its invisible characters
    // escaped in the refusal, as the source itself is refused for holding one (R8).
    [
      'a repo holding a direction-changing character, its source naming the repo without it',
      mutate((e) => {
        e.repo = 'Org/\u202eX';
        e.license.source = `https://huggingface.co/Org/X/blob/${'a'.repeat(40)}/LICENSE`;
      }),
      `c.json: license.source "https://huggingface.co/Org/X/blob/${'a'.repeat(40)}/LICENSE" is not https://huggingface.co/Org/\\u202eX/blob/${'a'.repeat(40)}/ followed by LICENSE, LICENSE.md or README.md: a licence is read from the model's own repository at its pinned revision (docs/plans/archive/licence-agreement.md R1)`,
    ],
    [
      'a license.source naming a licence file the entry does not pin',
      mutate((e) => {
        e.license.source = `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE.md`;
      }),
      'c.json: license.source names LICENSE.md, which files does not pin, so the licence has no fingerprint (docs/plans/archive/licence-agreement.md R1)',
    ],
    [
      'a zero context size',
      mutate((e) => {
        e.serve.contextSize = 0;
      }),
      'c.json: serve.contextSize must be a positive integer',
    ],
    [
      'no toolCallStart',
      mutate((e) => {
        delete e.toolCallStart;
      }),
      'c.json: missing field toolCallStart',
    ],
    [
      'an empty toolCallStart',
      mutate((e) => {
        e.toolCallStart = '';
      }),
      'c.json: toolCallStart must be a non-empty string',
    ],
    [
      'a toolParameters that is not "flat"',
      { ...validEntry(), toolParameters: 'nested' },
      'c.json: toolParameters must be "flat" when present',
    ],
  ])('rejects %s', (_, raw, message) => {
    expectError(
      thrownBy(() => parseCatalogueEntry(raw, 'c.json')),
      DefinitionError,
      message,
    );
  });
});

describe('Definitions', () => {
  it('loads the checked-in hello-world recipe, its image and its model', async () => {
    const definitions = new Definitions(REPO_ROOT);
    const recipe = await definitions.recipe('hello-world');
    expect(recipe).toEqual({
      id: 'hello-world',
      image: 'default-image',
      description: 'Says whatever it is asked to say.',
      prompt:
        'you say what you are asked to say, word for word. That is the only work you do: you cannot translate, write, summarise or look anything up.',
      // The owner moved hello-world to Pico-V2 on 2026-10-12 (8671911); memory stays on qwen3-8b-q4_k_m.
      model: 'pico-v2-q8_0',
      modelLadder: null,
      startupTimeoutMs: 60000,
      messageTimeoutMs: 60000,
      chat: { temperature: 0 },
      embeddingModel: null,
      tools: ['list_files', 'read_file', 'write_file', 'append_file', 'blackboard_read', 'blackboard_post'],
      documents: [],
      persist: [],
      modules: [],
      roots: [],
    });
    expect(await definitions.image(recipe.image)).toEqual({
      name: 'default-image',
      dir: join(REPO_ROOT, 'images', 'default-image'),
      repository: 'asha-image-default-image',
      // hello-world's one tool, hold (docs/plans/archive/patterns-phase-2.md R7); no recipe but the watchdog's stuck selects it.
      manifest: { tools: [HOLD_DECLARATION], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
    });
    // The whole entry, as catalogue/pico-v2-q8_0.json pins it: residentPeakGiB is the launch memory rule's input (R11).
    expect(await definitions.chatModel(present(recipe.model, 'its model'))).toEqual({
      kind: 'chat',
      id: 'pico-v2-q8_0',
      repo: 'OculusMindAI/OculusMind-ToolCall-8B-v2',
      revision: '3a3d1b36fbfd397e67545786057b0e335a8efffc',
      weights: 'gguf/Q8_0/model-q8_0.gguf',
      files: [
        {
          path: 'gguf/Q8_0/model-q8_0.gguf',
          size: 9028871552,
          sha256: 'fe76fb07e5ca7351171bcd94838129514f8ad9bfc0a4e84ac6d9c247b33e1c56',
        },
        { path: 'LICENSE', size: 11347, sha256: 'fccc764ff9f6234f79d44e8ddd800356b3660250969c2f4c8f70b5adcba0f02c' },
        { path: 'NOTICE', size: 15479, sha256: 'd7adb7f766497eaa9ce093de49f37e6373408f2fbb836bbdfb42629c8e07527d' },
      ],
      license: {
        id: 'apache-2.0',
        source:
          'https://huggingface.co/OculusMindAI/OculusMind-ToolCall-8B-v2/blob/3a3d1b36fbfd397e67545786057b0e335a8efffc/LICENSE',
        verified: '2026-10-09',
      },
      serve: {
        contextSize: 8192,
        trainedContext: 262_144,
        contextReason:
          "Served at 8,192 tokens a slot, as every chat entry is, by the owner's record model-server-memory.",
        residentPeakGiB: 17.9,
      },
      chat: { temperature: 0 },
      toolCallStart: '[TOOL_CALLS]',
    });
  });

  it('reports a missing recipe as UnknownRecipe', async () => {
    expectError(
      await rejectionOf(new Definitions(REPO_ROOT).recipe('no-such-recipe')),
      UnknownRecipe,
      'no recipe named "no-such-recipe" (no recipes/no-such-recipe.json)',
    );
  });

  it('reports an image with no Dockerfile as UnknownImage', async () => {
    expectError(
      await rejectionOf(new Definitions(REPO_ROOT).image('no-such-image')),
      UnknownImage,
      'no image named "no-such-image" (no images/no-such-image/Dockerfile)',
    );
  });

  it('refuses names that could escape their directory without touching the filesystem', async () => {
    // Where each escaped name leads holds a valid definition, so a loader that read it would find one.
    const root = await tempRoot('asha-defs-escape-');
    await write(root, {
      'catalogue/x.json': { ...validRecipe, id: 'x' },
      Dockerfile: 'FROM scratch\n',
      'image.json': { tools: [] },
    });
    const escapes = async (definitions: Definitions): Promise<void> => {
      expectError(
        await rejectionOf(definitions.recipe('../catalogue/x')),
        UnknownRecipe,
        'no recipe named "../catalogue/x" (no recipes/../catalogue/x.json)',
      );
      expectError(
        await rejectionOf(definitions.image('..')),
        UnknownImage,
        'no image named ".." (no images/../Dockerfile)',
      );
    };
    await escapes(new Definitions(root));
    // A root that is a file: every path under it fails ENOTDIR, which the loader rethrows as it is (a valid name
    // shows it) — so a refusal by name there read nothing.
    const file = join(root, 'a-file');
    await writeFile(file, '');
    const unreadable = new Definitions(file);
    expectErrno(await rejectionOf(unreadable.recipe('x')), {
      code: 'ENOTDIR',
      syscall: 'open',
      path: join(file, 'recipes', 'x.json'),
    });
    expectErrno(await rejectionOf(unreadable.image('x')), {
      code: 'ENOTDIR',
      syscall: 'access',
      path: join(file, 'images', 'x', 'Dockerfile'),
    });
    await escapes(unreadable);
  });

  it('rejects a recipe whose id does not match its file name', async () => {
    const root = await tempRoot('asha-defs-');
    await write(root, { 'recipes/alpha.json': { ...validRecipe, id: 'beta' } });
    expectError(
      await rejectionOf(new Definitions(root).recipe('alpha')),
      DefinitionError,
      `${join(root, 'recipes', 'alpha.json')}: id "beta" does not match its file name "alpha"`,
    );
  });

  it('refuses a catalogue entry whose id does not match its file name', async () => {
    const root = await tempRoot('asha-defs-');
    await write(root, { 'catalogue/m-1.json': { ...validEntry(), id: 'm-2' } });
    expectError(
      await rejectionOf(new Definitions(root).model('m-1')),
      DefinitionError,
      `${join(root, 'catalogue', 'm-1.json')}: id "m-2" does not match its file name "m-1"`,
    );
  });

  it('names the file when it is not valid JSON', async () => {
    const root = await tempRoot('asha-defs-');
    await write(root, { 'catalogue/m-1.json': '{ not json' });
    expectError(
      await rejectionOf(new Definitions(root).model('m-1')),
      DefinitionError,
      `${join(root, 'catalogue', 'm-1.json')}: not valid JSON: ${jsonParseMessage('{ not json')}`,
    );
  });

  it('reports a missing catalogue entry as a DefinitionError naming the id', async () => {
    expectError(
      await rejectionOf(new Definitions(REPO_ROOT).model('no-such-model')),
      DefinitionError,
      `${join(REPO_ROOT, 'catalogue', 'no-such-model.json')}: catalogue entry "no-such-model" does not exist`,
    );
  });

  it('refuses a recipe launched alone that names a launch grant (patterns-phase-3 R29)', async () => {
    const root = await tempRoot('asha-defs-');
    await write(root, {
      'recipes/lead.json': { ...validRecipe, id: 'lead', launch: { recipes: ['helper'], maxPerConversation: 1 } },
    });
    expectError(
      await rejectionOf(new Definitions(root).recipe('lead')),
      DefinitionError,
      `${join(root, 'recipes', 'lead.json')}: launch is granted only to a recipe in a team's folder (teams/<team>/), whose recipe files it names`,
    );
  });

  it("finds an image, a catalogue entry and a team in a pack's folder, and names both files when the tree has the same one (3d-modeler R3)", async () => {
    const root = await tempRoot('asha-defs-pack-');
    const pack = join(root, 'modules', 'pack_b');
    const team = {
      id: 'pack_b',
      description: 'Twice.',
      entry: 'designer',
      members: [{ name: 'designer', recipe: 'designer.json' }],
    };
    const designer = { ...validRecipe, id: 'designer' };
    await write(root, {
      'catalogue/m-1.json': validEntry(),
      'catalogue/m-3.json': { ...validEntry(), id: 'm-3' },
      'images/twin/Dockerfile': 'FROM scratch\n',
      'images/twin/image.json': { tools: [] },
      'images/tree-only/Dockerfile': 'FROM scratch\n',
      'images/tree-only/image.json': { tools: [] },
      'teams/pack_b/team.json': team,
      'teams/pack_b/designer.json': designer,
      'modules/pack_b/catalogue/m-1.json': validEntry(),
      'modules/pack_b/catalogue/m-2.json': { ...validEntry(), id: 'm-2' },
      'modules/pack_b/images/pimg/Dockerfile': 'FROM scratch\n',
      'modules/pack_b/images/pimg/image.json': { tools: [] },
      'modules/pack_b/images/twin/Dockerfile': 'FROM scratch\n',
      'modules/pack_b/images/twin/image.json': { tools: [] },
      'modules/pack_b/team.json': team,
      'modules/pack_b/designer.json': designer,
    });
    const definitions = new Definitions(root, [packAt(root, 'pack_b')]);
    expect(await definitions.image('pimg')).toEqual({
      name: 'pimg',
      dir: join(pack, 'images', 'pimg'),
      repository: 'asha-image-pimg',
      manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
    });
    expect(await definitions.image('tree-only')).toEqual({
      name: 'tree-only',
      dir: join(root, 'images', 'tree-only'),
      repository: 'asha-image-tree-only',
      manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
    });
    // One only in the pack, one only in the tree.
    expect(await definitions.model('m-2')).toEqual({ ...validEntry(), id: 'm-2' });
    expect(await definitions.model('m-3')).toEqual({ ...validEntry(), id: 'm-3' });
    const tree = join(root, 'catalogue', 'm-1.json');
    expectError(
      await rejectionOf(definitions.model('m-1')),
      DefinitionError,
      `${tree}: catalogue entry "m-1" is defined twice: ${tree} and ${join(pack, 'catalogue', 'm-1.json')} (3d-modeler R3)`,
    );
    const treeImage = join(root, 'images', 'twin', 'Dockerfile');
    expectError(
      await rejectionOf(definitions.image('twin')),
      DefinitionError,
      `${treeImage}: image "twin" is defined twice: ${treeImage} and ${join(pack, 'images', 'twin', 'Dockerfile')} (3d-modeler R3)`,
    );
    const treeTeam = join(root, 'teams', 'pack_b', 'team.json');
    // A team defined twice is the team's own problem, as any other it has (R5-DESIGN-004).
    expectError(
      await rejectionOf(definitions.team('pack_b')),
      TeamDefinitionError,
      `${treeTeam}: team "pack_b" is defined twice: ${treeTeam} and ${join(pack, 'team.json')} (3d-modeler R3)`,
    );
    // teamMembers says the same problem, its paths relative to the root (docs/plans/archive/workflows.md R2).
    expect(await definitions.teamMembers('pack_b')).toBe(
      'teams/pack_b/team.json: team "pack_b" is defined twice: teams/pack_b/team.json and modules/pack_b/team.json (3d-modeler R3)',
    );
  });

  it("teamMembers: a team's member names in its order, or why it cannot launch (docs/plans/archive/workflows.md R2; A2)", async () => {
    const definitions = new Definitions(REPO_ROOT);
    expect([await definitions.teamMembers('delegation'), await definitions.teamMembers('no-such-team')]).toEqual([
      ['lead', 'greeter'],
      'no team named "no-such-team" (no teams/no-such-team/team.json)',
    ]);
  });

  it('loads the checked-in memory recipe, whose embedding model is the pinned Qwen3-Embedding-0.6B', async () => {
    const definitions = new Definitions(REPO_ROOT);
    const recipe = await definitions.recipe('memory');
    expect([recipe.image, recipe.model, recipe.embeddingModel]).toEqual([
      'memory',
      'qwen3-8b-q4_k_m',
      'qwen3-embedding-0.6b-q8_0',
    ]);
    // Every other field is the file's own, and each optional one it does not name is at its default.
    const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'recipes', 'memory.json'), 'utf8')) as Record<string, unknown>;
    expect(recipe).toEqual({ ...raw, modelLadder: null, documents: [], persist: [], modules: [], roots: [] });
    // No LICENSE file is published: the licence record is the pinned model card (the owner's decision, 2026-09-26).
    expect(await definitions.embeddingModel(present(recipe.embeddingModel, 'recipe.embeddingModel'))).toEqual({
      kind: 'embedding',
      id: 'qwen3-embedding-0.6b-q8_0',
      repo: 'Qwen/Qwen3-Embedding-0.6B-GGUF',
      revision: '370f27d7550e0def9b39c1f16d3fbaa13aa67728',
      weights: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
      files: [
        {
          path: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
          size: 639150592,
          sha256: '06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439',
        },
        {
          path: 'README.md',
          size: 11889,
          sha256: '5dc596e802ce79342678281d42ec4b98fbee2fee241758df330cdc35cc15d29f',
        },
      ],
      license: {
        id: 'apache-2.0',
        source:
          'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/blob/370f27d7550e0def9b39c1f16d3fbaa13aa67728/README.md',
        verified: '2026-09-26',
      },
      serve: { contextSize: 8192, pooling: 'last', residentPeakGiB: PEAK_EMBED },
      embed: {
        dimensions: 1024,
        queryTemplate:
          'Instruct: Given a message sent to an assistant, retrieve the memories about this user that help answer it\nQuery:{text}',
      },
    });
  });

  it('refuses a chat model where an embedding model is needed, and the reverse', async () => {
    const definitions = new Definitions(REPO_ROOT);
    expectError(
      await rejectionOf(definitions.embeddingModel('qwen3-8b-q4_k_m')),
      DefinitionError,
      'catalogue/qwen3-8b-q4_k_m.json: "qwen3-8b-q4_k_m" is a chat model, not an embedding model',
    );
    expectError(
      await rejectionOf(definitions.chatModel('qwen3-embedding-0.6b-q8_0')),
      DefinitionError,
      'catalogue/qwen3-embedding-0.6b-q8_0.json: "qwen3-embedding-0.6b-q8_0" is an embedding model, not a chat model',
    );
  });
});

describe('Definitions over a whole tree: everyRecipe and catalog (extension-modules R25, portal-scene-chat R13)', () => {
  const designer = { ...validRecipe, id: 'designer', description: 'Designs.' };
  const team = (id: string, description: string, extra: Record<string, unknown> = {}) => ({
    id,
    description,
    entry: 'designer',
    members: [{ name: 'designer', recipe: 'designer.json' }],
    ...extra,
  });

  it('everyRecipe lists each recipes/*.json and each team member with its team roots, a pack team too, leaving out what does not parse', async () => {
    const root = await tempRoot('asha-defs-every-');
    const crewRoots = [{ name: 'notes', path: '/data/notes', mode: 'read' }];
    await write(root, {
      'recipes/alpha.json': { ...validRecipe, id: 'alpha' },
      // Left out: a recipe that does not parse (DefinitionError), one whose name is no name (UnknownRecipe), and a
      // file that is no recipe.
      'recipes/broken.json': { ...validRecipe, id: 'broken', tools: 'not a list' },
      'recipes/Upper.json': { ...validRecipe, id: 'upper' },
      'recipes/notes.txt': 'not a recipe',
      'teams/crew/team.json': team('crew', 'One designer.', { roots: crewRoots }),
      'teams/crew/designer.json': designer,
      // Left out: a team whose member's recipe is gone (TeamDefinitionError), and a folder that is no team name.
      'teams/ghosts/team.json': {
        id: 'ghosts',
        description: 'Gone.',
        entry: 'ghost',
        members: [{ name: 'ghost', recipe: 'g.json' }],
      },
      'teams/Upper/team.json': team('Upper', 'Not a name.'),
      'teams/Upper/designer.json': designer,
      'modules/pack_b/team.json': team('pack_b', 'The pack team.'),
      'modules/pack_b/designer.json': designer,
    });
    expect(await new Definitions(root, [packAt(root, 'pack_b')]).everyRecipe()).toEqual([
      {
        file: join(root, 'recipes', 'alpha.json'),
        recipe: withDefaults({ ...validRecipe, id: 'alpha' }),
        teamRoots: [],
      },
      { file: join(root, 'teams', 'crew', 'designer.json'), recipe: withDefaults(designer), teamRoots: crewRoots },
      { file: join(root, 'modules', 'pack_b', 'designer.json'), recipe: withDefaults(designer), teamRoots: [] },
    ]);
  });

  it('catalog skips a file in recipes/ or teams/ that is no definition, the test fixtures and the suite pack (3d-modeler R19), listing each problem by its relative path', async () => {
    const root = await tempRoot('asha-defs-catalog-');
    await write(root, {
      'recipes/alpha.json': { ...validRecipe, id: 'alpha' },
      'recipes/broken.json': { ...validRecipe, id: 'broken', tools: 'not a list' },
      'recipes/suite-x.json': { ...validRecipe, id: 'suite-x' },
      'recipes/notes.txt': 'not a recipe',
      'teams/crew/team.json': team('crew', 'One designer.'),
      'teams/crew/designer.json': designer,
      'teams/ghosts/team.json': {
        id: 'ghosts',
        description: 'Gone.',
        entry: 'ghost',
        members: [{ name: 'ghost', recipe: 'g.json' }],
      },
      'teams/suite-duo/team.json': team('suite-duo', 'A fixture.'),
      'teams/suite-duo/designer.json': designer,
      'teams/notes.txt': 'not a team',
      'modules/pack_b/team.json': team('pack_b', 'The pack team.'),
      'modules/pack_b/designer.json': designer,
      'modules/suite_x/team.json': team('suite_x', 'The suite pack.'),
      'modules/suite_x/designer.json': designer,
    });
    const definitions = new Definitions(root, [packAt(root, 'pack_b'), packAt(root, 'suite_x')]);
    expect(await definitions.catalog()).toEqual({
      recipes: [
        { id: 'alpha', description: 'Says things.', model: 'm-1', modelLadder: null },
        {
          id: 'broken',
          problem:
            'recipes/broken.json: tools must be a list of tool names matching /^[a-zA-Z_]\\w{0,63}$/ ([] for none)',
        },
      ],
      teams: [
        {
          id: 'crew',
          description: 'One designer.',
          members: [{ name: 'designer', recipe: 'designer', description: 'Designs.' }],
        },
        {
          id: 'ghosts',
          problem: 'teams/ghosts/team.json: member "ghost": recipe "g.json" does not exist in the team\'s folder',
        },
        {
          id: 'pack_b',
          description: 'The pack team.',
          members: [{ name: 'designer', recipe: 'designer', description: 'Designs.' }],
        },
      ],
    });
    // The suite pack is a valid team, left out only of the catalog: asked for by name, it loads.
    const suite = join(root, 'modules', 'suite_x');
    expect(await definitions.team('suite_x')).toEqual({
      id: 'suite_x',
      description: 'The suite pack.',
      dir: suite,
      file: join(suite, 'team.json'),
      entry: 'designer',
      members: [
        {
          name: 'designer',
          topics: [],
          recipeFile: join(suite, 'designer.json'),
          recipe: withDefaults(designer),
          launchable: [],
        },
      ],
      persist: [],
      roots: [],
      spaces: [],
    });
    // A tree with no recipes/ or teams/ folder lists nothing, and fails nothing.
    expect(await new Definitions(await tempRoot('asha-defs-empty-')).catalog()).toEqual({ recipes: [], teams: [] });
  });

  it('a team in teams/ and a pack of the same id: catalog lists it once with its problem, everyRecipe leaves it out, the rest listed (R5-DESIGN-004)', async () => {
    const root = await tempRoot('asha-defs-twice-');
    await write(root, {
      'recipes/alpha.json': { ...validRecipe, id: 'alpha' },
      'teams/crew/team.json': team('crew', 'One designer.'),
      'teams/crew/designer.json': designer,
      'teams/pack_b/team.json': team('pack_b', 'In the tree.'),
      'teams/pack_b/designer.json': designer,
      'modules/pack_b/team.json': team('pack_b', 'In the pack.'),
      'modules/pack_b/designer.json': designer,
    });
    const definitions = new Definitions(root, [packAt(root, 'pack_b')]);
    expect(await definitions.catalog()).toEqual({
      recipes: [{ id: 'alpha', description: 'Says things.', model: 'm-1', modelLadder: null }],
      teams: [
        {
          id: 'crew',
          description: 'One designer.',
          members: [{ name: 'designer', recipe: 'designer', description: 'Designs.' }],
        },
        {
          id: 'pack_b',
          problem:
            'teams/pack_b/team.json: team "pack_b" is defined twice: teams/pack_b/team.json and modules/pack_b/team.json (3d-modeler R3)',
        },
      ],
    });
    expect(await definitions.everyRecipe()).toEqual([
      {
        file: join(root, 'recipes', 'alpha.json'),
        recipe: withDefaults({ ...validRecipe, id: 'alpha' }),
        teamRoots: [],
      },
      { file: join(root, 'teams', 'crew', 'designer.json'), recipe: withDefaults(designer), teamRoots: [] },
    ]);
  });

  it('rethrows every filesystem failure but a missing file as it is, never as a missing or broken definition', async () => {
    // images/demo, catalogue and recipes are files: a path under each fails ENOTDIR.
    const files = await tempRoot('asha-defs-enotdir-');
    await write(files, { 'images/demo': '', catalogue: '', recipes: '' });
    const flat = new Definitions(files);
    expectErrno(await rejectionOf(flat.image('demo')), {
      code: 'ENOTDIR',
      syscall: 'access',
      path: join(files, 'images', 'demo', 'Dockerfile'),
    });
    expectErrno(await rejectionOf(flat.model('m-1')), {
      code: 'ENOTDIR',
      syscall: 'access',
      path: join(files, 'catalogue', 'm-1.json'),
    });
    const scandir = { code: 'ENOTDIR', syscall: 'scandir', path: join(files, 'recipes') };
    expectErrno(await rejectionOf(flat.catalog()), scandir);
    expectErrno(await rejectionOf(flat.everyRecipe()), scandir);
    // teams is a file: the catalog's own listing of it fails ENOTDIR.
    const teamsFile = await tempRoot('asha-defs-enotdir-teams-');
    await write(teamsFile, { teams: '' });
    expectErrno(await rejectionOf(new Definitions(teamsFile).catalog()), {
      code: 'ENOTDIR',
      syscall: 'scandir',
      path: join(teamsFile, 'teams'),
    });

    // A recipe file that is a folder fails EISDIR, alone, in the catalog and in everyRecipe.
    const recipeDir = await tempRoot('asha-defs-eisdir-');
    await mkdir(join(recipeDir, 'recipes', 'x.json'), { recursive: true });
    const eisdir = { code: 'EISDIR', syscall: 'read' };
    const withRecipeDir = new Definitions(recipeDir);
    expectErrno(await rejectionOf(withRecipeDir.recipe('x')), eisdir);
    expectErrno(await rejectionOf(withRecipeDir.catalog()), eisdir);
    expectErrno(await rejectionOf(withRecipeDir.everyRecipe()), eisdir);

    // A team file that is a folder: the catalog, everyRecipe and teamMembers rethrow it — teamMembers says only a
    // team's own problem, never a read that failed (docs/plans/archive/workflows.md R2).
    const teamDir = await tempRoot('asha-defs-eisdir-team-');
    await mkdir(join(teamDir, 'teams', 't', 'team.json'), { recursive: true });
    const withTeamDir = new Definitions(teamDir);
    expectErrno(await rejectionOf(withTeamDir.catalog()), eisdir);
    expectErrno(await rejectionOf(withTeamDir.everyRecipe()), eisdir);
    expectErrno(await rejectionOf(withTeamDir.teamMembers('t')), eisdir);

    // A decider whose base entry is a folder: the read's failure, not "no decider-base entry".
    const baseDir = await tempRoot('asha-defs-eisdir-base-');
    const common = Object.fromEntries(
      Object.entries(validEntry()).filter(([key]) => !['serve', 'chat', 'toolCallStart'].includes(key)),
    );
    await write(baseDir, { 'catalogue/d-1.json': { ...common, kind: 'decider', id: 'd-1', base: 'b-1' } });
    await mkdir(join(baseDir, 'catalogue', 'b-1.json'));
    expectErrno(await rejectionOf(new Definitions(baseDir).decider('d-1')), eisdir);
  });
});

/** A manifest entry of a `files` tool, with fields overridden. */
const imageTool = (over: Record<string, unknown> = {}) => ({
  name: 'count_words',
  description: 'Counts the words in a file.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  class: 'files',
  timeoutMs: 5_000,
  ...over,
});

/** A repo root holding one image with `manifest` (raw) as its image.json, or none when undefined. */
async function imageRoot(manifest: unknown, raw?: string): Promise<string> {
  const root = await tempRoot('asha-img-');
  await mkdir(join(root, 'images', 'demo'), { recursive: true });
  await writeFile(join(root, 'images', 'demo', 'Dockerfile'), 'FROM scratch\n');
  if (raw !== undefined) await writeFile(join(root, 'images', 'demo', 'image.json'), raw);
  else if (manifest !== undefined)
    await writeFile(join(root, 'images', 'demo', 'image.json'), JSON.stringify(manifest));
  return root;
}

describe('image manifests (agent-tools R1, R5, R12)', () => {
  it('loads an image with its declared tools', async () => {
    const root = await imageRoot({ tools: [imageTool(), imageTool({ name: 'summarise', timeoutMs: 60_000 })] });
    const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
    expect(await new Definitions(root).image('demo')).toEqual({
      name: 'demo',
      dir: join(root, 'images', 'demo'),
      repository: 'asha-image-demo',
      manifest: {
        tools: [
          {
            name: 'count_words',
            description: 'Counts the words in a file.',
            parameters,
            class: 'files',
            timeoutMs: 5_000,
          },
          {
            name: 'summarise',
            description: 'Counts the words in a file.',
            parameters,
            class: 'files',
            timeoutMs: 60_000,
          },
        ],
        answerTools: [],
        keepsMemory: false,
        eraseUser: false,
        stateSchema: null,
      },
    });
  });

  it.each([
    [
      'missing',
      undefined,
      undefined,
      ImageManifestInvalid,
      'missing: every image declares its tools here ({"tools": []} for none)',
    ],
    ['not JSON', undefined, '{ nope', DefinitionError, `not valid JSON: ${jsonParseMessage('{ nope')}`],
    ['with an unknown top-level key', { tools: [], extra: 1 }, undefined, ImageManifestInvalid, 'unknown field extra'],
    [
      'with no tools list',
      {},
      undefined,
      ImageManifestInvalid,
      'missing field tools (a list; [] for an image with no tools of its own)',
    ],
    [
      'with a services key (R12: none until a plan adds harness services)',
      { tools: [], services: [] },
      undefined,
      ImageManifestInvalid,
      'unknown field services',
    ],
    [
      'with an unknown key on a tool',
      { tools: [imageTool({ command: 'ls' })] },
      undefined,
      ImageManifestInvalid,
      'unknown field tools[0].command',
    ],
    [
      'with a tool missing its timeoutMs',
      { tools: [{ ...imageTool(), timeoutMs: undefined }] },
      undefined,
      ImageManifestInvalid,
      'missing field tools[0].timeoutMs',
    ],
    [
      'with a timeoutMs over 60 s (R5)',
      { tools: [imageTool({ timeoutMs: 60_001 })] },
      undefined,
      ImageManifestInvalid,
      'tools[0].timeoutMs must be an integer in 1..60000',
    ],
    [
      'with an unknown class',
      { tools: [imageTool({ class: 'shell' })] },
      undefined,
      ImageManifestInvalid,
      'tools[0].class must be "files", "command", "network" or "container-command"',
    ],
    [
      'with a bad tool name',
      { tools: [imageTool({ name: 'count words' })] },
      undefined,
      ImageManifestInvalid,
      'tools[0].name must match /^[a-zA-Z_]\\w{0,63}$/',
    ],
    [
      'with a tool declared twice',
      { tools: [imageTool(), imageTool()] },
      undefined,
      ImageManifestInvalid,
      'tools[1].name "count_words" is declared twice',
    ],
    [
      'with a schema keyword outside the subset',
      { tools: [imageTool({ parameters: { type: 'object', properties: {}, additionalProperties: true } })] },
      undefined,
      ImageManifestInvalid,
      'tools[0].unknown field parameters.additionalProperties',
    ],
  ])('fails loading a manifest %s, naming the file and the key (A1, A18)', async (_, manifest, raw, type, problem) => {
    const root = await imageRoot(manifest, raw);
    expectError(
      await rejectionOf(new Definitions(root).image('demo')),
      type,
      `${join(root, 'images', 'demo', 'image.json')}: ${problem}`,
    );
  });

  /** A coding image's three keys as its image.json holds them (coding-agent R5, R7). */
  const codingKeys = (name: string): Pick<ImageManifest, 'folder' | 'loopTools' | 'vendor'> => {
    const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'images', name, 'image.json'), 'utf8')) as Pick<
      ImageManifest,
      'loopTools' | 'vendor'
    >;
    return { folder: true, loopTools: raw.loopTools, vendor: raw.vendor };
  };

  const vendorOf = (name: string): ImageManifest['vendor'] =>
    (JSON.parse(readFileSync(join(REPO_ROOT, 'images', name, 'image.json'), 'utf8')) as Pick<ImageManifest, 'vendor'>)
      .vendor;

  it('parses the manifests of every checked-in image the public export ships', () => {
    // The images it leaves out, the film crew's video-generation-crew, are tests/unit/definitions-tree.test.ts's (the
    // owner's answer to oss-0-2-8-film-crew; docs/plans/archive/oss-release.md R12).
    const images = readdirSync(join(REPO_ROOT, 'images'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && shipsPublicly(`images/${e.name}/`))
      .map((e) => e.name);
    // suite-erase-fails (agent-persistence A17) and suite-files (agent-files A3, A6, A11, A12) are the agent suites'
    // test-only images, never shipped (tools/release/pack.mts), image-generation-director (text-to-image R7) the
    // Image Generation team's scripted director, and video-generation-crew (film-crew R1, R31) the film crew's seven
    // leads, which joined the list in that plan's step 4, replaced the Video Generation team's scripted generator in
    // its step 6 and, in its step 7, the generator's image itself, deleted with the suite's move to the crew. The
    // Non-neural 3D Modeler's two step-agent images left with its team (docs/plans/archive/nonneural-3d-modeler-removal.md R1).
    // coding and suite-coding: the coding agent's image and its agent suite's (docs/plans/archive/coding-agent.md R5, R7, R18).
    // model-training-director: the model training team's scripted director (docs/plans/archive/model-training-team.md R12),
    // its pure modules built ahead of its turns; scripted, and given the run-model routes by a pack (Answered 60).
    // coding-team-director: the coding team's scripted director (docs/plans/archive/coding-team.md R13), its pure modules built
    // ahead of its protocol; coding-team-member: the team's six model members' image (R11, R12, R34).
    // suite-jobs: the jobs agent suite's scripted member (docs/plans/archive/resource-scheduler.md A21).
    // suite-app-stage: the web stage suite's scripted stub member, which calls no model (the web plan stage-e2e.md, R12).
    // suite-app-counter, suite-app-notes: Counter and Notes, the applications the chat framework is proven with
    // (docs/plans/chat.md, step 12), each one scripted member answering from its own code and serving a REST API of its own,
    // no model call.
    // chat: Chat's image (docs/plans/chat.md R27), which erases a person's chats; suite-app-chat: its scripted twin for the
    // web stage suite, which includes Chat's image to run its own loop (R174, R196).
    // suite-model-training-members: the model training twin's eleven model members (model-training-team Answered 32).
    // suite-coding-team-member: the coding team twin's six model members, opencode a script (coding-team R29).
    // thumbnailer: not an agent, the daemon's one-shot thumbnail image (web plan cloud-connect-artifacts R42), its
    // six vendored npm packages checked by tests/unit/thumbnailer-image.test.ts.
    expect(images.toSorted(byCodeUnit)).toEqual([
      'chat',
      'coding',
      'coding-team-director',
      'coding-team-member',
      'default-image',
      'image-generation-director',
      'memory',
      'model-training-director',
      'suite-app-chat',
      'suite-app-counter',
      'suite-app-notes',
      'suite-app-stage',
      'suite-coding',
      'suite-coding-team-member',
      'suite-erase-fails',
      'suite-files',
      'suite-jobs',
      'suite-model-training-members',
      'thumbnailer',
    ]);
    // Each whole manifest: hello-world's hold (patterns-phase-2 R7); memory's answer tools, exactly the names its code
    // sends, and the persistence it promises (agent-persistence R1, R16), which suite-erase-fails declares too (A17).
    const persists = { keepsMemory: true, eraseUser: true, stateSchema: 1 };
    const none = { keepsMemory: false, eraseUser: false, stateSchema: null };
    const expected: Record<string, ImageManifest> = {
      'default-image': { tools: [HOLD_DECLARATION] as ImageManifest['tools'], answerTools: [], ...none },
      memory: { tools: [], answerTools: [SAVE_FACTS.function.name, SAVE_PROCEDURES.function.name], ...persists },
      'suite-erase-fails': { tools: [], answerTools: [], ...persists },
      'suite-files': { tools: [], answerTools: [], ...none },
      'suite-jobs': { tools: [], answerTools: [], ...none, scripted: true },
      // The test-only applications' images and the web stage's stub (every suite-app-*) are one scripted member each, with no
      // tool and no persistence: a new application's image joins by its name, with no line here (chat step 12a).
      ...Object.fromEntries(
        images
          .filter((name) => name.startsWith('suite-app-'))
          .map((name): [string, ImageManifest] => [name, { tools: [], answerTools: [], ...none, scripted: true }]),
      ),
      // Chat's twin: one scripted member like the others, which also erases a person and includes Chat's image.
      'suite-app-chat': { tools: [], answerTools: [], ...none, eraseUser: true, scripted: true, includes: ['chat'] },
      'suite-model-training-members': { tools: [], answerTools: [], ...none, scripted: true },
      chat: { tools: [], answerTools: [], ...none, eraseUser: true },
      'image-generation-director': { tools: [], answerTools: [], ...none },
      'model-training-director': { tools: [], answerTools: [], ...none, scripted: true, runModels: true },
      // Their vendored files, and the member's loop tools, each checked by tests/unit/image-workspace.test.ts.
      'coding-team-director': {
        tools: [],
        answerTools: [],
        ...none,
        folder: true,
        vendor: vendorOf('coding-team-director'),
      },
      'coding-team-member': {
        tools: [],
        answerTools: [],
        ...none,
        workspace: true,
        loopTools: codingKeys('coding').loopTools,
        vendor: vendorOf('coding-team-member'),
      },
      // The twin's: the member's but for opencode and the unit suite's files, which it does not vendor (coding-team R29):
      // its 33 Alpine files, the director's first 33.
      'suite-coding-team-member': {
        tools: [],
        answerTools: [],
        ...none,
        workspace: true,
        loopTools: codingKeys('coding').loopTools,
        vendor: vendorOf('coding-team-member')?.filter(
          (v) =>
            vendorOf('coding-team-director')
              ?.slice(0, 33)
              .some((d) => d.file === v.file) === true,
        ),
      },
      // Their seven loop tools and vendored files, each checked by tests/unit/coding-image.test.ts.
      coding: { tools: [], answerTools: [], ...none, ...codingKeys('coding') },
      'suite-coding': { tools: [], answerTools: [], ...none, ...codingKeys('suite-coding') },
      thumbnailer: { tools: [], answerTools: [], ...none, vendor: vendorOf('thumbnailer') },
    };
    for (const name of images) {
      const file = join(REPO_ROOT, 'images', name, 'image.json');
      expect(parseImageManifest(JSON.parse(readFileSync(file, 'utf8')), file), name).toEqual(expected[name]);
    }
  });

  it.each([
    ['not a list', { tools: [], answerTools: 'save_facts' }, 'answerTools must be a list of tool names'],
    ['a bad name', { tools: [], answerTools: ['save facts'] }, 'answerTools[0] must match /^[a-zA-Z_]\\w{0,63}$/'],
    [
      'a name also a declared tool',
      { tools: [imageTool({ name: 'save_facts' })], answerTools: ['save_facts'] },
      'answerTools[0] "save_facts" is declared twice',
    ],
  ])('refuses answerTools that are %s', async (_, manifest, problem) => {
    const root = await imageRoot(manifest);
    expectError(
      await rejectionOf(new Definitions(root).image('demo')),
      ImageManifestInvalid,
      `${join(root, 'images', 'demo', 'image.json')}: ${problem}`,
    );
  });
});

describe('recipe tools (agent-tools R1, R2, R8, R13)', () => {
  const manifest = (tools: unknown[]): ImageManifest => parseImageManifest({ tools }, 'images/demo/image.json');
  const image = (tools: unknown[] = [imageTool(), imageTool({ name: 'summarise' })]) => ({
    name: 'demo',
    manifest: manifest(tools),
  });
  const resolve = (selected: string[], tools?: unknown[], granted: { module: string; command: string }[] = []) =>
    resolveTools({ recipe: 'demo', selected, image: image(tools), granted });
  const refusal = (run: () => unknown): ToolSelectionInvalid => {
    const error = thrownBy(run);
    expect((error as Error).constructor).toBe(ToolSelectionInvalid);
    return error as ToolSelectionInvalid;
  };

  it('selects one of two image tools and read_file; the gateway allows exactly the channel tools and those two (A1)', () => {
    expect(whole(resolve(['count_words', 'read_file']))).toEqual({
      selected: ['count_words', 'read_file'],
      granted: [],
      allowed: ['consult', 'count_words', 'list_agents', 'pass', 'read_file', 'reply', 'send_message'],
    });
  });

  it("admits the image's answer tools at the gateway, never as a selection, and never under another source's name", () => {
    const withAnswers = (answerTools: string[], selected: string[]) =>
      resolveTools({
        recipe: 'demo',
        selected,
        image: {
          name: 'demo',
          manifest: { tools: [], answerTools, keepsMemory: false, eraseUser: false, stateSchema: null },
        },
        granted: [],
      });
    expect(whole(withAnswers(['save_facts'], ['read_file']))).toEqual({
      selected: ['read_file'],
      granted: [],
      allowed: ['consult', 'list_agents', 'pass', 'read_file', 'reply', 'save_facts', 'send_message'],
    });
    const selected = refusal(() => withAnswers(['save_facts'], ['save_facts']));
    expect(selected.problem).toBe('unknown_tool');
    expect(selected.message).toBe(
      'recipes/demo.json: selects tool "save_facts", which neither image "demo" (images/demo/image.json), the common tools, the selectable channel tools nor the decide tool declare',
    );
    const named = refusal(() => withAnswers(['read_file'], []));
    expect(named.problem).toBe('name_conflict');
    expect(named.message).toBe(
      'recipes/demo.json: tool "read_file" is declared by both the common tools (the agent SDK) and image "demo"\'s answer tools (images/demo/image.json)',
    );
  });

  it('refuses a selected name no source declares, naming it (A1)', () => {
    const error = refusal(() => resolve(['read_file', 'launch_rockets']));
    expect(error.problem).toBe('unknown_tool');
    expect(error.message).toBe(
      'recipes/demo.json: selects tool "launch_rockets", which neither image "demo" (images/demo/image.json), the common tools, the selectable channel tools nor the decide tool declare',
    );
  });

  it('selects reply_with_files as it selects a common tool, the gateway admitting it; an image may not declare it (agent-files R12)', () => {
    expect(whole(resolve(['reply_with_files', 'read_file']))).toEqual({
      selected: ['reply_with_files', 'read_file'],
      granted: [],
      allowed: ['consult', 'list_agents', 'pass', 'read_file', 'reply', 'reply_with_files', 'send_message'],
    });
    // Unselected, the gateway refuses it as any unselected tool.
    expect(whole(resolve(['read_file']))).toEqual({
      selected: ['read_file'],
      granted: [],
      allowed: ['consult', 'list_agents', 'pass', 'read_file', 'reply', 'send_message'],
    });
    const error = refusal(() => resolve([], [imageTool({ name: 'reply_with_files' })]));
    expect(error.problem).toBe('name_conflict');
    expect(error.message).toBe(
      'recipes/demo.json: tool "reply_with_files" is declared by both the selectable channel tools (the agent SDK) and image "demo" (images/demo/image.json)',
    );
  });

  it('refuses an image tool named like a common tool or a channel tool, naming both sources (A1)', () => {
    for (const [name, other] of [
      ['read_file', 'the common tools (the agent SDK)'],
      ['reply', 'the channel tools'],
    ] as const) {
      const error = refusal(() => resolve([], [imageTool({ name })]));
      expect(error.problem).toBe('name_conflict');
      expect(error.message).toBe(
        `recipes/demo.json: tool "${name}" is declared by both ${other} and image "demo" (images/demo/image.json)`,
      );
    }
  });

  it('refuses a module grant whose wire name another source already has, naming both', () => {
    const error = refusal(() =>
      resolve([], [imageTool({ name: 'web__search' })], [{ module: 'web', command: 'search' }]),
    );
    expect(error.problem).toBe('name_conflict');
    expect(error.message).toBe(
      'recipes/demo.json: tool "web__search" is declared by both image "demo" (images/demo/image.json) and module grant web/search',
    );
  });

  it('admits launch_agent at the gateway only for a recipe with a launch grant (patterns-phase-3 R29)', () => {
    const select = (launch?: boolean) =>
      resolveTools({
        recipe: 'demo',
        selected: ['read_file'],
        image: image(),
        granted: [],
        ...(launch === undefined ? {} : { launch }),
      });
    const withoutLaunch = {
      selected: ['read_file'],
      granted: [],
      allowed: ['consult', 'list_agents', 'pass', 'read_file', 'reply', 'send_message'],
    };
    expect(whole(select(true))).toEqual({
      selected: ['read_file'],
      granted: [],
      allowed: ['consult', 'launch_agent', 'list_agents', 'pass', 'read_file', 'reply', 'send_message'],
    });
    expect(whole(select(false))).toEqual(withoutLaunch);
    expect(whole(select())).toEqual(withoutLaunch);
  });

  it.each([
    ['launch_agent, offered only by a launch grant', ['launch_agent'], []],
    ['reply, a channel tool every agent has', ['reply'], []],
    ["a module grant's wire name", ['web__search'], [{ module: 'web', command: 'search' }]],
  ])(
    'refuses selecting %s, as no source a recipe selects from declares it (R29, extension-modules R29)',
    (_, selected, granted) => {
      const error = refusal(() => resolve(selected, undefined, granted));
      expect(error.problem).toBe('unknown_tool');
      expect(error.message).toBe(
        `recipes/demo.json: selects tool "${String(selected[0])}", which neither image "demo" (images/demo/image.json), the common tools, the selectable channel tools nor the decide tool declare`,
      );
    },
  );

  it('refuses an image tool named launch_agent, naming the launch tool', () => {
    const error = refusal(() => resolve([], [imageTool({ name: 'launch_agent' })]));
    expect(error.problem).toBe('name_conflict');
    expect(error.message).toBe(
      'recipes/demo.json: tool "launch_agent" is declared by both the launch tool (a launch grant) and image "demo" (images/demo/image.json)',
    );
  });

  it.each(['command', 'network'])(
    'refuses a selected image tool of class %s, naming the tool and the plugin form (A12)',
    (toolClass) => {
      const error = refusal(() => resolve(['run_it'], [imageTool({ name: 'run_it', class: toolClass })]));
      expect(error.problem).toBe('class_forbidden');
      expect(error.message).toBe(
        `recipes/demo.json: selects tool "run_it", which image "demo" (images/demo/image.json) declares with class "${toolClass}": ` +
          'a tool that runs a command or reaches a network is never an image tool; make it a harness plugin module ' +
          '(docs/plans/archive/extension-modules.md R28–R33) and grant it',
      );
    },
  );

  it('counts selected and granted tools against 11, naming each count and the limit (A2)', () => {
    const imageTools = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'].map((name) => imageTool({ name }));
    const ten = [...COMMON_TOOL_NAMES.slice(0, 2), ...imageTools.map((t) => t.name)];
    const grants = [
      { module: 'web', command: 'search' },
      { module: 'web', command: 'fetch' },
      { module: 'aws', command: 's3_list' },
    ];
    const error = refusal(() => resolve(ten, imageTools, grants));
    expect(error.problem).toBe('too_many_tools');
    expect(error.message).toBe(
      'recipes/demo.json: selects 10 tools and grants 3 module tools: 13, over the limit of 11 (16 per model request, less 5 reserved for the 5 channel tools)',
    );
    // 8 selected and 3 granted is exactly the limit: allowed, the module tools by their wire names.
    expect(whole(resolve(ten.slice(0, 8), imageTools, grants))).toEqual({
      selected: ['list_files', 'read_file', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
      granted: ['web__search', 'web__fetch', 'aws__s3_list'],
      allowed: [
        'a1',
        'a2',
        'a3',
        'a4',
        'a5',
        'a6',
        'aws__s3_list',
        'consult',
        'list_agents',
        'list_files',
        'pass',
        'read_file',
        'reply',
        'send_message',
        'web__fetch',
        'web__search',
      ],
    });
  });

  it('holds a scripted image’s recipe to no per-request limit, since its agent sends no tool to a model (film-crew decision 48)', () => {
    // The cinematographer's four file tools and nine grants (film-crew R24): 13, over the 11 a model request leaves.
    const scripted = {
      name: 'crew',
      manifest: parseImageManifest({ tools: [], scripted: true }, 'images/crew/image.json'),
    };
    const grants = ['generate', 'edit', 'crops'].map((command) => ({ module: 'image_generation', command }));
    const video = ['animate', 'extend', 'review', 'cut', 'strips', 'frame'].map((command) => ({
      module: 'video_generation',
      command,
    }));
    const selected = ['read_file', 'write_file', 'list_files', 'reply_with_files'];
    const resolved = resolveTools({
      recipe: 'cinematographer',
      selected,
      image: scripted,
      granted: [...grants, ...video],
    });
    // The selection whole, the gateway's allowed set with it (R1-ASR-001).
    const wires = [
      'image_generation__generate',
      'image_generation__edit',
      'image_generation__crops',
      'video_generation__animate',
      'video_generation__extend',
      'video_generation__review',
      'video_generation__cut',
      'video_generation__strips',
      'video_generation__frame',
    ];
    expect(whole(resolved)).toEqual({
      selected,
      granted: wires,
      allowed: [
        'consult',
        'image_generation__crops',
        'image_generation__edit',
        'image_generation__generate',
        'list_agents',
        'list_files',
        'pass',
        'read_file',
        'reply',
        'reply_with_files',
        'send_message',
        'video_generation__animate',
        'video_generation__cut',
        'video_generation__extend',
        'video_generation__frame',
        'video_generation__review',
        'video_generation__strips',
        'write_file',
      ],
    });
    // Every other check of a scripted recipe's tools still holds (decision 48; R1-SEM-005): an unknown name, a name two
    // sources declare and an image tool of a class a recipe never selects are each refused, as on any image.
    const scriptedWith = (tools: unknown[]): typeof scripted => ({
      name: 'crew',
      manifest: parseImageManifest({ tools, scripted: true }, 'images/crew/image.json'),
    });
    const refused = [
      () => resolveTools({ recipe: 'cinematographer', selected: ['shoot'], image: scripted, granted: [] }),
      () =>
        resolveTools({
          recipe: 'cinematographer',
          selected: [],
          image: scriptedWith([imageTool({ name: 'video_generation__cut' })]),
          granted: video,
        }),
      () =>
        resolveTools({
          recipe: 'cinematographer',
          selected: ['run_it'],
          image: scriptedWith([imageTool({ name: 'run_it', class: 'command' })]),
          granted: [],
        }),
    ].map((run) => {
      const thrown = refusal(run);
      return [thrown.problem, thrown.message];
    });
    expect(refused).toEqual([
      [
        'unknown_tool',
        'recipes/cinematographer.json: selects tool "shoot", which neither image "crew" (images/crew/image.json), the common tools, the selectable channel tools nor the decide tool declare',
      ],
      [
        'name_conflict',
        'recipes/cinematographer.json: tool "video_generation__cut" is declared by both image "crew" (images/crew/image.json) and module grant video_generation/cut',
      ],
      [
        'class_forbidden',
        'recipes/cinematographer.json: selects tool "run_it", which image "crew" (images/crew/image.json) declares with class "command": ' +
          'a tool that runs a command or reaches a network is never an image tool; make it a harness plugin module ' +
          '(docs/plans/archive/extension-modules.md R28–R33) and grant it',
      ],
    ]);
    // The same recipe on an image whose agent calls a model is refused, naming the counts.
    const error = refusal(() =>
      resolveTools({ recipe: 'cinematographer', selected, image: image(), granted: [...grants, ...video] }),
    );
    expect([error.problem, error.message]).toEqual([
      'too_many_tools',
      'recipes/cinematographer.json: selects 4 tools and grants 9 module tools: 13, over the limit of 11 (16 per model request, less 5 reserved for the 5 channel tools)',
    ]);
  });

  it('reads an image manifest’s scripted, only true, and refuses any other value naming the field', () => {
    expect(parseImageManifest({ tools: [], scripted: true }, 'images/crew/image.json')).toEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
      scripted: true,
    });
    expect(parseImageManifest({ tools: [] }, 'images/crew/image.json')).toEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
    });
    // The refusal's class with its message (R1-ASR-001).
    expectError(
      thrownBy(() => parseImageManifest({ tools: [], scripted: false }, 'images/crew/image.json')),
      ImageManifestInvalid,
      'images/crew/image.json: scripted must be true (omit it for an image whose agent calls a model)',
    );
  });

  it('reads runModels, only true and only beside scripted (model-training-team R33, Answered 60)', () => {
    expect(parseImageManifest({ tools: [], scripted: true, runModels: true }, 'images/director/image.json')).toEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
      scripted: true,
      runModels: true,
    });
    expectError(
      thrownBy(() => parseImageManifest({ tools: [], scripted: true, runModels: false }, 'images/director/image.json')),
      ImageManifestInvalid,
      'images/director/image.json: runModels must be true (omit it for an image no pack may give the run-model routes)',
    );
    expectError(
      thrownBy(() => parseImageManifest({ tools: [], runModels: true }, 'images/director/image.json')),
      ImageManifestInvalid,
      'images/director/image.json: runModels is only for a scripted image: no model is given the run-model routes (docs/plans/archive/model-training-team.md R33)',
    );
  });

  it('names a module command whose wire name would pass 64 characters, or does not match the pattern (A2)', () => {
    expect(moduleToolWireName('web', 'search')).toBe('web__search');
    const module = 'm'.repeat(30);
    const command = 'c'.repeat(33); // 30 + 2 + 33 = 65
    expectError(
      thrownBy(() => resolve([], [], [{ module, command }])),
      ModuleToolNameInvalid,
      `module tool ${module}/${command}: its wire name ${module}__${command} is 65 characters, over 64`,
    );
    expect(moduleToolWireName(module, 'c'.repeat(32))).toBe(`${module}__${'c'.repeat(32)}`);
    expectError(
      thrownBy(() => moduleToolWireName('Web', 'search')),
      ModuleToolNameInvalid,
      'module tool Web/search: the module name must match /^[a-z][a-z0-9_]*$/',
    );
    expectError(
      thrownBy(() => moduleToolWireName('web', 'se/arch')),
      ModuleToolNameInvalid,
      'module tool web/se/arch: the command name must match /^[a-z][a-z0-9_]*$/',
    );
  });

  it('refuses a recipe tools list that is missing, not a list of names, or names a tool twice', () => {
    const noTools = Object.fromEntries(Object.entries(validRecipe).filter(([key]) => key !== 'tools'));
    const LIST_RULE = 'r.json: tools must be a list of tool names matching /^[a-zA-Z_]\\w{0,63}$/ ([] for none)';
    for (const [raw, message] of [
      [noTools, 'r.json: missing field tools'],
      [{ ...validRecipe, tools: 'read_file' }, LIST_RULE],
      [{ ...validRecipe, tools: ['read file'] }, LIST_RULE],
      [{ ...validRecipe, tools: ['read_file', 'read_file'] }, 'r.json: tools names "read_file" twice'],
    ] as const) {
      expectError(
        thrownBy(() => parseRecipe(raw, 'r.json')),
        DefinitionError,
        message,
      );
    }
  });

  it('both existing recipes, and hello-router, select the six common tools that attach nothing, which their images serve (R8; look_at is 3d-modeler R10, for a model with an mmproj; listen_to film-crew R35, for one with serve.audio)', async () => {
    const definitions = new Definitions(REPO_ROOT);
    const withoutLookAt = COMMON_TOOL_NAMES.filter((n) => n !== 'look_at' && n !== 'listen_to');
    for (const id of ['hello-world', 'memory', 'hello-router']) {
      const recipe = await definitions.recipe(id);
      expect(recipe.tools, id).toEqual(withoutLookAt);
      const selection = resolveTools({
        recipe: id,
        selected: recipe.tools,
        image: await definitions.image(recipe.image),
        granted: [],
      });
      // The gateway accepts the channel tools, the six and the image's answer tools: memory's two, none for the others.
      expect(whole(selection), id).toEqual({
        selected: withoutLookAt,
        granted: [],
        allowed: [
          'append_file',
          'blackboard_post',
          'blackboard_read',
          'consult',
          'list_agents',
          'list_files',
          'pass',
          'read_file',
          'reply',
          ...(id === 'memory' ? ['save_facts', 'save_procedures'] : []),
          'send_message',
          'write_file',
        ],
      });
    }
  });
});

describe('parseCatalogueEntry, hosted models (docs/plans/archive/text-to-image.md R2; was mesh, 3d-modeler R14)', () => {
  const validMesh = (): Record<string, unknown> => ({
    kind: 'hosted',
    id: 'triposplat',
    repo: 'VAST-AI/TripoSplat',
    revision: '56a96e603204ec410c4da60c13ea4fa09a2169a9',
    weights: 'diffusion_models/triposplat_fp16.safetensors',
    files: [
      {
        path: 'diffusion_models/triposplat_fp16.safetensors',
        size: 741106994,
        sha256: 'c870b97ac1d6bc9177608a5ec625e19ef9f3c5019aa68f64b0fb7803abcd6d20',
      },
    ],
    license: {
      id: 'mit',
      source: 'https://huggingface.co/VAST-AI/TripoSplat/blob/56a96e603204ec410c4da60c13ea4fa09a2169a9/README.md',
      verified: '2026-10-25',
    },
    serve: { env: 'mesh' },
  });

  it('returns every field of a valid hosted entry, its serve naming the environment', () => {
    const parsed = parseCatalogueEntry(validMesh(), 'm.json');
    const mesh: HostedModelEntry = parsed as HostedModelEntry;
    expect(mesh.serve.env).toBe('mesh');
    expect(parsed).toEqual(validMesh());
  });

  it.each([
    [
      'no serve',
      Object.fromEntries(Object.entries(validMesh()).filter(([k]) => k !== 'serve')),
      'm.json: missing field serve',
    ],
    ['an unknown serve key', { ...validMesh(), serve: { env: 'mesh', x: 1 } }, 'm.json: unknown field serve.x'],
    [
      'the retired kind mesh (text-to-image R2)',
      { ...validMesh(), kind: 'mesh' },
      'm.json: kind must be "chat", "embedding", "decider", "decider-base" or "hosted"',
    ],
    [
      'an env that is not an id',
      { ...validMesh(), serve: { env: 'Mesh Env' } },
      `m.json: serve.env "Mesh Env" does not match ${ID_RULE}`,
    ],
  ])('refuses %s', (_name, raw, message) => {
    expectError(
      thrownBy(() => parseCatalogueEntry(raw, 'm.json')),
      DefinitionError,
      message,
    );
  });
});

describe('the catalogue guard (agent-tools A9)', () => {
  it("every module's checked-in catalogue entry the public export ships parses under R8 too, and its id is its file name (licence-agreement A8)", () => {
    // image_generation's twenty-three entries, the image-generation ladders' (docs/plans/archive/image-generation.md R7) and
    // birefnet (P2's method (c), docs/plans/archive/film-crew.md R24a), shipped from 0.2.11; model_training's two bases and
    // their two servedAs entries (model-training-team Status mt6s, mtP): video_generation, which holds the others, is
    // left out of the export, and its entries are tests/unit/definitions-tree.test.ts's (docs/plans/archive/oss-release.md R12).
    const files = moduleCatalogueFiles(REPO_ROOT).filter(([pack]) => shipsPublicly(`modules/${pack}/`));
    expect(files.map(([pack, f]) => `${pack}/${f}`).sort(byCodeUnit)).toEqual([
      'image_generation/birefnet.json',
      'image_generation/chroma1-hd.json',
      'image_generation/firered-image-edit-1-1.json',
      'image_generation/flux-2-klein-4b.json',
      'image_generation/hidream-i1-fast-text-encoders.json',
      'image_generation/hidream-i1-fast.json',
      'image_generation/hidream-i1-full-scheduler.json',
      'image_generation/hidream-i1-full.json',
      'image_generation/hidream-o1-image.json',
      'image_generation/joyai-image-edit.json',
      'image_generation/llama-3.1-8b-instruct.json',
      'image_generation/longcat-image-edit-scheduler.json',
      'image_generation/longcat-image-edit.json',
      'image_generation/omnigen-v1.json',
      'image_generation/qwen-image-2512.json',
      'image_generation/qwen-image-edit-2511-common.json',
      'image_generation/qwen-image-edit-2511-lightning.json',
      'image_generation/qwen-image-edit-2511-text-encoder.json',
      'image_generation/qwen-image-edit-2511.json',
      'image_generation/z-image-turbo-text-encoder.json',
      'image_generation/z-image-turbo-vae.json',
      'image_generation/z-image-turbo.json',
      'image_generation/z-image.json',
      'model_training/ministral-3-8b-instruct-2512-bf16.json',
      'model_training/ministral-3-8b-instruct-2512-q8_0.json',
      'model_training/qwen3-0.6b-base-q8_0.json',
      'model_training/qwen3-0.6b-base.json',
    ]);
    files.forEach(([pack, file]) => {
      const text = readFileSync(join(REPO_ROOT, 'modules', pack, 'catalogue', file), 'utf8');
      expect(`${parseCatalogueEntry(JSON.parse(text), file).id}.json`).toBe(file);
    });
  });

  it('every checked-in catalogue entry parses, and its id is its file name', () => {
    const files = readdirSync(join(REPO_ROOT, 'catalogue'))
      .filter((f) => f.endsWith('.json'))
      .sort(byCodeUnit);
    // The seventeen root entries, named, so an emptied or moved catalogue/ fails here (the unit-test review's R2-ASR-011);
    // GLM's and GPT-OSS's are model-ladder R21's candidates, DeepSeek's model-builds R18's, the two Qwen Q4_K_M ones
    // Chat's comparison's (R249).
    expect(files).toEqual([
      'deepseek-v4.1-flash-1017-ud-q4_k_xl.json',
      'gemma-4-12b-it-q8_0.json',
      'glm-5.3-flash-ud-q4_k_xl.json',
      'gpt-oss-120b-mxfp4.json',
      'pico-v2-q8_0.json',
      'qwen3-0.6b-q8_0.json',
      'qwen3-1.7b-q8_0.json',
      'qwen3-14b-q4_k_m.json',
      'qwen3-4b-q4_k_m.json',
      'qwen3-8b-q4_k_m.json',
      'qwen3-embedding-0.6b-q8_0.json',
      'qwen3-vl-8b-instruct-q4_k_m.json',
      'qwen3.5-2b-base.json',
      'qwen3.6-35b-a3b-q4_k_m.json',
      'qwen3.8-27b-q4_k_m.json',
      'qwen3.8-27b-q8_0.json',
      'strands-decider-2b-hobson-v19.json',
    ]);
    for (const file of files) {
      const entry = parseCatalogueEntry(JSON.parse(readFileSync(join(REPO_ROOT, 'catalogue', file), 'utf8')), file);
      expect(`${entry.id}.json`).toBe(file);
    }
  });
});

describe('the decision model in the catalogue (docs/plans/archive/decider-tool.md R1, A1)', () => {
  const ADAPTER_ID = 'strands-decider-2b-hobson-v19';
  const BASE_ID = 'qwen3.5-2b-base';
  const adapterRaw = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(REPO_ROOT, 'catalogue', `${ADAPTER_ID}.json`), 'utf8')) as Record<string, unknown>;
  const baseRaw = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(REPO_ROOT, 'catalogue', `${BASE_ID}.json`), 'utf8')) as Record<string, unknown>;

  /** A catalogue folder holding the given entries, by id, and its root. */
  async function catalogue(entries: Record<string, unknown>): Promise<{ definitions: Definitions; root: string }> {
    const root = await tempRoot('asha-decider-catalogue-');
    await mkdir(join(root, 'catalogue'));
    for (const [id, entry] of Object.entries(entries))
      await writeFile(join(root, 'catalogue', `${id}.json`), JSON.stringify(entry));
    return { definitions: new Definitions(root), root };
  }

  it('the two checked-in entries parse, pinned exactly as R1 gives them, and the adapter names its base', async () => {
    const { adapter, base } = await new Definitions(REPO_ROOT).decider(ADAPTER_ID);
    // Each entry whole (R1: every file with its size and sha256, P0, P7), as the model store verifies a download
    // against it. Each digest is written before its file's name, so no file name (`tokenizer.json`) reads to a secret
    // scanner as a key naming a value (docs/plans/archive/oss-release.md R6: the test's values are built so no rule matches,
    // never allowed by a list).
    expect(adapter).toEqual({
      kind: 'decider',
      id: ADAPTER_ID,
      repo: 'StrandsAgents/strands-decider-2B-hobson-v19',
      revision: 'bb282d786bc251fd4e3068de3ada9ddbb38127cd',
      weights: 'lora/adapter_model.safetensors',
      files: [
        {
          sha256: '2ae86f2ed56975f68e8f2f368104df8ce0ff4b7d9d146dcaf8eec5626d62449d',
          size: 743,
          path: 'hobson_config.json',
        },
        {
          sha256: 'daad0727152b6185447cee36f78230c144312feb7b19f02749b19645238b5287',
          size: 4_213_224,
          path: 'head.safetensors',
        },
        {
          sha256: 'eb48e4ff81569664c4dd2a504b53da598eeaa390c265c2269ce4fe7526eab38a',
          size: 1_271,
          path: 'lora/adapter_config.json',
        },
        {
          sha256: '701bdb895887097f7954ec7eb06f7937d3b790035b5462195eb26abd80a4aebc',
          size: 67_324_872,
          path: 'lora/adapter_model.safetensors',
        },
        {
          sha256: 'a2cdd2e108566b09079afa8d266e9e65e7c280f27b771218237a06de5ba9cd86',
          size: 19_989_592,
          path: 'tokenizer.json',
        },
        {
          sha256: '8671bed7c852ce9e661be94f179a7b4ffd091c2a65aea0363e5501c20318ee45',
          size: 1_128,
          path: 'tokenizer_config.json',
        },
        {
          sha256: '95e36511c33366a2105047cae24c04a60f09c4c755662050986eaf5547bf6fe9',
          size: 13_079,
          path: 'LICENSE.md',
        },
        { sha256: 'e9bd6ec77988cf45a0b13ebf3193743bcf1c9a0bd34f43bed84a211c76025ecb', size: 9_841, path: 'README.md' },
      ],
      license: {
        id: 'apache-2.0',
        source:
          'https://huggingface.co/StrandsAgents/strands-decider-2B-hobson-v19/blob/bb282d786bc251fd4e3068de3ada9ddbb38127cd/LICENSE.md',
        verified: '2026-10-03',
      },
      base: BASE_ID,
    });
    expect(base).toEqual({
      kind: 'decider-base',
      id: BASE_ID,
      repo: 'Qwen/Qwen3.5-2B-Base',
      revision: 'b1485b2fa6dfa1287294f269f5fb618e03d52d7c',
      weights: 'model.safetensors-00001-of-00001.safetensors',
      files: [
        {
          sha256: 'ed1c1723241f23f7f4e23430759cbd7dcfb4103cbdfe052bfe7626b57c2615b4',
          size: 2_908,
          path: 'config.json',
        },
        {
          sha256: '928acbf11878c32185bbd863514d191769285065ab9ea14fbfe431303f5fdf2d',
          size: 4_548_221_488,
          path: 'model.safetensors-00001-of-00001.safetensors',
        },
        {
          sha256: '74d2ddfe79f10f35b27b498632f02b97b60dd9ec39b35d7c5a890c399284e319',
          size: 64_460,
          path: 'model.safetensors.index.json',
        },
        { sha256: '50cbab8a892c5f2993b8c7351a99182507472def3b1374558308605d99b86b32', size: 11_343, path: 'LICENSE' },
        { sha256: '50ca45b87d976d9850de95ad00e76fba77e105c2cdef1093b8e3bb261d9a1787', size: 3_721, path: 'README.md' },
      ],
      license: {
        id: 'apache-2.0',
        source: 'https://huggingface.co/Qwen/Qwen3.5-2B-Base/blob/b1485b2fa6dfa1287294f269f5fb618e03d52d7c/LICENSE',
        verified: '2026-10-03',
      },
    });
  });

  it('a decider whose base names no entry, or an entry of another kind, fails loading, naming both', async () => {
    const missing = await catalogue({ [ADAPTER_ID]: adapterRaw() });
    const baseFile = join(missing.root, 'catalogue', `${BASE_ID}.json`);
    expectError(
      await rejectionOf(missing.definitions.decider(ADAPTER_ID)),
      DefinitionError,
      `catalogue/${ADAPTER_ID}.json: decider "${ADAPTER_ID}" names base "${BASE_ID}", which is no decider-base entry: ` +
        `${baseFile}: catalogue entry "${BASE_ID}" does not exist`,
    );
    const chat = await catalogue({ [ADAPTER_ID]: adapterRaw(), [BASE_ID]: { ...validEntry(), id: BASE_ID } });
    expectError(
      await rejectionOf(chat.definitions.decider(ADAPTER_ID)),
      DefinitionError,
      `catalogue/${ADAPTER_ID}.json: decider "${ADAPTER_ID}" names base "${BASE_ID}", which is a chat entry, not a decider-base entry`,
    );
    // Both entries, each exactly as its file gives it.
    const both = await catalogue({ [ADAPTER_ID]: adapterRaw(), [BASE_ID]: baseRaw() });
    expect(await both.definitions.decider(ADAPTER_ID)).toEqual({ adapter: adapterRaw(), base: baseRaw() });
  });

  it('a file without its sha256, and a pickle file, each fail naming the file and the field', () => {
    const noSha = adapterRaw();
    (noSha['files'] as Record<string, unknown>[])[1] = { path: 'head.safetensors', size: 4213224 };
    const pickle = baseRaw();
    (pickle['files'] as Record<string, unknown>[])[1] = { path: 'pytorch_model.bin', size: 1, sha256: 'a'.repeat(64) };
    const noBase = Object.fromEntries(Object.entries(adapterRaw()).filter(([key]) => key !== 'base'));
    for (const [raw, file, message] of [
      [noSha, 'd.json', 'd.json: missing field files[1].sha256'],
      [
        pickle,
        'b.json',
        'b.json: files[1].path "pytorch_model.bin" is a pickle format; only GGUF or safetensors weights are allowed',
      ],
      [{ ...adapterRaw(), base: 'Not An Id' }, 'd.json', `d.json: base "Not An Id" does not match ${ID_RULE}`],
      [noBase, 'd.json', 'd.json: missing field base'],
      [{ ...baseRaw(), base: BASE_ID }, 'b.json', 'b.json: unknown field base'],
    ] as const) {
      expectError(
        thrownBy(() => parseCatalogueEntry(raw, file)),
        DefinitionError,
        message,
      );
    }
  });

  it('chatModel and embeddingModel refuse both kinds, naming the kind, so llama-server is never given one', async () => {
    const definitions = new Definitions(REPO_ROOT);
    for (const [refused, message] of [
      [
        () => definitions.chatModel(ADAPTER_ID),
        `catalogue/${ADAPTER_ID}.json: "${ADAPTER_ID}" is a decider model, not a chat model`,
      ],
      [
        () => definitions.chatModel(BASE_ID),
        `catalogue/${BASE_ID}.json: "${BASE_ID}" is a decider-base model, not a chat model`,
      ],
      [
        () => definitions.embeddingModel(ADAPTER_ID),
        `catalogue/${ADAPTER_ID}.json: "${ADAPTER_ID}" is a decider model, not an embedding model`,
      ],
      [
        () => definitions.embeddingModel(BASE_ID),
        `catalogue/${BASE_ID}.json: "${BASE_ID}" is a decider-base model, not an embedding model`,
      ],
      [
        () => definitions.decider('qwen3-8b-q4_k_m'),
        'catalogue/qwen3-8b-q4_k_m.json: "qwen3-8b-q4_k_m" is a chat model, not a decider',
      ],
    ] as const) {
      expectError(await rejectionOf(refused()), DefinitionError, message);
    }
  });
});

describe("a recipe's decisions (docs/plans/archive/decider-tool.md R10, A10)", () => {
  const choice = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: 'choice',
    question: 'Which desk?',
    options: { billing: 'money', technical: 'bugs' },
    minConfidence: 0.5,
    ...extra,
  });
  const checks = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: 'checks',
    checks: { day: { question: 'A day?', yes: 'names a day', no: 'names none' } },
    yesAt: 0.5,
    ...extra,
  });
  /** `choice()` and `checks()` as the parser returns them. */
  const CHOICE = {
    kind: 'choice',
    question: 'Which desk?',
    options: { billing: 'money', technical: 'bugs' },
    minConfidence: 0.5,
  };
  const CHECKS = {
    kind: 'checks',
    checks: { day: { question: 'A day?', yes: 'names a day', no: 'names none' } },
    yesAt: 0.5,
  };
  const deciding = (decisions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validRecipe,
    tools: ['decide'],
    messageTimeoutMs: 4_475_000,
    decisions,
    ...extra,
  });
  const parse = (raw: Record<string, unknown>) => parseRecipe(raw, 'teams/t/triage.json');
  const refused = (raw: Record<string, unknown>, problem: string) => {
    expectError(
      thrownBy(() => parse(raw)),
      DefinitionError,
      `teams/t/triage.json: ${problem}`,
    );
  };
  const names = (n: number, prefix = 'o'): Record<string, string> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(i)}`, 'm']));
  const decisionsOf = (recipe: ReturnType<typeof parse>): Readonly<Record<string, unknown>> =>
    present(recipe.decisions, 'recipe.decisions');
  /** The decisions parsed from a recipe deciding `decisions`. */
  const parsed = (decisions: unknown) => decisionsOf(parse(deciding(decisions)));
  const NAME_RULE = 'the name must match /^[a-z][a-z0-9_]{0,31}$/';

  it('parses a choice and a set of checks, kept in the recipe order', () => {
    const recipe = parse(deciding({ specialist: choice(), complete: checks() }));
    expect(recipe.decisions).toEqual({
      specialist: {
        kind: 'choice',
        question: 'Which desk?',
        options: { billing: 'money', technical: 'bugs' },
        minConfidence: 0.5,
      },
      complete: {
        kind: 'checks',
        checks: { day: { question: 'A day?', yes: 'names a day', no: 'names none' } },
        yesAt: 0.5,
      },
    });
    expect(Object.keys(decisionsOf(recipe))).toEqual(['specialist', 'complete']);
    expect(parse({ ...validRecipe }).decisions).toBeUndefined();
  });

  it('crosses every limit at its edge: one past it fails, naming the recipe file and the field', () => {
    // 1 and 8 decisions pass; 0 and 9 fail.
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${String(i)}`, choice()]));
    const manyParsed = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${String(i)}`, CHOICE]));
    expect(parsed({ d: choice() })).toEqual({ d: CHOICE });
    expect(parsed(many(8))).toEqual(manyParsed(8));
    refused(deciding({}), 'decisions must hold 1 to 8 decisions, not 0');
    refused(deciding(many(9)), 'decisions must hold 1 to 8 decisions, not 9');
    // Names: 32 characters pass, 33 and a capital fail.
    expect(parsed({ [`a${'b'.repeat(31)}`]: choice() })).toEqual({ [`a${'b'.repeat(31)}`]: CHOICE });
    refused(deciding({ [`a${'b'.repeat(32)}`]: choice() }), `decisions.a${'b'.repeat(32)}: ${NAME_RULE}`);
    refused(deciding({ Billing: choice() }), `decisions.Billing: ${NAME_RULE}`);
    // A question of 300 passes, 301 fails.
    expect(parsed({ d: choice({ question: 'q'.repeat(300) }) })).toEqual({
      d: { ...CHOICE, question: 'q'.repeat(300) },
    });
    refused(
      deciding({ d: choice({ question: 'q'.repeat(301) }) }),
      'decisions.d.question must be a string of 1 to 300 characters',
    );
    // 2 and 24 options pass; 1 and 25 fail.
    expect(parsed({ d: choice({ options: names(2) }) })).toEqual({ d: { ...CHOICE, options: { o0: 'm', o1: 'm' } } });
    expect(parsed({ d: choice({ options: names(24) }) })).toEqual({ d: { ...CHOICE, options: names(24) } });
    refused(deciding({ d: choice({ options: names(1) }) }), 'decisions.d.options must hold 2 to 24 options, not 1');
    refused(deciding({ d: choice({ options: names(25) }) }), 'decisions.d.options must hold 2 to 24 options, not 25');
    // A meaning of 200 passes, 201 fails; an option named unsure fails.
    expect(parsed({ d: choice({ options: { a: 'm'.repeat(200), b: 'n' } }) })).toEqual({
      d: { ...CHOICE, options: { a: 'm'.repeat(200), b: 'n' } },
    });
    refused(
      deciding({ d: choice({ options: { a: 'm'.repeat(201), b: 'n' } }) }),
      'decisions.d.options.a must be a string of 1 to 200 characters',
    );
    refused(
      deciding({ d: choice({ options: { unsure: 'm', b: 'n' } }) }),
      'decisions.d.options names "unsure", the answer reserved for a choice below its minConfidence',
    );
    // minConfidence and yesAt: 0 and 1 pass, −0.1 and 1.1 fail.
    for (const v of [0, 1]) {
      expect(parsed({ d: choice({ minConfidence: v }) })).toEqual({ d: { ...CHOICE, minConfidence: v } });
      expect(parsed({ d: checks({ yesAt: v }) })).toEqual({ d: { ...CHECKS, yesAt: v } });
    }
    for (const v of [-0.1, 1.1]) {
      refused(deciding({ d: choice({ minConfidence: v }) }), 'decisions.d.minConfidence must be a number from 0 to 1');
      refused(deciding({ d: checks({ yesAt: v }) }), 'decisions.d.yesAt must be a number from 0 to 1');
    }
    // 1 and 8 checks pass; 0 and 9 fail.
    const check = { question: 'q?', yes: 'y', no: 'n' };
    const someChecks = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${String(i)}`, check]));
    expect(parsed({ d: checks({ checks: someChecks(1) }) })).toEqual({ d: { ...CHECKS, checks: { c0: check } } });
    expect(parsed({ d: checks({ checks: someChecks(8) }) })).toEqual({ d: { ...CHECKS, checks: someChecks(8) } });
    refused(deciding({ d: checks({ checks: {} }) }), 'decisions.d.checks must hold 1 to 8 checks, not 0');
    refused(deciding({ d: checks({ checks: someChecks(9) }) }), 'decisions.d.checks must hold 1 to 8 checks, not 9');
    // A check's question, yes and no: 300 pass, 301 fail.
    for (const field of ['question', 'yes', 'no'] as const) {
      expect(parsed({ d: checks({ checks: { c: { ...check, [field]: 'x'.repeat(300) } } }) })).toEqual({
        d: { ...CHECKS, checks: { c: { ...check, [field]: 'x'.repeat(300) } } },
      });
      refused(
        deciding({ d: checks({ checks: { c: { ...check, [field]: 'x'.repeat(301) } } }) }),
        `decisions.d.checks.c.${field} must be a string of 1 to 300 characters`,
      );
    }
  });

  it('counts each text in code points from 1, and holds option and check names to the decision-name pattern (R10)', () => {
    const check = { question: 'q?', yes: 'y', no: 'n' };
    // One code point outside the BMP is two UTF-16 units: 300 of them are 600 units, still 300 characters.
    const astral = (n: number) => '\u{1F600}'.repeat(n);
    expect(parsed({ d: choice({ question: 'q' }) })).toEqual({ d: { ...CHOICE, question: 'q' } });
    expect(parsed({ d: choice({ question: astral(300) }) })).toEqual({ d: { ...CHOICE, question: astral(300) } });
    refused(
      deciding({ d: choice({ question: astral(301) }) }),
      'decisions.d.question must be a string of 1 to 300 characters',
    );
    refused(deciding({ d: choice({ question: '' }) }), 'decisions.d.question must be a string of 1 to 300 characters');
    refused(deciding({ d: choice({ question: 7 }) }), 'decisions.d.question must be a string of 1 to 300 characters');
    expect(parsed({ d: choice({ options: { a: astral(200), b: 'n' } }) })).toEqual({
      d: { ...CHOICE, options: { a: astral(200), b: 'n' } },
    });
    refused(
      deciding({ d: choice({ options: { a: astral(201), b: 'n' } }) }),
      'decisions.d.options.a must be a string of 1 to 200 characters',
    );
    refused(
      deciding({ d: choice({ options: { a: '', b: 'n' } }) }),
      'decisions.d.options.a must be a string of 1 to 200 characters',
    );
    for (const field of ['question', 'yes', 'no'] as const) {
      expect(parsed({ d: checks({ checks: { c: { ...check, [field]: astral(300) } } }) })).toEqual({
        d: { ...CHECKS, checks: { c: { ...check, [field]: astral(300) } } },
      });
      refused(
        deciding({ d: checks({ checks: { c: { ...check, [field]: astral(301) } } }) }),
        `decisions.d.checks.c.${field} must be a string of 1 to 300 characters`,
      );
      refused(
        deciding({ d: checks({ checks: { c: { ...check, [field]: '' } } }) }),
        `decisions.d.checks.c.${field} must be a string of 1 to 300 characters`,
      );
    }
    // Option and check names: the decision names' pattern, 32 characters at most.
    expect(parsed({ d: choice({ options: { [`a${'b'.repeat(31)}`]: 'm', b: 'n' } }) })).toEqual({
      d: { ...CHOICE, options: { [`a${'b'.repeat(31)}`]: 'm', b: 'n' } },
    });
    refused(
      deciding({ d: choice({ options: { Billing: 'm', b: 'n' } }) }),
      `decisions.d.options.Billing: ${NAME_RULE}`,
    );
    refused(
      deciding({ d: choice({ options: { [`a${'b'.repeat(32)}`]: 'm', b: 'n' } }) }),
      `decisions.d.options.a${'b'.repeat(32)}: ${NAME_RULE}`,
    );
    refused(deciding({ d: checks({ checks: { Day: check } }) }), `decisions.d.checks.Day: ${NAME_RULE}`);
    refused(deciding({ d: checks({ checks: { '1st': check } }) }), `decisions.d.checks.1st: ${NAME_RULE}`);
    // A decision and a check are objects.
    refused(deciding({ d: 'x' }), 'decisions.d must be an object');
    refused(deciding({ d: [choice()] }), 'decisions.d must be an object');
    refused(deciding({ d: checks({ checks: { c: 'x' } }) }), 'decisions.d.checks.c must be an object');
    refused(deciding({ d: checks({ checks: { c: null } }) }), 'decisions.d.checks.c must be an object');
  });

  it('decide and decisions come together, a closed schema, and messageTimeoutMs of at least 4,475,000 ms', () => {
    // A decide call's 30,000 ms bound and R34's turn around a tool call, two model calls at their bound and the margin.
    expect(30_000 + TURN_OVERHEAD_MS).toBe(4_475_000);
    refused(
      { ...validRecipe, tools: ['decide'], messageTimeoutMs: 4_475_000 },
      'tools names decide, so decisions must declare what it may decide',
    );
    refused({ ...validRecipe, decisions: { d: choice() } }, 'decisions is declared, so tools must name decide');
    refused(
      deciding({ d: choice() }, { messageTimeoutMs: 4_474_999 }),
      'messageTimeoutMs 4474999 is under 4475000: a recipe selecting decide needs its 30,000 ms call bound plus 4,445,000 ms for the turn around it',
    );
    expect(parse(deciding({ d: choice() }, { messageTimeoutMs: 4_475_000 })).messageTimeoutMs).toBe(4_475_000);
    refused(deciding({ d: choice({ extra: 1 }) }), 'unknown field decisions.d.extra');
    refused(
      deciding({ d: { kind: 'choice', question: 'q', options: { a: 'm', b: 'n' } } }),
      'missing field decisions.d.minConfidence',
    );
    refused(deciding({ d: { kind: 'score' } }), 'decisions.d.kind must be "choice" or "checks"');
    refused(
      deciding({ d: checks({ checks: { c: { question: 'q', yes: 'y' } } }) }),
      'missing field decisions.d.checks.c.no',
    );
    refused(deciding([choice()]), 'decisions must be an object');
  });

  it('decide is a selectable tool, counted with the others (agent-tools R2)', () => {
    const image = {
      name: 'default-image',
      manifest: parseImageManifest({ tools: [imageTool({ name: 'a1' }), imageTool({ name: 'a2' })] }, 'image.json'),
    };
    const select = (selected: readonly string[]) => resolveTools({ recipe: 'triage', selected, image, granted: [] });
    expect(whole(select(['read_file', 'decide']))).toEqual({
      selected: ['read_file', 'decide'],
      granted: [],
      allowed: ['consult', 'decide', 'list_agents', 'pass', 'read_file', 'reply', 'send_message'],
    });
    // Eleven others: the eight common tools, the two selectable channel tools and one of the image's two.
    const others = [...COMMON_TOOL_NAMES, 'reply_with_files', 'ask_user', 'a1'];
    expect(others).toHaveLength(11);
    expect(whole(select(others))).toEqual({
      selected: others,
      granted: [],
      allowed: [
        'a1',
        'append_file',
        'ask_user',
        'blackboard_post',
        'blackboard_read',
        'consult',
        'list_agents',
        'list_files',
        'listen_to',
        'look_at',
        'pass',
        'read_file',
        'reply',
        'reply_with_files',
        'send_message',
        'write_file',
      ],
    });
    // decide and ten others are 11, the limit: allowed.
    expect(whole(select([...others.slice(0, 10), 'decide']))).toEqual({
      selected: [...others.slice(0, 10), 'decide'],
      granted: [],
      allowed: [
        'append_file',
        'ask_user',
        'blackboard_post',
        'blackboard_read',
        'consult',
        'decide',
        'list_agents',
        'list_files',
        'listen_to',
        'look_at',
        'pass',
        'read_file',
        'reply',
        'reply_with_files',
        'send_message',
        'write_file',
      ],
    });
    // decide beside all eleven is 12: refused, decide counted like any other tool.
    const over = thrownBy(() => select([...others, 'decide']));
    expectError(
      over,
      ToolSelectionInvalid,
      'recipes/triage.json: selects 12 tools and grants 0 module tools: 12, over the limit of 11 (16 per model request, less 5 reserved for the 5 channel tools)',
    );
    expect((over as ToolSelectionInvalid).problem).toBe('too_many_tools');
    const conflict = thrownBy(() =>
      resolveTools({
        recipe: 'triage',
        selected: ['decide'],
        image: { ...image, manifest: { ...image.manifest, tools: [{ ...HOLD_DECLARATION, name: 'decide' } as never] } },
        granted: [],
      }),
    );
    expectError(
      conflict,
      ToolSelectionInvalid,
      'recipes/triage.json: tool "decide" is declared by both the decide tool (the agent SDK) and image "default-image" (images/default-image/image.json)',
    );
    expect((conflict as ToolSelectionInvalid).problem).toBe('name_conflict');
  });
});

describe('the recipe listing (docs/plans/archive/model-ladder.md R12, A12)', () => {
  it('gives a laddered recipe model null and its modelLadder, a fixed one its model and modelLadder null', async () => {
    const at = await mkdtemp(join(tmpdir(), 'asha-listing-'));
    await mkdir(join(at, 'recipes'));
    const base = {
      image: 'default-image',
      description: 'x',
      prompt: 'p',
      startupTimeoutMs: 1000,
      messageTimeoutMs: 2000,
      chat: { temperature: 0 },
      tools: [],
    };
    await writeFile(join(at, 'recipes', 'coder.json'), JSON.stringify({ ...base, id: 'coder', modelLadder: 'coding' }));
    await writeFile(
      join(at, 'recipes', 'hello.json'),
      JSON.stringify({ ...base, id: 'hello', model: 'qwen3-8b-q4_k_m' }),
    );
    expect((await new Definitions(at).catalog()).recipes).toEqual([
      { id: 'coder', description: 'x', model: null, modelLadder: 'coding' },
      { id: 'hello', description: 'x', model: 'qwen3-8b-q4_k_m', modelLadder: null },
    ]);
    await rm(at, { recursive: true, force: true });
  });
});

describe('a chat entry with an engine (docs/plans/archive/model-builds.md R2, R12, R14, R25)', () => {
  /** The DeepSeek entry's six pairs (the plan's build notes, "The DeepSeek entry"). */
  const DEEPSEEK_ARGS = [
    '--load-mode',
    'mmap',
    '--lazy-mode',
    'on',
    '--override-tensor',
    'per_layer_token_embd.weight=CPU',
    '--flash-attn',
    'auto',
    '--batch-size',
    '2048',
    '--ubatch-size',
    '2048',
  ];
  /** A chat entry served by an engine, its peak recorded, with these serve fields beside contextSize. */
  const engineEntry = (serve: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validEntry(),
    engine: 'llama-cpp-1.0.0',
    serve: { contextSize: 2048, residentPeakGiB: 400, ...serve },
  });
  const refusedFor = (raw: unknown): unknown => thrownBy(() => parseCatalogueEntry(raw, 'catalogue/m-1.json'));

  it("reads engine and serve.args: the DeepSeek entry's six pairs parse, kept in order (serve.args, A13)", () => {
    const entry = parseCatalogueEntry(engineEntry({ args: DEEPSEEK_ARGS }), 'catalogue/m-1.json');
    expect(entry).toEqual({
      ...validEntry(),
      engine: 'llama-cpp-1.0.0',
      serve: { contextSize: 2048, residentPeakGiB: 400, args: DEEPSEEK_ARGS },
    });
    // Each flag's other values, at their bounds.
    const others = ['--load-mode', 'dio', '--lazy-mode', 'off', '--flash-attn', 'on', '--batch-size', '1'];
    expect(
      (parseCatalogueEntry(engineEntry({ args: [...others, '--ubatch-size', '8192'] }), 'c.json') as { serve: object })
        .serve,
    ).toEqual({ contextSize: 2048, residentPeakGiB: 400, args: [...others, '--ubatch-size', '8192'] });
    // An entry with neither keeps today's shape: no engine, no args.
    expect(parseCatalogueEntry(validEntry(), 'c.json')).toEqual(validEntry());
  });

  it.each<[string, readonly string[], string]>([
    [
      '--host',
      ['--host', '0.0.0.0'],
      'serve.args names --host, which is not one of --load-mode, --lazy-mode, --flash-attn, --batch-size, --ubatch-size, --override-tensor (docs/plans/archive/model-builds.md R12)',
    ],
    [
      '--api-key-file',
      ['--api-key-file', '/tmp/k'],
      'serve.args names --api-key-file, which is not one of --load-mode, --lazy-mode, --flash-attn, --batch-size, --ubatch-size, --override-tensor (docs/plans/archive/model-builds.md R12)',
    ],
    [
      '--load-mode mlock',
      ['--load-mode', 'mlock'],
      'serve.args gives --load-mode the value "mlock"; it takes auto, none, mmap or dio (R12)',
    ],
    [
      '--lazy-mode maybe',
      ['--lazy-mode', 'maybe'],
      'serve.args gives --lazy-mode the value "maybe"; it takes on, auto or off (R12)',
    ],
    [
      '--batch-size 0',
      ['--batch-size', '0'],
      'serve.args gives --batch-size the value "0"; it takes a whole number from 1 to 8192 (R12)',
    ],
    [
      '--ubatch-size 8193',
      ['--ubatch-size', '8193'],
      'serve.args gives --ubatch-size the value "8193"; it takes a whole number from 1 to 8192 (R12)',
    ],
    [
      '--flash-attn yes',
      ['--flash-attn', 'yes'],
      'serve.args gives --flash-attn the value "yes"; it takes on, off or auto (R12)',
    ],
    [
      '--override-tensor x=GPU',
      ['--override-tensor', 'x=GPU'],
      'serve.args gives --override-tensor the value "x=GPU"; it takes a value matching /^[A-Za-z0-9_.*]+=CPU$/ (R12)',
    ],
    [
      'a repeated flag',
      ['--flash-attn', 'auto', '--load-mode', 'mmap', '--flash-attn', 'on'],
      'serve.args gives --flash-attn twice (R12)',
    ],
    ['a flag with no value', ['--flash-attn'], 'serve.args must be a list of flag and value pairs, each a string'],
    [
      'a value that is no string',
      ['--batch-size', 2048 as unknown as string],
      'serve.args must be a list of flag and value pairs, each a string',
    ],
  ])('refuses %s in serve.args, naming the flag (serve.args, A13)', (_, args, problem) => {
    expectError(refusedFor(engineEntry({ args })), DefinitionError, `catalogue/m-1.json: ${problem}`);
  });

  it('refuses serve.args on an entry with no engine (serve.args, A13)', () => {
    const withoutEngine = {
      ...validEntry(),
      serve: { contextSize: 2048, residentPeakGiB: 3.5, args: ['--flash-attn', 'auto'] },
    };
    expectError(
      refusedFor(withoutEngine),
      DefinitionError,
      "catalogue/m-1.json: serve.args needs engine: only an engine's server is given load flags (docs/plans/archive/model-builds.md R12)",
    );
  });

  it('refuses an entry with an engine and no serve.residentPeakGiB, naming the field (resident peak, A15)', () => {
    expectError(
      refusedFor({ ...validEntry(), serve: { contextSize: 2048 }, engine: 'llama-cpp-1.0.0' }),
      DefinitionError,
      'catalogue/m-1.json: serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
    );
  });

  it('refuses an engine id outside its pattern, and an engine on an embedding entry (R2)', () => {
    expectError(
      refusedFor({ ...engineEntry(), engine: 'Llama CPP' }),
      DefinitionError,
      'catalogue/m-1.json: engine "Llama CPP" does not match /^[a-z0-9][a-z0-9._-]{0,63}$/',
    );
    expectError(
      refusedFor({ ...validEmbedding(), engine: 'llama-cpp-1.0.0' }),
      DefinitionError,
      'catalogue/m-1.json: unknown field engine',
    );
  });

  it("reads an entry's own three bounds at their extremes (entry bounds, A27)", () => {
    const bounds = { readyTimeoutMs: 120_000, firstChunkBoundMs: 1_000, idleBoundMs: 2_220_000 };
    expect(
      parseCatalogueEntry({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 3.5, ...bounds } }, 'c.json'),
    ).toEqual({
      ...validEntry(),
      serve: { contextSize: 2048, residentPeakGiB: 3.5, ...bounds },
    });
    // The ceiling is model-ladder R25's, 2,220,000 ms: nothing on the agent's path cuts a call at 300,000 ms
    // (evals/probes/model-ladder-2026-11-26/opencode-waits/; the lead's call applying the owner's answer d).
    const top = { readyTimeoutMs: 1_800_000, firstChunkBoundMs: 2_220_000, idleBoundMs: 1_000 };
    expect((parseCatalogueEntry(engineEntry(top), 'c.json') as { serve: object }).serve).toEqual({
      contextSize: 2048,
      residentPeakGiB: 400,
      ...top,
    });
  });

  it.each<[string, number | string, string]>([
    ['readyTimeoutMs', 119_999, '120,000 to 1,800,000'],
    ['readyTimeoutMs', 1_800_001, '120,000 to 1,800,000'],
    ['readyTimeoutMs', 600_000.5, '120,000 to 1,800,000'],
    ['firstChunkBoundMs', 999, '1,000 to 2,220,000'],
    ['firstChunkBoundMs', 2_220_001, '1,000 to 2,220,000'],
    ['idleBoundMs', 999, '1,000 to 2,220,000'],
    ['idleBoundMs', 2_220_001, '1,000 to 2,220,000'],
    ['idleBoundMs', '60000', '1,000 to 2,220,000'],
  ])('refuses serve.%s %j, naming the field (entry bounds, A27)', (key, value, range) => {
    expectError(
      refusedFor({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 3.5, [key]: value } }),
      DefinitionError,
      `catalogue/m-1.json: serve.${key} must be a whole number of ms from ${range} (docs/plans/archive/model-builds.md R25)`,
    );
  });
});

describe('a chat entry may name its slots (R261)', () => {
  const refusedFor = (raw: unknown): unknown => thrownBy(() => parseCatalogueEntry(raw, 'catalogue/m-1.json'));

  it('reads serve.slots from 1 to 4, and an entry naming none has none', () => {
    [1, 2, 3, 4].forEach((slots) => {
      expect(
        parseCatalogueEntry({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 3.5, slots } }, 'c.json'),
      ).toEqual({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 3.5, slots } });
    });
    expect((parseCatalogueEntry(validEntry(), 'c.json') as { serve: object }).serve).not.toHaveProperty('slots');
  });

  it.each<[number | string]>([[0], [5], [1.5], ['2']])('refuses serve.slots %j, naming the field', (slots) => {
    expectError(
      refusedFor({ ...validEntry(), serve: { contextSize: 2048, residentPeakGiB: 3.5, slots } }),
      DefinitionError,
      'catalogue/m-1.json: serve.slots must be a whole number of slots from 1 to 4 (R261)',
    );
  });
});

// docs/plans/archive/model-ladder.md R15, A15: the Gemma entry as the build notes pin it, loaded through the daemon's own
// definitions from the shipped catalogue. Its window and peak are R24's and asserted by catalogue-window.test.ts; the
// cached files' sizes and sha256 against these pins are the studio's model store's to check.
describe('the shipped catalogue: the Gemma entry (docs/plans/archive/model-ladder.md R15, A15)', () => {
  it('loads gemma-4-12b-it-q8_0 with the pins R15 gives, its reason naming R24 and the owner records', async () => {
    const gemma = await new Definitions(REPO_ROOT).chatModel('gemma-4-12b-it-q8_0');
    expect({
      repo: gemma.repo,
      revision: gemma.revision,
      weights: gemma.weights,
      files: gemma.files,
      license: gemma.license,
      toolCallStart: gemma.toolCallStart,
    }).toEqual({
      repo: 'ggml-org/gemma-4-12B-it-GGUF',
      revision: '501d13dba70e3c02b1b12c78fd9e6b08ad413960',
      weights: 'gemma-4-12B-it-Q8_0.gguf',
      files: [
        {
          path: 'gemma-4-12B-it-Q8_0.gguf',
          size: 12_669_641_920,
          sha256: '3730903965b3e57bcad0a387110322ce66409559c356a1ae1b61701024e5ce60',
        },
        { path: 'README.md', size: 648, sha256: '8790f3aded54dff2e9c1ab57342f04ad90cb9f91b330041f78a5be9e4a3dc3e4' },
      ],
      license: {
        id: 'apache-2.0',
        source:
          'https://huggingface.co/ggml-org/gemma-4-12B-it-GGUF/blob/501d13dba70e3c02b1b12c78fd9e6b08ad413960/README.md',
        verified: '2026-11-25',
      },
      toolCallStart: '<|tool_call>call:',
    });
    expect(gemma.serve.contextReason).toMatch(/\bR24\b/);
    expect(gemma.serve.contextReason).toMatch(/\bmodel-ladder-windows\b/);
    expect(gemma.serve.contextReason).toMatch(/\bmodel-ladder-window-per-machine\b/);
  });
});

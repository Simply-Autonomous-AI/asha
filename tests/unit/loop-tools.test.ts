// docs/plans/archive/coding-agent.md R7, R15 (A7) and R4's image half (A4): an image's own agent loop declares the tools it
// offers its model, `loopTools`; the gateway admits those names from that image's agents alone, they count toward
// MAX_SELECTED_AND_GRANTED, no recipe selects one and the SDK runs none. A `container-command` loop tool is admitted
// only in a `"folder": true` image, and as an image tool it is a class no recipe may select. A recipe whose image
// declares loopTools names its own chatTimeoutMs, at most 2,220,000 (280,000 until 2026-11-26: model-ladder's probe
// evals/probes/model-ladder-2026-11-26/opencode-waits/, 5d831fa2, found no 300,000 ms cut on opencode's path).
import { describe, expect, it } from 'vitest';

import { AgentToolsInvalid, checkImageTools } from '../../src/agent-sdk/tools.js';
import { checkChatTimeout, DefinitionError } from '../../src/daemon/definitions/index.js';
import { resolveTools, ToolSelectionInvalid } from '../../src/daemon/definitions/tools.js';
import { ImageManifestInvalid, parseImageManifest, type ImageManifest } from '../../src/shared/tools.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { thrownBy } from '../helpers/thrown.js';

const FILE = 'images/coder/image.json';

/** The seven tools both opencode probes recorded it sending (coding-agent R7). */
const CODING_LOOP_TOOLS = [
  { name: 'bash', class: 'container-command' },
  { name: 'edit', class: 'files' },
  { name: 'glob', class: 'container-command' },
  { name: 'grep', class: 'container-command' },
  { name: 'read', class: 'files' },
  { name: 'todowrite', class: 'files' },
  { name: 'write', class: 'files' },
] as const;

function manifestRefusal(raw: unknown): string {
  const error = thrownBy(() => parseImageManifest(raw, FILE));
  expect((error as Error).constructor).toBe(ImageManifestInvalid);
  return (error as Error).message;
}

const imageTool = (name: string, toolClass: string) => ({
  name,
  description: 'A tool.',
  parameters: { type: 'object', properties: {}, required: [] },
  class: toolClass,
  timeoutMs: 1_000,
});

describe('loopTools in image.json (coding-agent R7, R15, A7)', () => {
  it('admits a container-command loop tool in a "folder": true image', () => {
    expect(
      parseImageManifest({ tools: [], folder: true, loopTools: [{ name: 'bash', class: 'container-command' }] }, FILE),
    ).toStrictEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
      folder: true,
      loopTools: [{ name: 'bash', class: 'container-command' }],
    });
  });

  it('refuses a container-command loop tool in an image that is not "folder": true, naming the class', () => {
    expect(manifestRefusal({ tools: [], loopTools: [{ name: 'bash', class: 'container-command' }] })).toBe(
      `${FILE}: loopTools[0].class "container-command" is admitted only in an image that says "folder": true or "workspace": true (docs/plans/archive/coding-agent.md R15, docs/plans/archive/coding-team.md R12)`,
    );
  });

  it('admits a files loop tool in any image, and an image without loopTools has none', () => {
    expect(parseImageManifest({ tools: [], loopTools: [{ name: 'read', class: 'files' }] }, FILE).loopTools).toEqual([
      { name: 'read', class: 'files' },
    ]);
    expect('loopTools' in parseImageManifest({ tools: [] }, FILE)).toBe(false);
    expect('folder' in parseImageManifest({ tools: [] }, FILE)).toBe(false);
  });

  it.each([
    [
      'folder false',
      { tools: [], folder: false },
      'folder must be true (omit it for an image that works on no folder)',
    ],
    ['loopTools not a list', { tools: [], loopTools: {} }, 'loopTools must be a list of {name, class}'],
    ['an entry not an object', { tools: [], loopTools: ['bash'] }, 'loopTools[0] must be an object {name, class}'],
    [
      'an unknown key',
      { tools: [], loopTools: [{ name: 'read', class: 'files', run: 'x' }] },
      'loopTools[0] has an unknown field run',
    ],
    ['no class', { tools: [], loopTools: [{ name: 'read' }] }, 'loopTools[0] is missing class'],
    [
      'a bad name',
      { tools: [], loopTools: [{ name: 'read file', class: 'files' }] },
      'loopTools[0].name must match /^[a-zA-Z_]\\w{0,63}$/',
    ],
    [
      'a class of command',
      { tools: [], folder: true, loopTools: [{ name: 'bash', class: 'command' }] },
      'loopTools[0].class must be "files" or "container-command"',
    ],
    [
      'a name an image tool declares',
      { tools: [imageTool('read', 'files')], loopTools: [{ name: 'read', class: 'files' }] },
      'loopTools[0].name "read" is declared twice',
    ],
    [
      'a name an answer tool declares',
      { tools: [], answerTools: ['read'], loopTools: [{ name: 'read', class: 'files' }] },
      'loopTools[0].name "read" is declared twice',
    ],
  ])('refuses %s', (_, raw, problem) => {
    expect(manifestRefusal(raw)).toBe(`${FILE}: ${problem}`);
  });
});

describe('the gateway and the selection (coding-agent R7, R15, A7)', () => {
  const coding: { name: string; manifest: ImageManifest } = {
    name: 'coding',
    manifest: parseImageManifest({ tools: [], folder: true, loopTools: CODING_LOOP_TOOLS }, 'images/coding/image.json'),
  };
  const other: { name: string; manifest: ImageManifest } = {
    name: 'default-image',
    manifest: parseImageManifest({ tools: [] }, 'images/default-image/image.json'),
  };
  const refusal = (run: () => unknown): ToolSelectionInvalid => {
    const error = thrownBy(run);
    expect((error as Error).constructor).toBe(ToolSelectionInvalid);
    return error as ToolSelectionInvalid;
  };

  it("admits the coding image's loop tools from its agent, and not from another image's agent", () => {
    const allowed = resolveTools({ recipe: 'coding', selected: [], image: coding, granted: [] }).allowed;
    expect([...allowed].sort(byCodeUnit)).toEqual([
      'bash',
      'consult',
      'edit',
      'glob',
      'grep',
      'list_agents',
      'pass',
      'read',
      'reply',
      'send_message',
      'todowrite',
      'write',
    ]);
    const others = resolveTools({ recipe: 'hello-world', selected: [], image: other, granted: [] }).allowed;
    expect(CODING_LOOP_TOOLS.filter((t) => others.has(t.name))).toEqual([]);
  });

  it('never lets a recipe select a loop tool', () => {
    const selected = refusal(() => resolveTools({ recipe: 'coding', selected: ['bash'], image: coding, granted: [] }));
    expect([selected.problem, selected.message]).toEqual([
      'unknown_tool',
      'recipes/coding.json: selects tool "bash", which neither image "coding" (images/coding/image.json), the common tools, the selectable channel tools nor the decide tool declare',
    ]);
  });

  it('counts the loop tools toward the 11: four selected and seven loop tools load, five and seven are refused', () => {
    const files = ['list_files', 'read_file', 'write_file', 'append_file'];
    expect(resolveTools({ recipe: 'coding', selected: files, image: coding, granted: [] }).selected).toEqual(files);
    const over = refusal(() =>
      resolveTools({ recipe: 'coding', selected: [...files, 'blackboard_read'], image: coding, granted: [] }),
    );
    expect([over.problem, over.message]).toEqual([
      'too_many_tools',
      "recipes/coding.json: selects 5 tools and grants 0 module tools and its image's loop offers 7: 12, over the limit of 11 (16 per model request, less 5 reserved for the 5 channel tools)",
    ]);
  });

  it('refuses a loop tool named as a module grant would be, as a conflict', () => {
    const image = {
      name: 'coding',
      manifest: parseImageManifest(
        { tools: [], loopTools: [{ name: 'tavily__search', class: 'files' }] },
        'images/coding/image.json',
      ),
    };
    const conflict = refusal(() =>
      resolveTools({ recipe: 'coding', selected: [], image, granted: [{ module: 'tavily', command: 'search' }] }),
    );
    expect([conflict.problem, conflict.message]).toEqual([
      'name_conflict',
      `recipes/coding.json: tool "tavily__search" is declared by both image "coding"'s loop tools (images/coding/image.json) and module grant tavily/search`,
    ]);
  });

  it('refuses a selected image tool of class container-command, in any image (checkClasses, R15)', () => {
    for (const folder of [true, undefined]) {
      const image = {
        name: 'coding',
        manifest: parseImageManifest(
          { tools: [imageTool('run_tests', 'container-command')], ...(folder ? { folder } : {}) },
          'images/coding/image.json',
        ),
      };
      const refused = refusal(() => resolveTools({ recipe: 'coding', selected: ['run_tests'], image, granted: [] }));
      expect([refused.problem, refused.message]).toEqual([
        'class_forbidden',
        'recipes/coding.json: selects tool "run_tests", which image "coding" (images/coding/image.json) declares with class "container-command": a tool that runs a command or reaches a network is never an image tool; make it a harness plugin module (docs/plans/archive/extension-modules.md R28–R33) and grant it',
      ]);
    }
  });

  it('registers no handler for a loop tool: the SDK checks image tools alone, and refuses a handler named for one', () => {
    expect(() => {
      checkImageTools(coding.manifest, {});
    }).not.toThrow();
    const error = thrownBy(() => {
      checkImageTools(coding.manifest, { bash: () => Promise.resolve({ ok: true, value: '' }) });
    });
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      AgentToolsInvalid,
      'the agent\'s tools are invalid: a handler is registered for "bash", which image.json does not declare',
    ]);
  });
});

describe("a loop image's recipe names no chatTimeoutMs (coding-agent R4 as amended 2026-11-26, A4)", () => {
  const loop = {
    name: 'coding',
    manifest: parseImageManifest({ tools: [], folder: true, loopTools: CODING_LOOP_TOOLS }, FILE),
  };
  const check = (recipe: { chatTimeoutMs?: number }, image = loop): void => {
    checkChatTimeout({ recipe, recipeFile: 'recipes/coding.json', image });
  };

  it('refuses one naming 120,000, naming the field', () => {
    const error = thrownBy(() => {
      check({ chatTimeoutMs: 120_000 });
    });
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      DefinitionError,
      'recipes/coding.json: names chatTimeoutMs 120000, but its image "coding" declares loopTools, whose own loop\'s model calls are bounded by silence and the output figure, never by a clock on the whole call (docs/plans/archive/coding-agent.md R4)',
    ]);
  });

  it('loads one naming none; a recipe of an image with no loopTools loads 300,000; the director-like recipe loads', () => {
    expect(() => {
      check({});
    }).not.toThrow();
    const plain = { name: 'default', manifest: parseImageManifest({ tools: [] }, FILE) };
    expect(() => {
      check({ chatTimeoutMs: 300_000 }, plain);
    }).not.toThrow();
    const director = { name: 'director', manifest: parseImageManifest({ tools: [], folder: true }, FILE) };
    expect(() => {
      check({}, director);
    }).not.toThrow();
  });
});

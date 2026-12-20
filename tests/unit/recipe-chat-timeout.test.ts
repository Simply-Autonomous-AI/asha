// docs/plans/archive/coding-agent.md R4, A4: a recipe's own bound on one model call, `chatTimeoutMs`, from 60,000 to 2,220,000 ms;
// the welcome's `chatTimeoutMs` (when the recipe names it), `contextSize` (the chat model's window, for every agent
// on a catalogue model) and, for a loop image's agent, `firstChunkBoundMs` and `idleBoundMs`, its model's two silence
// bounds (R4 as amended 2026-11-26); and the SDK bounding each chat call by the welcome's value, else by its own prop.
// The gateway's silence bounds are unchanged.
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentTelemetry, HarnessClient, TRACE_LIMITS } from '../../src/agent-sdk/index.js';
import { welcomeChatFields, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import {
  checkFolderTask,
  checkFolderTaskFits,
  DefinitionError,
  FOLDER_TASK_FIXED_MS,
  parseRecipe,
} from '../../src/daemon/definitions/index.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import { CHAT_IDLE_BOUND_MS, CHAT_QUEUE_BOUND_MS } from '../../src/daemon/model-gateway/index.js';
import { present } from '../../src/shared/assert-present.js';
import { AGENT_CHAT_TIMEOUT_MS, Routes, type Delivery } from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { FakeFetch, json } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { thrownBy } from '../helpers/thrown.js';
import { until } from '../helpers/until.js';

const RECIPE = {
  id: 'coder',
  image: 'default-image',
  description: 'Codes.',
  prompt: 'you code.',
  model: 'm-1',
  startupTimeoutMs: 1000,
  messageTimeoutMs: 2000,
  chat: {},
  tools: [] as string[],
};

function refused(raw: unknown): string {
  const error = thrownBy(() => parseRecipe(raw, 'recipes/coder.json'));
  expect((error as Error).constructor).toBe(DefinitionError);
  return (error as Error).message;
}

describe("a recipe's chatTimeoutMs (coding-agent R4, A4)", () => {
  it.each([59_999, 2_220_001, 120_000.5, '120000', null])('refuses %j, naming the field', (chatTimeoutMs) => {
    expect(refused({ ...RECIPE, chatTimeoutMs })).toBe(
      `recipes/coder.json: chatTimeoutMs must be an integer in 60000..2220000 when given, not ${JSON.stringify(chatTimeoutMs)}`,
    );
  });

  it.each([60_000, 300_000, 2_220_000])('loads %i', (chatTimeoutMs) => {
    expect(parseRecipe({ ...RECIPE, chatTimeoutMs }, 'recipes/coder.json').chatTimeoutMs).toBe(chatTimeoutMs);
  });

  it('has none when the recipe names none', () => {
    expect('chatTimeoutMs' in parseRecipe(RECIPE, 'recipes/coder.json')).toBe(false);
  });

  it("leaves the gateway's silence bounds as they were", () => {
    expect([CHAT_QUEUE_BOUND_MS, CHAT_IDLE_BOUND_MS]).toEqual([102_000, 33_000]);
  });
});

describe("the welcome's chatTimeoutMs and contextSize (coding-agent R4, A4)", () => {
  const local = { kind: 'local' as const, entry: { serve: { contextSize: 32_768 } } };

  it('carries both for a recipe naming 120,000 on a model whose contextSize is 32,768', () => {
    expect(welcomeChatFields({ chatTimeoutMs: 120_000 }, local, { loop: false })).toStrictEqual({
      chatTimeoutMs: 120_000,
      contextSize: 32_768,
    });
  });

  it('carries only contextSize for a recipe naming none', () => {
    expect(welcomeChatFields({}, local, { loop: false })).toStrictEqual({ contextSize: 32_768 });
  });

  it('carries folderTask for a recipe naming one (coding-agent R14)', () => {
    const folderTask = { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
    expect(welcomeChatFields({ chatTimeoutMs: 120_000, folderTask }, local, { loop: false })).toStrictEqual({
      chatTimeoutMs: 120_000,
      contextSize: 32_768,
      folderTask,
    });
  });

  it("carries memberTask for a coding team member's recipe, with its loop image's silence bounds (coding-team R34)", () => {
    const memberTask = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 };
    expect(welcomeChatFields({ memberTask }, local, { loop: true })).toStrictEqual({
      contextSize: 32_768,
      firstChunkBoundMs: CHAT_QUEUE_BOUND_MS,
      idleBoundMs: CHAT_IDLE_BOUND_MS,
      memberTask,
    });
  });

  it("carries no contextSize for a provider's model", () => {
    expect(welcomeChatFields({ chatTimeoutMs: 120_000 }, { kind: 'provider' }, { loop: false })).toStrictEqual({
      chatTimeoutMs: 120_000,
    });
  });

  const bounded = {
    kind: 'local' as const,
    entry: { serve: { contextSize: 32_768, firstChunkBoundMs: 200_000, idleBoundMs: 60_000 } },
  };

  it("carries a loop image's agent its entry's own two silence bounds, 200,000 and 60,000, and no chatTimeoutMs", () => {
    expect(welcomeChatFields({}, bounded, { loop: true })).toStrictEqual({
      contextSize: 32_768,
      firstChunkBoundMs: 200_000,
      idleBoundMs: 60_000,
    });
  });

  it("carries a loop image's agent the gateway's 102,000 and 33,000 when its entry names neither", () => {
    expect(welcomeChatFields({}, local, { loop: true })).toStrictEqual({
      contextSize: 32_768,
      firstChunkBoundMs: 102_000,
      idleBoundMs: 33_000,
    });
  });

  it('carries no silence bound to an agent whose image declares no loopTools, whatever its entry names', () => {
    expect(welcomeChatFields({ chatTimeoutMs: 120_000 }, bounded, { loop: false })).toStrictEqual({
      chatTimeoutMs: 120_000,
      contextSize: 32_768,
    });
  });

  let h: ServerHarness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  it.each([
    ['both', { chatTimeoutMs: 120_000, contextSize: 32_768 }],
    ['only contextSize', { contextSize: 32_768 }],
    [
      'folderTask too',
      {
        chatTimeoutMs: 120_000,
        contextSize: 32_768,
        folderTask: { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 },
      },
    ],
    [
      "a loop image's two silence bounds",
      {
        contextSize: 32_768,
        firstChunkBoundMs: 200_000,
        idleBoundMs: 60_000,
        folderTask: { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 },
      },
    ],
    // docs/plans/archive/coding-team.md R34: a coding team member's session bounds, which its sessions refuse to run without
    // (member-task.ts's memberTaskBounds; coding-team A29's first studio run, 2026-11-27, failed every analyst session).
    [
      "a coding team member's memberTask",
      {
        contextSize: 8_192,
        firstChunkBoundMs: 102_000,
        idleBoundMs: 33_000,
        memberTask: { callLimit: 40, opencodeBoundMs: 1_800_000, memoryGiB: 4, cpus: 2 },
      },
    ],
    // docs/plans/archive/model-training-team.md R29: a team member's spaces, with their bounds.
    ["a team member's spaces", { spaces: [{ name: 'train', bytes: 4_294_967_296, entries: 10_000 }] }],
  ])('the daemon writes %s into the welcome as the agent holds them', async (_, fields) => {
    const TOKEN = 'a'.repeat(64);
    const agent = { handle: 'coder-1', channel: 'lab', tools: [], recipe: { prompt: 'p' }, guidance: [], modules: [] };
    const connect = vi.fn<AgentSupervisor['connect']>(
      () => ({ ...agent, ...fields }) as unknown as ReturnType<AgentSupervisor['connect']>,
    );
    const disconnect = vi.fn<AgentSupervisor['disconnect']>(() => undefined);
    const bounds = { bytes: 1, entries: 1, fileBytes: 1, returnMs: 1 };
    h = await serverHarness({
      isAgentToken: (token) => token === TOKEN,
      connect,
      disconnect,
      boundsFor: () => bounds,
    });
    const controller = new AbortController();
    const response = await fetch(`${h.base}${Routes.agentChannel}?name=coder`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    });
    const reader = present<ReadableStream<Uint8Array>>(response.body, 'the stream').getReader();
    const { value } = await reader.read();
    controller.abort();
    expect(JSON.parse(present(new TextDecoder().decode(value).split('\n')[0], 'the first line'))).toStrictEqual({
      type: 'welcome',
      handle: 'coder-1',
      channel: 'lab',
      run: '0123abcd',
      tools: [],
      prompt: 'p',
      guidance: [],
      modules: [],
      ...fields,
      bounds,
    });
    await until(() => {
      expect(disconnect.mock.calls).toEqual([[TOKEN]]);
    });
  });
});

describe("the SDK's bound on a model call (coding-agent R4, A4)", () => {
  const WELCOME = {
    type: 'welcome',
    handle: 'coder-1',
    channel: 'main',
    run: '0123abcd',
    tools: [],
    prompt: 'you code.',
    guidance: [],
  };
  /** The session the welcome makes, whole, as data: every field but its functions and its deliveries' stream. */
  const SESSION = {
    handle: 'coder-1',
    channel: 'main',
    run: '0123abcd',
    tools: [],
    prompt: 'you code.',
    guidance: [],
    modules: [],
  };
  const sessionFields = (session: unknown): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(session as object).filter(
        ([, v]) => typeof v !== 'function' && !(typeof v === 'object' && v !== null && Symbol.asyncIterator in v),
      ),
    );
  const ndjson = (lines: unknown[]): Response =>
    new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), { status: 200 });
  const telemetry = (): AgentTelemetry =>
    new AgentTelemetry({
      exporter: new InMemorySpanExporter(),
      writeLine: () => undefined,
      maxQueueSize: TRACE_LIMITS.maxQueueSize,
      maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
    });
  const delivery: Delivery = {
    deliveryId: 'd1',
    message: {
      id: 'm1',
      channel: 'main',
      conversation: 'm1',
      user: 'user-1',
      from: 'user',
      to: null,
      kind: 'input',
      text: 'x',
      at: '2026-11-26T00:00:00.000Z',
    },
    traceparent: `00-${traceIdFor('m1')}-00000000000000aa-01`,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The bound each chat call asked AbortSignal.timeout for, after opening a session on `welcome`. */
  async function chatBound(welcome: Record<string, unknown>): Promise<{ bounds: number[]; session: unknown }> {
    const f = new FakeFetch((url) =>
      url.includes(Routes.agentChannel) ? ndjson([welcome]) : json(200, { ok: true, text: 'ok', toolCalls: [] }),
    );
    const t = telemetry();
    const c = new HarnessClient({
      environment: { harnessUrl: 'http://host.test:4321', agentToken: 'tok' },
      chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
      requestTimeoutMs: 3_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_000,
      fetch: f.fetch,
      telemetry: t,
    });
    const session = await c.open('coder');
    const spy = vi.spyOn(AbortSignal, 'timeout');
    await t.inDelivery(delivery, async () => {
      await c.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1 });
    });
    return { bounds: spy.mock.calls.map(([ms]) => ms), session };
  }

  it("bounds a chat call by the welcome's 120,000, and hands the session both fields", async () => {
    const { bounds, session } = await chatBound({ ...WELCOME, chatTimeoutMs: 120_000, contextSize: 32_768 });
    expect(bounds).toEqual([120_000]);
    expect(sessionFields(session)).toStrictEqual({ ...SESSION, chatTimeoutMs: 120_000, contextSize: 32_768 });
  });

  it("hands the session the welcome's folderTask (coding-agent R14)", async () => {
    const folderTask = { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
    const { session } = await chatBound({ ...WELCOME, chatTimeoutMs: 120_000, contextSize: 32_768, folderTask });
    expect(sessionFields(session)).toStrictEqual({
      ...SESSION,
      chatTimeoutMs: 120_000,
      contextSize: 32_768,
      folderTask,
    });
  });

  it("hands the session the welcome's memberTask (coding-team R34)", async () => {
    const memberTask = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 };
    const { session } = await chatBound({ ...WELCOME, contextSize: 32_768, memberTask });
    expect(sessionFields(session)).toStrictEqual({ ...SESSION, contextSize: 32_768, memberTask });
  });

  it("hands the session a loop image's two silence bounds, 200,000 and 60,000", async () => {
    const { session } = await chatBound({
      ...WELCOME,
      contextSize: 32_768,
      firstChunkBoundMs: 200_000,
      idleBoundMs: 60_000,
    });
    expect(sessionFields(session)).toStrictEqual({
      ...SESSION,
      contextSize: 32_768,
      firstChunkBoundMs: 200_000,
      idleBoundMs: 60_000,
    });
  });

  it.each([
    ['not an object', 5],
    ['missing a key', { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2 }],
    ['a key not a positive number', { callLimit: 0, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 }],
  ])('refuses a welcome whose folderTask is %s, naming it', async (_, folderTask) => {
    const welcome = { ...WELCOME, folderTask };
    await expect(chatBound(welcome)).rejects.toThrow(
      `the welcome's folderTask is not {callLimit, opencodeBoundMs, memoryGiB, cpus} of positive numbers: ${JSON.stringify(welcome)}`,
    );
  });

  it.each([
    ['not an object', 5],
    ['missing a key', { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2 }],
    ['a key not a positive number', { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: -1 }],
  ])('refuses a welcome whose memberTask is %s, naming it (coding-team R34)', async (_, memberTask) => {
    const welcome = { ...WELCOME, memberTask };
    await expect(chatBound(welcome)).rejects.toThrow(
      `the welcome's memberTask is not {callLimit, opencodeBoundMs, memoryGiB, cpus} of positive numbers: ${JSON.stringify(welcome)}`,
    );
  });

  it('bounds a chat call by its own prop when the welcome names no chatTimeoutMs', async () => {
    const { bounds, session } = await chatBound({ ...WELCOME, contextSize: 32_768 });
    expect(bounds).toEqual([AGENT_CHAT_TIMEOUT_MS]);
    expect(sessionFields(session)).toStrictEqual({ ...SESSION, contextSize: 32_768 });
  });

  it.each([
    ['chatTimeoutMs', 59_999, "the welcome's chatTimeoutMs is not an integer in 60000..2220000"],
    ['chatTimeoutMs', '120000', "the welcome's chatTimeoutMs is not an integer in 60000..2220000"],
    ['contextSize', 0, "the welcome's contextSize is not a positive integer"],
    ['contextSize', 1.5, "the welcome's contextSize is not a positive integer"],
    ['firstChunkBoundMs', 0, "the welcome's firstChunkBoundMs is not a positive integer"],
    ['firstChunkBoundMs', '200000', "the welcome's firstChunkBoundMs is not a positive integer"],
    ['idleBoundMs', 1.5, "the welcome's idleBoundMs is not a positive integer"],
  ])('refuses a welcome whose %s is %j', async (key, value, problem) => {
    const welcome = { ...WELCOME, [key]: value };
    await expect(chatBound(welcome)).rejects.toThrow(`${problem}: ${JSON.stringify(welcome)}`);
  });
});

// docs/plans/archive/coding-agent.md R14, A14's parser and launch cases: a recipe's folderTask {callLimit, opencodeBoundMs,
// memoryGiB, cpus}, each in its range; messageTimeoutMs at least opencodeBoundMs + 1,890,000; refused in a recipe
// whose image is not a folder image with loopTools, and required in one whose image is; and fitted to the VM.
describe("a recipe's folderTask (coding-agent R14, A14)", () => {
  const TASK = { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
  const CODER = { ...RECIPE, messageTimeoutMs: 60_000 + 1_890_000, chatTimeoutMs: 120_000, folderTask: TASK };

  it("is the sum of the agent's own waits, 1,890,000 ms beyond opencode's bound", () => {
    expect(FOLDER_TASK_FIXED_MS).toBe(630_000 + 120_000 + 240_000 + 870_000 + 10_000 + 10_000 + 10_000);
  });

  it('loads at each end of every range, and is absent when the recipe names none', () => {
    expect(parseRecipe(CODER, 'recipes/coder.json').folderTask).toStrictEqual(TASK);
    const top = { callLimit: 1000, opencodeBoundMs: 14_400_000, memoryGiB: 8, cpus: 4 };
    expect(
      parseRecipe({ ...CODER, folderTask: top, messageTimeoutMs: 14_400_000 + 1_890_000 }, 'recipes/coder.json')
        .folderTask,
    ).toStrictEqual(top);
    expect(parseRecipe({ ...CODER, folderTask: { ...TASK, cpus: 1.5 } }, 'recipes/coder.json').folderTask?.cpus).toBe(
      1.5,
    );
    expect('folderTask' in parseRecipe(RECIPE, 'recipes/coder.json')).toBe(false);
  });

  it.each([
    ['callLimit', 0, 'a whole number in 1..1000'],
    ['callLimit', 1001, 'a whole number in 1..1000'],
    ['callLimit', 1.5, 'a whole number in 1..1000'],
    ['opencodeBoundMs', 59_999, 'a whole number in 60000..14400000'],
    ['opencodeBoundMs', 14_400_001, 'a whole number in 60000..14400000'],
    ['memoryGiB', 1, 'a whole number in 2..8'],
    ['memoryGiB', 9, 'a whole number in 2..8'],
    ['cpus', 0.999, 'a number in 1..4'],
    ['cpus', 4.001, 'a number in 1..4'],
    ['cpus', '2', 'a number in 1..4'],
  ])('refuses %s %j, naming the field', (field, value, range) => {
    expect(
      refused({ ...CODER, messageTimeoutMs: 14_400_001 + 1_890_000, folderTask: { ...TASK, [field]: value } }),
    ).toBe(`recipes/coder.json: folderTask.${field} must be ${range}, not ${JSON.stringify(value)}`);
  });

  it.each([
    ['not an object', 5],
    ['missing a key', { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2 }],
    ['with a key of its own', { ...TASK, extra: 1 }],
  ])('refuses a folderTask %s', (_, folderTask) => {
    expect(refused({ ...CODER, folderTask })).toBe(
      'recipes/coder.json: folderTask must be exactly {callLimit, opencodeBoundMs, memoryGiB, cpus}',
    );
  });

  it('refuses a messageTimeoutMs one under opencodeBoundMs + 1,890,000, naming both; loads it at the sum', () => {
    expect(refused({ ...CODER, messageTimeoutMs: 1_949_999 })).toBe(
      "recipes/coder.json: messageTimeoutMs 1949999 is under folderTask.opencodeBoundMs 60000 + 1890000, the agent's own waits around one opencode session (docs/plans/archive/coding-agent.md R14)",
    );
    expect(parseRecipe({ ...CODER, messageTimeoutMs: 1_950_000 }, 'recipes/coder.json').messageTimeoutMs).toBe(
      1_950_000,
    );
  });

  const image = (name: string, manifest: Record<string, unknown>) => ({
    name,
    manifest: parseImageManifest({ tools: [], ...manifest }, `images/${name}/image.json`),
  });
  const LOOP = [{ name: 'read', class: 'files' }];
  const imageRefusal = (recipe: { folderTask?: typeof TASK }, img: ReturnType<typeof image>): string => {
    const error = thrownBy(() => {
      checkFolderTask({ recipe, recipeFile: 'recipes/coder.json', image: img });
    });
    expect((error as Error).constructor).toBe(DefinitionError);
    return (error as Error).message;
  };

  it('is refused in an image without "folder": true, and in a folder image with no loopTools, naming the image', () => {
    expect(imageRefusal({ folderTask: TASK }, image('plain', { loopTools: LOOP }))).toBe(
      'recipes/coder.json: folderTask is only for a recipe whose image says "folder": true and declares loopTools; image "plain" does not (docs/plans/archive/coding-agent.md R14)',
    );
    expect(imageRefusal({ folderTask: TASK }, image('director', { folder: true }))).toBe(
      'recipes/coder.json: folderTask is only for a recipe whose image says "folder": true and declares loopTools; image "director" does not (docs/plans/archive/coding-agent.md R14)',
    );
  });

  it('is required in a folder image with loopTools; the director and a plain image need none', () => {
    expect(imageRefusal({}, image('coding', { folder: true, loopTools: LOOP }))).toBe(
      'recipes/coder.json: names no folderTask: its image "coding" says "folder": true and declares loopTools (docs/plans/archive/coding-agent.md R14)',
    );
    for (const [recipe, img] of [
      [{ folderTask: TASK }, image('coding', { folder: true, loopTools: LOOP })],
      [{}, image('director', { folder: true })],
      [{}, image('plain', {})],
    ] as const)
      expect(() => {
        checkFolderTask({ recipe, recipeFile: 'recipes/coder.json', image: img });
      }).not.toThrow();
  });

  it("refuses a launch whose memoryGiB or cpus is over the VM's, naming them; fits at the VM's own", () => {
    const fits = (folderTask: typeof TASK | undefined, vm: { memoryGiB: number; cpus: number }): true => {
      checkFolderTaskFits({
        recipe: folderTask === undefined ? {} : { folderTask },
        recipeFile: 'recipes/coder.json',
        vm,
      });
      return true;
    };
    expect(thrownBy(() => fits({ ...TASK, memoryGiB: 9 }, { memoryGiB: 8, cpus: 4 }))).toStrictEqual(
      new DefinitionError(
        'recipes/coder.json',
        "folderTask asks for memoryGiB 9 and cpus 1, over the colima VM's 8 GiB and 4 CPUs (docs/plans/archive/coding-agent.md R14)",
      ),
    );
    expect((thrownBy(() => fits({ ...TASK, cpus: 4 }, { memoryGiB: 8, cpus: 3 })) as Error).message).toBe(
      "recipes/coder.json: folderTask asks for memoryGiB 2 and cpus 4, over the colima VM's 8 GiB and 3 CPUs (docs/plans/archive/coding-agent.md R14)",
    );
    expect(() => fits({ ...TASK, memoryGiB: 8, cpus: 4 }, { memoryGiB: 8, cpus: 4 })).not.toThrow();
    expect(() => fits(undefined, { memoryGiB: 1, cpus: 1 })).not.toThrow();
  });
});

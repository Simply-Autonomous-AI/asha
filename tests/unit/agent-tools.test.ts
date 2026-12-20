// The SDK's tool layer (docs/plans/archive/agent-tools.md R1, R3–R5, R8, R10, R15):
// the selection an agent offers, decide()'s tool rounds with their bounds and
// the turn budget, tool failures and crashes in the agent's log, per-tool
// timeouts, and the start checks. A scripted fake model drives every turn.

import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { diag } from '@opentelemetry/api';
import { globalErrorHandler, loggingErrorHandler, setGlobalErrorHandler } from '@opentelemetry/core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  AgentTools,
  AgentToolsInvalid,
  COMMON_TOOL_DEFINITIONS,
  HarnessClient,
  HarnessRequestError,
  LIST_AGENTS_TOOL,
  PASS_TOOL,
  REPLY_TOOL,
  ToolCallInvalid,
  ToolCrashed,
  TurnBudget,
  WorkspaceUnavailable,
  act,
  blackboardTools,
  channelFileProblem,
  decide,
  fileTools,
  imageTool,
  serveAgent,
  type BlackboardClient,
  type ChannelClient,
  type ImageToolHandler,
  type ModelClient,
  type ToolImplementation,
} from '../../src/agent-sdk/index.js';
import { AgentTelemetry, TRACE_LIMITS } from '../../src/agent-sdk/telemetry.js';
import {
  type AgentInfo,
  type BlackboardEntry,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ConversationMessage,
  type Delivery,
  type PostRequest,
  type ToolCall,
} from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import {
  COMMON_TOOL_NAMES,
  parseImageManifest,
  type CommonToolName,
  type ToolFailureReason,
  type ImageManifest,
} from '../../src/shared/tools.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { MAX_TOKENS, NAME, handleHelloWorld, helloWorldTurn } from '../../images/default-image/src/agent.js';
import { HELLO_WORLD_PERSONA } from '../helpers/recipes.js';
import { FakeFetch, RecordingAgentLog, hangUntilAborted, json } from '../helpers/fakes.js';
import { DEFAULT_SPACE_BOUNDS } from '../../src/shared/allowance.js';

/** look_at's file check with no channel space mounted: these tests show no picture. */
const NO_CHANNEL_SPACE = (path: string) => channelFileProblem(null, path);

const HANDLE = 'hewo-1';

const message = (over: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  channel: 'main',
  conversation: 'm1',
  user: 'user-1',
  from: 'user',
  to: null,
  kind: 'input',
  text: 'Please say: Hello World.',
  at: '2026-09-27T00:00:00.000Z',
  ...over,
});
const delivery = (id: string, m: ConversationMessage): Delivery => ({
  deliveryId: id,
  message: m,
  traceparent: `00-${traceIdFor(m.conversation)}-00000000000000aa-01`,
});

/** A response with these calls, in order. */
const calls = (...made: [name: string, args: Record<string, unknown>][]): ChatResponse => ({
  ok: true,
  text: '',
  toolCalls: made.map(([name, args], i) => ({ id: `c${String(i)}`, name, arguments: args })),
});
const reply = (text: string): ChatResponse => calls(['reply', { text }]);

/** A model answering from a script, in order; it records every request. */
class ScriptedModel implements ModelClient {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly script: (request: ChatRequest, index: number) => ChatResponse) {}
  chat(request: ChatRequest): Promise<ChatResponse> {
    // A snapshot: decide() goes on appending to the same messages array, as a request on the wire could not see.
    this.requests.push({ ...request, messages: [...request.messages] });
    return Promise.resolve(this.script(request, this.requests.length - 1));
  }
}

const scripted = (...responses: ChatResponse[]) =>
  new ScriptedModel((_r, i) => present(responses[Math.min(i, responses.length - 1)], 'the scripted response'));

/**
 * The messages one tool round appends to the turn: the assistant turn carrying the response's calls, then each call's
 * result in the order given, matched to its call by id.
 */
function round(response: ChatResponse, ...results: string[]): ChatMessage[] {
  if (!response.ok) throw new Error('a tool round is made from an answered response');
  expect(results).toHaveLength(response.toolCalls.length);
  return [
    { role: 'assistant', content: response.text, toolCalls: response.toolCalls },
    ...results.map((content, i): ChatMessage => ({
      role: 'tool',
      toolCallId: present(response.toolCalls[i], `call ${String(i)}`).id,
      content,
    })),
  ];
}

/** The requests of a turn: its own request, then one more per round, each carrying every round so far. */
const turnRequests = (base: ChatRequest, rounds: readonly (readonly ChatMessage[])[]): ChatRequest[] => [
  base,
  ...rounds.map((_r, i) => ({ ...base, messages: [...base.messages, ...rounds.slice(0, i + 1).flat()] })),
];

/** What a tool answers a call it ran beside a channel tool in one response (R3). */
const NOT_RUN = 'not run: call it again once you have the results';

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'asha-tools-ws-'));
}

/** The seven common tools on a temporary workspace, no channel space, and a blackboard that is never reached. */
async function commonTools(log = new RecordingAgentLog(), blackboard: BlackboardClient = NO_BLACKBOARD) {
  const dir = await workspace();
  const available = new Map<string, ToolImplementation>([
    ...fileTools({
      workspace: dir,
      channelSpace: null,
      channelBounds: () => DEFAULT_SPACE_BOUNDS,
      handle: HANDLE,
      log,
    }),
    ...blackboardTools(blackboard),
  ]);
  return {
    dir,
    log,
    tools: new AgentTools({ selected: [...COMMON_TOOL_NAMES], available, log, channelFileProblem: NO_CHANNEL_SPACE }),
  };
}

/** The pictures the look_at block names, each a file in its channel space (the bytes are the gateway's to check). */
const LOOKED_AT = [
  'preview-1.png',
  'preview-2.png',
  'a.png',
  'b.png',
  'one-more.png',
  'p12.png',
  ...Array.from({ length: 12 }, (_v, i) => `p${String(i)}.png`),
];

/** The seven common tools with a channel space holding LOOKED_AT, for look_at (docs/plans/archive/nonneural-3d-modeler.md R10). */
async function lookTools(log = new RecordingAgentLog()) {
  const channel = await mkdtemp(join(tmpdir(), 'asha-tools-ch-'));
  await Promise.all(LOOKED_AT.map((name) => writeFile(join(channel, name), 'x')));
  const available = new Map<string, ToolImplementation>([
    ...fileTools({
      workspace: await workspace(),
      channelSpace: channel,
      channelBounds: () => DEFAULT_SPACE_BOUNDS,
      handle: HANDLE,
      log,
    }),
    ...blackboardTools(NO_BLACKBOARD),
  ]);
  return {
    channel,
    log,
    tools: new AgentTools({
      selected: [...COMMON_TOOL_NAMES],
      available,
      log,
      channelFileProblem: (path) => channelFileProblem(channel, path),
    }),
  };
}

/** The listening pieces the listen_to block names, each a file in its channel space (the bytes are the gateway's to check). */
const HEARD = ['w1v1l1.wav', 'w1v1l2.wav', 'a.wav', 'b.wav', 'c.wav', 'd.wav', 'e.wav', 'p.png'];

/** Every common tool with a channel space holding HEARD and LOOKED_AT, for listen_to (docs/plans/archive/film-crew.md R35). */
async function listenTools(log = new RecordingAgentLog()) {
  const made = await lookTools(log);
  await Promise.all(HEARD.map((name) => writeFile(join(made.channel, name), 'x')));
  return made;
}

const NO_BLACKBOARD: BlackboardClient = {
  requestTimeoutMs: 1_000,
  blackboardRead: () => Promise.reject(new Error('no blackboard in this test')),
  blackboardPost: () => Promise.reject(new Error('no blackboard in this test')),
};

const baseRequest = (tools: AgentTools): ChatRequest => ({
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
  ],
  maxTokens: 64,
  tools: [REPLY_TOOL, LIST_AGENTS_TOOL, PASS_TOOL, ...tools.definitions],
  requireToolCall: true,
});

const decideWith = (model: ModelClient, tools: AgentTools) =>
  decide({
    model,
    request: baseRequest(tools),
    message: message(),
    roster: [],
    maxRounds: 3,
    maxCorrections: 2,
    tools,
  });

/** What act() posts with: posts recorded, and its log; no call is expected (a consult or an answer fails the test). */
const actContext = (posts: PostRequest[], log: RecordingAgentLog) => ({
  post: (r: PostRequest) => Promise.resolve((posts.push(r), message())),
  consult: (): Promise<never> => Promise.reject(new Error('no consult in this test')),
  answerCall: (): Promise<never> => Promise.reject(new Error('no call answer in this test')),
  log,
});

/** One image tool, `name`, declared with no parameters and a bound of 50 ms, run by `handler`. */
function oneImageTool(name: string, handler: ImageToolHandler, log: RecordingAgentLog): AgentTools {
  const manifest = parseImageManifest(
    {
      tools: [
        { name, description: 'x', parameters: { type: 'object', properties: {} }, class: 'files', timeoutMs: 50 },
      ],
    },
    'image.json',
  );
  return new AgentTools({
    selected: [name],
    available: new Map([[name, imageTool(present(manifest.tools[0], `the ${name} tool`), handler)]]),
    log,
    channelFileProblem: NO_CHANNEL_SPACE,
  });
}

/** The tool.called line AgentTools writes for a result: the tool, the result's size and its sha256 (R4). */
const called = (tool: string, resultBytes: number, resultSha256: string) => ({
  level: 'info',
  event: 'tool.called',
  fields: { tool, resultBytes, resultSha256 },
});
/** The tool.failed line of an expected failure: the tool and the reason, never an argument (R4). */
const toolFailed = (tool: string, reason: string) => ({
  level: 'warn',
  event: 'tool.failed',
  fields: { tool, reason },
});

/**
 * The sha256 of each result's JSON, as the tool message carries it — computed once from the literal JSON written
 * beside each, never by the code under test.
 */
const SHA = {
  /** {"entries":[]}: an empty folder's listing, 14 bytes. */
  emptyListing: 'd801aa1fb7ddcc330a5e3173372ea6af4a3d08ec58074478e85aa5603e926658',
  /** {"entries":[{"name":"a.txt","type":"file","size":1}]}, 53 bytes. */
  listingA: '9c27113df90e1e0555d758705bdbeb27387b31263df463a61d591f70b7683104',
  /** {"path":"/workspace/a.txt","size":1}, 36 bytes. */
  writtenA: '02b9a35134d697ae473107916924ad8ca47b6fb2a81eb58b21712abac4e61d7b',
  /** {"path":"/workspace/note.txt","size":11}, 40 bytes. */
  writtenNote: '2833697975116f16c8563558613ef52f5f63e6556d3c64de8e94420ec02489f7',
  /** {"content":"hello there","size":11}, 35 bytes. */
  readNote: '41f825c9136d8e69cced2f45d1732e5788aa4aee565e650c80d373d58ca365fb',
  /** The file content "hello there". */
  helloThere: '12998c017066eb0d2a70b94e6ed3192985855ce390f321bbdb832022888bd251',
  /** The file content "x". */
  x: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
  /** {"content":"a"×8146,"size":24576,"next_offset":8146}, 8192 bytes. */
  big0: 'fec20b7e59d46af4695dc722a9ca4f19aa283b12325d557a3d471f115e315303',
  /** {"content":"a"×8145,"size":24576,"next_offset":16337}, 8192 bytes. */
  big8192: '96216b3f3104226194f025f153d6f110f6051701a44294f760c3a3cd68e0cf52',
  /** {"content":"f"×8147,"size":8192,"next_offset":8147}, 8192 bytes. */
  f0: '26c46424de97a24dead612cb733a3e3830059e30dc83a1f9473af92b82187d28',
  /** The A16 blackboard read of two entries, 8192 bytes. */
  board: '30a4eaeb9ae179d2dfbd9a8824ead7db5ff5a278c0f14df20076b30ed0d7043d',
  /** {"attached":1}, 14 bytes. */
  attached1: '94daa2621ee084778a88858066d777c317981fc53f10d45f4acfb8890d756bda',
  /** {"attached":2}, 14 bytes. */
  attached2: 'c75737b79c63824c09d7613e755828c3c75dcb51a3a4cb7f3b53c53bbd40f3c8',
  /** {"attached":12}, 15 bytes. */
  attached12: '381659ce5f0951d89438f1f2b70fff816531dea1eef460f588356f629be445bf',
  /** {"attached":3}, 14 bytes. */
  attached3: '9c4f1f9bbd194b4ed4fc56857aa010c56c55d2281124e603b185d782f6e1ffc1',
  /** {"attached":4}, 14 bytes. */
  attached4: '07bc68c028a0de3e424bb9884b6ebc52ba3bb36c2e359e96a37a18dc85b4588c',
  /** {"path":"/workspace/n.txt","size":3}, 36 bytes. */
  writtenN: '8ba43ca3ad4e19476f8e650a645b59df25712a4e54bc4576dbeca738e1290e30',
  /** {"content":"abc","size":3}, 26 bytes. */
  readN: '7cfad01838cb329113f621fabf13ef56ebf40fbcfce2c7536a5b97fd9ef21d4c',
  /** The file content "abc". */
  abc: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  /** ENTRY's JSON, the stored entry blackboard_post returns, 82 bytes. */
  entry: '3ae9299ac6cc9ec4bde7e6879c65749bb6f3a1502518b553b0ea3be3ba19662e',
  /** {"entries":[ENTRY],"more":false}, the read blackboard_read returns, 109 bytes. */
  entryRead: '5b96ac3bfe424b909a38fd3a37a5fd4fa39e090aca8af1b7e62bc302b62b8cfe',
  /** 3, count_words' value. */
  three: '4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce',
} as const;

/** OpenTelemetry's process-wide hooks back as they are before any AgentTelemetry: no diag logger, the logging error handler. */
function restoreOtelGlobals(): void {
  diag.disable();
  setGlobalErrorHandler(loggingErrorHandler());
}

/**
 * An agent's telemetry for one test: its spans go to `exporter`, its stdout lines (an export failure) to `lines`.
 * Constructing it installs OpenTelemetry's global error handler and diag logger, which are process-wide
 * (src/agent-sdk/telemetry.ts); they are put back when the test finishes, pass or fail.
 */
function telemetryFor(exporter: InMemorySpanExporter, lines: string[]): AgentTelemetry {
  onTestFinished(restoreOtelGlobals);
  return new AgentTelemetry({
    exporter,
    writeLine: (line) => {
      lines.push(line);
    },
    maxQueueSize: TRACE_LIMITS.maxQueueSize,
    maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the tool loop in decide() (R3, A3)', () => {
  it('(a) runs write_file, then read_file, with the parsed arguments, each result in the next request, then returns the reply', async () => {
    const { dir, log, tools } = await commonTools();
    const model = scripted(
      calls(['write_file', { path: 'note.txt', content: 'hello there' }]),
      calls(['read_file', { path: 'note.txt' }]),
      reply('It says: hello there'),
    );

    const final = await decideWith(model, tools);

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'It says: hello there' } }]);
    expect(await readFile(join(dir, 'note.txt'), 'utf8')).toBe('hello there');
    // Every request whole: the turn's own request, then the assistant turn carrying each call followed by its
    // result, matched by id.
    const base = baseRequest(tools);
    const write = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c0', name: 'write_file', arguments: { path: 'note.txt', content: 'hello there' } }],
    };
    const written = { role: 'tool', toolCallId: 'c0', content: '{"path":"/workspace/note.txt","size":11}' };
    const read = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c0', name: 'read_file', arguments: { path: 'note.txt' } }],
    };
    const readBack = { role: 'tool', toolCallId: 'c0', content: '{"content":"hello there","size":11}' };
    expect(model.requests).toStrictEqual([
      base,
      { ...base, messages: [...base.messages, write, written] },
      { ...base, messages: [...base.messages, write, written, read, readBack] },
    ]);
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'tool.file_written',
        fields: { handle: HANDLE, path: '/workspace/note.txt', size: 11, sha256: SHA.helloThere },
      },
      called('write_file', 40, SHA.writtenNote),
      called('read_file', 35, SHA.readNote),
    ]);
  });

  it('(b) runs write_file from a response that also replies, answers the reply "not run", posts nothing, and counts one round', async () => {
    const { dir, log, tools } = await commonTools();
    const write = calls(['write_file', { path: 'a.txt', content: 'x' }], ['reply', { text: 'too early' }]);
    const again = calls(['list_files', { path: '.' }]);
    // The mixed response, then five more rounds, then the reply: six rounds in all, which the bound allows.
    const model = scripted(write, again, again, again, again, again, reply('done'));
    const posts: PostRequest[] = [];
    const actLog = new RecordingAgentLog();

    const final = await decideWith(model, tools);
    await act(final, [], delivery('d1', message()), actContext(posts, actLog));

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'done' } }]);
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('x');
    // The mixed response's two results follow its assistant turn, each matched to its call: c0 write_file, c1 reply.
    const listedA = round(again, '{"entries":[{"name":"a.txt","type":"file","size":1}]}');
    const mixed = round(write, '{"path":"/workspace/a.txt","size":1}', NOT_RUN);
    expect(model.requests).toStrictEqual(
      turnRequests(baseRequest(tools), [mixed, listedA, listedA, listedA, listedA, listedA]),
    );
    expect(posts).toEqual([
      { conversation: 'm1', kind: 'status', text: 'ok' },
      { conversation: 'm1', kind: 'output', text: 'done' },
    ]);
    const listed = called('list_files', 53, SHA.listingA);
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'tool.file_written',
        fields: { handle: HANDLE, path: '/workspace/a.txt', size: 1, sha256: SHA.x },
      },
      called('write_file', 36, SHA.writtenA),
      listed,
      listed,
      listed,
      listed,
      listed,
    ]);
    expect(actLog.entries).toEqual([]);
    // One more tool round after the same start passes the bound: the mixed response was one round.
    const over = scripted(write, again, again, again, again, again, again, reply('never'));
    const overTools = (await commonTools()).tools;
    const error = await decideWith(over, overTools).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolCallInvalid);
    expect((error as Error).message).toBe(
      "the model's tool call cannot be acted on: still calling tools after 6 rounds",
    );
    // Six tool rounds were answered; the seventh response, a seventh tool round, is the one refused.
    expect(over.requests).toStrictEqual(
      turnRequests(baseRequest(overTools), [mixed, listedA, listedA, listedA, listedA, listedA]),
    );
  });

  it('(c) answers a tool not offered unknown_tool, and a wrong-typed argument invalid_arguments without running the handler, and goes on to the reply', async () => {
    const log = new RecordingAgentLog();
    const handler = vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: 'ran' }));
    const manifest = parseImageManifest(
      {
        tools: [
          {
            name: 'count_words',
            description: 'Counts words.',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            class: 'files',
            timeoutMs: 50,
          },
        ],
      },
      'image.json',
    );
    const tools = new AgentTools({
      selected: ['count_words'],
      available: new Map([['count_words', imageTool(present(manifest.tools[0], 'the count_words tool'), handler)]]),
      log,
      channelFileProblem: NO_CHANNEL_SPACE,
    });
    const shell = calls(['shell', { cmd: 'ls' }]);
    const wrongType = calls(['count_words', { path: 7 }]);
    const model = scripted(shell, wrongType, reply('ok'));

    const final = await decideWith(model, tools);

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'ok' } }]);
    expect(model.requests).toStrictEqual(
      turnRequests(baseRequest(tools), [
        round(shell, '{"error":"unknown_tool"}'),
        round(wrongType, '{"error":"invalid_arguments"}'),
      ]),
    );
    expect(handler).not.toHaveBeenCalled();
    expect(log.entries).toEqual([
      { level: 'warn', event: 'tool.failed', fields: { tool: 'shell', reason: 'unknown_tool' } },
      { level: 'warn', event: 'tool.failed', fields: { tool: 'count_words', reason: 'invalid_arguments' } },
    ]);
  });

  it.each([
    ['a missing required key', {}],
    ['an unknown key', { path: 'a', extra: true }],
    ['a wrong type', { path: ['a'] }],
    ['a value below its minimum', { path: 'a', offset: -1 }],
  ])('refuses read_file with %s as invalid_arguments', async (_, args) => {
    const { log, tools } = await commonTools();
    expect(await tools.run({ id: 'x', name: 'read_file', arguments: args }, new TurnBudget())).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(log.entries).toEqual([toolFailed('read_file', 'invalid_arguments')]);
  });

  it("answers an image tool's integer above its image.json maximum invalid_arguments without running the handler, offers both bounds, and runs one at the maximum (the cleanup review's R2-SEM-104)", async () => {
    const log = new RecordingAgentLog();
    const handler = vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: 'ran' }));
    const parameters = {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 3, description: 'How many' } },
      required: ['limit'],
    };
    const manifest = parseImageManifest(
      { tools: [{ name: 'take', description: 'Takes some.', parameters, class: 'files', timeoutMs: 50 }] },
      'image.json',
    );
    const take = imageTool(present(manifest.tools[0], 'the take tool'), handler);
    expect(take.definition).toStrictEqual({
      type: 'function',
      function: { name: 'take', description: 'Takes some.', parameters },
    });
    const tools = new AgentTools({
      selected: ['take'],
      available: new Map([['take', take]]),
      log,
      channelFileProblem: NO_CHANNEL_SPACE,
    });

    expect(await tools.run({ id: 'x', name: 'take', arguments: { limit: 4 } }, new TurnBudget())).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(handler).not.toHaveBeenCalled();
    expect(await tools.run({ id: 'y', name: 'take', arguments: { limit: 3 } }, new TurnBudget())).toBe('"ran"');
    expect(handler.mock.calls).toStrictEqual([[{ limit: 3 }, expect.any(AbortSignal)]]);
    expect(log.entries).toStrictEqual([
      { level: 'warn', event: 'tool.failed', fields: { tool: 'take', reason: 'invalid_arguments' } },
      {
        level: 'info',
        event: 'tool.called',
        fields: {
          tool: 'take',
          resultBytes: 5,
          resultSha256: '97b07133a3be537e7f29b81578c504f0123de16e0a411c935417480be1fa5e33',
        },
      },
    ]);
  });

  it('(d) fails the turn with ToolCallInvalid after exactly 6 tool rounds when the model never stops', async () => {
    const { log, tools } = await commonTools();
    const list = calls(['list_files', { path: '.' }]);
    const model = scripted(list);

    const error = await decideWith(model, tools).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolCallInvalid);
    expect((error as Error).message).toBe(
      "the model's tool call cannot be acted on: still calling tools after 6 rounds",
    );
    // Six rounds ran (six results went back, each the empty workspace's listing); the seventh response is the one refused.
    const empty = round(list, '{"entries":[]}');
    expect(model.requests).toStrictEqual(turnRequests(baseRequest(tools), [empty, empty, empty, empty, empty, empty]));
    const listed = called('list_files', 14, SHA.emptyListing);
    expect(log.entries).toEqual([listed, listed, listed, listed, listed, listed]);
  });

  it('(e) answers the third 8 KiB read of a turn turn_budget_exceeded, with none of its content', async () => {
    const { dir, log, tools } = await commonTools();
    await writeFile(join(dir, 'big.txt'), 'a'.repeat(3 * 8192));
    const reads = [0, 8192, 16384].map((offset) =>
      calls(['read_file', offset === 0 ? { path: 'big.txt' } : { path: 'big.txt', offset }]),
    );
    const model = scripted(...reads, reply('read'));

    const final = await decideWith(model, tools);

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'read' } }]);
    // Each read's JSON — what enters the context — is exactly 8 KiB: the longest content that fits beside its size
    // and next_offset (46 bytes of JSON at offset 0, 47 at 8192, whose next_offset has five digits). The two take
    // the turn to 16 KiB, so the third, however small, would pass it.
    const first = JSON.stringify({ content: 'a'.repeat(8146), size: 24576, next_offset: 8146 });
    const second = JSON.stringify({ content: 'a'.repeat(8145), size: 24576, next_offset: 16337 });
    expect([Buffer.byteLength(first), Buffer.byteLength(second)]).toEqual([8192, 8192]);
    expect(model.requests).toStrictEqual(
      turnRequests(baseRequest(tools), [
        round(present(reads[0], 'read 0'), first),
        round(present(reads[1], 'read 1'), second),
        round(present(reads[2], 'read 2'), '{"error":"turn_budget_exceeded"}'),
      ]),
    );
    expect(log.entries).toEqual([
      called('read_file', 8192, SHA.big0),
      called('read_file', 8192, SHA.big8192),
      toolFailed('read_file', 'turn_budget_exceeded'),
    ]);
  });

  it('keeps list_agents rounds apart from tool rounds: a lookup does not use up a tool round', async () => {
    const { log, tools } = await commonTools();
    const tool = calls(['list_files', { path: '.' }]);
    const lookup = calls(['list_agents', {}]);
    const model = scripted(lookup, tool, tool, tool, tool, tool, tool, reply('fine'));
    await expect(
      decide({
        model,
        request: baseRequest(tools),
        message: message(),
        roster: [],
        maxRounds: 3,
        maxCorrections: 2,
        tools,
      }),
    ).resolves.toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'fine' } }]);
    // The lookup, then six tool rounds: all seven answered, and the eighth request brings the reply.
    const empty = round(tool, '{"entries":[]}');
    expect(model.requests).toStrictEqual(
      turnRequests(baseRequest(tools), [round(lookup, '[]'), empty, empty, empty, empty, empty, empty]),
    );
    const listed = called('list_files', 14, SHA.emptyListing);
    expect(log.entries).toEqual([listed, listed, listed, listed, listed, listed]);
  });

  it('runs the own-tool calls of one response in the order given: the read after the write sees it, each result after the assistant turn, matched by id', async () => {
    const { dir, log, tools } = await commonTools();
    const both = calls(['write_file', { path: 'n.txt', content: 'abc' }], ['read_file', { path: 'n.txt' }]);
    const model = scripted(both, reply('done'));

    const final = await decideWith(model, tools);

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'done' } }]);
    expect(model.requests).toStrictEqual(
      turnRequests(baseRequest(tools), [
        round(both, '{"path":"/workspace/n.txt","size":3}', '{"content":"abc","size":3}'),
      ]),
    );
    expect(await readFile(join(dir, 'n.txt'), 'utf8')).toBe('abc');
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'tool.file_written',
        fields: { handle: HANDLE, path: '/workspace/n.txt', size: 3, sha256: SHA.abc },
      },
      called('write_file', 36, SHA.writtenN),
      called('read_file', 26, SHA.readN),
    ]);
  });

  it('answers a write whose result would pass the turn budget turn_budget_exceeded, with none of its content: the file is still written and audited (R3)', async () => {
    const { dir, log, tools } = await commonTools();
    const budget = new TurnBudget();
    // Its result, {"path":"/workspace/b.txt","size":1}, is 36 bytes: 10 are left.
    budget.used = 16_384 - 10;

    const result = await tools.run({ id: 'w', name: 'write_file', arguments: { path: 'b.txt', content: 'x' } }, budget);

    expect(result).toBe('{"error":"turn_budget_exceeded"}');
    expect(budget.used).toBe(16_384 - 10);
    expect(await readFile(join(dir, 'b.txt'), 'utf8')).toBe('x');
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'tool.file_written',
        fields: { handle: HANDLE, path: '/workspace/b.txt', size: 1, sha256: SHA.x },
      },
      toolFailed('write_file', 'turn_budget_exceeded'),
    ]);
  });
});

describe('tool failures, crashes and bounds (R4, R5, A4)', () => {
  it('returns {error: "not_found"} to the model, logs one tool.failed warn line with no argument or content, and the turn goes on', async () => {
    const { log, tools } = await commonTools();
    const read = calls(['read_file', { path: 'secret-name.txt' }]);
    const model = scripted(read, reply('no such file'));

    const final = await decideWith(model, tools);

    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'no such file' } }]);
    expect(model.requests).toStrictEqual(turnRequests(baseRequest(tools), [round(read, '{"error":"not_found"}')]));
    expect(log.entries).toEqual([
      { level: 'warn', event: 'tool.failed', fields: { tool: 'read_file', reason: 'not_found' } },
    ]);
    expect(JSON.stringify(log.entries)).not.toContain('secret-name');
  });

  it('logs a handler that throws as one tool.crashed error line and fails the turn', async () => {
    const log = new RecordingAgentLog();
    const boom = new Error('disk on fire');
    const handler = vi.fn<ImageToolHandler>(() => Promise.reject(boom));
    const tools = oneImageTool('explode', handler, log);
    const model = scripted(calls(['explode', {}]), reply('never'));

    const error = await decideWith(model, tools).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolCrashed);
    expect((error as ToolCrashed).message).toBe('tool explode crashed: disk on fire');
    expect((error as ToolCrashed).tool).toBe('explode');
    expect((error as ToolCrashed).cause).toBe(boom);
    expect(handler.mock.calls).toStrictEqual([[{}, expect.any(AbortSignal)]]);
    expect(model.requests).toStrictEqual([baseRequest(tools)]);
    expect(log.entries).toEqual([{ level: 'error', event: 'tool.crashed', fields: { tool: 'explode', error: boom } }]);
  });

  it('fails the turn when an image tool returns more than 8 KiB, logging it as one tool.crashed error line', async () => {
    const log = new RecordingAgentLog();
    const handler = vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: 'x'.repeat(8192) }));
    const tools = oneImageTool('big', handler, log);

    const error = await tools.run({ id: 'c', name: 'big', arguments: {} }, new TurnBudget()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolCrashed);
    expect((error as ToolCrashed).message).toBe(
      'tool big crashed: its result is 8194 bytes of JSON, over the 8192 one result may carry',
    );
    expect((error as ToolCrashed).tool).toBe('big');
    const cause = (error as ToolCrashed).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe('its result is 8194 bytes of JSON, over the 8192 one result may carry');
    expect(handler.mock.calls).toStrictEqual([[{}, expect.any(AbortSignal)]]);
    expect(log.entries).toEqual([{ level: 'error', event: 'tool.crashed', fields: { tool: 'big', error: cause } }]);
  });

  it('times out a file tool at 10 s, each blackboard call at the request timeout, and an image tool at its manifest bound, on a fake clock, aborting each call it can see at its bound', async () => {
    vi.useFakeTimers();
    // The client bounds each request by AbortSignal.timeout, which fake timers do not drive (src/shared/abort.ts): here
    // it is a signal aborted by a fake-clock timer, so the request's own bound moves on the fake clock too, and no
    // real time reaches an assertion.
    const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, ms);
      return controller.signal;
    });
    onTestFinished(() => {
      timeouts.mockRestore();
    });
    const log = new RecordingAgentLog();
    const lines: string[] = [];
    const exporter = new InMemorySpanExporter();
    const telemetry = telemetryFor(exporter, lines);
    const dir = await workspace();
    const never = new Promise<void>(() => undefined);
    const files = fileTools({
      workspace: dir,
      channelSpace: null,
      channelBounds: () => DEFAULT_SPACE_BOUNDS,
      handle: HANDLE,
      log,
      beforeOpen: () => never,
    });
    await writeFile(join(dir, 'a.txt'), 'x');
    // A server that never answers: each request settles only through its signal, rejected as real fetch's is.
    const stalled = new FakeFetch((_url, init) => hangUntilAborted(init));
    const client = new HarnessClient({
      environment: { harnessUrl: 'http://host.test:1', agentToken: 't' },
      chatTimeoutMs: 1_000,
      requestTimeoutMs: 3_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_000,
      fetch: stalled.fetch,
      telemetry,
    });
    const slow = vi.fn<ImageToolHandler>(() => new Promise(() => undefined));
    const manifest = parseImageManifest(
      {
        tools: [
          {
            name: 'slow',
            description: 'x',
            parameters: { type: 'object', properties: {} },
            class: 'files',
            timeoutMs: 50,
          },
        ],
      },
      'image.json',
    );
    const available = new Map<string, ToolImplementation>([
      ...files,
      ...blackboardTools(client),
      ['slow', imageTool(present(manifest.tools[0], 'the manifest tool'), slow)],
    ]);
    const tools = new AgentTools({
      selected: ['read_file', 'blackboard_read', 'blackboard_post', 'slow'],
      available,
      log,
      channelFileProblem: NO_CHANNEL_SPACE,
    });
    /** The signal each call's handler was given: the image handler's own, and each blackboard request's. */
    const requestSignal = (i: number) =>
      present(present(stalled.requests[i], `blackboard request ${String(i)}`).init?.signal, 'its signal');
    const signalOf = {
      slow: () => present(slow.mock.calls[0], 'the slow call')[1],
      blackboard_read: () => requestSignal(0),
      blackboard_post: () => requestSignal(1),
      read_file: () => undefined,
    };

    for (const [name, args, bound] of [
      ['slow', {}, 50],
      ['blackboard_read', {}, 3_000],
      ['blackboard_post', { text: 'hi' }, 3_000],
      ['read_file', { path: 'a.txt' }, 10_000],
    ] as const) {
      let result: string | undefined;
      void tools.run({ id: 'c', name, arguments: args }, new TurnBudget()).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(result, `${name} before ${String(bound)} ms`).toBeUndefined();
      expect(signalOf[name]()?.aborted, `${name}'s signal before ${String(bound)} ms`).toBe(
        name === 'read_file' ? undefined : false,
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(result, `${name} at ${String(bound)} ms`).toBe('{"error":"timeout"}');
      expect(signalOf[name]()?.aborted, `${name}'s signal at ${String(bound)} ms`).toBe(
        name === 'read_file' ? undefined : true,
      );
    }
    expect(slow.mock.calls).toStrictEqual([[{}, signalOf.slow()]]);
    expect(stalled.requests).toStrictEqual([
      {
        url: 'http://host.test:1/agent/v1/blackboard',
        init: { headers: { authorization: 'Bearer t' }, signal: signalOf.blackboard_read() },
      },
      {
        url: 'http://host.test:1/agent/v1/blackboard',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
          body: '{"text":"hi"}',
          signal: signalOf.blackboard_post(),
        },
      },
    ]);
    // Each request was bounded by the client's own request timeout as well.
    expect(timeouts.mock.calls).toStrictEqual([[3_000], [3_000]]);
    // Each aborted request rejected as real fetch's does, and the blackboard tool answered that as the timeout it
    // was: exactly one tool.failed line per call, and no tool.crashed after the timeout.
    expect(log.entries).toEqual([
      toolFailed('slow', 'timeout'),
      toolFailed('blackboard_read', 'timeout'),
      toolFailed('blackboard_post', 'timeout'),
      toolFailed('read_file', 'timeout'),
    ]);
    // A tool run, and the blackboard call it makes, get no span (R4), and nothing failed to export.
    await telemetry.flush();
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([
    [
      'at once, from its abort listener',
      (reject: (error: Error) => void, error: Error) => {
        reject(error);
      },
    ],
    [
      'a turn later',
      (reject: (error: Error) => void, error: Error) => {
        void Promise.resolve().then(() => {
          reject(error);
        });
      },
    ],
  ])(
    'a handler that rejects %s when its call is aborted at the bound still answers timeout; the rejection is logged tool.crashed afterTimeout, never swallowed (R4, R5)',
    async (_, stop) => {
      vi.useFakeTimers();
      const log = new RecordingAgentLog();
      const stopped = new Error('stopped');
      const handler = vi.fn<ImageToolHandler>(
        (_args, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                stop(reject, stopped);
              },
              { once: true },
            );
          }),
      );
      const tools = oneImageTool('slow', handler, log);

      const settled = tools.run({ id: 'c', name: 'slow', arguments: {} }, new TurnBudget()).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(49);
      const signal = present(handler.mock.calls[0], 'the handler call')[1];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(await settled).toEqual({ result: '{"error":"timeout"}' });
      expect(signal.aborted).toBe(true);
      expect(handler.mock.calls).toStrictEqual([[{}, signal]]);
      expect(log.entries).toEqual([
        toolFailed('slow', 'timeout'),
        { level: 'error', event: 'tool.crashed', fields: { tool: 'slow', afterTimeout: true, error: stopped } },
      ]);
    },
  );
});

describe('the turn budget across the blackboard and files (R3, R10, A16)', () => {
  it('answers a third result after 8 KiB of blackboard and 8 KiB of file turn_budget_exceeded; the turn carried 16 KiB', async () => {
    const entry = (id: number, text: string): BlackboardEntry => ({
      id,
      author: 'hewo-2',
      ts: '2026-09-27T00:00:00.000Z',
      text,
      session: 1,
    });
    // Two entries whose read is exactly 8 KiB of JSON.
    const framing = Buffer.byteLength(JSON.stringify({ entries: [entry(1, ''), entry(2, '')], more: false }));
    const half = (8192 - framing) / 2;
    const read = {
      entries: [entry(1, 'b'.repeat(Math.floor(half))), entry(2, 'c'.repeat(Math.ceil(half)))],
      more: false,
    };
    expect(Buffer.byteLength(JSON.stringify(read))).toBe(8192);
    const blackboardRead = vi.fn<BlackboardClient['blackboardRead']>(() => Promise.resolve({ ok: true, value: read }));
    const blackboardPost = vi.fn<BlackboardClient['blackboardPost']>(() => Promise.reject(new Error('unused')));
    const board: BlackboardClient = { requestTimeoutMs: 1_000, blackboardRead, blackboardPost };
    const { dir, log, tools } = await commonTools(new RecordingAgentLog(), board);
    await writeFile(join(dir, 'f.txt'), 'f'.repeat(8192));
    await writeFile(join(dir, 'g.txt'), 'g');
    const budget = new TurnBudget();

    const first = await tools.run({ id: '1', name: 'blackboard_read', arguments: {} }, budget);
    const second = await tools.run({ id: '2', name: 'read_file', arguments: { path: 'f.txt' } }, budget);
    const third = await tools.run({ id: '3', name: 'read_file', arguments: { path: 'g.txt' } }, budget);

    expect(first).toBe(JSON.stringify(read));
    // The longest part of f.txt whose JSON fits 8 KiB beside its size and next_offset (45 bytes): 8,147 bytes.
    expect(second).toBe(JSON.stringify({ content: 'f'.repeat(8147), size: 8192, next_offset: 8147 }));
    expect(Buffer.byteLength(second)).toBe(8192);
    expect(third).toBe('{"error":"turn_budget_exceeded"}');
    // The budget holds exactly the two results' JSON as sent: 16 KiB.
    expect(budget.used).toBe(16_384);
    expect(blackboardRead.mock.calls).toStrictEqual([[undefined, expect.any(AbortSignal)]]);
    expect(blackboardPost).not.toHaveBeenCalled();
    expect(log.entries).toEqual([
      called('blackboard_read', 8192, SHA.board),
      called('read_file', 8192, SHA.f0),
      toolFailed('read_file', 'turn_budget_exceeded'),
    ]);
  });
});

describe('the blackboard tools (R10, through R4 and R5)', () => {
  /** A stored entry, as the route answers it. */
  const ENTRY: BlackboardEntry = { id: 3, author: 'hewo-1', ts: '2026-09-27T00:00:00.000Z', text: 'hi', session: 1 };
  const ENTRY_JSON = '{"id":3,"author":"hewo-1","ts":"2026-09-27T00:00:00.000Z","text":"hi","session":1}';

  /** blackboard_read and blackboard_post over a scripted client, with the log they write. */
  function boardTools(
    read: BlackboardClient['blackboardRead'] = () => Promise.reject(new Error('blackboardRead not expected')),
    post: BlackboardClient['blackboardPost'] = () => Promise.reject(new Error('blackboardPost not expected')),
  ) {
    const blackboardRead = vi.fn(read);
    const blackboardPost = vi.fn(post);
    const log = new RecordingAgentLog();
    const client: BlackboardClient = { requestTimeoutMs: 3_000, blackboardRead, blackboardPost };
    const tools = new AgentTools({
      selected: ['blackboard_read', 'blackboard_post'],
      available: blackboardTools(client),
      log,
      channelFileProblem: NO_CHANNEL_SPACE,
    });
    return { blackboardRead, blackboardPost, log, tools };
  }

  it('blackboard_read passes since to the route and returns its {entries, more} as the result', async () => {
    const b = boardTools(() => Promise.resolve({ ok: true, value: { entries: [ENTRY], more: false } }));
    const budget = new TurnBudget();

    const result = await b.tools.run({ id: 'r', name: 'blackboard_read', arguments: { since: 2 } }, budget);

    expect(result).toBe(`{"entries":[${ENTRY_JSON}],"more":false}`);
    expect(budget.used).toBe(109);
    expect(b.blackboardRead.mock.calls).toStrictEqual([[2, expect.any(AbortSignal)]]);
    expect(b.blackboardPost).not.toHaveBeenCalled();
    expect(b.log.entries).toEqual([called('blackboard_read', 109, SHA.entryRead)]);
  });

  it('blackboard_post passes the text to the route and returns the stored entry as the result', async () => {
    const b = boardTools(undefined, () => Promise.resolve({ ok: true, value: ENTRY }));
    const budget = new TurnBudget();

    const result = await b.tools.run({ id: 'p', name: 'blackboard_post', arguments: { text: 'hi' } }, budget);

    expect(result).toBe(ENTRY_JSON);
    expect(budget.used).toBe(82);
    expect(b.blackboardPost.mock.calls).toStrictEqual([['hi', expect.any(AbortSignal)]]);
    expect(b.blackboardRead).not.toHaveBeenCalled();
    expect(b.log.entries).toEqual([called('blackboard_post', 82, SHA.entry)]);
  });

  it.each([
    ['blackboard_post', { text: 'x' }, 'entry_too_large'],
    ['blackboard_post', { text: 'x' }, 'blackboard_full'],
    ['blackboard_post', { text: 'x' }, 'invalid_arguments'],
    ['blackboard_read', { since: 9 }, 'invalid_arguments'],
  ] as const)(
    'turns %s refused %j %s into that tool-result error and one tool.failed line; the turn goes on (R4)',
    async (tool, args, reason) => {
      const refused = () => Promise.resolve({ ok: false, reason } as const);
      const b = boardTools(refused, refused);
      const budget = new TurnBudget();

      const result = await b.tools.run({ id: 'x', name: tool, arguments: args }, budget);

      expect(result).toBe(`{"error":"${reason}"}`);
      expect(budget.used).toBe(0);
      expect(b.log.entries).toEqual([toolFailed(tool, reason)]);
      const [asked, other] =
        tool === 'blackboard_post' ? [b.blackboardPost, b.blackboardRead] : [b.blackboardRead, b.blackboardPost];
      expect(asked.mock.calls).toStrictEqual([[tool === 'blackboard_post' ? 'x' : 9, expect.any(AbortSignal)]]);
      expect(other).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['blackboard_read', 'TimeoutError'],
    ['blackboard_read', 'AbortError'],
    ['blackboard_post', 'TimeoutError'],
    ['blackboard_post', 'AbortError'],
  ] as const)(
    "answers %s's request aborted by its own bound (%s), before the tool's, as the tool-result error timeout",
    async (tool, name) => {
      const aborted = () => Promise.reject(new DOMException('the request was aborted', name));
      const b = boardTools(aborted, aborted);

      const result = await b.tools.run(
        { id: 'x', name: tool, arguments: tool === 'blackboard_post' ? { text: 'x' } : {} },
        new TurnBudget(),
      );

      expect(result).toBe('{"error":"timeout"}');
      expect(b.log.entries).toEqual([toolFailed(tool, 'timeout')]);
      // Asked once, with its own argument, and never retried; the other route is never asked.
      const [asked, other] =
        tool === 'blackboard_post' ? [b.blackboardPost, b.blackboardRead] : [b.blackboardRead, b.blackboardPost];
      expect(asked.mock.calls).toStrictEqual([[tool === 'blackboard_post' ? 'x' : undefined, expect.any(AbortSignal)]]);
      expect(other).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'the harness refusing for any other reason',
      new HarnessRequestError('/agent/v1/blackboard', 500, '{"error":"internal error; see the daemon log"}'),
    ],
    ['a DOMException that is no abort', new DOMException('no such entry', 'NotFoundError')],
    ['the harness out of reach', new TypeError('fetch failed')],
  ])(
    'fails the turn on %s: ToolCrashed with it as the cause, and one tool.crashed line (R4, R10)',
    async (_, thrown) => {
      const b = boardTools(undefined, () => Promise.reject(thrown));

      const error = await b.tools
        .run({ id: 'x', name: 'blackboard_post', arguments: { text: 'x' } }, new TurnBudget())
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ToolCrashed);
      expect((error as ToolCrashed).message).toBe(`tool blackboard_post crashed: ${thrown.message}`);
      expect((error as ToolCrashed).tool).toBe('blackboard_post');
      expect((error as ToolCrashed).cause).toBe(thrown);
      expect(b.log.entries).toEqual([
        { level: 'error', event: 'tool.crashed', fields: { tool: 'blackboard_post', error: thrown } },
      ]);
      // Posted once, with its text, and never retried; the board is never read.
      expect(b.blackboardPost.mock.calls).toStrictEqual([['x', expect.any(AbortSignal)]]);
      expect(b.blackboardRead).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['blackboard_read', {}],
    ['blackboard_post', { text: 'x' }],
  ] as const)(
    "bounds %s at the client's request timeout itself, aborting its call there, whatever the client does with the signal (R5)",
    async (tool, args) => {
      vi.useFakeTimers();
      // A client that never answers and ignores its signal: only the tool's own bound can end the call.
      const never = (): Promise<never> => new Promise(() => undefined);
      const blackboardRead = vi.fn<BlackboardClient['blackboardRead']>(never);
      const blackboardPost = vi.fn<BlackboardClient['blackboardPost']>(never);
      const log = new RecordingAgentLog();
      const tools = new AgentTools({
        selected: [tool],
        available: blackboardTools({ requestTimeoutMs: 2_500, blackboardRead, blackboardPost }),
        log,
        channelFileProblem: NO_CHANNEL_SPACE,
      });

      let result: string | undefined;
      void tools.run({ id: 'x', name: tool, arguments: args }, new TurnBudget()).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(2_499);
      const [asked, other] =
        tool === 'blackboard_post' ? [blackboardPost, blackboardRead] : [blackboardRead, blackboardPost];
      const signal = present(asked.mock.calls[0], 'the client call')[1];
      expect([result, signal.aborted]).toEqual([undefined, false]);
      await vi.advanceTimersByTimeAsync(1);

      expect([result, signal.aborted]).toEqual(['{"error":"timeout"}', true]);
      expect(asked.mock.calls).toStrictEqual([[tool === 'blackboard_post' ? 'x' : undefined, signal]]);
      expect(other).not.toHaveBeenCalled();
      expect(log.entries).toEqual([toolFailed(tool, 'timeout')]);
    },
  );
});

describe('an agent offers exactly its selected tools (R1, R8, A1)', () => {
  const twoTools: ImageManifest = parseImageManifest(
    {
      tools: [
        {
          name: 'count_words',
          description: 'Counts words.',
          parameters: { type: 'object', properties: {} },
          class: 'files',
          timeoutMs: 50,
        },
        {
          name: 'summarise',
          description: 'Summarises.',
          parameters: { type: 'object', properties: {} },
          class: 'files',
          timeoutMs: 50,
        },
      ],
    },
    'image.json',
  );
  /** Fresh handlers for twoTools, each recording its calls. */
  const twoHandlers = () => ({
    count_words: vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: 3 })),
    summarise: vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: 's' })),
  });
  const NO_IMAGE_TOOLS: ImageManifest = {
    tools: [],
    answerTools: [],
    keepsMemory: false,
    eraseUser: false,
    stateSchema: null,
  };

  /** A channel client whose welcome selects `selected`; it records what it was asked. */
  class Channel implements ChannelClient, ModelClient, BlackboardClient {
    readonly requestTimeoutMs = 1_000;
    readonly chats: ChatRequest[] = [];
    readonly opened: string[] = [];
    readonly posts: PostRequest[] = [];
    readonly acks: string[] = [];
    rosterReads = 0;
    constructor(
      private readonly selected: string[],
      private readonly responses: ChatResponse[],
      private readonly others: AgentInfo[] = [],
    ) {}
    open(name: string) {
      this.opened.push(name);
      async function* deliveries() {
        await Promise.resolve();
        yield delivery('d1', message());
      }
      return Promise.resolve({
        handle: HANDLE,
        channel: 'main',
        run: '0123abcd',
        tools: this.selected,
        prompt: HELLO_WORLD_PERSONA.role,
        guidance: [],
        modules: [],
        bounds: () => DEFAULT_SPACE_BOUNDS,
        deliveries: deliveries(),
      });
    }
    moduleCall(): Promise<never> {
      return Promise.reject(new Error('moduleCall not expected: no module is granted'));
    }
    post(r: PostRequest) {
      this.posts.push(r);
      return Promise.resolve(message());
    }
    ack(deliveryId: string) {
      this.acks.push(deliveryId);
      return Promise.resolve();
    }
    postFiles(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    consult(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    answerCall(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    size(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    space(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    resume(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    roster() {
      this.rosterReads += 1;
      return Promise.resolve(this.others);
    }
    chat(r: ChatRequest) {
      // A snapshot, as ScriptedModel's: decide() goes on appending to the same messages array.
      this.chats.push({ ...r, messages: [...r.messages] });
      return Promise.resolve(
        present(this.responses[Math.min(this.chats.length - 1, this.responses.length - 1)], 'the scripted response'),
      );
    }
    blackboardRead(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    blackboardPost(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
  }

  /** What one serveAgent run wrote besides the channel: its log, its spans, its stdout lines and its exits. */
  interface Served {
    readonly log: RecordingAgentLog;
    readonly exporter: InMemorySpanExporter;
    readonly lines: string[];
    readonly exits: number[];
  }
  const served = (): Served => ({
    log: new RecordingAgentLog(),
    exporter: new InMemorySpanExporter(),
    lines: [],
    exits: [],
  });
  const serve = async (
    c: Channel,
    manifest: ImageManifest,
    h: Readonly<Record<string, ImageToolHandler>>,
    s: Served,
    dir?: string,
  ) =>
    serveAgent({
      client: c,
      telemetry: telemetryFor(s.exporter, s.lines),
      name: NAME,
      handler: handleHelloWorld,
      // No SIGTERM comes, so the process is never told to exit: an exit is recorded, and each test expects none.
      process: {
        onTerminate: () => () => undefined,
        exit: (code) => {
          s.exits.push(code);
        },
      },
      imageTools: { manifest, handlers: h },
      workspace: dir ?? (await workspace()),
      channelSpace: null,
      drainMs: 1_000,
      log: s.log,
    });

  /** The posts of one hello-world turn that replied `text` to the delivered message: online, working, the reply. */
  const turnPosts = (text: string): PostRequest[] => [
    { kind: 'status', text: 'Hi' },
    { conversation: 'm1', kind: 'status', text: 'ok' },
    { conversation: 'm1', kind: 'output', text },
  ];

  /** One delivery handled and acked, its one span `delivery` (a tool run gets none, R4), nothing exported badly, no exit. */
  function expectOneTurn(c: Channel, s: Served): void {
    expect(c.opened).toEqual([NAME]);
    expect(c.acks).toEqual(['d1']);
    expect(c.rosterReads).toBe(1);
    expect(s.exporter.getFinishedSpans().map((span) => span.name)).toEqual(['delivery']);
    expect(s.lines).toEqual([]);
    expect(s.exits).toEqual([]);
  }

  /** A start refused before joining: nothing opened, posted, acked, logged, exported or exited. */
  function expectNoStart(c: Channel, s: Served): void {
    expect(c.opened).toEqual([]);
    expect(c.posts).toEqual([]);
    expect(c.acks).toEqual([]);
    expect(c.chats).toEqual([]);
    expect(c.rosterReads).toBe(0);
    expect(s.log.entries).toEqual([]);
    expect(s.exporter.getFinishedSpans()).toEqual([]);
    expect(s.lines).toEqual([]);
    expect(s.exits).toEqual([]);
  }

  it('offers the channel tools, then exactly the two the welcome selects, on every request — never the unselected one', async () => {
    const count = calls(['count_words', {}]);
    const c = new Channel(['count_words', 'read_file'], [count, reply('3 words')]);
    const h = twoHandlers();
    const s = served();

    await serve(c, twoTools, h, s);

    expect(c.chats).toHaveLength(2);
    for (const request of c.chats) {
      expect(request.tools).toEqual([
        REPLY_TOOL,
        LIST_AGENTS_TOOL,
        PASS_TOOL,
        twoToolsDefinition('count_words'),
        COMMON_TOOL_DEFINITIONS.read_file,
      ]);
    }
    const firstChat = present(c.chats[0], 'the first chat request');
    expect(c.chats[1]).toStrictEqual({ ...firstChat, messages: [...firstChat.messages, ...round(count, '3')] });
    expect(h.count_words.mock.calls).toStrictEqual([[{}, expect.any(AbortSignal)]]);
    expect(h.summarise).not.toHaveBeenCalled();
    expect(c.posts).toEqual(turnPosts('3 words'));
    expect(s.log.entries).toEqual([called('count_words', 1, SHA.three)]);
    expectOneTurn(c, s);
  });

  function twoToolsDefinition(name: string) {
    const declared = present(
      twoTools.tools.find((t) => t.name === name),
      `the ${name} tool`,
    );
    return { type: 'function', function: { name, description: declared.description, parameters: declared.parameters } };
  }

  /** The six common tools of R8, which both existing recipes select (look_at is not among them: 3d-modeler R10). */
  const SIX: readonly CommonToolName[] = [
    'list_files',
    'read_file',
    'write_file',
    'append_file',
    'blackboard_read',
    'blackboard_post',
  ];
  const recipeTools = async (recipe: string): Promise<unknown> =>
    (
      JSON.parse(await readFile(join(import.meta.dirname, '..', '..', 'recipes', `${recipe}.json`), 'utf8')) as {
        tools: unknown;
      }
    ).tools;

  it.each(['hello-world', 'memory'])(
    "offers recipes/%s.json's selection — the six common tools, not look_at — after the five channel tools: its request carries 11 tools (R8 as amended by 3d-modeler R10, A7)",
    async (recipe) => {
      const selected = await recipeTools(recipe);
      expect(selected).toEqual(SIX);
      const c = new Channel(
        selected as string[],
        [reply('Hello World.')],
        [{ handle: 'hewo-2', recipe: 'hello-world', description: 'd' }],
      );
      const s = served();
      await serve(c, NO_IMAGE_TOOLS, {}, s);
      const tools = present(present(c.chats[0], 'the first chat request').tools, 'its tools');
      expect(tools.map((t) => t.function.name)).toEqual([
        'reply',
        'send_message',
        'consult',
        'list_agents',
        'pass',
        ...SIX,
      ]);
      expect(tools).toHaveLength(11);
      expect(tools.slice(5)).toEqual(SIX.map((name) => COMMON_TOOL_DEFINITIONS[name]));
      expect(c.chats).toHaveLength(1);
      expect(c.posts).toEqual(turnPosts('Hello World.'));
      expect(s.log.entries).toEqual([]);
      expectOneTurn(c, s);
    },
  );

  it("the routing eval's hello-world persona offers exactly recipes/hello-world.json's selection, after a lone agent's three channel tools", async () => {
    expect(HELLO_WORLD_PERSONA.tools.map((t) => t.function.name)).toEqual(await recipeTools('hello-world'));
    const turn = helloWorldTurn(message(), HANDLE, [], HELLO_WORLD_PERSONA);
    // A lone agent's three channel tools — reply, list_agents, pass — then exactly the recipe's selection.
    expect(turn.tools).toStrictEqual([REPLY_TOOL, LIST_AGENTS_TOOL, PASS_TOOL, ...HELLO_WORLD_PERSONA.tools]);
    expect(turn.maxTokens).toBe(MAX_TOKENS);
  });

  it('with all eight common tools selected, look_at and listen_to included, the first request carries 13 tools: the five channel tools, then the eight (R8, 3d-modeler R10, film-crew R35)', async () => {
    const c = new Channel(
      [...COMMON_TOOL_NAMES],
      [reply('Hello World.')],
      [{ handle: 'hewo-2', recipe: 'hello-world', description: 'd' }],
    );
    const s = served();
    await serve(c, NO_IMAGE_TOOLS, {}, s);
    const tools = present(present(c.chats[0], 'the first chat request').tools, 'its tools');
    expect(tools.map((t) => t.function.name)).toEqual([
      'reply',
      'send_message',
      'consult',
      'list_agents',
      'pass',
      ...COMMON_TOOL_NAMES,
    ]);
    expect(tools).toHaveLength(13);
    // Each of the eight offered by its own definition, look_at's and listen_to's included.
    expect(tools.slice(5)).toStrictEqual(COMMON_TOOL_NAMES.map((name) => COMMON_TOOL_DEFINITIONS[name]));
    expect(c.posts).toEqual(turnPosts('Hello World.'));
    expect(s.log.entries).toEqual([]);
    expectOneTurn(c, s);
  });

  it("with 11 selected tools, on a channel with another agent, the first model request carries 16 tools, the gateway's bound: the five channel tools, then the 11 (R2, A2; the eight common tools leave three for image tools)", async () => {
    const three = parseImageManifest(
      {
        tools: ['t1', 't2', 't3'].map((name) => ({
          name,
          description: name,
          parameters: { type: 'object', properties: {} },
          class: 'files',
          timeoutMs: 50,
        })),
      },
      'image.json',
    );
    const threeHandlers = Object.fromEntries(
      three.tools.map((t) => [t.name, vi.fn<ImageToolHandler>(() => Promise.resolve({ ok: true, value: t.name }))]),
    );
    const c = new Channel(
      [...COMMON_TOOL_NAMES, 't1', 't2', 't3'],
      [reply('ok')],
      [{ handle: 'hewo-2', recipe: 'hello-world', description: 'd' }],
    );
    const s = served();
    await serve(c, three, threeHandlers, s);
    const tools = present(present(c.chats[0], 'the first chat request').tools, 'its tools');
    expect(tools.map((t) => t.function.name)).toEqual([
      'reply',
      'send_message',
      'consult',
      'list_agents',
      'pass',
      ...COMMON_TOOL_NAMES,
      't1',
      't2',
      't3',
    ]);
    expect(tools).toHaveLength(16);
    // The eight by their own definitions, then each image tool as its image.json entry declares it.
    expect(tools.slice(5)).toStrictEqual([
      ...COMMON_TOOL_NAMES.map((name) => COMMON_TOOL_DEFINITIONS[name]),
      ...['t1', 't2', 't3'].map((name) => ({
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
      })),
    ]);
    for (const handler of Object.values(threeHandlers)) expect(handler).not.toHaveBeenCalled();
    expect(c.posts).toEqual(turnPosts('ok'));
    expect(s.log.entries).toEqual([]);
    expectOneTurn(c, s);
  });

  it('fails the start, before joining, when the image registers a handler it does not declare, or declares one with no handler', async () => {
    const h = twoHandlers();
    for (const [handlers, detail] of [
      [{ ...h, extra: h.summarise }, 'a handler is registered for "extra", which image.json does not declare'],
      [{ count_words: h.count_words }, '"summarise" is declared in image.json but has no handler'],
    ] as const) {
      const c = new Channel([], [reply('x')]);
      const s = served();
      const error = await serve(c, twoTools, handlers, s).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentToolsInvalid);
      expect((error as Error).message).toBe(`the agent's tools are invalid: ${detail}`);
      expectNoStart(c, s);
    }
    expect(h.count_words).not.toHaveBeenCalled();
    expect(h.summarise).not.toHaveBeenCalled();
  });

  it('fails the start when the welcome selects a tool the agent does not implement', async () => {
    const c = new Channel(['teleport'], [reply('x')]);
    const s = served();
    const error = await serve(c, twoTools, twoHandlers(), s).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentToolsInvalid);
    expect((error as Error).message).toBe(
      'the agent\'s tools are invalid: the welcome selects "teleport", which this agent does not implement',
    );
    expect(c.opened).toEqual([NAME]);
    expect(c.posts).toEqual([]);
    expect(c.acks).toEqual([]);
    expect(c.chats).toEqual([]);
    expect(s.log.entries).toEqual([]);
    expect(s.exits).toEqual([]);
  });

  it('fails the start naming /workspace when it is missing or not writable, before joining (R15, A14)', async () => {
    const missing = join(await workspace(), 'absent');
    const file = join(await workspace(), 'a-file');
    await writeFile(file, '');
    const readOnly = join(await workspace(), 'ro');
    await mkdir(readOnly, { mode: 0o500 });

    for (const [dir, detail] of [
      [missing, 'does not exist'],
      [file, 'is not a directory'],
      [readOnly, 'is not writable'],
    ] as const) {
      const c = new Channel([], [reply('x')]);
      const s = served();
      const error = await serve(c, NO_IMAGE_TOOLS, {}, s, dir).catch((e: unknown) => e);
      expect(error, dir).toBeInstanceOf(WorkspaceUnavailable);
      expect((error as WorkspaceUnavailable).message).toBe(
        `the workspace ${dir} ${detail}; every agent image creates it, owned by the user the agent runs as`,
      );
      expect((error as WorkspaceUnavailable).dir).toBe(dir);
      expectNoStart(c, s);
    }
  });
});

describe('act() after the tool rounds', () => {
  it('refuses an own-tool call, which decide() never returns, before posting anything', async () => {
    const posts: PostRequest[] = [];
    const log = new RecordingAgentLog();
    const call: ToolCall = { id: 'c', name: 'read_file', arguments: { path: 'a' } };
    const error = await act([call], [], delivery('d1', message()), actContext(posts, log)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolCallInvalid);
    expect((error as Error).message).toBe(
      "the model's tool call cannot be acted on: act() was given read_file, which decide() runs in its tool rounds",
    );
    expect(posts).toEqual([]);
    expect(log.entries).toEqual([]);
  });
});

describe('the blackboard client (R10)', () => {
  const client = (f: FakeFetch) => {
    const exporter = new InMemorySpanExporter();
    const lines: string[] = [];
    const telemetry = telemetryFor(exporter, lines);
    const c = new HarnessClient({
      environment: { harnessUrl: 'http://host.test:1', agentToken: 'tok' },
      chatTimeoutMs: 1_000,
      requestTimeoutMs: 1_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_000,
      fetch: f.fetch,
      telemetry,
    });
    return { c, exporter, lines, telemetry };
  };
  const signal = new AbortController().signal;
  const BOARD = 'http://host.test:1/agent/v1/blackboard';
  const POSTED = { 'content-type': 'application/json', authorization: 'Bearer tok' };

  it('reads with since and posts with the token, and no traceparent (no span)', async () => {
    const entry = { id: 3, author: 'hewo-1', ts: 't', text: 'hi' };
    const f = new FakeFetch((_url, init) =>
      init?.method === 'POST' ? json(200, { entry }) : json(200, { entries: [entry], more: false }),
    );
    const { c, exporter, lines, telemetry } = client(f);
    expect(await c.blackboardRead(2, signal)).toEqual({ ok: true, value: { entries: [entry], more: false } });
    expect(await c.blackboardRead(undefined, signal)).toEqual({ ok: true, value: { entries: [entry], more: false } });
    expect(await c.blackboardPost('hi', signal)).toEqual({ ok: true, value: entry });
    expect(f.requests.map((r) => [r.url, r.init?.method])).toEqual([
      [`${BOARD}?since=2`, undefined],
      [BOARD, undefined],
      [BOARD, 'POST'],
    ]);
    // Exactly these headers: the token, and no traceparent.
    expect(f.requests.map((r) => r.init?.headers)).toStrictEqual([
      { authorization: 'Bearer tok' },
      { authorization: 'Bearer tok' },
      POSTED,
    ]);
    expect(f.bodies()).toEqual([undefined, undefined, { text: 'hi' }]);
    await telemetry.flush();
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(lines).toEqual([]);
    // The process-wide hooks this telemetry installed are put back, and shown to be: a later diag message or export
    // error no longer reaches its lines.
    restoreOtelGlobals();
    diag.error('after the test');
    globalErrorHandler(new Error('after the test'));
    expect(lines).toEqual([]);
  });

  it.each(['blackboardRead', 'blackboardPost'] as const)(
    "bounds %s by the caller's signal as well as its request timeout: the caller's abort ends the request at once, with the caller's reason",
    async (method) => {
      // The request timeout's own signal never aborts here, so only the caller's signal can end the request.
      const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
      onTestFinished(() => {
        timeouts.mockRestore();
      });
      const f = new FakeFetch((_url, init) => hangUntilAborted(init));
      const { c, lines } = client(f);
      const caller = new AbortController();
      const reason = new DOMException('the tool call reached its bound', 'AbortError');

      let outcome: unknown;
      const request =
        method === 'blackboardRead' ? c.blackboardRead(undefined, caller.signal) : c.blackboardPost('x', caller.signal);
      void request.then(
        (answer) => (outcome = { answer }),
        (error: unknown) => (outcome = { error }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      const sent = present(present(f.requests[0], 'the request').init?.signal, 'its signal');
      expect([outcome, sent.aborted]).toEqual([undefined, false]);

      caller.abort(reason);
      await new Promise((resolve) => setImmediate(resolve));

      expect(outcome).toEqual({ error: reason });
      expect((outcome as { error: unknown }).error).toBe(reason);
      expect([sent.aborted, sent.reason]).toEqual([true, reason]);
      expect(timeouts.mock.calls).toStrictEqual([[1_000]]);
      expect(f.requests).toHaveLength(1);
      expect(lines).toEqual([]);
    },
  );

  it.each([
    [413, 'entry_too_large'],
    [409, 'blackboard_full'],
    [400, 'invalid_arguments'],
  ] as const)('turns exactly the refusal %d %s into data (R10)', async (status, reason) => {
    const f = new FakeFetch(() => json(status, { error: reason }));
    const { c, lines } = client(f);
    expect(await c.blackboardPost('x', signal)).toEqual({ ok: false, reason });
    expect(f.requests.map((r) => [r.url, r.init?.method, r.init?.headers])).toStrictEqual([[BOARD, 'POST', POSTED]]);
    expect(f.bodies()).toEqual([{ text: 'x' }]);
    expect(lines).toEqual([]);
  });

  it.each([
    [500, { error: 'internal error; see the daemon log' }],
    [400, { error: 'entry_too_large' }],
    [401, { error: 'missing or unknown agent token' }],
  ])('throws HarnessRequestError on %d %j', async (status, body) => {
    const f = new FakeFetch(() => json(status, body));
    const { c, lines } = client(f);
    const error = await c.blackboardPost('x', signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessRequestError);
    // The route, the status and the answer's own text, as the harness sent it.
    const sent = JSON.stringify(body);
    expect((error as HarnessRequestError).message).toBe(
      `harness rejected /agent/v1/blackboard: HTTP ${String(status)}: ${sent}`,
    );
    expect((error as HarnessRequestError).route).toBe('/agent/v1/blackboard');
    expect((error as HarnessRequestError).status).toBe(status);
    expect((error as HarnessRequestError).body).toBe(sent);
    expect((error as HarnessRequestError).cause).toBeUndefined();
    expect(f.requests.map((r) => [r.url, r.init?.method, r.init?.headers])).toStrictEqual([[BOARD, 'POST', POSTED]]);
    expect(f.bodies()).toEqual([{ text: 'x' }]);
    expect(lines).toEqual([]);
  });
});

describe('look_at (docs/plans/archive/nonneural-3d-modeler.md R10; A10)', () => {
  it('records the paths and returns {attached: n}, a result under 200 bytes that spends the budget only its own JSON', async () => {
    const { log, tools } = await lookTools();
    const budget = new TurnBudget();
    const content = await tools.run(
      { id: 'x', name: 'look_at', arguments: { paths: ['/channel/preview-1.png', '/channel/preview-2.png'] } },
      budget,
    );
    expect(content).toBe('{"attached":2}');
    expect(budget.images).toEqual(['/channel/preview-1.png', '/channel/preview-2.png']);
    expect(budget.used).toBe(14);
    expect(log.entries).toEqual([called('look_at', 14, SHA.attached2)]);
  });

  it('the next model call of the turn carries them as images, the accumulated set, each path once', async () => {
    const { log, tools } = await lookTools();
    const lookA = calls(['look_at', { paths: ['/channel/a.png'] }]);
    const lookB = calls(['look_at', { paths: ['/channel/b.png'] }]);
    const model = scripted(lookA, lookB, reply('done'));
    const final = await decideWith(model, tools);
    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'done' } }]);
    const [first, second, third] = turnRequests(baseRequest(tools), [
      round(lookA, '{"attached":1}'),
      round(lookB, '{"attached":1}'),
    ]);
    // The first request carries no images; each later one the paths attached so far.
    expect(model.requests).toStrictEqual([
      first,
      { ...second, images: ['/channel/a.png'] },
      { ...third, images: ['/channel/a.png', '/channel/b.png'] },
    ]);
    expect(log.entries).toEqual([called('look_at', 14, SHA.attached1), called('look_at', 14, SHA.attached1)]);
  });

  const twelve = Array.from({ length: 12 }, (_v, i) => `/channel/p${String(i)}.png`);

  it('a look_at past 12 images in the turn is invalid_arguments; so is a path outside /channel or climbing out', async () => {
    const { log, tools } = await lookTools();
    const budget = new TurnBudget();
    const first = await tools.run({ id: '1', name: 'look_at', arguments: { paths: twelve } }, budget);
    expect(first).toBe('{"attached":12}');
    const past = await tools.run({ id: '2', name: 'look_at', arguments: { paths: ['/channel/one-more.png'] } }, budget);
    expect(past).toBe('{"error":"invalid_arguments"}');
    expect(budget.images).toEqual(twelve);
    expect(budget.used).toBe(15);
    const outside = new TurnBudget();
    const climb = await tools.run(
      { id: '3', name: 'look_at', arguments: { paths: ['/channel/../etc/passwd'] } },
      outside,
    );
    expect(climb).toBe('{"error":"invalid_arguments"}');
    const workspace = await tools.run({ id: '4', name: 'look_at', arguments: { paths: ['/workspace/x'] } }, outside);
    expect(workspace).toBe('{"error":"invalid_arguments"}');
    expect(outside.images).toEqual([]);
    expect(outside.used).toBe(0);
    expect(log.entries).toEqual([
      called('look_at', 15, SHA.attached12),
      toolFailed('look_at', 'invalid_arguments'),
      toolFailed('look_at', 'invalid_arguments'),
      toolFailed('look_at', 'invalid_arguments'),
    ]);
  });

  it.each([
    ['no paths', {}],
    ['paths that is not a list', { paths: '/channel/a.png' }],
    ['an empty list', { paths: [] }],
    ['an item that is not a string', { paths: [7] }],
    ['the /channel root without its slash', { paths: ['/channel'] }],
    ['the bare /channel/ root', { paths: ['/channel/'] }],
    ['a path with an empty segment', { paths: ['/channel/a//b.png'] }],
    ['a valid path beside one outside /channel', { paths: ['/channel/a.png', '/workspace/b.png'] }],
    ['13 paths in one call', { paths: [...twelve, '/channel/p12.png'] }],
    ['the root named by a dot', { paths: ['/channel/.'] }],
    ['the root named by a dot and a slash', { paths: ['/channel/./'] }],
    ['a path holding a NUL', { paths: ['/channel/a\0.png'] }],
  ])('answers look_at with %s invalid_arguments, attaching nothing and spending nothing', async (_, args) => {
    const { log, tools } = await lookTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: 'x', name: 'look_at', arguments: args }, budget)).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(budget.images).toEqual([]);
    expect(budget.used).toBe(0);
    expect(log.entries).toEqual([toolFailed('look_at', 'invalid_arguments')]);
  });

  it('answers look_at by the turn budget: its {attached: n} fits at exactly 16 KiB, and one byte past it is turn_budget_exceeded, spending nothing', async () => {
    const { log, tools } = await lookTools();
    const fits = new TurnBudget();
    fits.used = 16_384 - 14;
    expect(await tools.run({ id: 'x', name: 'look_at', arguments: { paths: ['/channel/a.png'] } }, fits)).toBe(
      '{"attached":1}',
    );
    expect(fits.used).toBe(16_384);
    expect(fits.images).toEqual(['/channel/a.png']);

    const over = new TurnBudget();
    over.used = 16_384 - 13;
    expect(await tools.run({ id: 'y', name: 'look_at', arguments: { paths: ['/channel/b.png'] } }, over)).toBe(
      '{"error":"turn_budget_exceeded"}',
    );
    expect(over.used).toBe(16_384 - 13);
    // A refused look_at attaches nothing: the model is told the call failed, so no image of it rides the next call.
    expect(over.images).toEqual([]);
    expect(log.entries).toEqual([called('look_at', 14, SHA.attached1), toolFailed('look_at', 'turn_budget_exceeded')]);
  });

  it('attaches each path once in a turn: a path named twice in one call, or again in a later call, is not added again', async () => {
    const { log, tools } = await lookTools();
    const budget = new TurnBudget();
    expect(
      await tools.run({ id: '1', name: 'look_at', arguments: { paths: ['/channel/a.png', '/channel/a.png'] } }, budget),
    ).toBe('{"attached":1}');
    expect(budget.images).toEqual(['/channel/a.png']);
    expect(
      await tools.run({ id: '2', name: 'look_at', arguments: { paths: ['/channel/a.png', '/channel/b.png'] } }, budget),
    ).toBe('{"attached":2}');
    expect(budget.images).toEqual(['/channel/a.png', '/channel/b.png']);
    expect(budget.used).toBe(28);
    expect(log.entries).toEqual([called('look_at', 14, SHA.attached1), called('look_at', 14, SHA.attached2)]);
  });

  it('a path already attached does not count again toward the 12: the twelve looked at again fit, a thirteenth new one does not', async () => {
    const { log, tools } = await lookTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: '1', name: 'look_at', arguments: { paths: twelve } }, budget)).toBe('{"attached":12}');
    expect(await tools.run({ id: '2', name: 'look_at', arguments: { paths: twelve } }, budget)).toBe('{"attached":12}');
    expect(
      await tools.run(
        { id: '3', name: 'look_at', arguments: { paths: ['/channel/p0.png', '/channel/p12.png'] } },
        budget,
      ),
    ).toBe('{"error":"invalid_arguments"}');
    expect(budget.images).toEqual(twelve);
    expect(budget.used).toBe(30);
    expect(log.entries).toEqual([
      called('look_at', 15, SHA.attached12),
      called('look_at', 15, SHA.attached12),
      toolFailed('look_at', 'invalid_arguments'),
    ]);
  });

  it.each([
    ['a path that holds no file', ['/channel/asha.film-bible/1'], 'not_found'],
    ['a path under a missing folder', ['/channel/gone/a.png'], 'not_found'],
    ['a file beside one that is missing', ['/channel/a.png', '/channel/missing.png'], 'not_found'],
    ['a folder', ['/channel/sub'], 'not_a_file'],
    ['a link', ['/channel/link.png'], 'path_outside_workspace'],
    ['a path through a file', ['/channel/a.png/b.png'], 'not_found'],
  ])(
    'answers look_at of %s with its reason as data, attaching nothing and spending nothing, for the model to correct (agent-tools R4; film-crew decision 92)',
    async (_, paths, reason) => {
      const { channel, log, tools } = await lookTools();
      await mkdir(join(channel, 'sub'));
      await symlink(join(channel, 'a.png'), join(channel, 'link.png'));
      const budget = new TurnBudget();
      expect(await tools.run({ id: 'x', name: 'look_at', arguments: { paths } }, budget)).toBe(
        JSON.stringify({ error: reason }),
      );
      expect(budget.images).toEqual([]);
      expect(budget.used).toBe(0);
      expect(log.entries).toEqual([toolFailed('look_at', reason)]);
    },
  );

  it('answers look_at no_channel_space when no channel space is mounted', async () => {
    const { log, tools } = await commonTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: 'x', name: 'look_at', arguments: { paths: ['/channel/a.png'] } }, budget)).toBe(
      '{"error":"no_channel_space"}',
    );
    expect(budget.images).toEqual([]);
    expect(budget.used).toBe(0);
    expect(log.entries).toEqual([toolFailed('look_at', 'no_channel_space')]);
  });

  it('a look_at of a missing file goes back to the model, which answers in the same turn; no image rides the next call (film-script-review at 7c98e278)', async () => {
    const { log, tools } = await lookTools();
    const look = calls(['look_at', { paths: ['/channel/asha.film-bible/1'] }]);
    const model = scripted(look, reply('ACCEPT'));
    expect(await decideWith(model, tools)).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'ACCEPT' } }]);
    const [first, second] = turnRequests(baseRequest(tools), [round(look, '{"error":"not_found"}')]);
    expect(model.requests).toStrictEqual([first, second]);
    expect(log.entries).toEqual([toolFailed('look_at', 'not_found')]);
  });

  /** look_at alone, its file check `check`. */
  const lookWith = (check: (path: string) => Promise<ToolFailureReason | undefined>, log: RecordingAgentLog) =>
    new AgentTools({ selected: ['look_at'], available: new Map(), log, channelFileProblem: check });

  it('checks each new path in order, stopping at the first problem, and never a path already attached', async () => {
    const asked: string[] = [];
    const log = new RecordingAgentLog();
    const tools = lookWith((path) => {
      asked.push(path);
      return Promise.resolve(path === '/channel/b.png' ? 'not_found' : undefined);
    }, log);
    const budget = new TurnBudget();
    expect(await tools.run({ id: '1', name: 'look_at', arguments: { paths: ['/channel/a.png'] } }, budget)).toBe(
      '{"attached":1}',
    );
    expect(
      await tools.run(
        { id: '2', name: 'look_at', arguments: { paths: ['/channel/a.png', '/channel/b.png', '/channel/c.png'] } },
        budget,
      ),
    ).toBe('{"error":"not_found"}');
    expect(asked).toEqual(['/channel/a.png', '/channel/b.png']);
    expect(budget.images).toEqual(['/channel/a.png']);
    expect(log.entries).toEqual([called('look_at', 14, SHA.attached1), toolFailed('look_at', 'not_found')]);
  });

  it('a file check that throws fails the turn as the tool’s crash, logged, attaching nothing', async () => {
    const boom = new Error('the mount went away');
    const log = new RecordingAgentLog();
    const budget = new TurnBudget();
    const asked: string[] = [];
    const error = await lookWith((path) => {
      asked.push(path);
      return Promise.reject(boom);
    }, log)
      .run({ id: 'x', name: 'look_at', arguments: { paths: ['/channel/a.png', '/channel/b.png'] } }, budget)
      .catch((e: unknown) => e);
    // The first path's check threw: the second is never asked.
    expect(asked).toEqual(['/channel/a.png']);
    expect(error).toBeInstanceOf(ToolCrashed);
    expect((error as ToolCrashed).message).toBe('tool look_at crashed: the mount went away');
    expect((error as ToolCrashed).cause).toBe(boom);
    expect(budget.images).toEqual([]);
    expect(budget.used).toBe(0);
    expect(log.entries).toEqual([{ level: 'error', event: 'tool.crashed', fields: { tool: 'look_at', error: boom } }]);
  });

  it('a file check past its 10,000 ms bound is timeout, attaching nothing; its later throw is still logged', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const pending: { reject?: (e: Error) => void } = {};
    const log = new RecordingAgentLog();
    const budget = new TurnBudget();
    const asked: string[] = [];
    const tools = lookWith(
      (path) =>
        new Promise((_resolve, reject) => {
          asked.push(path);
          pending.reject = reject;
        }),
      log,
    );
    let result: string | undefined;
    void tools
      .run({ id: 'x', name: 'look_at', arguments: { paths: ['/channel/a.png'] } }, budget)
      .then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe('{"error":"timeout"}');
    // One check in flight, of the one path, and none after the bound.
    expect(asked).toEqual(['/channel/a.png']);
    expect(budget.images).toEqual([]);
    const late = new Error('too late');
    present(pending.reject, 'the check in flight')(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.entries).toEqual([
      toolFailed('look_at', 'timeout'),
      { level: 'error', event: 'tool.crashed', fields: { tool: 'look_at', afterTimeout: true, error: late } },
    ]);
  });
});

describe('listen_to (docs/plans/archive/film-crew.md R35; A8)', () => {
  it('records the paths and returns {attached: n}, a result under 200 bytes that spends the budget only its own JSON', async () => {
    const { log, tools } = await listenTools();
    const budget = new TurnBudget();
    const content = await tools.run(
      { id: 'x', name: 'listen_to', arguments: { paths: ['/channel/w1v1l1.wav', '/channel/w1v1l2.wav'] } },
      budget,
    );
    expect(content).toBe('{"attached":2}');
    expect(budget.audio).toEqual(['/channel/w1v1l1.wav', '/channel/w1v1l2.wav']);
    // A sound is never an image: look_at's list is untouched.
    expect(budget.images).toEqual([]);
    expect(budget.used).toBe(14);
    expect(log.entries).toEqual([called('listen_to', 14, SHA.attached2)]);
  });

  it('the next model call of the turn carries them as audio, beside the images look_at attached, each path once', async () => {
    const { log, tools } = await listenTools();
    const listenA = calls(['listen_to', { paths: ['/channel/a.wav'] }]);
    const look = calls(['look_at', { paths: ['/channel/p.png'] }]);
    const listenB = calls(['listen_to', { paths: ['/channel/a.wav', '/channel/b.wav'] }]);
    const model = scripted(listenA, look, listenB, reply('done'));
    const final = await decideWith(model, tools);
    expect(final).toEqual([{ id: 'c0', name: 'reply', arguments: { text: 'done' } }]);
    const [first, second, third, fourth] = turnRequests(baseRequest(tools), [
      round(listenA, '{"attached":1}'),
      round(look, '{"attached":1}'),
      round(listenB, '{"attached":2}'),
    ]);
    // The first request carries no sound; each later one the paths attached so far, the images apart.
    expect(model.requests).toStrictEqual([
      first,
      { ...second, audio: ['/channel/a.wav'] },
      { ...third, images: ['/channel/p.png'], audio: ['/channel/a.wav'] },
      { ...fourth, images: ['/channel/p.png'], audio: ['/channel/a.wav', '/channel/b.wav'] },
    ]);
    expect(log.entries).toEqual([
      called('listen_to', 14, SHA.attached1),
      called('look_at', 14, SHA.attached1),
      called('listen_to', 14, SHA.attached2),
    ]);
  });

  const four = ['/channel/a.wav', '/channel/b.wav', '/channel/c.wav', '/channel/d.wav'];

  it('four pieces fit a turn; a fifth is invalid_arguments, attaching nothing; so is a path outside /channel or climbing out', async () => {
    const { log, tools } = await listenTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: '1', name: 'listen_to', arguments: { paths: four } }, budget)).toBe('{"attached":4}');
    expect(await tools.run({ id: '2', name: 'listen_to', arguments: { paths: ['/channel/e.wav'] } }, budget)).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(budget.audio).toEqual(four);
    expect(budget.used).toBe(14);
    const outside = new TurnBudget();
    expect(
      await tools.run({ id: '3', name: 'listen_to', arguments: { paths: ['/channel/../etc/passwd'] } }, outside),
    ).toBe('{"error":"invalid_arguments"}');
    expect(await tools.run({ id: '4', name: 'listen_to', arguments: { paths: ['/workspace/a.wav'] } }, outside)).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(outside.audio).toEqual([]);
    expect(outside.used).toBe(0);
    expect(log.entries).toEqual([
      called('listen_to', 14, SHA.attached4),
      toolFailed('listen_to', 'invalid_arguments'),
      toolFailed('listen_to', 'invalid_arguments'),
      toolFailed('listen_to', 'invalid_arguments'),
    ]);
  });

  it('the four heard again fit, a fifth new one does not: a path already attached does not count again', async () => {
    const { log, tools } = await listenTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: '1', name: 'listen_to', arguments: { paths: four } }, budget)).toBe('{"attached":4}');
    expect(await tools.run({ id: '2', name: 'listen_to', arguments: { paths: four } }, budget)).toBe('{"attached":4}');
    expect(
      await tools.run(
        { id: '3', name: 'listen_to', arguments: { paths: ['/channel/a.wav', '/channel/e.wav'] } },
        budget,
      ),
    ).toBe('{"error":"invalid_arguments"}');
    expect(budget.audio).toEqual(four);
    expect(budget.used).toBe(28);
    expect(log.entries).toEqual([
      called('listen_to', 14, SHA.attached4),
      called('listen_to', 14, SHA.attached4),
      toolFailed('listen_to', 'invalid_arguments'),
    ]);
  });

  it('twelve images and four sounds fit one turn: the two bounds are counted apart', async () => {
    const { log, tools } = await listenTools();
    const budget = new TurnBudget();
    const twelve = Array.from({ length: 12 }, (_v, i) => `/channel/p${String(i)}.png`);
    expect(await tools.run({ id: '1', name: 'look_at', arguments: { paths: twelve } }, budget)).toBe('{"attached":12}');
    expect(await tools.run({ id: '2', name: 'listen_to', arguments: { paths: four } }, budget)).toBe('{"attached":4}');
    expect([budget.images, budget.audio]).toEqual([twelve, four]);
    expect(log.entries).toEqual([called('look_at', 15, SHA.attached12), called('listen_to', 14, SHA.attached4)]);
  });

  it.each([
    ['no paths', {}],
    ['paths that is not a list', { paths: '/channel/a.wav' }],
    ['an empty list', { paths: [] }],
    ['an item that is not a string', { paths: [7] }],
    ['the /channel root without its slash', { paths: ['/channel'] }],
    ['the bare /channel/ root', { paths: ['/channel/'] }],
    ['a path with an empty segment', { paths: ['/channel/a//b.wav'] }],
    ['a valid path beside one outside /channel', { paths: ['/channel/a.wav', '/workspace/b.wav'] }],
    ['5 paths in one call', { paths: [...four, '/channel/e.wav'] }],
    ['the root named by a dot', { paths: ['/channel/.'] }],
    ['a path holding a NUL', { paths: ['/channel/a\0.wav'] }],
  ])('answers listen_to with %s invalid_arguments, attaching nothing and spending nothing', async (_, args) => {
    const { log, tools } = await listenTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: 'x', name: 'listen_to', arguments: args }, budget)).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(budget.audio).toEqual([]);
    expect(budget.used).toBe(0);
    expect(log.entries).toEqual([toolFailed('listen_to', 'invalid_arguments')]);
  });

  it('answers listen_to by the turn budget: its {attached: n} fits at exactly 16 KiB, one byte past it is turn_budget_exceeded, attaching nothing', async () => {
    const { log, tools } = await listenTools();
    const fits = new TurnBudget();
    fits.used = 16_384 - 14;
    expect(await tools.run({ id: 'x', name: 'listen_to', arguments: { paths: ['/channel/a.wav'] } }, fits)).toBe(
      '{"attached":1}',
    );
    expect([fits.used, fits.audio]).toEqual([16_384, ['/channel/a.wav']]);
    const over = new TurnBudget();
    over.used = 16_384 - 13;
    expect(await tools.run({ id: 'y', name: 'listen_to', arguments: { paths: ['/channel/b.wav'] } }, over)).toBe(
      '{"error":"turn_budget_exceeded"}',
    );
    expect([over.used, over.audio]).toEqual([16_384 - 13, []]);
    expect(log.entries).toEqual([
      called('listen_to', 14, SHA.attached1),
      toolFailed('listen_to', 'turn_budget_exceeded'),
    ]);
  });

  it.each([
    ['a path that holds no file', ['/channel/w9v1l1.wav'], 'not_found'],
    ['a file beside one that is missing', ['/channel/a.wav', '/channel/missing.wav'], 'not_found'],
    ['a folder', ['/channel/sub'], 'not_a_file'],
    ['a link', ['/channel/link.wav'], 'path_outside_workspace'],
  ])(
    'answers listen_to of %s with its reason as data, attaching nothing, for the model to correct (film-crew decision 92)',
    async (_, paths, reason) => {
      const { channel, log, tools } = await listenTools();
      await mkdir(join(channel, 'sub'));
      await symlink(join(channel, 'a.wav'), join(channel, 'link.wav'));
      const budget = new TurnBudget();
      expect(await tools.run({ id: 'x', name: 'listen_to', arguments: { paths } }, budget)).toBe(
        JSON.stringify({ error: reason }),
      );
      expect([budget.audio, budget.used]).toEqual([[], 0]);
      expect(log.entries).toEqual([toolFailed('listen_to', reason)]);
    },
  );

  it('answers listen_to no_channel_space when no channel space is mounted', async () => {
    const { log, tools } = await commonTools();
    const budget = new TurnBudget();
    expect(await tools.run({ id: 'x', name: 'listen_to', arguments: { paths: ['/channel/a.wav'] } }, budget)).toBe(
      '{"error":"no_channel_space"}',
    );
    expect([budget.audio, budget.used]).toEqual([[], 0]);
    expect(log.entries).toEqual([toolFailed('listen_to', 'no_channel_space')]);
  });

  it('a file check that throws fails the turn as listen_to’s crash, logged, attaching nothing', async () => {
    const boom = new Error('the mount went away');
    const log = new RecordingAgentLog();
    const budget = new TurnBudget();
    const error = await new AgentTools({
      selected: ['listen_to'],
      available: new Map(),
      log,
      channelFileProblem: () => Promise.reject(boom),
    })
      .run({ id: 'x', name: 'listen_to', arguments: { paths: ['/channel/a.wav'] } }, budget)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolCrashed);
    expect((error as ToolCrashed).message).toBe('tool listen_to crashed: the mount went away');
    expect((error as ToolCrashed).cause).toBe(boom);
    expect([budget.audio, budget.used]).toEqual([[], 0]);
    expect(log.entries).toEqual([
      { level: 'error', event: 'tool.crashed', fields: { tool: 'listen_to', error: boom } },
    ]);
  });
});

describe('channelFileProblem: look_at’s file check (docs/plans/archive/nonneural-3d-modeler.md R10; film-crew decision 92)', () => {
  it('is undefined for a regular file, at the root and in a folder', async () => {
    const channel = await mkdtemp(join(tmpdir(), 'asha-tools-ch-'));
    await mkdir(join(channel, 'sub'));
    await writeFile(join(channel, 'a.png'), 'x');
    await writeFile(join(channel, 'sub', 'b.jpg'), 'x');
    expect([
      await channelFileProblem(channel, '/channel/a.png'),
      await channelFileProblem(channel, '/channel/sub/b.jpg'),
      await channelFileProblem(channel, '/channel/./sub/b.jpg'),
    ]).toEqual([undefined, undefined, undefined]);
  });

  it('is not_permitted for a file in a folder the agent may not open (an expected errno)', async () => {
    const channel = await mkdtemp(join(tmpdir(), 'asha-tools-ch-'));
    await mkdir(join(channel, 'shut'));
    await writeFile(join(channel, 'shut', 'a.png'), 'x');
    await chmod(join(channel, 'shut'), 0o000);
    onTestFinished(() => chmod(join(channel, 'shut'), 0o700));
    expect(await channelFileProblem(channel, '/channel/shut/a.png')).toBe('not_permitted');
  });

  it.each([['/workspace/a.png'], ['/channel/'], ['/channel/..'], ['a.png']])(
    'throws for %s, a path look_at refuses before it asks',
    async (path) => {
      await expect(channelFileProblem('/nowhere', path)).rejects.toThrow(
        `channelFileProblem: ${path} is no /channel/ path below the root (its caller checks that)`,
      );
    },
  );
});

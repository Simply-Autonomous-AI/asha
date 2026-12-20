// The channels' transcripts (docs/plans/archive/inspectable-logs.md): each line type exactly (R1–R3), the field cut and the
// binary hash (R3a), no secret in any file (R4; A4), modes, rotation, retention and the caps on an injected clock
// (R5; A5), saved state's list, reset and per-user erase over them (R6; A6), and every failure through the facade
// (R8; A8).

import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SecretValuesNow } from '../../src/daemon/secrets/index.js';
import { StateStore, nodeStateFs } from '../../src/daemon/state/index.js';
import {
  TranscriptFolder,
  TranscriptWriter,
  cutString,
  nodeTranscriptFiles,
  thinkingOf,
  type ModelExchange,
  type ModuleCallRecord,
  type TranscriptFiles,
} from '../../src/daemon/transcripts/index.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { ChatRequest, ConversationMessage, WatchEvent } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';

const RUN = 'a1b2c3d4';
const DAY = '2026-11-05';
const AT = `${DAY}T10:00:00.000Z`;

/** A clock the test moves: every reading is the time it is set to. */
function clockAt(iso: string): { now: Date; read: () => Date } {
  const clock = { now: new Date(iso), read: () => clock.now };
  return clock;
}

interface Built {
  readonly dir: string;
  readonly writer: TranscriptWriter;
  readonly logger: RecordingLogger;
  readonly clock: { now: Date; read: () => Date };
  readonly secrets: string[];
}

async function built(
  options: {
    readonly files?: TranscriptFiles;
    readonly fieldCapBytes?: number;
    readonly fileCapBytes?: number;
    readonly totalCapBytes?: number;
    readonly dir?: string;
    readonly secrets?: () => readonly string[];
    readonly run?: string;
    readonly at?: string;
  } = {},
): Promise<Built> {
  const dir = options.dir ?? join(await mkdtemp(join(tmpdir(), 'asha-transcripts-')), 'transcripts');
  const logger = new RecordingLogger();
  const clock = clockAt(options.at ?? AT);
  const secrets: string[] = [];
  const writer = new TranscriptWriter({
    dir,
    files: options.files ?? nodeTranscriptFiles,
    clock: clock.read,
    logger,
    run: options.run ?? RUN,
    secrets: options.secrets ?? (() => secrets),
    fieldCapBytes: options.fieldCapBytes ?? 262_144,
    fileCapBytes: options.fileCapBytes ?? 128 * 1024 * 1024,
    totalCapBytes: options.totalCapBytes ?? 1024 * 1024 * 1024,
  });
  writer.start();
  return { dir, writer, logger, clock, secrets };
}

/** Every line of a file, parsed. */
async function lines(file: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** A conversation message as the channel makes it: `id` first, as every key in the channel's own order. */
const message = ({
  id,
  ...fields
}: Partial<ConversationMessage> & Pick<ConversationMessage, 'id' | 'kind' | 'text'>): ConversationMessage => ({
  id,
  channel: 'c',
  user: 'user-1',
  at: AT,
  conversation: 'conv1',
  from: 'hewo-1',
  to: 'user-1',
  ...fields,
});

const REQUEST: ChatRequest = {
  messages: [
    { role: 'system', content: 'You are hewo.' },
    { role: 'user', content: 'say hello' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 't1', name: 'list_agents', arguments: {} }],
    },
    { role: 'tool', toolCallId: 't1', content: '[]' },
  ],
  maxTokens: 4096,
  tools: [
    { type: 'function', function: { name: 'reply', description: 'r', parameters: {} } },
    { type: 'function', function: { name: 'pass', description: 'p', parameters: {} } },
  ],
};
const PROMPT_SHA = '6aa1f260ca60eac15b8be135a5aa7f83a87195bace1b46b018cd892f1ae03029';

function exchange(overrides: Partial<ModelExchange> = {}): ModelExchange {
  return {
    channel: 'c',
    conversation: 'conv1',
    user: 'user-1',
    handle: 'hewo-1',
    recipe: 'hello-world',
    model: 'qwen3-8b-q4_k_m',
    call: '00000000000000aa',
    request: REQUEST,
    response: {
      ok: true,
      text: 'Hello World!',
      thinking: 'the user wants a greeting',
      toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'Hello World!' } }],
      finishReason: 'tool_calls',
    },
    tokens: { prompt: 20, completion: 5, cached: 0 },
    ms: 120,
    ...overrides,
  };
}

function moduleCall(overrides: Partial<ModuleCallRecord> = {}): ModuleCallRecord {
  return {
    channel: 'c',
    conversation: 'conv1',
    user: 'user-1',
    handle: 'hewo-1',
    call: '0123456789abcdef',
    module: 'tavily',
    tool: 'search',
    kind: 'tool',
    consequential: false,
    arguments: { query: 'weather' },
    outcome: 'ok',
    result: { results: ['sunny'] },
    durationMs: 42,
    ...overrides,
  };
}

describe('the transcript lines (R1–R3)', () => {
  it("writes a gather's call whole: its context, requests, answers of every outcome and earlier calls (R1 (a); the completion review's F5)", async () => {
    const { dir, writer } = await built();
    const call = {
      id: 'k2',
      role: 'gather' as const,
      context: { from: 'user-1', text: 'draw a cat' },
      requests: [
        { to: 'writer-1', text: 'A caption?' },
        { to: 'critic-1', text: 'Too plain?' },
        { to: 'gone-1', text: 'Colours?' },
      ],
      answers: [
        { from: 'writer-1', outcome: 'answered' as const, text: 'Meow.' },
        { from: 'critic-1', outcome: 'passed' as const, reason: 'not my area' },
        { from: 'gone-1', outcome: 'left' as const, detail: 'its container exited' },
      ],
      earlier: [
        {
          requests: [{ to: 'writer-1', text: 'A title?' }],
          answers: [{ from: 'writer-1', outcome: 'answered' as const, text: 'Cat on a mat.' }],
        },
      ],
    };
    writer.channelEvent('c', {
      type: 'message',
      message: message({ id: 'm9', from: 'writer-1', to: 'hewo-1', kind: 'internal', text: 'gathered', call }),
    });
    expect(await lines(join(dir, 'c', `${DAY}.jsonl`))).toEqual([
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'm9',
        channel: 'c',
        user: 'user-1',
        at: AT,
        conversation: 'conv1',
        from: 'writer-1',
        to: 'hewo-1',
        kind: 'internal',
        text: 'gathered',
        call,
      },
    ]);
  });

  it('writes each channel event exactly, the message flattened in its own order, an attachment named; no delta or tool event', async () => {
    const { dir, writer } = await built();
    const events: WatchEvent[] = [
      {
        type: 'message',
        message: message({
          id: 'conv1',
          from: 'user-1',
          to: null,
          kind: 'input',
          text: 'draw a cat\non a mat',
          attachments: [{ path: '/channel/upload-0123456789abcdef/cat.png', size: 10, sha256: 'ab'.repeat(32) }],
        }),
      },
      {
        type: 'message',
        message: message({
          id: 'm2',
          to: 'writer-1',
          kind: 'internal',
          text: 'What should it say?',
          call: { id: 'k1', role: 'question' },
        }),
      },
      {
        type: 'message',
        message: message({
          id: 'm3',
          from: 'writer-1',
          to: 'hewo-1',
          kind: 'internal',
          text: 'Meow.',
          call: { id: 'k1', role: 'answer', outcome: 'answered' },
        }),
      },
      {
        type: 'message',
        message: message({
          id: 'm4',
          from: 'writer-1',
          to: null,
          kind: 'status',
          text: 'pass: The request is unclear',
        }),
      },
      {
        type: 'message',
        message: message({
          id: 'm5',
          kind: 'output',
          text: 'Here it is.',
          files: [{ id: 'f1', name: 'cat.png', size: 99, sha256: 'cd'.repeat(32) }],
        }),
      },
      {
        type: 'message',
        message: {
          id: 'p1',
          channel: 'c',
          from: 'hewo-1',
          to: null,
          kind: 'status',
          text: 'online',
          at: AT,
          conversation: null,
        },
      },
      { type: 'agent_joined', agent: 'hewo-1' },
      { type: 'agent_left', agent: 'hewo-1', detail: 'stopped' },
      {
        type: 'model_delta',
        handle: 'hewo-1',
        conversation: 'conv1',
        call: 'x',
        seq: 0,
        text: 'hi',
        part: 'text',
      },
      {
        type: 'tool_start',
        handle: 'hewo-1',
        conversation: 'conv1',
        call: '0123456789abcdef',
        module: 'tavily',
        tool: 'search',
        summary: '',
        at: AT,
      },
    ];
    for (const event of events) writer.channelEvent('c', event);
    writer.conversationEnded({
      channel: 'c',
      conversation: 'conv1',
      user: 'user-1',
      reason: 'budget_exceeded',
      detail: 'posts 33 of 32',
    });
    const raw = (await readFile(join(dir, 'c', `${DAY}.jsonl`), 'utf8')).split('\n');
    expect(raw.at(-1)).toBe('');
    // The first line exactly as written, its keys in order.
    expect(raw[0]).toBe(
      `{"ts":"${AT}","run":"${RUN}","type":"message","id":"conv1","channel":"c","user":"user-1","at":"${AT}","conversation":"conv1","from":"user-1","to":null,"kind":"input","text":"draw a cat\\non a mat","attachments":[{"name":"cat.png","path":"/channel/upload-0123456789abcdef/cat.png","size":10,"sha256":"${'ab'.repeat(32)}"}]}`,
    );
    expect(await lines(join(dir, 'c', `${DAY}.jsonl`))).toEqual([
      expect.objectContaining({ type: 'message', id: 'conv1' }),
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'm2',
        channel: 'c',
        user: 'user-1',
        at: AT,
        conversation: 'conv1',
        from: 'hewo-1',
        to: 'writer-1',
        kind: 'internal',
        text: 'What should it say?',
        call: { id: 'k1', role: 'question' },
      },
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'm3',
        channel: 'c',
        user: 'user-1',
        at: AT,
        conversation: 'conv1',
        from: 'writer-1',
        to: 'hewo-1',
        kind: 'internal',
        text: 'Meow.',
        call: { id: 'k1', role: 'answer', outcome: 'answered' },
      },
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'm4',
        channel: 'c',
        user: 'user-1',
        at: AT,
        conversation: 'conv1',
        from: 'writer-1',
        to: null,
        kind: 'status',
        text: 'pass: The request is unclear',
      },
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'm5',
        channel: 'c',
        user: 'user-1',
        at: AT,
        conversation: 'conv1',
        from: 'hewo-1',
        to: 'user-1',
        kind: 'output',
        text: 'Here it is.',
        files: [{ id: 'f1', name: 'cat.png', size: 99, sha256: 'cd'.repeat(32) }],
      },
      {
        ts: AT,
        run: RUN,
        type: 'message',
        id: 'p1',
        channel: 'c',
        from: 'hewo-1',
        to: null,
        kind: 'status',
        text: 'online',
        at: AT,
        conversation: null,
      },
      { ts: AT, run: RUN, type: 'agent_joined', channel: 'c', agent: 'hewo-1' },
      { ts: AT, run: RUN, type: 'agent_left', channel: 'c', agent: 'hewo-1', detail: 'stopped' },
      {
        ts: AT,
        run: RUN,
        type: 'conversation_ended',
        channel: 'c',
        conversation: 'conv1',
        user: 'user-1',
        reason: 'budget_exceeded',
        detail: 'posts 33 of 32',
      },
    ]);
  });

  it("writes a model exchange with its system prompt once per (run, file, user), by sha256, in the exchange's append", async () => {
    const { dir, writer, clock } = await built();
    writer.modelExchange(exchange());
    writer.modelExchange(exchange({ call: '00000000000000bb' }));
    writer.modelExchange(exchange({ call: '00000000000000cc', user: 'user-2', conversation: 'conv2' }));
    const file = join(dir, 'c', `${DAY}.jsonl`);
    const written = await lines(file);
    expect(written.map((l) => [l['type'], l['user'], l['call']])).toEqual([
      ['system_prompt', 'user-1', undefined],
      ['model_exchange', 'user-1', '00000000000000aa'],
      ['model_exchange', 'user-1', '00000000000000bb'],
      ['system_prompt', 'user-2', undefined],
      ['model_exchange', 'user-2', '00000000000000cc'],
    ]);
    expect(written[0]).toEqual({
      ts: AT,
      run: RUN,
      type: 'system_prompt',
      channel: 'c',
      user: 'user-1',
      sha256: PROMPT_SHA,
      text: 'You are hewo.',
    });
    expect(written[1]).toEqual({
      ts: AT,
      run: RUN,
      type: 'model_exchange',
      channel: 'c',
      conversation: 'conv1',
      user: 'user-1',
      handle: 'hewo-1',
      recipe: 'hello-world',
      model: 'qwen3-8b-q4_k_m',
      call: '00000000000000aa',
      request: {
        messages: [
          { role: 'system', prompt: PROMPT_SHA },
          { role: 'user', content: 'say hello' },
          { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'list_agents', arguments: {} }] },
          { role: 'tool', toolCallId: 't1', content: '[]' },
        ],
        tools: ['reply', 'pass'],
        maxTokens: 4096,
      },
      response: {
        ok: true,
        text: 'Hello World!',
        thinking: 'the user wants a greeting',
        toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'Hello World!' } }],
        finishReason: 'tool_calls',
      },
      tokens: { prompt: 20, completion: 5, cached: 0 },
      ms: 120,
    });
    // A new day's file: the prompt again, there.
    clock.now = new Date('2026-11-06T00:00:01.000Z');
    writer.modelExchange(exchange({ call: '00000000000000dd' }));
    expect((await lines(join(dir, 'c', '2026-11-06.jsonl'))).map((l) => l['type'])).toEqual([
      'system_prompt',
      'model_exchange',
    ]);
    // A new run of the daemon: the prompt again in the same file.
    const next = await built({ dir, run: 'e5f6a7b8', at: '2026-11-06T00:00:02.000Z' });
    next.writer.modelExchange(exchange({ call: '00000000000000ee' }));
    expect((await lines(join(dir, 'c', '2026-11-06.jsonl'))).map((l) => [l['type'], l['run']])).toEqual([
      ['system_prompt', RUN],
      ['model_exchange', RUN],
      ['system_prompt', 'e5f6a7b8'],
      ['model_exchange', 'e5f6a7b8'],
    ]);
  });

  it('writes the prompt again after an erase rewrote the file, and after a refused append', async () => {
    const { dir, writer } = await built({ fileCapBytes: 4_000 });
    writer.modelExchange(exchange());
    writer.eraseUser('c', 'user-1');
    writer.modelExchange(exchange({ call: '00000000000000bb' }));
    const file = join(dir, 'c', `${DAY}.jsonl`);
    expect((await lines(file)).map((l) => l['type'])).toEqual(['system_prompt', 'model_exchange']);
    // Past the file's cap: refused whole, so its prompt is not counted as written.
    const big = { ...REQUEST, messages: [...REQUEST.messages, { role: 'user' as const, content: 'x'.repeat(4_000) }] };
    const fresh = await built({ fileCapBytes: 3_000 });
    fresh.writer.modelExchange(exchange({ request: big }));
    expect(fresh.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'c', date: DAY, scope: 'file', capBytes: 3_000 },
      },
    ]);
    fresh.writer.modelExchange(exchange({ call: '00000000000000bb' }));
    expect((await lines(join(fresh.dir, 'c', `${DAY}.jsonl`))).map((l) => l['type'])).toEqual([
      'system_prompt',
      'model_exchange',
    ]);
  });

  it("writes a failed exchange's streamed text, thinking and tool arguments, and its finish reason", async () => {
    const { dir, writer } = await built();
    writer.modelExchange(
      exchange({
        request: {
          messages: [{ role: 'user', content: 'hi' }],
          maxTokens: 16,
          requireToolCall: true,
          images: ['/channel/a.png'],
        },
        response: {
          ok: false,
          reason: 'truncated',
          detail: 'the output reached its limit',
          text: '',
          thinking: 'hmm',
          toolArgs: [{ name: 'reply', arguments: '{"text":"He' }],
          finishReason: 'length',
        },
        tokens: { prompt: 9, completion: 16, cached: null },
      }),
    );
    const [line] = await lines(join(dir, 'c', `${DAY}.jsonl`));
    expect(line?.['request']).toEqual({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxTokens: 16,
      requireToolCall: true,
      images: ['/channel/a.png'],
    });
    expect(line?.['response']).toEqual({
      ok: false,
      reason: 'truncated',
      detail: 'the output reached its limit',
      text: '',
      thinking: 'hmm',
      toolArgs: [{ name: 'reply', arguments: '{"text":"He' }],
      finishReason: 'length',
    });
    expect(line?.['tokens']).toEqual({ prompt: 9, completion: 16, cached: null });
  });

  it('writes module calls exactly: a tool ok, a command failed, a throw as internal, a consequential call with its arguments', async () => {
    const { dir, writer } = await built();
    writer.moduleCall(moduleCall());
    writer.moduleCall(
      moduleCall({
        kind: 'command',
        module: 'aws_cli',
        tool: 's3_ls',
        outcome: 'exit_nonzero',
        result: undefined,
        detail: 'exit 1: access denied',
      }),
    );
    writer.moduleCall(moduleCall({ outcome: 'internal', result: undefined, detail: 'boom' }));
    writer.moduleCall(moduleCall({ consequential: true, arguments: { to: 'a@b.c', amount: 5 } }));
    const written = await lines(join(dir, 'c', `${DAY}.jsonl`));
    expect(written[0]).toEqual({
      ts: AT,
      run: RUN,
      type: 'module_call',
      channel: 'c',
      conversation: 'conv1',
      user: 'user-1',
      handle: 'hewo-1',
      call: '0123456789abcdef',
      module: 'tavily',
      tool: 'search',
      kind: 'tool',
      consequential: false,
      arguments: { query: 'weather' },
      outcome: 'ok',
      result: { results: ['sunny'] },
      durationMs: 42,
    });
    // Each line whole: a field the writer drops or hard-codes (consequential, module, tool) fails.
    const base = { ...(written[0] as Record<string, unknown>) };
    const unanswered = Object.fromEntries(Object.entries(base).filter(([key]) => key !== 'result'));
    expect(written.slice(1)).toEqual([
      {
        ...unanswered,
        module: 'aws_cli',
        tool: 's3_ls',
        kind: 'command',
        outcome: 'exit_nonzero',
        detail: 'exit 1: access denied',
      },
      { ...unanswered, outcome: 'internal', detail: 'boom' },
      { ...base, consequential: true, arguments: { to: 'a@b.c', amount: 5 } },
    ]);
  });
});

describe('the field cut, the binary hash and the depth bound (R3a)', () => {
  it('cuts a string over the cap at a whole character, with the marker naming its full length', async () => {
    expect(cutString('é'.repeat(4), 5)).toBe('éé [transcript cut: 8 bytes in full]');
    expect(cutString('abc', 3)).toBe('abc');
    const { dir, writer } = await built();
    writer.channelEvent('c', {
      type: 'message',
      message: message({ id: 'm1', kind: 'output', text: 'y'.repeat(300_000) }),
    });
    const [line] = await lines(join(dir, 'c', `${DAY}.jsonl`));
    expect(line?.['text']).toBe(`${'y'.repeat(262_144)} [transcript cut: 300000 bytes in full]`);
  });

  it("writes a module call's data URI and control-character strings as their hash; the same in a message is cut, not hashed", async () => {
    const { dir, writer } = await built();
    const uri = `data:image/png;base64,${'A'.repeat(100)}`;
    const control = 'PNG\u0000\u0001';
    writer.moduleCall(moduleCall({ arguments: { image: uri }, result: { png: control, note: 'fine\ttext\n' } }));
    writer.channelEvent('c', { type: 'message', message: message({ id: 'm1', kind: 'output', text: uri }) });
    const [call, msg] = await lines(join(dir, 'c', `${DAY}.jsonl`));
    expect(call?.['arguments']).toEqual({
      image: { binary: { bytes: 122, sha256: 'e1a26465d9723f1db0d09d22902f655249f79272c4cadca64a5d9430281b9d15' } },
    });
    expect(call?.['result']).toEqual({
      png: { binary: { bytes: 5, sha256: '92b6e9e55ce503410a4f0253b0bf3cd886d4388f59cf8e6757c35784dc81dad2' } },
      note: 'fine\ttext\n',
    });
    expect(msg?.['text']).toBe(uri);
  });

  it('writes a value nested more than 64 deep as the depth marker', async () => {
    const { dir, writer } = await built();
    let deep: unknown = 'bottom';
    for (let i = 0; i < 70; i += 1) deep = { d: deep };
    writer.moduleCall(moduleCall({ arguments: { deep } }));
    const [line] = await lines(join(dir, 'c', `${DAY}.jsonl`));
    let at: unknown = (line?.['arguments'] as Record<string, unknown>)['deep'];
    let depth = 2;
    while (typeof at === 'object' && at !== null) {
      at = (at as Record<string, unknown>)['d'];
      depth += 1;
    }
    expect([at, depth]).toEqual(['[transcript cut: nested deeper than 64]', 65]);
  });
});

describe('thinkingOf (R2)', () => {
  it('joins the streamed thinking and what the text thinks: a block, a leading </think>, an unclosed <think>', () => {
    expect(thinkingOf('', '')).toBe('');
    expect(thinkingOf('streamed ', 'Hello')).toBe('streamed');
    expect(thinkingOf('a', '<think> b </think>Hello<think>c</think>')).toBe('a\n\nb\n\nc');
    expect(thinkingOf('', 'opened by the template</think>Hello')).toBe('opened by the template');
    expect(thinkingOf('', 'Hello <think>cut while thin')).toBe('cut while thin');
    expect(thinkingOf('', '<think></think>Hello')).toBe('');
  });
});

const SECRETS = {
  credential: 'CREDqwertyuiopasdfghjklzxcvbnm',
  key: 'KEYmnbvcxzlkjhgfdsapoiuytrewq',
  online: 'TOKONLINEzyxwvutsrqponmlkjihg',
  exited: 'TOKEXITEDabcdefghijklmnopqrst',
  module: 'MODsecret"with\\quote\'s-and-more',
  first: 'FIRSTmodulesecretvalue0987654',
};

/** Every file under a folder, its text. */
async function everyFile(dir: string): Promise<string[]> {
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(names.filter((n) => n.isFile()).map((n) => readFile(join(n.parentPath, n.name), 'utf8')));
}

describe('no secret in any file (R4; A4)', () => {
  it('redacts every secret the harness holds, through every path, a module secret stored after the first write included', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-transcript-secrets-'));
    const secretsDir = join(home, 'secrets');
    const logs = join(home, 'logs');
    const moduleSecrets = new SecretValuesNow(secretsDir);
    const tokens = [SECRETS.online, SECRETS.exited];
    // One module secret stored before the writer's first read, another after it (read again on the folder's change).
    await mkdir(secretsDir, { recursive: true, mode: 0o700 });
    await writePrivateFile(join(secretsDir, 'first.json'), `${JSON.stringify({ FIRST_KEY: SECRETS.first })}\n`);
    const { writer, logger } = await built({
      dir: join(logs, 'transcripts'),
      fieldCapBytes: 64,
      secrets: () => [SECRETS.credential, SECRETS.key, ...tokens, ...moduleSecrets.values()],
    });
    writer.channelEvent('c', {
      type: 'message',
      message: message({ id: 'm0', kind: 'input', text: `before ${SECRETS.first}` }),
    });
    await writePrivateFile(join(secretsDir, 'tavily.json'), `${JSON.stringify({ TAVILY_KEY: SECRETS.module })}\n`);
    const all = Object.values(SECRETS);
    writer.channelEvent('c', {
      type: 'message',
      message: message({
        id: 'm1',
        kind: 'input',
        text: `Authorization: Bearer ${SECRETS.online} and ${all.join(' ')}`,
      }),
    });
    writer.modelExchange(
      exchange({
        request: {
          messages: [
            { role: 'system', content: `prompt ${SECRETS.credential}` },
            { role: 'user', content: SECRETS.key },
          ],
          maxTokens: 10,
        },
        response: {
          ok: true,
          text: `answer ${SECRETS.exited}`,
          thinking: `thinking ${SECRETS.module}`,
          toolCalls: [{ id: 'x', name: 'reply', arguments: { text: SECRETS.online } }],
          finishReason: 'stop',
        },
      }),
    );
    writer.moduleCall(
      moduleCall({
        arguments: { json: JSON.stringify({ token: SECRETS.module }), [SECRETS.key]: 1 },
        result: { echoed: SECRETS.credential },
      }),
    );
    // A secret straddling the field cut (64 bytes): redacted before the cut.
    writer.channelEvent('c', {
      type: 'message',
      message: message({ id: 'm2', kind: 'output', text: `${'a'.repeat(50)}${SECRETS.credential}${'b'.repeat(50)}` }),
    });
    expect(logger.entries).toEqual([]);
    const text = (await everyFile(logs)).join('\n');
    expect(text).toContain('[redacted]');
    const pieces = all.flatMap((s) => Array.from({ length: s.length - 7 }, (_, i) => s.slice(i, i + 8)));
    expect(pieces.filter((p) => text.includes(p) || text.includes(JSON.stringify(p).slice(1, -1)))).toEqual([]);
  });

  it('redacts a secret in every form it takes escaped: a Python repr, JSON written in ASCII (security review 3)', async () => {
    const secret = 'it\'s "q"\\clé-über-xyz';
    const { dir, writer } = await built({ secrets: () => [secret] });
    const python = 'it\\\'s "q"\\\\clé-über-xyz';
    const ascii = JSON.stringify(secret)
      .slice(1, -1)
      .replace(/[^ -~]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    writer.moduleCall(
      moduleCall({ arguments: { repr: `{'k': '${python}'}`, ascii: `{"k":"${ascii}"}` }, result: 'ok' }),
    );
    const text = (await everyFile(dir)).join('\n');
    expect(text).toContain('[redacted]');
    for (const piece of ['ber-xyz', 'u00fcber', 'q\\"', "it\\'s"]) expect(text).not.toContain(piece);
  });

  it('writes no line, and logs log.transcript_write_failed, when a secrets file is corrupt', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-transcript-corrupt-'));
    const secretsDir = join(home, 'secrets');
    await mkdir(secretsDir, { recursive: true });
    await writeFile(join(secretsDir, 'tavily.json'), 'not json');
    const moduleSecrets = new SecretValuesNow(secretsDir);
    const { dir, writer, logger } = await built({ secrets: () => moduleSecrets.values() });
    writer.channelEvent('c', { type: 'message', message: message({ id: 'm1', kind: 'input', text: 'hi' }) });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'log.transcript_write_failed',
        fields: {
          channel: 'c',
          file: join(dir, 'c', `${DAY}.jsonl`),
          // The whole message: it names the file, never its text (a parser's message would quote the secrets).
          error: expect.objectContaining({
            name: 'SecretStoreCorrupt',
            message: `${join(secretsDir, 'tavily.json')}: it is not JSON; remove it and set the module's secrets again with asha --set-secret`,
          }) as unknown,
        },
      },
    ]);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('modes, rotation, retention and caps (R5; A5)', () => {
  it('makes the folders 0700 (setting a wider one), the files 0600 (setting a wider one), and ends a torn last line', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-transcript-modes-'));
    const dir = join(root, 'transcripts');
    await mkdir(join(dir, 'c'), { recursive: true, mode: 0o755 });
    await chmod(dir, 0o755);
    await chmod(join(dir, 'c'), 0o755);
    const file = join(dir, 'c', `${DAY}.jsonl`);
    await writeFile(file, '{"ts":"x","type":"message","user":"user-1","te', { mode: 0o644 });
    await chmod(file, 0o644);
    const { writer } = await built({ dir });
    writer.channelEvent('c', { type: 'message', message: message({ id: 'm1', kind: 'input', text: 'hi' }) });
    writer.channelEvent('d', { type: 'agent_joined', agent: 'a-1' });
    expect([
      (await stat(dir)).mode & 0o777,
      (await stat(join(dir, 'c'))).mode & 0o777,
      (await stat(file)).mode & 0o777,
      (await stat(join(dir, 'd'))).mode & 0o777,
      (await stat(join(dir, 'd', `${DAY}.jsonl`))).mode & 0o777,
    ]).toEqual([0o700, 0o700, 0o600, 0o700, 0o600]);
    const raw = (await readFile(file, 'utf8')).split('\n');
    expect(raw[0]).toBe('{"ts":"x","type":"message","user":"user-1","te');
    expect(JSON.parse(raw[1] ?? '')).toEqual(expect.objectContaining({ id: 'm1' }));
  });

  it('deletes day files dated more than 14 days back at start and at a new day, keeps the 14th, removes an emptied folder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-transcript-retain-'));
    const dir = join(root, 'transcripts');
    await mkdir(join(dir, 'old'), { recursive: true });
    await mkdir(join(dir, 'c'), { recursive: true });
    await writeFile(join(dir, 'old', '2026-10-21.jsonl'), '{}\n');
    await writeFile(join(dir, 'c', '2026-10-21.jsonl'), '{}\n');
    await writeFile(join(dir, 'c', '2026-10-22.jsonl'), '{}\n');
    await writeFile(join(dir, 'c', 'notes.txt'), 'kept: not a day file');
    const { writer, clock } = await built({ dir });
    expect([await readdir(dir), await readdir(join(dir, 'c'))]).toEqual([['c'], ['2026-10-22.jsonl', 'notes.txt']]);
    clock.now = new Date('2026-11-06T00:00:00.000Z');
    writer.channelEvent('c', { type: 'agent_joined', agent: 'a-1' });
    expect(await readdir(join(dir, 'c'))).toEqual(['2026-11-06.jsonl', 'notes.txt']);
  });

  it("a stray file beside the channel folders (a Finder .DS_Store) is not a channel: writes, the listing, a reset and an erase go on (the completion review's F1)", async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-transcript-stray-'));
    const dir = join(root, 'transcripts');
    await mkdir(join(dir, 'c'), { recursive: true });
    await writeFile(join(dir, 'c', `${DAY}.jsonl`), '{"ts":"x","type":"message","user":"user-1"}\n');
    await writeFile(join(dir, '.DS_Store'), 'not a channel');
    const { writer, logger } = await built({ dir });
    writer.channelEvent('d', { type: 'agent_joined', agent: 'a-1' });
    // Written, and nothing failed: the start's retention and the first write's measure both skip the file.
    expect(await readdir(join(dir, 'd'))).toEqual([`${DAY}.jsonl`]);
    expect(logger.entries).toEqual([]);
    expect(writer.channels().map((c) => c.channel)).toEqual(['c', 'd']);
    expect(writer.eraseUser('c', 'user-1')).toEqual({ lines: 1, bytes: 44 });
    expect(writer.remove({ channel: 'd' }).map((c) => c.channel)).toEqual(['d']);
    expect((await readdir(dir)).sort(byCodeUnit)).toEqual(['.DS_Store', 'c']);
  });

  it('refuses a line past the file cap or the total cap, logged once with capBytes and at the roll and at close with dropped', async () => {
    // Each line is 318 bytes: two fit 700, a third does not.
    const line = (id: string): WatchEvent => ({
      type: 'message',
      message: message({ id, kind: 'input', text: 'x'.repeat(100) }),
    });
    const fileCapped = await built({ fileCapBytes: 700 });
    for (const id of ['m1', 'm2', 'm3', 'm4']) fileCapped.writer.channelEvent('c', line(id));
    fileCapped.clock.now = new Date('2026-11-06T00:00:00.000Z');
    fileCapped.writer.channelEvent('c', line('m5'));
    fileCapped.writer.channelEvent('c', line('m6'));
    fileCapped.writer.channelEvent('c', line('m7'));
    fileCapped.writer.close();
    expect((await lines(join(fileCapped.dir, 'c', `${DAY}.jsonl`))).map((l) => l['id'])).toEqual(['m1', 'm2']);
    expect(fileCapped.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'c', date: DAY, scope: 'file', capBytes: 700 },
      },
      { level: 'warn', event: 'log.transcript_capped', fields: { channel: 'c', date: DAY, scope: 'file', dropped: 2 } },
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'c', date: '2026-11-06', scope: 'file', capBytes: 700 },
      },
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'c', date: '2026-11-06', scope: 'file', dropped: 1 },
      },
    ]);
    const totalCapped = await built({ totalCapBytes: 700 });
    totalCapped.writer.channelEvent('c', line('m1'));
    totalCapped.writer.channelEvent('d', line('m2'));
    totalCapped.writer.channelEvent('e', line('m3'));
    totalCapped.writer.close();
    expect(totalCapped.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'e', date: DAY, scope: 'total', capBytes: 700 },
      },
      {
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel: 'e', date: DAY, scope: 'total', dropped: 1 },
      },
    ]);
    // R5 (c): the total is measured again after a reset or an erase, so the bytes they free are written to at once.
    const again = await built({ totalCapBytes: 700 });
    again.writer.channelEvent('c', line('m1'));
    again.writer.channelEvent('d', line('m2'));
    again.writer.channelEvent('e', line('m3'));
    again.writer.remove({ channel: 'd' });
    again.writer.channelEvent('e', line('m4'));
    again.writer.channelEvent('f', line('m5'));
    again.writer.eraseUser('c', 'user-1');
    again.writer.channelEvent('f', line('m6'));
    const ids = async (c: string) => (await lines(join(again.dir, c, `${DAY}.jsonl`))).map((l) => l['id']);
    expect([await ids('c'), await ids('e'), await ids('f')]).toEqual([[], ['m4'], ['m6']]);
    // m3 and m5 refused at the cap, each logged; m4 and m6 written into the bytes the reset and the erase freed.
    expect(again.logger.entries).toEqual(
      ['e', 'f'].map((channel) => ({
        level: 'warn',
        event: 'log.transcript_capped',
        fields: { channel, date: DAY, scope: 'total', capBytes: 700 },
      })),
    );
  });
});

describe('list, reset and erase (R6; A6)', () => {
  it("removes exactly a user's lines, and any that does not parse, keeping the rest byte for byte", async () => {
    const { dir, writer } = await built();
    writer.channelEvent('c', { type: 'agent_joined', agent: 'hewo-1' });
    writer.channelEvent('c', { type: 'message', message: message({ id: 'm1', kind: 'input', text: 'mine' }) });
    writer.channelEvent('c', {
      type: 'message',
      message: message({ id: 'm2', kind: 'input', text: 'theirs', user: 'user-2' }),
    });
    writer.modelExchange(exchange());
    writer.moduleCall(moduleCall());
    writer.conversationEnded({
      channel: 'c',
      conversation: 'conv1',
      user: 'user-1',
      reason: 'budget_exceeded',
      detail: 'd',
    });
    const file = join(dir, 'c', `${DAY}.jsonl`);
    const before = (await readFile(file, 'utf8')).split('\n');
    await writeFile(file, `${before.join('\n')}{"torn":`);
    const kept = `${[before[0], before[2]].join('\n')}\n`;
    const bytes = Buffer.byteLength(`${before.join('\n')}{"torn":`) - Buffer.byteLength(kept);
    expect(writer.eraseUser('c', 'user-1')).toEqual({ lines: 6, bytes });
    expect(await readFile(file, 'utf8')).toBe(kept);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("lists each channel's transcript and resets it with all and channel=, never name=", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-transcript-state-'));
    const { writer, clock } = await built({ dir: join(home, 'logs', 'transcripts') });
    writer.channelEvent('c', { type: 'agent_joined', agent: 'hewo-1' });
    clock.now = new Date('2026-11-06T09:00:00.000Z');
    writer.channelEvent('c', { type: 'agent_joined', agent: 'hewo-1' });
    writer.channelEvent('d', { type: 'agent_joined', agent: 'hewo-1' });
    // A prompt the writer has written to c's file: forgotten by its reset (R6 (d)), so written again after it.
    writer.modelExchange(exchange());
    const storeLogger = new RecordingLogger();
    const store = new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger: storeLogger,
      clock: () => new Date(AT),
      insideGitTree: () => Promise.resolve(false),
      transcripts: writer,
    });
    const sizes = new Map(writer.channels().map((c) => [c.channel, c.bytes]));
    const listed = await store.list();
    expect(listed).toEqual({
      assets: [
        {
          kind: 'channel',
          identity: 'c',
          asset: 'transcript',
          bytes: sizes.get('c'),
          savedAt: expect.any(String) as unknown,
          full: false,
          tainted: false,
        },
        {
          kind: 'channel',
          identity: 'd',
          asset: 'transcript',
          bytes: sizes.get('d'),
          savedAt: expect.any(String) as unknown,
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: (sizes.get('c') ?? 0) + (sizes.get('d') ?? 0),
    });
    expect(await store.reset({ channel: 'c', name: 'hewo' })).toBe('nothing_matches');
    expect(await store.reset({ channel: 'c' })).toEqual([
      { kind: 'channel', identity: 'c', asset: 'transcript', bytes: sizes.get('c') },
    ]);
    expect(await store.reset({ all: true })).toEqual([
      { kind: 'channel', identity: 'd', asset: 'transcript', bytes: sizes.get('d') },
    ]);
    expect(await store.reset({ all: true })).toBe('nothing_matches');
    expect(storeLogger.entries).toEqual(
      ['c', 'd'].map((identity) => ({
        level: 'info',
        event: 'state.reset',
        fields: { kind: 'channel', identity, asset: 'transcript', bytes: sizes.get(identity) },
      })),
    );
    writer.modelExchange(exchange({ call: '00000000000000bb' }));
    expect((await lines(join(home, 'logs', 'transcripts', 'c', '2026-11-06.jsonl'))).map((l) => l['type'])).toEqual([
      'system_prompt',
      'model_exchange',
    ]);
    // The writer goes on after a reset of everything: the folder is made again, 0700.
    writer.channelEvent('c', { type: 'agent_joined', agent: 'hewo-2' });
    expect((await stat(join(home, 'logs', 'transcripts'))).mode & 0o777).toBe(0o700);
    expect(writer.channels().map((c) => c.channel)).toEqual(['c']);
    // Offline, the same files through a folder.
    const offline = new TranscriptFolder({ dir: join(home, 'logs', 'transcripts'), files: nodeTranscriptFiles });
    expect(offline.remove({ channel: 'c' }).map((c) => c.channel)).toEqual(['c']);
    expect(offline.channels()).toEqual([]);
  });
});

describe('failures through the facade (R8; A8)', () => {
  it('logs a failed append and a failed prune with their fields, throwing nothing to the caller', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-transcript-fail-'));
    const dir = join(root, 'transcripts');
    await mkdir(join(dir, 'c'), { recursive: true });
    await writeFile(join(dir, 'c', '2026-10-01.jsonl'), '{}\n');
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const files: TranscriptFiles = {
      ...nodeTranscriptFiles,
      append: () => {
        throw denied;
      },
      remove: () => {
        throw denied;
      },
    };
    const { writer, logger } = await built({ dir, files });
    expect(() => {
      writer.channelEvent('c', { type: 'agent_joined', agent: 'hewo-1' });
    }).not.toThrow();
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'log.transcript_retention_failed',
        fields: { file: join(dir, 'c', '2026-10-01.jsonl'), error: denied },
      },
      {
        level: 'error',
        event: 'log.transcript_write_failed',
        fields: { channel: 'c', file: join(dir, 'c', `${DAY}.jsonl`), error: denied },
      },
    ]);
  });
});

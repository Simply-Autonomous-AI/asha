// `asha --transcript channel=<c> [conversation=<id>] [since=<YYYY-MM-DD>]` (docs/plans/archive/inspectable-logs.md R7; A7): a
// channel's transcript printed from its files alone — each line type's entry exactly, a text's later lines indented,
// the filters, the half-written last line skipped and any other line that does not parse, or is no object, skipped and named, the control characters
// scrubbed on a terminal, and every exit.

import { appendFile, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EXIT, USAGE, runCli, type CliContext } from '../../src/cli/commands.js';
import { TranscriptWriter, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import { NAME_PATTERN, type ConversationMessage } from '../../src/shared/protocol.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const AT = '2026-11-05T10:00:00.000Z';

async function context(over: Partial<CliContext> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-t-'));
  const out: string[] = [];
  const err: string[] = [];
  const unexpected = (what: string) => () => {
    throw new Error(`${what} not expected: --transcript reads the files alone`);
  };
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    // No daemon is asked: any request fails the test.
    fetch: new FakeFetch(unexpected('a request')).fetch,
    root: '/repo',
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: unexpected('startDaemon'),
    createLogger: () => new RecordingLogger(),
    dependencies: unexpected('dependencies'),
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: unexpected('spawnServer'),
    kill: () => undefined,
    isAlive: () => false,
    processRunning: unexpected('processRunning'),
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    loginName: () => 'olga',
    cwd: () => home,
    homeDir: () => home,
    ...over,
  };
  return { ctx, home, out, err };
}

/** A writer over the home's transcripts, at the clock `at` gives. */
function writerIn(home: string, at: { now: string }): TranscriptWriter {
  const writer = new TranscriptWriter({
    dir: join(home, 'logs', 'transcripts'),
    files: nodeTranscriptFiles,
    clock: () => new Date(at.now),
    logger: new RecordingLogger(),
    run: 'a1b2c3d4',
    secrets: () => [],
    fieldCapBytes: 262_144,
    fileCapBytes: 1_000_000,
    totalCapBytes: 1_000_000,
  });
  writer.start();
  return writer;
}

const message = (
  fields: Partial<ConversationMessage> & Pick<ConversationMessage, 'id' | 'kind' | 'text'>,
): ConversationMessage => ({
  channel: 'main',
  user: 'ivy',
  at: AT,
  conversation: 'conv1',
  from: 'hewo-1',
  to: 'ivy',
  ...fields,
});

/** One turn of main: every line type, written by the daemon's own writer. */
function turn(writer: TranscriptWriter): void {
  writer.channelEvent('main', { type: 'agent_joined', agent: 'hewo-1' });
  writer.channelEvent('main', {
    type: 'message',
    message: {
      id: 'p1',
      channel: 'main',
      from: 'hewo-1',
      to: null,
      kind: 'status',
      text: 'online',
      at: AT,
      conversation: null,
    },
  });
  writer.channelEvent('main', {
    type: 'message',
    message: message({
      id: 'conv1',
      from: 'ivy',
      to: null,
      kind: 'input',
      text: 'draw a cat\non a mat',
      attachments: [{ path: '/channel/upload-0123456789abcdef/cat.png', size: 10, sha256: 'ab'.repeat(32) }],
    }),
  });
  writer.channelEvent('main', {
    type: 'message',
    message: message({
      id: 'm2',
      to: 'writer-1',
      kind: 'internal',
      text: 'Caption?',
      call: { id: 'k1', role: 'question' },
    }),
  });
  writer.modelExchange({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    handle: 'hewo-1',
    recipe: 'hello-world',
    model: 'qwen3-8b-q4_k_m',
    call: '00000000000000aa',
    request: {
      messages: [
        { role: 'system', content: 'You are hewo.' },
        { role: 'user', content: 'draw a cat' },
      ],
      maxTokens: 64,
    },
    response: {
      ok: true,
      text: '',
      thinking: 'a cat,\nthen a mat',
      toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'Here.' } }],
      finishReason: 'tool_calls',
    },
    tokens: { prompt: 20, completion: 5, cached: 0 },
    ms: 120,
  });
  writer.modelExchange({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    handle: 'hewo-1',
    recipe: 'hello-world',
    model: 'qwen3-8b-q4_k_m',
    call: '00000000000000bb',
    request: { messages: [{ role: 'user', content: 'again' }], maxTokens: 64 },
    response: {
      ok: false,
      reason: 'timeout',
      detail: 'no chunk for 60 s',
      text: 'Her',
      thinking: '',
      // Streamed before the timeout, cut short: printed raw (the unit-test review's R1-SEM-001).
      toolArgs: [{ name: 'reply', arguments: '{"text":"Her' }],
      finishReason: null,
    },
    tokens: { prompt: null, completion: null, cached: null },
    ms: 60_000,
  });
  // An answered call whose stream named no finish reason: `-` (R7; the unit-test review's R1-SEM-003).
  writer.modelExchange({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    handle: 'hewo-1',
    recipe: 'hello-world',
    model: 'qwen3-8b-q4_k_m',
    call: '00000000000000cc',
    request: { messages: [{ role: 'user', content: 'once more' }], maxTokens: 64 },
    response: { ok: true, text: 'Done.', thinking: '', toolCalls: [], finishReason: null },
    tokens: { prompt: 7, completion: 2, cached: 0 },
    ms: 40,
  });
  writer.moduleCall({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    handle: 'hewo-1',
    call: '0123456789abcdef',
    module: 'image_generation',
    tool: 'generate',
    kind: 'command',
    consequential: false,
    arguments: { prompt: 'a cat' },
    outcome: 'ok',
    result: { path: '/channel/cat.png' },
    durationMs: 4200,
  });
  writer.moduleCall({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    handle: 'hewo-1',
    call: '0123456789abcdee',
    module: 'tavily',
    tool: 'search',
    kind: 'tool',
    consequential: false,
    arguments: { query: 'cats' },
    outcome: 'upstream_error',
    detail: 'HTTP 502',
    durationMs: 30,
  });
  writer.channelEvent('main', {
    type: 'message',
    message: message({
      id: 'm5',
      kind: 'output',
      text: 'Here.',
      files: [{ id: 'f1', name: 'cat.png', size: 99, sha256: 'cd'.repeat(32) }],
    }),
  });
  writer.conversationEnded({
    channel: 'main',
    conversation: 'conv1',
    user: 'ivy',
    reason: 'budget_exceeded',
    detail: 'd',
  });
  writer.channelEvent('main', { type: 'agent_left', agent: 'hewo-1', detail: 'stopped' });
}

const TURN = [
  `${AT} - hewo-1 joined`,
  `${AT} - hewo-1 → everyone status: online`,
  `${AT} conv1 ivy → everyone input: draw a cat`,
  '  on a mat',
  '  attached cat.png /channel/upload-0123456789abcdef/cat.png',
  `${AT} conv1 hewo-1 → writer-1 internal question k1: Caption?`,
  `${AT} conv1 model hewo-1 hello-world qwen3-8b-q4_k_m 20+5 tokens tool_calls`,
  '  thinking: a cat,',
  '  then a mat',
  '  tool reply {"text":"Here."}',
  `${AT} conv1 model hewo-1 hello-world qwen3-8b-q4_k_m ?+? tokens timeout`,
  '  text: Her',
  '  tool reply {"text":"Her',
  '  detail: no chunk for 60 s',
  `${AT} conv1 model hewo-1 hello-world qwen3-8b-q4_k_m 7+2 tokens -`,
  '  text: Done.',
  `${AT} conv1 module hewo-1 image_generation/generate ok 4200 ms`,
  '  arguments: {"prompt":"a cat"}',
  '  result: {"path":"/channel/cat.png"}',
  `${AT} conv1 module hewo-1 tavily/search upstream_error 30 ms`,
  '  arguments: {"query":"cats"}',
  '  detail: HTTP 502',
  `${AT} conv1 hewo-1 → ivy output: Here.`,
  '  returned cat.png (99 bytes)',
  `${AT} - hewo-1 left: stopped`,
];

describe('asha --transcript (R7; A7)', () => {
  it("prints each line's entry exactly, in order, from the files alone; no system prompt or ended conversation", async () => {
    const { ctx, home, out, err } = await context();
    turn(writerIn(home, { now: AT }));
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.ok);
    expect(out.join('').split('\n').slice(0, -1)).toEqual(TURN);
    expect(err).toEqual([]);
  });

  it('conversation= keeps that conversation alone (joins and leaves have none); since= starts at that UTC day', async () => {
    const { ctx, home, out } = await context();
    const at = { now: '2026-11-04T23:59:59.000Z' };
    const writer = writerIn(home, at);
    writer.channelEvent('main', {
      type: 'message',
      message: message({
        id: 'old',
        conversation: 'conv0',
        from: 'ivy',
        to: null,
        kind: 'input',
        at: at.now,
        text: 'yesterday',
      }),
    });
    at.now = AT;
    turn(writer);
    expect(await runCli(['--transcript', 'channel=main', 'conversation=conv0'], ctx)).toBe(EXIT.ok);
    expect(out.splice(0)).toEqual(['2026-11-04T23:59:59.000Z conv0 ivy → everyone input: yesterday\n']);
    expect(await runCli(['--transcript', 'channel=main', 'since=2026-11-05'], ctx)).toBe(EXIT.ok);
    expect(out.join('').split('\n').slice(0, -1)).toEqual(TURN);
    out.splice(0);
    expect(await runCli(['--transcript', 'channel=main', 'since=2026-11-04', 'conversation=conv1'], ctx)).toBe(EXIT.ok);
    expect(out.join('').split('\n').slice(0, -1)).toEqual(TURN.filter((l) => !l.includes(' - hewo-1 ')));
  });

  it("skips the newest file's half-written last line, and any other line that does not parse or is no object, each said on stderr (R7; the completion review's F2, and its low F9)", async () => {
    const { ctx, home, out, err } = await context();
    const at = { now: '2026-11-04T10:00:00.000Z' };
    const writer = writerIn(home, at);
    writer.channelEvent('main', { type: 'agent_joined', agent: 'a-1' });
    at.now = AT;
    writer.channelEvent('main', { type: 'agent_joined', agent: 'b-1' });
    const dir = join(home, 'logs', 'transcripts', 'main');
    await appendFile(join(dir, '2026-11-05.jsonl'), '{"ts":"x","ty');
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.ok);
    expect(out.splice(0)).toEqual(['2026-11-04T10:00:00.000Z - a-1 joined\n', `${AT} - b-1 joined\n`]);
    expect(err.splice(0)).toEqual([`⚠ ${join(dir, '2026-11-05.jsonl')}: its last line is still being written\n`]);
    // A torn line a crash left mid-file (the next start ends it with a line feed), and lines that parse to no object:
    // each skipped and named, every other line still printed.
    await appendFile(join(dir, '2026-11-04.jsonl'), '{"ts":"x","ty\nnull\n[1]\n');
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.ok);
    expect(out.splice(0)).toEqual(['2026-11-04T10:00:00.000Z - a-1 joined\n', `${AT} - b-1 joined\n`]);
    expect(err).toEqual([
      `⚠ ${join(dir, '2026-11-04.jsonl')}:2: not a transcript line, skipped\n`,
      `⚠ ${join(dir, '2026-11-04.jsonl')}:3: not a transcript line, skipped\n`,
      `⚠ ${join(dir, '2026-11-04.jsonl')}:4: not a transcript line, skipped\n`,
      `⚠ ${join(dir, '2026-11-05.jsonl')}: its last line is still being written\n`,
    ]);
  });

  it("replaces a text's control characters on a terminal, as every message the CLI prints", async () => {
    const { ctx, home, out } = await context({ terminal: { stdout: true, stderr: false } });
    writerIn(home, { now: AT }).channelEvent('main', {
      type: 'message',
      message: message({ id: 'm1', kind: 'output', text: 'bad\u001b]52;c;Zm9v\u0007end' }),
    });
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual([`${AT} conv1 hewo-1 → ivy output: bad�]52;c;Zm9v�end\n`]);
  });

  it('exits 1 naming the folder when the channel has no transcript, and naming the filter when no line matches', async () => {
    const { ctx, home, out, err } = await context();
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.failed);
    expect(err.splice(0)).toEqual([`✗ no transcript of channel main in ${join(home, 'logs', 'transcripts')}\n`]);
    // A folder with no day file is no transcript either.
    await mkdir(join(home, 'logs', 'transcripts', 'main'), { recursive: true });
    await writeFile(join(home, 'logs', 'transcripts', 'main', 'notes.txt'), 'x');
    expect(await runCli(['--transcript', 'channel=main'], ctx)).toBe(EXIT.failed);
    expect(err.splice(0)).toEqual([`✗ no transcript of channel main in ${join(home, 'logs', 'transcripts')}\n`]);
    turn(writerIn(home, { now: AT }));
    expect(await runCli(['--transcript', 'channel=main', 'conversation=nope', 'since=2026-11-05'], ctx)).toBe(
      EXIT.failed,
    );
    expect(err).toEqual(['✗ no transcript lines of channel main conversation=nope since=2026-11-05\n']);
    expect(await runCli(['--transcript', 'channel=main', 'since=2026-11-06'], ctx)).toBe(EXIT.failed);
    expect(err.at(-1)).toBe('✗ no transcript lines of channel main since=2026-11-06\n');
    expect(out).toEqual([]);
  });

  it.each([
    [[], '--transcript needs channel=<channel>'],
    [['channel=Main'], `"Main" is not a valid channel name (${String(NAME_PATTERN)})`],
    [['channel=main', 'since=2026-13-01'], 'since= is a UTC day, YYYY-MM-DD, not 2026-13-01'],
    [['channel=main', 'since=5 Nov'], 'since= is a UTC day, YYYY-MM-DD, not 5 Nov'],
    [['channel=main', 'conversation='], 'conversation= needs an id'],
    [['channel=main', 'channel=other'], 'channel= given twice'],
    [['channel=main', 'user=ivy'], 'unrecognized argument: user=ivy'],
    [['channel=main', '=x'], 'unrecognized argument: =x'],
  ])('exits 2 with the problem and the usage for %j', async (args, problem) => {
    const { ctx, out, err } = await context();
    expect(await runCli(['--transcript', ...args], ctx)).toBe(EXIT.usage);
    expect(err).toEqual([`✗ ${problem}\n\n${USAGE}`]);
    expect(out).toEqual([]);
  });
});

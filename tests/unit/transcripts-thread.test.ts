// One thread of one person leaves the transcripts (docs/plans/chat.md, step 11; design 5.13; R14, R53, R54, R55): each of
// the four line types a conversation writes — `message`, `model_exchange`, `module_call` and `conversation_ended` —
// carries its conversation's `thread`; `TranscriptArchive.eraseThread(channel, user, thread)` removes the lines of that
// user and that thread from every day file of the channel, and nothing else: the same thread of another user, a line
// with no thread (every line written before this step), a line that does not parse, a torn last line, and a thread id
// that appears only inside a message's text all stay. The writer keeps the ids of the conversations it erased and
// writes no later line of theirs (a late answer, a model call, the end), while a new conversation of the same thread is
// written. The erase answers a promise and gives the event loop its turn between day files; each file is read,
// filtered and replaced in one turn, so no line written meanwhile is lost.
// Real files in a temporary folder, the clock moved by the test; no daemon, no model.

import { appendFile, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  TranscriptFolder,
  TranscriptWriter,
  ThreadEraseFailed,
  nodeTranscriptFiles,
  type ConversationEnded,
  type ModelExchange,
  type ModuleCallRecord,
  type TranscriptFiles,
} from '../../src/daemon/transcripts/index.js';
import type { ChatRequest, ConversationMessage } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';

const RUN = 'a1b2c3d4';
const DAY = '2026-11-05';
const EARLIER = '2026-11-04';
const AT = `${DAY}T10:00:00.000Z`;
const THREAD = 'week-42';

interface Built {
  readonly dir: string;
  readonly writer: TranscriptWriter;
  readonly logger: RecordingLogger;
  readonly clock: { now: Date };
}

async function built(files: TranscriptFiles = nodeTranscriptFiles, at = AT): Promise<Built> {
  const dir = join(await mkdtemp(join(tmpdir(), 'asha-thread-')), 'transcripts');
  const logger = new RecordingLogger();
  const clock = { now: new Date(at) };
  const writer = new TranscriptWriter({
    dir,
    files,
    clock: () => clock.now,
    logger,
    run: RUN,
    secrets: () => [],
    fieldCapBytes: 262_144,
    fileCapBytes: 128 * 1024 * 1024,
    totalCapBytes: 1024 * 1024 * 1024,
  });
  writer.start();
  return { dir, writer, logger, clock };
}

const fileOf = (b: Built, day = DAY, channel = 'c'): string => join(b.dir, channel, `${day}.jsonl`);

/** Every line of a file, as it is: the raw text, not parsed, so a torn line and a line that is no JSON are seen too. */
async function rawLines(file: string): Promise<string[]> {
  return (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '');
}

/** Every line of a file whose JSON parses, as (`type`, `conversation`) — what a test asks of what is left. */
async function left(file: string): Promise<string[]> {
  return (await rawLines(file)).map((l) => {
    try {
      const o = JSON.parse(l) as { type?: string; conversation?: string; id?: string };
      return `${String(o.type)} ${o.conversation ?? o.id ?? ''}`.trim();
    } catch {
      return 'not json';
    }
  });
}

const message = (
  fields: Partial<ConversationMessage> & Pick<ConversationMessage, 'id' | 'kind' | 'text'>,
): ConversationMessage => ({
  channel: 'c',
  user: 'ann',
  at: AT,
  conversation: 'c1',
  from: 'keep-1',
  to: 'ann',
  ...fields,
});

const REQUEST: ChatRequest = {
  messages: [
    { role: 'system', content: 'You keep notes.' },
    { role: 'user', content: 'what did I write?' },
  ],
  maxTokens: 1024,
};

function exchange(overrides: Partial<ModelExchange> = {}): ModelExchange {
  return {
    channel: 'c',
    conversation: 'c1',
    user: 'ann',
    handle: 'keep-1',
    recipe: 'keeper',
    model: 'tiny',
    call: '00000000000000aa',
    request: REQUEST,
    response: { ok: true, text: 'a note', thinking: '', toolCalls: [], finishReason: 'stop' },
    tokens: { prompt: 1, completion: 1, cached: 0 },
    ms: 5,
    ...overrides,
  };
}

function moduleCall(overrides: Partial<ModuleCallRecord> = {}): ModuleCallRecord {
  return {
    channel: 'c',
    conversation: 'c1',
    user: 'ann',
    handle: 'keep-1',
    call: '0123456789abcdef',
    module: 'tavily',
    tool: 'search',
    kind: 'tool',
    consequential: false,
    arguments: { query: 'notes' },
    outcome: 'ok',
    durationMs: 3,
    ...overrides,
  };
}

const ended = (overrides: Partial<ConversationEnded> = {}): ConversationEnded => ({
  channel: 'c',
  conversation: 'c1',
  user: 'ann',
  reason: 'budget_exceeded',
  detail: 'over',
  ...overrides,
});

/** One whole conversation's four line types, for `user` in `conversation` of `thread` (none when undefined). */
function conversation(b: Built, user: string, id: string, thread: string | undefined): void {
  const labelled = thread === undefined ? {} : { thread };
  b.writer.channelEvent('c', {
    type: 'message',
    message: message({
      id,
      conversation: id,
      user,
      to: 'keep-1',
      from: user,
      kind: 'input',
      text: `hello from ${id}`,
      ...labelled,
    }),
  });
  b.writer.modelExchange(exchange({ conversation: id, user, ...labelled }));
  b.writer.moduleCall(moduleCall({ conversation: id, user, ...labelled }));
  b.writer.conversationEnded(ended({ conversation: id, user, ...labelled }));
}

describe('the four line types carry their conversation thread (R14)', () => {
  it('writes `thread` on a message, a model exchange, a module call and a conversation end, and none where there is none', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    conversation(b, 'ann', 'c2', undefined);
    const lines = (await rawLines(fileOf(b))).map((l) => JSON.parse(l) as Record<string, unknown>);
    const byType = (conversationId: string) =>
      lines.filter((l) => (l['conversation'] ?? l['id']) === conversationId).map((l) => [l['type'], l['thread']]);
    expect(byType('c1')).toEqual([
      ['message', THREAD],
      ['model_exchange', THREAD],
      ['module_call', THREAD],
      ['conversation_ended', THREAD],
    ]);
    expect(byType('c2')).toEqual([
      ['message', undefined],
      ['model_exchange', undefined],
      ['module_call', undefined],
      ['conversation_ended', undefined],
    ]);
    expect(lines.filter((l) => l['type'] === 'system_prompt').map((l) => l['user'])).toEqual(['ann']);
  });
});

describe('TranscriptArchive.eraseThread: what goes and what stays (R14, R53)', () => {
  it('removes all four line types of that user and thread, and the system prompt nothing left refers to', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    const before = await rawLines(fileOf(b));
    expect(before.some((l) => l.includes('"type":"system_prompt"'))).toBe(true);
    const erased = await b.writer.eraseThread('c', 'ann', THREAD);
    expect(erased.lines).toBe(before.length);
    expect(erased.bytes).toBe(Buffer.byteLength(before.map((l) => `${l}\n`).join(''), 'utf8'));
    expect(await rawLines(fileOf(b))).toEqual([]);
  });

  it('keeps the same thread id of another user, another thread of the same user, and a conversation with no thread', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    conversation(b, 'bob', 'c2', THREAD);
    conversation(b, 'ann', 'c3', 'week-43');
    conversation(b, 'ann', 'c4', undefined);
    const erased = await b.writer.eraseThread('c', 'ann', THREAD);
    expect(erased.lines).toBeGreaterThan(0);
    const kept = await left(fileOf(b));
    expect(kept.filter((l) => l.endsWith(' c1'))).toEqual([]);
    for (const id of ['c2', 'c3', 'c4']) {
      expect(kept.filter((l) => l.endsWith(` ${id}`))).toEqual([
        `message ${id}`,
        `model_exchange ${id}`,
        `module_call ${id}`,
        `conversation_ended ${id}`,
      ]);
    }
  });

  it('keeps a system prompt a line left still refers to, and removes one nothing left refers to', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    // c2 is ann's too, with the same system prompt: it is written once, before c1's exchange, and c2 refers to it.
    b.writer.modelExchange(exchange({ conversation: 'c2', thread: 'week-43' }));
    await b.writer.eraseThread('c', 'ann', THREAD);
    const lines = (await rawLines(fileOf(b))).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l['type'])).toEqual(['system_prompt', 'model_exchange']);
    expect(lines[1]?.['conversation']).toBe('c2');
  });

  it('keeps a line whose text names the thread, a line that is no JSON, a torn last line, and joins and leaves', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    b.writer.channelEvent('c', {
      type: 'message',
      message: message({
        id: 'c5',
        conversation: 'c5',
        kind: 'input',
        from: 'ann',
        to: 'keep-1',
        text: `please erase ${THREAD}`,
        thread: 'other',
      }),
    });
    b.writer.channelEvent('c', { type: 'agent_joined', agent: 'keep-1' });
    const file = fileOf(b);
    await appendFile(file, 'this line is not json\n');
    const torn = `{"ts":"${AT}","run":"${RUN}","type":"message","user":"ann","thread":"${THREAD}","conv`;
    await appendFile(file, torn);
    const erased = await b.writer.eraseThread('c', 'ann', THREAD);
    expect(erased.lines).toBeGreaterThan(0);
    const text = await readFile(file, 'utf8');
    // The torn line is as it was, and nothing was added to it.
    expect(text.endsWith(torn)).toBe(true);
    const kept = text.split('\n');
    expect(kept.some((l) => l === 'this line is not json')).toBe(true);
    expect(kept.some((l) => l.includes('please erase week-42'))).toBe(true);
    expect(kept.some((l) => l.includes('"type":"agent_joined"'))).toBe(true);
    expect(kept.some((l) => l.includes('"conversation":"c1"'))).toBe(false);
  });

  it('erasing twice is harmless: the second finds nothing and leaves every file as it was', async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    conversation(b, 'ann', 'c2', 'week-43');
    await b.writer.eraseThread('c', 'ann', THREAD);
    const once = await readFile(fileOf(b), 'utf8');
    expect(await b.writer.eraseThread('c', 'ann', THREAD)).toEqual({ lines: 0, bytes: 0 });
    expect(await readFile(fileOf(b), 'utf8')).toBe(once);
  });

  it("touches only the channel it is asked for, and leaves no half-written file or temporary beside the day's", async () => {
    const b = await built();
    conversation(b, 'ann', 'c1', THREAD);
    b.writer.channelEvent('d', {
      type: 'message',
      message: message({
        id: 'd1',
        channel: 'd',
        conversation: 'd1',
        kind: 'input',
        from: 'ann',
        to: 'keep-1',
        text: 'there',
        thread: THREAD,
      }),
    });
    await b.writer.eraseThread('c', 'ann', THREAD);
    expect(await left(fileOf(b, DAY, 'd'))).toEqual(['message d1']);
    expect(await readdir(join(b.dir, 'c'))).toEqual([`${DAY}.jsonl`]);
  });

  it('removes the thread from every day file of the channel, and the offline folder does the same without a writer', async () => {
    const b = await built(nodeTranscriptFiles, `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    b.clock.now = new Date(AT);
    conversation(b, 'ann', 'c2', THREAD);
    conversation(b, 'bob', 'c3', THREAD);
    const folder = new TranscriptFolder({ dir: b.dir, files: nodeTranscriptFiles });
    const erased = await folder.eraseThread('c', 'ann', THREAD);
    expect(erased.lines).toBeGreaterThan(0);
    expect(await left(fileOf(b, EARLIER))).toEqual([]);
    // Bob's four lines and his own system prompt stay; Ann's prompt went with her lines.
    expect(await left(fileOf(b))).toEqual([
      'message c3',
      'system_prompt',
      'model_exchange c3',
      'module_call c3',
      'conversation_ended c3',
    ]);
    expect(
      (await rawLines(fileOf(b))).filter((l) => l.includes('"type":"system_prompt"') && l.includes('"user":"ann"')),
    ).toEqual([]);
  });
});

describe('the erase answers a promise and gives the event loop its turn between files (R54)', () => {
  it('answers a promise, and lets a timer that was due run before it ends when there is more than one day file', async () => {
    const b = await built(nodeTranscriptFiles, `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    b.clock.now = new Date(AT);
    conversation(b, 'ann', 'c2', THREAD);
    const order: string[] = [];
    setImmediate(() => order.push('turn'));
    const promise = b.writer.eraseThread('c', 'ann', THREAD);
    expect(promise).toBeInstanceOf(Promise);
    await promise;
    order.push('done');
    expect(order).toEqual(['turn', 'done']);
  });

  it('keeps a line written while the erase waits between files: a new conversation of the same thread, and another user', async () => {
    const b = await built(nodeTranscriptFiles, `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    b.clock.now = new Date(AT);
    conversation(b, 'ann', 'c2', THREAD);
    const promise = b.writer.eraseThread('c', 'ann', THREAD, ['c2']);
    // The earlier file is done and the erase is waiting its turn: the day's file is yet to be read.
    conversation(b, 'ann', 'c9', THREAD);
    conversation(b, 'bob', 'c8', THREAD);
    await promise;
    const kept = await left(fileOf(b));
    expect(kept.filter((l) => l.endsWith(' c2'))).toEqual([]);
    expect(kept.filter((l) => l.endsWith(' c9'))).toHaveLength(4);
    expect(kept.filter((l) => l.endsWith(' c8'))).toHaveLength(4);
  });

  it('writes no later line of a conversation it erased that was open when it began: a late answer, a model call, a tool call, the end', async () => {
    const b = await built();
    // The conversation has written its lines, and with them the system prompt the writer then knows it has written.
    conversation(b, 'ann', 'c1', THREAD);
    await b.writer.eraseThread('c', 'ann', THREAD, ['c1']);
    // The agent answers late, calls the model and a tool, and the harness ends the conversation: none is written.
    b.writer.channelEvent('c', {
      type: 'message',
      message: message({
        id: 'm2',
        conversation: 'c1',
        kind: 'output',
        from: 'keep-1',
        to: 'ann',
        text: 'late answer',
        thread: THREAD,
      }),
    });
    b.writer.modelExchange(exchange({ conversation: 'c1', thread: THREAD }));
    b.writer.moduleCall(moduleCall({ conversation: 'c1', thread: THREAD }));
    b.writer.conversationEnded(ended({ conversation: 'c1', thread: THREAD }));
    expect(await left(fileOf(b))).toEqual([]);
    // A new message to the same thread is a new conversation, and is written, its system prompt with it: the erase took the
    // earlier prompt away, and the writer, having forgotten it was written, writes it again.
    conversation(b, 'ann', 'c7', THREAD);
    expect(await left(fileOf(b))).toEqual([
      'message c7',
      'system_prompt',
      'model_exchange c7',
      'module_call c7',
      'conversation_ended c7',
    ]);
  });

  it('also blocks a conversation it found only in the files, and keeps the ids of the newest 1,000 it erased', async () => {
    const b = await built();
    conversation(b, 'ann', 'old1', THREAD);
    await b.writer.eraseThread('c', 'ann', THREAD);
    b.writer.conversationEnded(ended({ conversation: 'old1', thread: THREAD }));
    expect(await left(fileOf(b))).toEqual([]);
    // 1,001 open conversations named at once: the oldest of them is no longer remembered, the newest are.
    const ids = Array.from({ length: 1_001 }, (_, i) => `x${String(i)}`);
    await b.writer.eraseThread('c', 'ann', 'week-50', ids);
    b.writer.conversationEnded(ended({ conversation: 'x0', thread: 'week-50' }));
    b.writer.conversationEnded(ended({ conversation: 'x1000', thread: 'week-50' }));
    expect(await left(fileOf(b))).toEqual(['conversation_ended x0']);
  });
});

describe('an error in one file is told, and no file is left half written (R54)', () => {
  /** Files whose `replace` fails for the day named: the others work as they do. */
  function failingOn(day: string): TranscriptFiles {
    return {
      ...nodeTranscriptFiles,
      replace: (file, data) => {
        if (file.endsWith(`${day}.jsonl`)) throw new Error('disk full');
        nodeTranscriptFiles.replace(file, data);
      },
    };
  }

  it('erases the other files, throws ThreadEraseFailed naming counts only, and leaves the failed file as it was', async () => {
    const b = await built(failingOn(EARLIER), `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    const earlier = await readFile(fileOf(b, EARLIER), 'utf8');
    b.clock.now = new Date(AT);
    conversation(b, 'ann', 'c2', THREAD);
    const failure = await b.writer.eraseThread('c', 'ann', THREAD).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ThreadEraseFailed);
    const error = failure as ThreadEraseFailed;
    expect([error.failed, error.files, error.erased.lines > 0]).toEqual([1, 2, true]);
    expect(error.message).not.toContain(THREAD);
    expect(error.message).not.toContain('ann');
    expect(await readFile(fileOf(b, EARLIER), 'utf8')).toBe(earlier);
    expect(await left(fileOf(b))).toEqual([]);
    expect(await readdir(join(b.dir, 'c'))).toEqual([`${EARLIER}.jsonl`, `${DAY}.jsonl`]);
    // No log line holds the thread or the user.
    expect(JSON.stringify(b.logger.entries, (_k, v: unknown) => (v instanceof Error ? v.message : v))).not.toContain(
      THREAD,
    );
  });

  it('a day file that is gone when the erase reads it is erased already: the others are erased and nothing is told as failed', async () => {
    // The file is listed, then removed — a reset or the writer's own rotation — before the erase reads it: node's own ENOENT.
    const files: TranscriptFiles = {
      ...nodeTranscriptFiles,
      read: (file) => {
        if (file.endsWith(`${EARLIER}.jsonl`)) nodeTranscriptFiles.remove(file);
        return nodeTranscriptFiles.read(file);
      },
    };
    const b = await built(files, `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    b.clock.now = new Date(AT);
    conversation(b, 'ann', 'c2', THREAD);
    const erased = await b.writer.eraseThread('c', 'ann', THREAD);
    expect(erased.lines).toBeGreaterThan(0);
    expect(await left(fileOf(b))).toEqual([]);
    expect(await readdir(join(b.dir, 'c'))).toEqual([`${DAY}.jsonl`]);
    expect(b.logger.entries.filter((e) => e.level === 'error')).toEqual([]);
  });

  it('a replace that fails after the file was swapped still makes the writer forget what it knew of it: a prompt it removed is written again', async () => {
    // The swap is done and the call throws after it (a failed sync of the folder): the file is changed, the erase is told.
    const files: TranscriptFiles = {
      ...nodeTranscriptFiles,
      replace: (file, data) => {
        nodeTranscriptFiles.replace(file, data);
        throw new Error('the folder could not be synced');
      },
    };
    const b = await built(files);
    conversation(b, 'ann', 'c1', THREAD);
    const failure = await b.writer.eraseThread('c', 'ann', THREAD).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ThreadEraseFailed);
    expect(await left(fileOf(b))).toEqual([]);
    // The prompt went with the lines: the next conversation's exchange has its prompt in the file again, never a reference to one.
    conversation(b, 'ann', 'c2', 'week-43');
    expect(await left(fileOf(b))).toEqual([
      'message c2',
      'system_prompt',
      'model_exchange c2',
      'module_call c2',
      'conversation_ended c2',
    ]);
  });

  it('a file that cannot be read is told the same way, and a write after it is written whole', async () => {
    const files: TranscriptFiles = {
      ...nodeTranscriptFiles,
      read: (file) => {
        if (file.endsWith(`${EARLIER}.jsonl`)) throw new Error('EIO');
        return nodeTranscriptFiles.read(file);
      },
    };
    const b = await built(files, `${EARLIER}T10:00:00.000Z`);
    conversation(b, 'ann', 'c1', THREAD);
    const earlier = await readFile(fileOf(b, EARLIER), 'utf8');
    b.clock.now = new Date(AT);
    const failure = await b.writer.eraseThread('c', 'ann', THREAD).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ThreadEraseFailed);
    expect([(failure as ThreadEraseFailed).failed, (failure as ThreadEraseFailed).files]).toEqual([1, 1]);
    // The file that could not be read is as it was, and a line written after the failure is written whole.
    expect(await readFile(fileOf(b, EARLIER), 'utf8')).toBe(earlier);
    conversation(b, 'ann', 'c3', THREAD);
    expect(await left(fileOf(b))).toEqual([
      'message c3',
      'system_prompt',
      'model_exchange c3',
      'module_call c3',
      'conversation_ended c3',
    ]);
  });
});

// The scripted twin of Chat's image (docs/plans/chat.md; part 3 tasks, T20; R78, R174): the test-only image
// images/suite-app-chat, which runs Chat's own answering loop, store and API with a scripted model and a scripted search in
// place of the two that cost something, so that the website's stage suite proves the whole path with real code, the same
// answers each time and no model and no search credit. Here: the script's words (which prompt gets which answer), the
// scripted tools in the forms of plan 1.2, the means the twin gives the loop (a window of its own, since it has no model, and the
// ids of the delivery that its log lines carry),
// and the turns, the real `answer` over the real store in a folder of its own: a plain prompt, a search, a search that
// fails, a second prompt that the model is sent the first with, an unknown prompt, two people at once and a slow reply that
// is stopped; that the script's source reads no clock and draws no chance; the image's manifest, Dockerfile, entry, serving
// (the same as Chat's but for the handler) and erase mode; the pack modules/suite_app_chat, a team of one member that names no model and grants no module; and that the twin is
// in no release (the release's listings, archives and finished tarball) and no list of applications, and is in the public
// copy as the stage's stub is, all but its tree test and its placer.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppsServer, appsFolders } from '../../src/daemon/apps/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { loadPackRoots } from '../../src/daemon/definitions/packs.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { ToolCrashed, TurnBudget } from '../../src/agent-sdk/tools.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { ChatRequest, ConversationMessage, PostRequest } from '../../src/shared/protocol.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import {
  READ_TOOL,
  SEARCH_TOOL,
  WINDOW_RESERVE_TOKENS,
  asked as withSentNote,
  searchFailed,
  sentNote,
  type AnswerDeps,
} from '../../images/chat/src/answer.js';
import { makeUsageTeller } from '../../images/chat/src/feed.js';
import { Live } from '../../images/chat/src/live.js';
import { chatDeps } from '../../images/chat/src/run.js';
import { fileOf, openStore, type Store } from '../../images/chat/src/store.js';
import { OWNER_FILE_BYTES, type ChatEvent, type Message } from '../../images/chat/src/types.js';
import {
  MAX_RECORDED,
  SLOW_WAIT_MS,
  kindOf,
  script,
  type Script,
  type Source,
  type Wait,
} from '../../images/suite-app-chat/src/script.js';
import { TWIN_CONTEXT_SIZE, pause, sourceOf, twinHandler, twinIo } from '../../images/suite-app-chat/src/twin.js';
import { type HeldBackPaths } from '../../tools/release/held-back.mjs';
import { ENTRIES, tarballProblem } from '../../tools/release/checks.mjs';
import { NOT_SHIPPED, notShipped } from '../../tools/release/preconditions.mjs';
import { appsRoot } from '../helpers/apps-root.js';
import { runGit } from '../helpers/bounded-git.js';
import { chatContext } from '../helpers/chat-context.js';
import { internalOnly } from '../helpers/oss-tree.js';
import { thrownBy } from '../helpers/thrown.js';
import { RecordingAgentLog, RecordingLogger } from '../helpers/fakes.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const IMAGE = join(REPO, 'images', 'suite-app-chat');
const ALICE = 'alice';
const BOB = 'bob';
const CHAT = 'c1';
const BOBS_CHAT = 'c2';
const PROMPT = 'You are the twin of Chat, for this test alone.';
const MAX_TOKENS = 8_192;
const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const TICK_MS = 1_000;
/** The words the script gives, written out whole here so that a change of a word shows as a change in this file. */
const PLAIN = 'a b c';
const SEARCHED = 'Alpha comes first [1] and beta comes second [2].';
const FAILED = 'The search failed, so nothing from the web can be cited.';
const QUERY = 'scripted search';
const FAILING_QUERY = 'scripted search that fails';
const CALL_ID = 'scripted-call';
const FIRST_URL = 'https://one.example/scripted-one';
const SECOND_URL = 'https://two.example/scripted-two';
const REFUSED = '{"error":"module_unavailable"}';
const ONE_MINUTE_MS = 60_000;
/** One result's most, as the SDK holds every tool to it (src/agent-sdk/tools.ts MAX_RESULT_BYTES). */
const RESULT_BYTES = 8_192;
const OVERSIZE = RESULT_BYTES * 2;
/** The most characters of a query the scripted search echoes. */
const ECHOED_QUERY_CHARS = 200;
/** The refusal of arguments the tool does not take. */
const INVALID = '{"error":"invalid_arguments"}';
/** Whose request it is, as the log line names it: a conversation's id and a chat's. */
const SOURCE: Source = { conversation: 'conv-1', chat: 'chat-1' };
/** Counts the script's answers have, named for what they count. */
const PAGES = 2;
const SECOND = 2;
const MODEL_CALLS_WITH_SEARCH = 2;
const ROWS_OF_TWO_PROMPTS = 4;
const MESSAGES_WITH_HISTORY = 4;
const MESSAGES_WITHOUT = 2;
/** Overflowing the record by this many requests, and so dropping this many and the first. */
const OVERFLOW = 5;
/** A value of the wrong kind for a query, and one count of addresses too many (the tool takes five). */
const NOT_TEXT = 7;
const TOO_MANY_URLS = 6;
/** The most addresses one read takes. */
const MOST_URLS = 5;

// ---- the world of a test ----------------------------------------------------------------------------------------------

const opened: Store[] = [];
const made: string[] = [];
afterEach(() => {
  opened.splice(0).forEach((store) => {
    store.close();
  });
  made.splice(0).forEach((folder) => {
    rmSync(folder, { recursive: true, force: true });
  });
  vi.useRealTimers();
});

/** A folder of the test's own, and the folder of a store's temporary files in it. */
function place(): { readonly folder: string; readonly temp: string } {
  const root = mkdtempSync(join(tmpdir(), 'suite-app-chat-'));
  made.push(root);
  const folder = join(root, 'workspace');
  const temp = join(root, 'temp');
  mkdirSync(folder);
  mkdirSync(temp);
  return { folder, temp };
}

/** A wait the test releases by hand, or that ends when its signal aborts, as the real one's does. */
interface Gate {
  readonly wait: Wait;
  /** The bound each wait was asked for. */
  readonly asked: number[];
  readonly release: () => void;
}

function gate(): Gate {
  const asked: number[] = [];
  let release = (): void => undefined;
  const wait: Wait = (ms, signal) => {
    asked.push(ms);
    return new Promise<boolean>((resolveWait) => {
      release = () => {
        resolveWait(true);
      };
      if (signal.aborted) resolveWait(false);
      signal.addEventListener(
        'abort',
        () => {
          resolveWait(false);
        },
        { once: true },
      );
    });
  };
  return {
    wait,
    asked,
    release: () => {
      release();
    },
  };
}

interface Rig {
  readonly store: Store;
  /** The folder the store keeps its people's files in. */
  readonly folder: string;
  readonly live: Live;
  readonly deps: AnswerDeps;
  readonly scripted: Script;
  readonly log: RecordingAgentLog;
  readonly posts: PostRequest[];
  readonly events: { readonly user: string; readonly event: ChatEvent }[];
  /** One message answered as the image answers it: by the twin's handler, with the context that is a fake of the SDK's. */
  turn(message: ConversationMessage): Promise<void>;
  readonly context: ReturnType<typeof chatContext>['context'];
  readonly gate: Gate;
}

/** The real loop's means over a store of its own, and the twin's script and io: what the image's process builds. */
function rig(wait?: Gate): Rig {
  const where = place();
  const store = openStore({
    folder: where.folder,
    temp: where.temp,
    limitOf: () => OWNER_FILE_BYTES,
    log: () => undefined,
  });
  opened.push(store);
  const log = new RecordingAgentLog();
  const control = wait ?? gate();
  const scripted = script({ wait: control.wait, log });
  const fake = chatContext({ prompt: PROMPT, maxTokens: MAX_TOKENS });
  const events: { user: string; event: ChatEvent }[] = [];
  const publish = (user: string, event: ChatEvent): void => {
    events.push({ user, event });
  };
  let ticks = 0;
  let ids = 0;
  const deps: AnswerDeps = {
    store,
    live: new Live(),
    publish,
    usage: makeUsageTeller((user, event) => {
      publish(user, event);
      return true;
    }),
    now: () => {
      ticks += 1;
      return new Date(T0 + TICK_MS * ticks);
    },
    // The note's zone, pinned: the twin's own image reads its container's (chatDeps).
    timeZone: 'UTC',
    // The loop's waits (an erase's tries, N3) end at once: no turn of these tests erases, and none may wait for real.
    wait: () => Promise.resolve(),
    newId: () => {
      ids += 1;
      return `id-${String(ids)}`;
    },
    log,
  };
  return {
    store,
    folder: where.folder,
    live: deps.live,
    deps,
    scripted,
    log,
    posts: fake.posts,
    events,
    turn: (message) =>
      twinHandler(deps, scripted)({ deliveryId: `d-${message.id}`, message, traceparent: '00-0-0-01' }, fake.context),
    context: fake.context,
    gate: control,
  };
}

let sent = 0;
beforeEach(() => {
  sent = 0;
});

/** A person's message in a chat, with its send's key. */
function say(text: string, extra: Partial<ConversationMessage> = {}): ConversationMessage {
  sent += 1;
  return {
    id: `m${String(sent)}`,
    channel: 'chat',
    conversation: `m${String(sent)}`,
    user: ALICE,
    from: 'user-1',
    to: 'chat-1',
    kind: 'input',
    text,
    at: new Date(T0).toISOString(),
    thread: CHAT,
    key: `k${String(sent)}`,
    ...extra,
  };
}

const rows = (r: Rig, user = ALICE, chat = CHAT): Message[] => r.store.thread(user, chat);
const lastReply = (r: Rig, user = ALICE, chat = CHAT): Message => present(rows(r, user, chat).at(-1), 'a reply');
const logged = (r: Rig, event: string): Record<string, unknown>[] =>
  r.log.entries.filter((entry) => entry.event === event).map((entry) => entry.fields);

/** The request a prompt is sent to the model in, as the loop sends the first of a message. */
function requestOf(text: string, ...before: ChatRequest['messages']): ChatRequest {
  return {
    messages: [{ role: 'system', content: PROMPT }, ...before, { role: 'user', content: text }],
    maxTokens: MAX_TOKENS,
  };
}

/** The request the loop sends after a call's result: the prompt, the model's call and the tool's answer to it. */
function requestAfter(text: string, content: string): ChatRequest {
  return {
    messages: [
      { role: 'system', content: PROMPT },
      { role: 'user', content: text },
      { role: 'assistant', content: '', toolCalls: [{ id: CALL_ID, name: SEARCH_TOOL, arguments: { query: QUERY } }] },
      { role: 'tool', toolCallId: CALL_ID, content },
    ],
    maxTokens: MAX_TOKENS,
  };
}

/** One call of the scripted model, whole: what it answered and each piece of text it told. */
async function asked(
  scripted: Script,
  request: ChatRequest,
  signal = new AbortController().signal,
  source: Source = SOURCE,
) {
  const told: string[] = [];
  const result = await scripted.chatFor(source)(request, (piece) => told.push(piece), signal);
  return { result, told };
}

// ---- the words ---------------------------------------------------------------------------------------------------------

describe('the script: which prompt gets which answer', () => {
  it.each([
    ['hello', 'plain'],
    ['', 'plain'],
    ['What is the capital of France?', 'plain'],
    ['Please search for the news', 'search'],
    ['SEARCH', 'search'],
    ['search, then tell me', 'search'],
    ['this should fail', 'fail'],
    ['Fail', 'fail'],
    ['search for something and fail', 'fail'],
    ['a slow reply please', 'slow'],
    ['SLOW', 'slow'],
    ['slow search', 'search'],
    ['slow fail', 'fail'],
    ['research it', 'plain'],
    ['searching', 'plain'],
    ['failure', 'plain'],
    ['slowly', 'plain'],
    ['unsearched', 'plain'],
  ] as const)('gives %j the answer of %s', (text, kind) => {
    expect(kindOf(text)).toBe(kind);
  });

  it('answers by the person’s words alone: the note the loop puts after them (when they were sent) holds no word of a kind', () => {
    const note = sentNote(new Date(T0), 'UTC');
    expect(kindOf(note)).toBe('plain');
    expect(kindOf(withSentNote({ text: 'hello', at: new Date(T0).toISOString() }, 'UTC', () => undefined))).toBe(
      'plain',
    );
    expect(
      kindOf(withSentNote({ text: 'please search for it', at: new Date(T0).toISOString() }, 'UTC', () => undefined)),
    ).toBe('search');
  });
});

// ---- no clock and no chance -----------------------------------------------------------------------------------------------

/** What a source may not name if it is to answer the same each time: a clock, a timer, a chance or the module of one. */
const CLOCK_AND_CHANCE = new Set([
  'Date',
  'performance',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'hrtime',
  'now',
  'random',
  'randomUUID',
  'randomBytes',
  'randomInt',
  'getRandomValues',
]);

/** Each name of a clock or chance that `source` uses in its code (a comment is not code), and each `node:` module it loads. */
function clockOrChance(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && CLOCK_AND_CHANCE.has(node.text)) found.push(node.text);
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith('node:')
    )
      found.push(node.moduleSpecifier.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('script.ts', source, ts.ScriptTarget.ES2024, true));
  return found;
}

describe('the script reads no clock and draws no chance', () => {
  it('names none in its code: what it answers is a function of the request alone, and the one wait is given to it', () => {
    const source = readFileSync(join(IMAGE, 'src', 'script.ts'), 'utf8');
    expect(clockOrChance(source)).toEqual([]);
    // The header says what it avoids, in words: the guard reads code, not comments.
    expect(source).toContain('Date');
  });

  it.each([
    ['const at = Date.now();', ['Date', 'now']],
    ['const n = Math.random();', ['random']],
    ["import { randomUUID } from 'node:crypto';", ['node:crypto', 'randomUUID']],
    ['setTimeout(() => undefined, 1);', ['setTimeout']],
    ['const t = performance.now();', ['performance', 'now']],
    ["import { setTimeout as later } from 'node:timers/promises';", ['node:timers/promises', 'setTimeout']],
    ['// Date.now() and Math.random() are for twin.ts\nconst fixed = 1;', []],
  ])('is shown to catch %s', (source, found) => {
    expect(clockOrChance(source)).toEqual(found);
  });
});

// ---- the scripted model ------------------------------------------------------------------------------------------------

describe('the scripted model', () => {
  const scripted = (): Script => script({ wait: gate().wait, log: new RecordingAgentLog() });

  it('answers a plain prompt a b c in three pieces and asks for nothing', async () => {
    const { result, told } = await asked(scripted(), requestOf('hello'));
    expect(told).toEqual(['a', ' b', ' c']);
    expect(result).toEqual({ ok: true, text: PLAIN, toolCalls: [], finishReason: 'stop' });
  });

  it('answers an unknown prompt as it answers a plain one', async () => {
    const { result } = await asked(scripted(), requestOf('Qu’est-ce que c’est ?'));
    expect(result).toEqual({ ok: true, text: PLAIN, toolCalls: [], finishReason: 'stop' });
  });

  it('first asks for the scripted search, writing nothing, and then answers citing the two results it was given', async () => {
    const model = scripted();
    const first = await asked(model, requestOf('search please'));
    expect(first.told).toEqual([]);
    expect(first.result).toEqual({
      ok: true,
      text: '',
      toolCalls: [{ id: CALL_ID, name: SEARCH_TOOL, arguments: { query: QUERY } }],
      finishReason: 'tool_calls',
    });
    const found = await model.tools.run(
      { id: CALL_ID, name: SEARCH_TOOL, arguments: { query: QUERY } },
      new TurnBudget(),
    );
    const second = await asked(model, requestAfter('search please', found));
    expect(second.told).toEqual(['Alpha comes first [1]', ' and beta comes second [2].']);
    expect(second.result).toEqual({ ok: true, text: SEARCHED, toolCalls: [], finishReason: 'stop' });
  });

  it('asks for the search that fails when the prompt says fail, and then says the search failed', async () => {
    const model = scripted();
    const first = await asked(model, requestOf('this will fail'));
    expect(first.result).toMatchObject({
      toolCalls: [{ id: CALL_ID, name: SEARCH_TOOL, arguments: { query: FAILING_QUERY } }],
    });
    const refused = await model.tools.run(
      { id: CALL_ID, name: SEARCH_TOOL, arguments: { query: FAILING_QUERY } },
      new TurnBudget(),
    );
    expect(refused).toBe(REFUSED);
    const second = await asked(model, requestAfter('this will fail', refused));
    expect(second.result).toEqual({ ok: true, text: FAILED, toolCalls: [], finishReason: 'stop' });
  });

  it('follows the last user message and nothing before it: the history holds earlier prompts that search', async () => {
    const history = [
      { role: 'user', content: 'search for it' },
      { role: 'assistant', content: SEARCHED },
    ] as const;
    const { result } = await asked(scripted(), requestOf('and now hello', ...history));
    expect(result).toEqual({ ok: true, text: PLAIN, toolCalls: [], finishReason: 'stop' });
  });

  it('gives the same answer to the same request each time, whatever it has answered before', async () => {
    const model = scripted();
    const request = requestOf('search please');
    const results = [await asked(model, request), await asked(model, request), await asked(scripted(), request)];
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it('refuses, loudly, a request with no user message, a result for a prompt that makes no call and a result that is not the call’s', async () => {
    const model = scripted();
    await expect(
      model.chatFor(SOURCE)(
        { messages: [{ role: 'system', content: PROMPT }], maxTokens: MAX_TOKENS },
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow(new Error('the scripted model was sent no user message'));
    await expect(asked(model, requestAfter('hello', REFUSED))).rejects.toThrow(
      new Error('the scripted model was sent a tool result for a prompt that makes no call'),
    );
    await expect(asked(model, requestAfter('search for it', REFUSED))).rejects.toThrow(
      new Error('the scripted model was sent a refusal where the search should have found two pages'),
    );
    const found = await model.tools.run(
      { id: CALL_ID, name: SEARCH_TOOL, arguments: { query: QUERY } },
      new TurnBudget(),
    );
    await expect(asked(model, requestAfter('this will fail', found))).rejects.toThrow(
      new Error('the scripted model was sent two pages where the search should have been refused'),
    );
  });

  describe('a slow reply', () => {
    it('writes its first piece at once, waits the scripted time bounded by the signal, and then writes the rest', async () => {
      const control = gate();
      const model = script({ wait: control.wait, log: new RecordingAgentLog() });
      const running = asked(model, requestOf('a slow one'));
      await vi.waitFor(() => {
        expect(control.asked).toEqual([SLOW_WAIT_MS]);
      });
      control.release();
      const { result, told } = await running;
      expect(told).toEqual(['a', ' b', ' c']);
      expect(result).toEqual({ ok: true, text: PLAIN, toolCalls: [], finishReason: 'stop' });
      expect(SLOW_WAIT_MS).toBe(ONE_MINUTE_MS);
    });

    it('is stopped in its wait with the first piece it wrote, and writes no more', async () => {
      const control = gate();
      const model = script({ wait: control.wait, log: new RecordingAgentLog() });
      const stop = new AbortController();
      const running = asked(model, requestOf('a slow one'), stop.signal);
      await vi.waitFor(() => {
        expect(control.asked).toHaveLength(1);
      });
      stop.abort();
      const { result, told } = await running;
      expect(told).toEqual(['a']);
      expect(result).toEqual({ ok: true, text: 'a', toolCalls: [], stopped: true });
    });

    it('is stopped before it has begun with nothing written and no wait', async () => {
      const control = gate();
      const model = script({ wait: control.wait, log: new RecordingAgentLog() });
      const stop = new AbortController();
      stop.abort();
      const { result, told } = await asked(model, requestOf('a slow one'), stop.signal);
      expect([told, result, control.asked]).toEqual([[], { ok: true, text: '', toolCalls: [], stopped: true }, []]);
    });
  });

  describe('what it records', () => {
    it('keeps each request it was sent, as it was sent, in order, and the last MAX_RECORDED of them only', async () => {
      const model = scripted();
      const request = requestOf('first');
      await asked(model, request);
      expect(model.requests()).toEqual([request]);
      await Promise.all(
        Array.from({ length: MAX_RECORDED + OVERFLOW }, (_, i) => asked(model, requestOf(`q${String(i)}`))),
      );
      const kept = model.requests();
      expect(kept).toHaveLength(MAX_RECORDED);
      expect(kept.at(-1)).toEqual(requestOf(`q${String(MAX_RECORDED + OVERFLOW - 1)}`));
      expect(kept[0]).toEqual(requestOf(`q${String(OVERFLOW)}`));
    });

    it('keeps a copy: a request changed after it was sent is not changed in the record', async () => {
      const model = scripted();
      const messages: ChatRequest['messages'][number][] = [{ role: 'user', content: 'before' }];
      await asked(model, { messages, maxTokens: MAX_TOKENS });
      messages[0] = { role: 'user', content: 'after' };
      expect(model.requests()[0]?.messages).toEqual([{ role: 'user', content: 'before' }]);
    });

    it('logs one twin.request line for each, its number, whose it is (the conversation’s id and the chat’s), how many messages, their roles and whether tools were offered, and no word of a prompt', async () => {
      const log = new RecordingAgentLog();
      const model = script({ wait: gate().wait, log });
      await asked(
        model,
        requestOf(
          'a secret prompt',
          { role: 'user', content: 'an earlier one' },
          { role: 'assistant', content: PLAIN },
        ),
      );
      const alone: Source = { conversation: 'conv-2', chat: null };
      await asked(model, { ...requestOf('another secret'), tools: model.tools.definitions }, undefined, alone);
      expect(log.entries).toEqual([
        {
          level: 'info',
          event: 'twin.request',
          fields: {
            request: 1,
            conversation: SOURCE.conversation,
            chat: SOURCE.chat,
            messages: MESSAGES_WITH_HISTORY,
            roles: 'system,user,assistant,user',
            tools: false,
          },
        },
        {
          level: 'info',
          event: 'twin.request',
          fields: {
            request: SECOND,
            conversation: 'conv-2',
            chat: null,
            messages: MESSAGES_WITHOUT,
            roles: 'system,user',
            tools: true,
          },
        },
      ]);
      expect(JSON.stringify(log.entries)).not.toContain('secret');
    });
  });
});

// ---- the scripted tools -----------------------------------------------------------------------------------------------

describe('the scripted tools', () => {
  const tools = script({ wait: gate().wait, log: new RecordingAgentLog() }).tools;
  const run = (name: string, args: Record<string, unknown>): Promise<string> =>
    tools.run({ id: 'c', name, arguments: args }, new TurnBudget());
  const parsed = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    JSON.parse(await run(name, args)) as Record<string, unknown>;

  it('offers the two tools the real image is granted, by their wire names, and the parameters of the tavily module', () => {
    const module = JSON.parse(readFileSync(join(REPO, 'modules', 'tavily', 'module.json'), 'utf8')) as {
      tools: { name: string; parameters: unknown }[];
    };
    const parameters = (name: string): unknown => module.tools.find((tool) => tool.name === name)?.parameters;
    expect(tools.definitions.map((tool) => [tool.type, tool.function.name, tool.function.parameters])).toEqual([
      ['function', SEARCH_TOOL, parameters('search')],
      ['function', READ_TOOL, parameters('extract')],
    ]);
    expect(tools.definitions.every((tool) => tool.function.description !== '')).toBe(true);
  });

  it('answers a search in the form of the real tool: the query and two results of title, address and content', async () => {
    expect(await parsed(SEARCH_TOOL, { query: QUERY })).toEqual({
      query: QUERY,
      results: [
        { title: 'Scripted source one', url: FIRST_URL, content: 'Alpha comes first.' },
        { title: 'Scripted source two', url: SECOND_URL, content: 'Beta comes second.' },
      ],
    });
    expect((await parsed(SEARCH_TOOL, { query: 'another query' }))['query']).toBe('another query');
  });

  it('echoes at most the first 200 characters of a long query, so that a long one is answered and not refused as too long', async () => {
    const long = `${'a'.repeat(ECHOED_QUERY_CHARS)}${'b'.repeat(OVERSIZE)}`;
    expect((await parsed(SEARCH_TOOL, { query: long }))['query']).toBe('a'.repeat(ECHOED_QUERY_CHARS));
  });

  it('takes a max_results that is a whole number of at least 1 and refuses any other', async () => {
    const refused = [0, -1, 1.5, '3', null, [1]];
    const answers = await Promise.all(refused.map((most) => run(SEARCH_TOOL, { query: QUERY, max_results: most })));
    expect(answers).toEqual(refused.map(() => INVALID));
    const taken = await Promise.all([1, 2, 5].map((most) => parsed(SEARCH_TOOL, { query: QUERY, max_results: most })));
    expect(taken.map((each) => each['query'])).toEqual([QUERY, QUERY, QUERY]);
  });

  it('refuses the failing query alone: a query that holds it, or part of it, or is like it, is searched', async () => {
    const near = [
      'scripted search that fails too',
      'a scripted search that fails',
      'scripted search that fail',
      'that fails',
      'fails',
      '',
    ];
    const answers = await Promise.all(near.map((query) => parsed(SEARCH_TOOL, { query })));
    expect(answers.map((each) => each['error'])).toEqual(near.map(() => undefined));
    expect(answers.map((each) => (each['results'] as unknown[]).length)).toEqual(near.map(() => 2));
    expect(await run(SEARCH_TOOL, { query: FAILING_QUERY })).toBe(REFUSED);
  });

  it('refuses the failing query as the real tool refuses a module that cannot be reached, and a call that is not whole', async () => {
    expect(await run(SEARCH_TOOL, { query: FAILING_QUERY })).toBe(REFUSED);
    expect(await run(SEARCH_TOOL, {})).toBe(INVALID);
    expect(await run(SEARCH_TOOL, { query: NOT_TEXT })).toBe(INVALID);
    expect(await run('no_such_tool', {})).toBe('{"error":"unknown_tool"}');
  });

  it('reads a scripted page and fails any other address, each address as it was asked', async () => {
    const urls = [SECOND_URL, 'https://other.example/page', FIRST_URL];
    expect(await parsed(READ_TOOL, { urls })).toEqual({
      pages: [
        { url: SECOND_URL, text: 'Beta comes second.' },
        { url: FIRST_URL, text: 'Alpha comes first.' },
      ],
      failed: [{ url: 'https://other.example/page', reason: 'not one of the scripted pages' }],
    });
    expect(await run(READ_TOOL, { urls: [] })).toBe('{"error":"invalid_arguments"}');
    expect(await run(READ_TOOL, { urls: Array<string>(TOO_MANY_URLS).fill(FIRST_URL) })).toBe(
      '{"error":"invalid_arguments"}',
    );
    expect(await run(READ_TOOL, { urls: [FIRST_URL, NOT_TEXT] })).toBe('{"error":"invalid_arguments"}');
    expect(await run(READ_TOOL, { urls: FIRST_URL })).toBe('{"error":"invalid_arguments"}');
  });

  it('keeps every answer within the 8 KiB one result may be', async () => {
    const answers = await Promise.all([
      run(SEARCH_TOOL, { query: QUERY }),
      run(SEARCH_TOOL, { query: 'x'.repeat(OVERSIZE) }),
      run(READ_TOOL, { urls: [FIRST_URL, SECOND_URL] }),
      // Five addresses of 16 KiB each, as asked: an answer that would be over the bound is refused, not cut.
      run(READ_TOOL, { urls: Array<string>(MOST_URLS).fill(`https://x.example/${'y'.repeat(OVERSIZE)}`) }),
    ]);
    answers.forEach((each) => {
      expect(Buffer.byteLength(each)).toBeLessThanOrEqual(RESULT_BYTES);
    });
    expect(answers[3]).toBe(INVALID);
  });

  it('never throws a crash: a tool that crashed would be ToolCrashed, which only a defect makes it', async () => {
    expect(ToolCrashed.name).toBe('ToolCrashed');
    expect(await run(SEARCH_TOOL, { query: QUERY })).not.toBe('');
  });
});

// ---- the twin's means for the loop ------------------------------------------------------------------------------------

describe('what the twin gives the loop', () => {
  it('is the script’s model and tools, and the context’s post, erase, prompt and maxTokens, with a window of its own', async () => {
    const fake = chatContext({ prompt: PROMPT, maxTokens: MAX_TOKENS });
    const log = new RecordingAgentLog();
    const scripted = script({ wait: gate().wait, log });
    const io = twinIo(fake.context, scripted, SOURCE);
    expect([io.tools, io.prompt, io.maxTokens, io.contextSize]).toEqual([
      scripted.tools,
      PROMPT,
      MAX_TOKENS,
      TWIN_CONTEXT_SIZE,
    ]);
    // Its model is the script's, told whose delivery it is: what it is sent is logged with that delivery's ids.
    await io.chat(requestOf('hello'), () => undefined, new AbortController().signal);
    expect(log.entries).toMatchObject([
      { event: 'twin.request', fields: { conversation: SOURCE.conversation, chat: SOURCE.chat } },
    ]);
    // The window the real loop asks of a model (ioOf): the twin's holds it, since the recipe names no model to give one. That
    // it is the window Chat's own recipe is served at is held against the catalogue in suite-app-chat-tree.test.ts.
    expect(TWIN_CONTEXT_SIZE).toBeGreaterThanOrEqual(MAX_TOKENS + WINDOW_RESERVE_TOKENS);
    // The post is the context's: a reply is posted to the channel by the real SDK, as Chat's is.
    await io.post({ conversation: 'm9', kind: 'output', text: 'posted' });
    expect(fake.posts).toEqual([{ conversation: 'm9', kind: 'output', text: 'posted' }]);
  });

  it('erases through the context, and refuses a recipe whose maxTokens the window cannot hold, as ioOf refuses a model', async () => {
    const fake = chatContext({ maxTokens: MAX_TOKENS });
    const scripted = script({ wait: gate().wait, log: new RecordingAgentLog() });
    await twinIo(fake.context, scripted, SOURCE).erase(ALICE, CHAT);
    expect(fake.erased).toEqual([{ user: ALICE, thread: CHAT }]);
    const largest = TWIN_CONTEXT_SIZE - WINDOW_RESERVE_TOKENS;
    expect(twinIo(chatContext({ maxTokens: largest }).context, scripted, SOURCE).maxTokens).toBe(largest);
    const refused = thrownBy(() => twinIo(chatContext({ maxTokens: largest + 1 }).context, scripted, SOURCE));
    expect(refused).toBeInstanceOf(RangeError);
    expect((refused as Error).message).toBe(
      `the twin's window of ${String(TWIN_CONTEXT_SIZE)} tokens cannot hold maxTokens ${String(largest + 1)} and the ${String(WINDOW_RESERVE_TOKENS)} the loop keeps besides`,
    );
  });

  it('is a handler that answers the delivery’s message with the real loop, and makes no call when it is only made', async () => {
    const r = rig();
    const handler = twinHandler(r.deps, r.scripted);
    expect(r.scripted.requests()).toEqual([]);
    const delivery: Delivery = { deliveryId: 'd1', message: say('hello'), traceparent: '00-0-0-01' };
    await handler(delivery, r.context);
    expect(r.scripted.requests()).toHaveLength(1);
    expect(lastReply(r).parts).toEqual([{ kind: 'text', text: PLAIN }]);
    expect(r.posts).toEqual([{ conversation: 'm1', kind: 'output', text: PLAIN }]);
    // The line the model's request is logged in names the delivery's conversation and chat, and no word of it.
    expect(logged(r, 'twin.request')).toEqual([
      { request: 1, conversation: 'm1', chat: CHAT, messages: 2, roles: 'system,user', tools: true },
    ]);
  });

  it('names a delivery’s conversation and its chat, and no chat for a message that has none', () => {
    expect(sourceOf(say('hello'))).toEqual({ conversation: 'm1', chat: CHAT });
    const alone: ConversationMessage = {
      id: 'm9',
      channel: 'chat',
      conversation: 'm9',
      user: ALICE,
      from: 'user-1',
      to: 'chat-1',
      kind: 'input',
      text: 'hello',
      at: new Date(T0).toISOString(),
    };
    expect(sourceOf(alone)).toEqual({ conversation: 'm9', chat: null });
  });

  it('waits, as the real wait does, for its time or for the stop: true when the time passes, false when the signal aborts, at once when it has', async () => {
    vi.useFakeTimers();
    const live = new AbortController();
    const elapsed = pause(SLOW_WAIT_MS, live.signal);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(SLOW_WAIT_MS - 1);
    const state = { settled: false };
    const watching = (async (): Promise<void> => {
      await elapsed;
      state.settled = true;
    })();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await elapsed).toBe(true);
    await watching;
    expect(state.settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const stopped = new AbortController();
    const waiting = pause(SLOW_WAIT_MS, stopped.signal);
    stopped.abort();
    expect(await waiting).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const before = new AbortController();
    before.abort();
    expect(await pause(SLOW_WAIT_MS, before.signal)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---- the turns ---------------------------------------------------------------------------------------------------------

describe('the twin answers the scripted text and calls the real loop', () => {
  it('answers a plain prompt with a b c: one model call, the reply saved, flushed, told and posted', async () => {
    const r = rig();
    await r.turn(say('hello'));
    const [asker, reply] = rows(r);
    expect(asker).toMatchObject({ role: 'user', state: 'done', parts: [{ kind: 'text', text: 'hello' }] });
    expect(reply).toMatchObject({
      role: 'assistant',
      state: 'done',
      parts: [{ kind: 'text', text: PLAIN }],
      sources: [],
      searches: [],
      reads: [],
    });
    expect(r.posts).toEqual([{ conversation: 'm1', kind: 'output', text: PLAIN }]);
    // The real loop's own record of the message, and its saved file: none of it is the twin's.
    expect(logged(r, 'chat.answer_done')).toEqual([
      expect.objectContaining({
        state: 'done',
        reason: 'answered',
        modelCalls: 1,
        calls: 0,
        searches: 0,
        reads: 0,
        removed: 0,
      }),
    ]);
    expect(readdirSync(r.folder)).toEqual([fileOf(ALICE)]);
    expect(r.events.map(({ event }) => (event.t === 'message' ? `message ${event.state}` : event.t))).toEqual([
      'session',
      'message answering',
      'message done',
      'session',
    ]);
    const [request] = r.scripted.requests();
    expect(request).toEqual({
      messages: [
        { role: 'system', content: PROMPT },
        {
          role: 'user',
          content: withSentNote({ text: 'hello', at: new Date(T0).toISOString() }, 'UTC', () => undefined),
        },
      ],
      maxTokens: MAX_TOKENS,
      tools: r.scripted.tools.definitions,
    });
  });

  it('searches and cites: the search is a card, the two results are the sources, and the words cite [1] and [2]', async () => {
    const r = rig();
    await r.turn(say('please search for it'));
    const reply = lastReply(r);
    expect(reply).toMatchObject({ state: 'done', parts: [{ kind: 'text', text: SEARCHED }], reads: [] });
    expect(reply.searches).toEqual([
      { query: QUERY, at: expect.any(String) as string, ok: true, results: PAGES, sites: PAGES },
    ]);
    expect(reply.sources).toEqual([
      expect.objectContaining({ n: 1, title: 'Scripted source one', url: FIRST_URL, excerpt: 'Alpha comes first.' }),
      expect.objectContaining({
        n: SECOND,
        title: 'Scripted source two',
        url: SECOND_URL,
        excerpt: 'Beta comes second.',
      }),
    ]);
    expect(r.posts).toEqual([{ conversation: 'm1', kind: 'output', text: SEARCHED }]);
    expect(logged(r, 'chat.answer_done')).toEqual([
      expect.objectContaining({
        state: 'done',
        modelCalls: MODEL_CALLS_WITH_SEARCH,
        calls: 1,
        searches: 1,
        reads: 0,
        removed: 0,
      }),
    ]);
    // The second request is the real loop's: the prompt, the person's words, the call, and the result numbered for the model.
    const second = present(r.scripted.requests()[1], 'the second request');
    expect(second.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    const tool = present(second.messages[3], 'the tool message');
    expect(tool).toMatchObject({ role: 'tool', toolCallId: CALL_ID });
    const numbered = JSON.parse((tool as { content: string }).content) as { results: { n: number; url: string }[] };
    expect(numbered.results.map((each) => [each.n, each.url])).toEqual([
      [1, FIRST_URL],
      [SECOND, SECOND_URL],
    ]);
  });

  it('shows a search that fails as a failed card and says it failed, citing nothing', async () => {
    const r = rig();
    await r.turn(say('search and fail'));
    const reply = lastReply(r);
    expect(reply).toMatchObject({ state: 'done', parts: [{ kind: 'text', text: FAILED }], sources: [], reads: [] });
    expect(reply.searches).toEqual([
      { query: FAILING_QUERY, at: expect.any(String) as string, ok: false, results: 0, sites: 0 },
    ]);
    expect(r.posts).toEqual([{ conversation: 'm1', kind: 'output', text: FAILED }]);
    expect(logged(r, 'chat.answer_done')).toEqual([
      expect.objectContaining({ state: 'done', modelCalls: MODEL_CALLS_WITH_SEARCH, calls: 1 }),
    ]);
    const second = present(r.scripted.requests()[1], 'the second request');
    // The module's refusal reaches the model in the loop's words for a failed search (R259).
    expect(second.messages.at(-1)).toEqual({
      role: 'tool',
      toolCallId: CALL_ID,
      content: searchFailed((JSON.parse(REFUSED) as { error: string }).error),
    });
  });

  it('is sent the first prompt and its answer with the second, and answers the second as it would have alone', async () => {
    const r = rig();
    await r.turn(say('hello'));
    await r.turn(say('and again'));
    const [, second] = r.scripted.requests();
    expect(second?.messages).toEqual([
      { role: 'system', content: PROMPT },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: PLAIN },
      {
        role: 'user',
        content: withSentNote({ text: 'and again', at: new Date(T0).toISOString() }, 'UTC', () => undefined),
      },
    ]);
    expect(lastReply(r).parts).toEqual([{ kind: 'text', text: PLAIN }]);
    expect(rows(r)).toHaveLength(ROWS_OF_TWO_PROMPTS);
    expect(logged(r, 'twin.request').map((fields) => [fields['request'], fields['chat'], fields['roles']])).toEqual([
      [1, CHAT, 'system,user'],
      [SECOND, CHAT, 'system,user,assistant,user'],
    ]);
  });

  it('gives the same reply to the same prompt each time, in the same chat and in another world, with no clock or chance in what is saved', async () => {
    const prompts = ['hello', 'search for it', 'search and fail'];
    const saved = async (): Promise<unknown[]> => {
      const r = rig();
      await prompts.reduce(async (before, prompt) => {
        await before;
        await r.turn(say(prompt));
      }, Promise.resolve());
      return rows(r)
        .filter((row) => row.role === 'assistant')
        .map(({ parts, sources, searches, reads, state }) => ({
          parts,
          sources,
          searches: searches.map((search) => ({ ...search, at: 'the time' })),
          reads,
          state,
        }));
    };
    const [first, again] = [await saved(), await saved()];
    expect(first).toHaveLength(prompts.length);
    expect(again).toEqual(first);
    const r = rig();
    await r.turn(say('search for it'));
    await r.turn(say('search for it'));
    const [one, two] = rows(r).filter((row) => row.role === 'assistant');
    expect([two?.parts, two?.sources]).toEqual([one?.parts, one?.sources]);
  });

  it('answers two people at once, each in their own chat, and neither sees a word of the other’s', async () => {
    const r = rig();
    await Promise.all([r.turn(say('search for it')), r.turn(say('hello', { user: BOB, thread: BOBS_CHAT }))]);
    expect(lastReply(r, ALICE, CHAT)).toMatchObject({ parts: [{ text: SEARCHED }] });
    expect(lastReply(r, BOB, BOBS_CHAT)).toMatchObject({ parts: [{ text: PLAIN }], sources: [], searches: [] });
    expect(r.store.thread(ALICE, BOBS_CHAT)).toEqual([]);
    expect(r.store.thread(BOB, CHAT)).toEqual([]);
    expect(readdirSync(r.folder).toSorted(byCodeUnit)).toEqual([fileOf(ALICE), fileOf(BOB)].toSorted(byCodeUnit));
  });

  it('answers a slow reply in full when nobody stops it, after its wait', async () => {
    const r = rig();
    const turn = r.turn(say('a slow one'));
    await vi.waitFor(() => {
      expect(r.gate.asked).toEqual([SLOW_WAIT_MS]);
    });
    expect(r.live.answering(ALICE, CHAT)).toBeDefined();
    r.gate.release();
    await turn;
    expect(lastReply(r)).toMatchObject({ state: 'done', parts: [{ kind: 'text', text: PLAIN }] });
    expect(r.live.answering(ALICE, CHAT)).toBeUndefined();
  });

  it('stops a slow reply the way a person stops it: the loop’s own stop ends it stopped, with the first piece it wrote', async () => {
    const r = rig();
    const turn = r.turn(say('a slow one'));
    await vi.waitFor(() => {
      expect(r.gate.asked).toHaveLength(1);
    });
    expect(r.live.stop(ALICE, CHAT)).toBe(true);
    await turn;
    expect(lastReply(r)).toMatchObject({ state: 'stopped', parts: [{ kind: 'text', text: 'a' }] });
    expect(r.posts).toEqual([{ conversation: 'm1', kind: 'output', text: 'a' }]);
    expect(logged(r, 'chat.answer_done')).toEqual([expect.objectContaining({ state: 'stopped', reason: 'stopped' })]);
    // The chat is free again: the next prompt is answered.
    await r.turn(say('hello'));
    expect(lastReply(r)).toMatchObject({ state: 'done', parts: [{ text: PLAIN }] });
  });
});

// ---- the image ---------------------------------------------------------------------------------------------------------

describe('images/suite-app-chat: the image', () => {
  it('is a scripted image that erases a person and includes Chat’s compiled code, and declares nothing else', () => {
    const file = join(IMAGE, 'image.json');
    expect(parseImageManifest(JSON.parse(readFileSync(file, 'utf8')), file, 'suite-app-chat')).toEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: true,
      stateSchema: null,
      scripted: true,
      includes: ['chat'],
    });
  });

  it('is built as Chat’s is: the same pinned base, the staged app folder, a user of its own, and its own entry', () => {
    const own = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
    const real = readFileSync(join(REPO, 'images', 'chat', 'Dockerfile'), 'utf8');
    const body = (text: string): string[] => text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
    expect(own.split('\n')[0]).toBe(
      '# TEST-ONLY IMAGE — never shipped (tools/release/pack.mts leaves images/suite-* and dist/images/suite-* out).',
    );
    expect(body(own)).toEqual(
      body(real).map((line) => line.replace('/app/images/chat/src/main.js', '/app/images/suite-app-chat/src/main.js')),
    );
    expect(body(own).at(-1)).toBe('ENTRYPOINT ["node", "/app/images/suite-app-chat/src/main.js"]');
  });

  it('has an entry that is one call of runTwin over /workspace, and a twin that calls Chat’s answer and defines none', () => {
    const main = readFileSync(join(IMAGE, 'src', 'main.ts'), 'utf8');
    expect(main.split('\n').filter((line) => line !== '' && !line.startsWith('//'))).toEqual([
      "import { runTwin } from './twin.js';",
      "await runTwin({ workspace: '/workspace' });",
    ]);
    const twin = readFileSync(join(IMAGE, 'src', 'twin.ts'), 'utf8');
    expect(twin).toContain("from '../../chat/src/answer.js'");
    expect(twin).not.toContain('function answer(');
  });

  it('serves as Chat’s own agent serves, but for its handler: the same client, bounds, name, routes and options', () => {
    // runTwin's serving is a copy of run.ts's runAgent, which is private to it: a copy that drifts is the twin no longer being
    // Chat's agent. So the copy's text must be Chat's but for the one line that names the handler, and the constants it serves
    // by (the bounds, the position of the mode in the arguments) must be declared as Chat declares them.
    const read = (file: string): string => readFileSync(join(REPO, file), 'utf8');
    const bodyOf = (source: string, opening: string, handler: string): string =>
      source.slice(source.indexOf(opening) + opening.length).replace(handler, 'handler: HANDLER,');
    const declared = (source: string, name: string): string => {
      const found = source.split('\n').filter((line) => line.startsWith(`const ${name} =`));
      expect(found, name).toHaveLength(1);
      return found.join('');
    };
    const chat = read('images/chat/src/run.ts');
    const twin = read('images/suite-app-chat/src/twin.ts');
    const real = bodyOf(
      chat,
      'async function runAgent(workspace: string): Promise<void> {',
      'handler: answerHandler(chatDeps(workspace, log)),',
    );
    const copy = bodyOf(
      twin,
      'async function serveTwin(workspace: string): Promise<void> {',
      'handler: twinHandler(chatDeps(workspace, log), script({ wait: pause, log })),',
    );
    expect(real).toContain('handler: HANDLER,');
    expect(copy).toBe(real);
    ['MODE_ARGUMENT', 'REQUEST_TIMEOUT_MS', 'STREAM_IDLE_TIMEOUT_MS'].forEach((name) => {
      expect(declared(twin, name)).toBe(declared(chat, name));
    });
  });

  it('runTwin’s erase mode is Chat’s: it erases one person from the workspace it is given, with no model and no channel', async () => {
    const where = place();
    const deps = chatDeps(where.folder, new RecordingAgentLog());
    const begun = deps.store.begin(ALICE, CHAT, 'k', 'conv', 'words', deps.now(), {
      user: deps.newId(),
      reply: deps.newId(),
    });
    expect(typeof begun === 'object' && 'reply' in begun).toBe(true);
    await deps.store.flush(ALICE);
    expect(readdirSync(where.folder)).toEqual([fileOf(ALICE)]);
    deps.store.close();
    const entryFolder = mkdtempSync(join(tmpdir(), 'suite-app-chat-entry-'));
    made.push(entryFolder);
    const entry = join(entryFolder, 'entry.ts');
    writeFileSync(
      entry,
      `import { runTwin } from ${JSON.stringify(join(IMAGE, 'src', 'twin.ts'))};\nawait runTwin({ workspace: ${JSON.stringify(where.folder)} });\n`,
    );
    const run = spawnSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        './tools/demos/register.mjs',
        entry,
        'erase-user',
        '--channel',
        'chat',
        '--user',
        ALICE,
      ],
      { cwd: REPO, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ erased: { files: 1 } });
    expect(readdirSync(where.folder)).toEqual([]);
  });
});

// ---- the pack ----------------------------------------------------------------------------------------------------------

const PACK = join(REPO, 'modules', 'suite_app_chat');
const REAL_PACK = join(REPO, 'modules', 'chat');
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const jsonIn = (folder: string, file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(folder, file), 'utf8')) as Record<string, unknown>;
/** The longest turn the twin has is the slow reply's wait: this much is the most a message may take, with room to spare. */
const TWIN_MESSAGE_TIMEOUT_MS = 300_000;

describe('modules/suite_app_chat: the twin’s pack', () => {
  it('holds a team, one recipe and a manifest of a pack with no tool, no command, no host and no secret, and no application', () => {
    expect(readdirSync(PACK).toSorted(byCodeUnit)).toEqual(['chat.json', 'module.json', 'team.json']);
    const manifest = parseModuleManifest(
      jsonIn(PACK, 'module.json'),
      'modules/suite_app_chat/module.json',
      'suite_app_chat',
    );
    expect(manifest).toMatchObject({
      id: 'suite_app_chat',
      kind: 'TeamPack',
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      python: [],
      commands: [],
      licence: { id: 'Apache-2.0' },
    });
    expect('app' in manifest).toBe(false);
  });

  it('names each of its files by the hash of its bytes, and only them', () => {
    const { files } = jsonIn(PACK, 'module.json') as { files: Record<string, string> };
    expect(files).toEqual({
      'chat.json': sha256(readFileSync(join(PACK, 'chat.json'))),
      'team.json': sha256(readFileSync(join(PACK, 'team.json'))),
    });
  });

  it('is one team of one member, chat, which is its entry, the member running the image suite-app-chat', async () => {
    const definitions = new Definitions(REPO, await loadPackRoots(REPO, new Map()));
    const team = await definitions.team('suite_app_chat');
    const [member] = team.members;
    expect(team.members.map((m) => m.name)).toEqual(['chat']);
    expect(team.entry).toBe('chat');
    expect(Object.keys(jsonIn(PACK, 'team.json')).toSorted(byCodeUnit)).toEqual([
      'description',
      'entry',
      'id',
      'members',
    ]);
    expect(present(member, 'its member').recipe.image).toBe('suite-app-chat');
    await expect(definitions.image('suite-app-chat')).resolves.toMatchObject({
      name: 'suite-app-chat',
      manifest: { scripted: true, eraseUser: true, includes: ['chat'] },
    });
  });

  it('can spend nothing: no model, no ladder, no module granted, no tool, and a recipe that is told so', async () => {
    const definitions = new Definitions(REPO, await loadPackRoots(REPO, new Map()));
    const [member] = (await definitions.team('suite_app_chat')).members;
    const { recipe } = present(member, 'its member');
    expect([recipe.model, recipe.modelLadder]).toEqual([null, null]);
    const raw = jsonIn(PACK, 'chat.json');
    expect([raw['modules'], raw['tools'], 'model' in raw, 'modelLadder' in raw]).toEqual([[], [], false, false]);
    expect(recipe.description.startsWith('TEST-ONLY')).toBe(true);
    expect(jsonIn(PACK, 'team.json')['description']).toMatch(/^TEST-ONLY, never shipped\./u);
  });

  it('is Chat’s recipe in what the loop reads: its id, its start bound, its temperature, its tools, its persisted folder and its tokens', () => {
    const own = jsonIn(PACK, 'chat.json');
    const real = jsonIn(REAL_PACK, 'chat.json');
    const read = (recipe: Record<string, unknown>): unknown[] =>
      ['id', 'startupTimeoutMs', 'chat', 'tools', 'persist', 'maxTokens'].map((key) => recipe[key]);
    expect(read(own)).toEqual(read(real));
    expect(own['persist']).toEqual(['workspace']);
    expect(own['maxTokens']).toBe(MAX_TOKENS);
    expect(own['messageTimeoutMs']).toBe(TWIN_MESSAGE_TIMEOUT_MS);
    // The recipe's window is the twin's: the twin's maxTokens fits it, as twinIo asks.
    expect(TWIN_CONTEXT_SIZE - WINDOW_RESERVE_TOKENS).toBeGreaterThanOrEqual(MAX_TOKENS);
  });
});

// ---- never a release or a list of applications (R78); the public copy as the stage's stub -----------------------------------

/** Every tracked path that names the twin, by its image's, its pack's or its placer's name: the whole of what it is. */
const TWIN_PATHSPECS = [
  ':(glob)**/*suite-app-chat*',
  ':(glob)**/*suite-app-chat*/**',
  ':(glob)**/*suite_app_chat*',
  ':(glob)**/*suite_app_chat*/**',
  ':(glob)**/*place-twin*',
];
/** The most bytes a listing of the tree may be: the bound git's output is read to. */
const LISTING_BYTES = 64 * 1024 * 1024;
/** A release's archive's top folder, as tests/unit/release.test.ts names it. */
const RELEASE_NAME = 'asha-1.0.0';
/** The suite's own exclusions, which hold the twin alone (it is `images/suite-*` and `modules/suite_*`). */
const SUITE_EXCLUSIONS = [':(exclude)images/suite-*', ':(exclude)modules/suite_*'];

/** Whether a repository path is in the tree's images or packs: where a release's test-only globs reach. */
const inImagesOrModules = (path: string): boolean => path.startsWith('images/') || path.startsWith('modules/');
/** Whether a repository path is under one of the entries a release archives (tools/release/checks.mts ENTRIES). */
const archived = (path: string): boolean =>
  ENTRIES.some((entry: string) => path === entry || path.startsWith(`${entry}/`));

/** The tracked paths that name the twin, less `leaving` (a release's pathspecs, which leave paths out of its listings). */
function listedWith(leaving: readonly string[]): string[] {
  return runGit(REPO, ['ls-files', '-z', '--', ...TWIN_PATHSPECS, ...leaving], {
    env: process.env,
    maxBufferBytes: LISTING_BYTES,
  })
    .split('\0')
    .filter((path) => path !== '');
}

describe('the twin is in no release (R78)', () => {
  it('has tracked files, of which a release archives none: the image and the pack by the test-only globs, the rest by where they are', () => {
    const every = listedWith([]);
    expect(every).toEqual(
      expect.arrayContaining([
        'images/suite-app-chat/Dockerfile',
        'images/suite-app-chat/src/twin.ts',
        'modules/suite_app_chat/module.json',
        'tests/unit/suite-app-chat.test.ts',
      ]),
    );
    expect(listedWith(NOT_SHIPPED).filter(archived)).toEqual([]);
    expect(every.filter((path) => !inImagesOrModules(path)).filter(archived)).toEqual([]);
  });

  it('is left out by the tree’s own list of what a release leaves out, and is listed without the test-only globs: the rule can fail', () => {
    expect(listedWith([]).filter(inImagesOrModules).length).toBeGreaterThan(0);
    expect(listedWith(NOT_SHIPPED).filter(inImagesOrModules)).toEqual([]);
    expect(listedWith(notShipped([]).filter((spec) => !SUITE_EXCLUSIONS.includes(spec)))).toContain(
      'images/suite-app-chat/Dockerfile',
    );
  });

  it('is refused in a finished tarball, as a test-only image and pack, and in the build’s folders', () => {
    const files = listedWith([]);
    const built = `${RELEASE_NAME}/dist/images/suite-app-chat/src/twin.js`;
    const listed = [...files.filter(inImagesOrModules).map((path) => `${RELEASE_NAME}/${path}`), built];
    const nothingHeld: HeldBackPaths = { held: [], dist: [] };
    expect(tarballProblem(listed, RELEASE_NAME, nothingHeld, [])).toBe(
      `holds the agent suite's test-only files: ${listed.join(', ')}`,
    );
  });
});

// The public copy holds no file the export leaves out, so what is held here holds there too: the files of the twin's name the
// export ships, exactly. Its three internal-only files (its tree test, its placer and the placer's test) are named by
// tests/unit/suite-app-chat-tree.test.ts, which only this repository holds (the release 0.2.14's oss:check of 398589f55
// failed a published clone that this case expected them in).
describe('the twin in the public copy: as the stage’s stub, all but its tree test and its placer (chat R218)', () => {
  it('has, of the tracked files of its name, exactly these shipped by the public export’s manifest', () => {
    expect(listedWith([]).filter((path) => !internalOnly(path))).toEqual([
      'docs/architecture/modules-suite-app-chat.html',
      'docs/architecture/modules-suite-app-chat.md',
      'images/suite-app-chat/Dockerfile',
      'images/suite-app-chat/image.json',
      'images/suite-app-chat/src/main.ts',
      'images/suite-app-chat/src/script.ts',
      'images/suite-app-chat/src/twin.ts',
      'modules/suite_app_chat/chat.json',
      'modules/suite_app_chat/module.json',
      'modules/suite_app_chat/team.json',
      'tests/unit/suite-app-chat-built.test.ts',
      'tests/unit/suite-app-chat.test.ts',
    ]);
  });
});

describe('the twin is in no list of applications (R78)', () => {
  it('is a team pack with no application, in a folder that is no application’s', () => {
    const manifest = jsonIn(PACK, 'module.json');
    expect([manifest['kind'], 'application' in manifest, 'app' in manifest]).toEqual(['TeamPack', false, false]);
    expect('suite_app_chat'.startsWith('app_')).toBe(false);
    expect(
      readdirSync(join(REPO, 'modules')).filter((name) => name.startsWith('app_') && name.includes('chat')),
    ).toEqual(['app_chat']);
  });

  it('is not an application the daemon serves: the tree’s applications are the same with it in the tree as without', async () => {
    const root = await appsRoot();
    made.push(root);
    const serving = async (): Promise<unknown[]> => {
      const logger = new RecordingLogger();
      const listed = (await AppsServer.load({ folders: appsFolders(root), logger })).list();
      expect(logger.events('error')).toEqual([]);
      return listed.map(({ application, version, bundle }) => [application.slug, application.title, version, bundle]);
    };
    const without = await serving();
    expect(without).toHaveLength(1);
    cpSync(PACK, join(root, 'modules', 'suite_app_chat'), { recursive: true });
    cpSync(REAL_PACK, join(root, 'modules', 'chat'), { recursive: true });
    expect(await serving()).toEqual(without);
    const told = JSON.stringify(await serving());
    expect([told.includes('suite'), told.includes('twin')]).toEqual([false, false]);
  });
});

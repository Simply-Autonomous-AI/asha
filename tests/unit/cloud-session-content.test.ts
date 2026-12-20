// What leaves the daemon under an application's session key, built in one place (chat part 2, task T7a; R103, R116, R122,
// R127, R135, R147): `SessionContent`'s builders copy each field of each kind by name, so a kind or a field the daemon adds
// later reaches no page until it is named, and a secret is taken out of every text; no `detail` of the daemon's own words
// leaves, only a fixed sentence of its reason, which tells its reader what to do and is true for the owner's page and for
// a shared person's (a failed start's log tail and a host's paths stay in the server's log), and a reason no table knows
// leaves as `internal` or, for a prompt not sent, `failed`; a model's piece is redacted across its boundaries, so that the
// text that left is the saved message's, cut in pieces, with no character split; one instance belongs to one stream, so
// two streams, and two model calls in one stream, never mix; and the third argument `{ thread }` of `relayMessage` and
// `relayEvent` carries a conversation's label with no change for a caller that gives none.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { historyMessage } from '../../src/daemon/apps/run.js';
import { cleaner, relayEvent, relayMessage } from '../../src/daemon/cloud/channel-content.js';
import { SessionContent, type SaidEvent, type SessionHistoryMessage } from '../../src/daemon/cloud/session-content.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import type {
  AgreementOffer,
  AppPrompt,
  AppRunEvent,
  AppRunState,
  ConversationErrorReason,
  ConversationMessage,
  ModelDeltaEvent,
  ModelStartEvent,
  NotSent,
  StartedConversationEvent,
  ToolDoneEvent,
  WatchEvent,
} from '../../src/shared/protocol.js';

// A made-up secret: the redaction under test matches this exact text, whatever its shape, so it is plain and low in
// entropy rather than a key-like string, which a secret scanner would report as a leaked key. 25 characters.
const SECRET = 'fake-secret-fake-secret-0';
const secrets = (): readonly string[] => [SECRET];
const clean = cleaner(secrets);
const content = (): SessionContent => new SessionContent(clean, secrets);

/** How many characters of a text the redactor holds back: all of a secret but its last character. */
const HELD = SECRET.length - 1;
/** A text longer than any secret, so that most of it may leave at once. */
const FILLER_LENGTH = 40;
const FILLER = 'x'.repeat(FILLER_LENGTH);
/** The longest label a thread, a key or a send holds, and the first length that is too long. */
const LABEL_MAX = 64;
const OVER_LABEL = LABEL_MAX + 1;
/** A text over the 256 KB a text is cut at, and what is left of it when it is cut. */
const OVER_CAP_BYTES = 300_000;
const CAP_BYTES = 262_144;

const THREAD = 'week-42';
const AT = '2026-12-16T10:00:00.000Z';
/** A value no builder names: it must appear in nothing a builder writes. */
const MARK = 'zz-never-leaves';
/** Names every object has, which an event kind that is one of them must not be taken for. */
const OBJECT_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', ''];

// The sizes, counts and times the fixtures hold.
const OUT_SIZE = 10;
const IN_SIZE = 3;
const ESTIMATE_SECONDS = 4;
const TOTAL_STEPS = 3;
const ELAPSED_MS = 5;
const LEFT_MS = 9;
const DURATION_MS = 9;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function plant(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((each: unknown) => plant(each));
  if (!isObject(value)) return value;
  const entries = Object.entries(value).map(([key, each]): [string, unknown] => [key, plant(each)]);
  return { zzUnknown: MARK, ...Object.fromEntries(entries) };
}

/** `value` copied with a field no builder names (`zzUnknown`) in every object it holds, at every depth. */
const planted = <T>(value: T): T => plant(value) as T;

/** `value` without the fields `names`. */
const without = (value: object, ...names: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !names.includes(key)));

/** The `model_delta` events among `written`, of `call` when it is given. */
function deltasOf(written: readonly object[], call?: string): Record<string, unknown>[] {
  return written
    .map((each) => each as Record<string, unknown>)
    .filter((each) => each['type'] === 'model_delta' && (call === undefined || each['call'] === call));
}

/** The texts of the `model_delta` events among `written`, of `call` when it is given. */
function deltaTexts(written: readonly object[], call?: string): string[] {
  return deltasOf(written, call).map((each) => String(each['text']));
}

const typesOf = (written: readonly object[]): unknown[] =>
  written.map((each) => (each as Record<string, unknown>)['type']);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------------ the fixed sentences (R135)

/** What a sentence ends with when the reader can do nothing of their own: the owner alone can. */
const HELP = "the owner can find the cause in the server's own log, and anyone else should ask the owner";
const say = (what: string, action: string = HELP): string => `${what}; ${action}.`;

// The actions of the reasons whose reader can do something (fix round 2, N1): the words of the review, in plain words.
const SEND_AGAIN = 'send it again';
const START_AGAIN = 'start it again';
const NEW_CONVERSATION = 'start a new conversation';
const RELOAD = 'reload the page';
const WAIT_FOR_PROMPTS = 'wait until one of your held prompts is sent or an hour has passed';
const STOP_AND_START = 'the owner should stop the team and start it again';
const AGREE = 'agree to it where the page shows it, or ask the owner';
const THE_APPLICATION = "whoever made the application can find out why in the server's own log";

type ErrorReason = ConversationErrorReason | 'partly_up' | 'stopped' | 'licences_not_agreed';

/** What each reason of an `error` says happened: the type makes this table whole, as the code's. */
const ERROR_WHAT: Readonly<Record<ErrorReason, string>> = {
  bad_request: 'The application sent a request the server does not accept',
  unknown_recipe: 'A recipe the team needs was not found',
  unknown_team: 'The team was not found',
  unknown_image: 'An image the team needs was not found',
  prerequisite: 'A tool the server needs is missing and could not be installed',
  container_runtime: 'The server could not run its containers',
  model_fetch: 'A model could not be downloaded or checked',
  model_server: 'The model server did not start',
  engine: 'The model engine could not be made ready',
  image_build: 'An agent image could not be built',
  agent_start: 'An agent did not come online in time',
  unknown_handle: 'The application sent a message to an agent that is not on the channel',
  attachment_failed: 'A file could not be given to the agents, so nothing was posted',
  slow_reader: 'The stream was ended because the page read it too slowly',
  pending_full: 'An agent has too many unsaved messages, so nothing was posted',
  identity_in_use: 'The agent is already online or is being erased',
  memory_egress_forbidden: 'Saved memory may not be given to a cloud model, so the launch was refused',
  state_image_mismatch: 'Saved state belongs to another image',
  state_schema_changed: 'Saved state is of another schema',
  persist_mismatch: 'The team keeps its state differently from the channel that is running',
  state_inside_git_tree: "The server's state folder is in a place it may not be",
  files_space_in_use: "The team's saved files would land on a space that already holds files",
  module_refused: 'A module the team asks for was refused',
  module_unavailable: 'A module the team asks for could not be made ready',
  insufficient_resources: 'There is not enough free memory to start',
  budget_exceeded: 'The conversation reached its limit',
  restart_limit: 'An agent working on the conversation stopped too often',
  unknown_topic:
    'The application sent a message about a topic that no agent on the channel takes, so nothing was posted',
  not_awaiting: 'The application sent an answer to a conversation that is not waiting for one, so nothing was posted',
  api_invalid: "The application's agent does not describe its API as it must",
  api_version: "The application's agent describes its API in another major version than the application names",
  internal: 'The server failed unexpectedly',
  partly_up: 'Only part of the team is running, so nothing was started',
  stopped: 'The start was stopped',
  licences_not_agreed: 'A licence or notice has not been agreed to',
};

const NOT_SENT_WHAT: Readonly<Record<NotSent, string>> = {
  switch_off: "The website's switch is off, so the prompt was not sent",
  licences: 'A licence or notice has not been agreed to, so the prompt was not sent',
  module_off: 'A module the team needs is refused or not ready, so the prompt was not sent',
  no_memory: 'There is not enough free memory to start the team, so the prompt was not sent',
  too_many: 'Too many prompts are already held, so the prompt was not sent',
  partly_up: 'Only part of the team is running, so the prompt was not sent',
  stopped: 'The start was stopped, so the prompt was not sent',
  timeout: 'The start took too long, so the prompt was not sent',
  failed: 'The start failed, so the prompt was not sent',
};

/** The action of each reason that has one of its own: every other says the default, {@link HELP}. */
const ERROR_ACTION: Readonly<Partial<Record<ErrorReason, string>>> = {
  bad_request: THE_APPLICATION,
  unknown_handle: THE_APPLICATION,
  unknown_topic: THE_APPLICATION,
  not_awaiting: THE_APPLICATION,
  slow_reader: RELOAD,
  budget_exceeded: NEW_CONVERSATION,
  partly_up: STOP_AND_START,
  stopped: START_AGAIN,
  licences_not_agreed: AGREE,
};
const NOT_SENT_ACTION: Readonly<Partial<Record<NotSent, string>>> = {
  licences: AGREE,
  too_many: WAIT_FOR_PROMPTS,
  partly_up: STOP_AND_START,
  stopped: SEND_AGAIN,
  timeout: SEND_AGAIN,
};
const errorSentence = (reason: ErrorReason): string => say(ERROR_WHAT[reason], ERROR_ACTION[reason]);
const notSentSentence = (reason: NotSent): string => say(NOT_SENT_WHAT[reason], NOT_SENT_ACTION[reason]);

const UNKNOWN_SENTENCE = say('The server reported a failure that is not described here');
const AGENT_LEFT_SENTENCE = say('An agent left the channel');

/** The reasons an `error` of the channel's own stream may carry: the conversation's, none of the launch's. */
const CONVERSATION_REASONS = Object.keys(ERROR_WHAT).filter(
  (reason) => !['partly_up', 'stopped', 'licences_not_agreed'].includes(reason),
) as ConversationErrorReason[];

/** What the daemon says of a failed start: a message, a log's path on the host and the log's last lines. */
const HOST_PATH = '/Users/x/l.log';
const LOG_WORDS = 'user-7: private words from the log tail';
/** `streamDetail` of an `AgentStartFailed` (server.ts): the message, and the container's log tail after it. */
const START_FAILURE = `agent hewo-1 did not come online: container exited with code 1 before coming online; its log: ${HOST_PATH}:\n${LOG_WORDS}`;
/** The words that must be in no detail of a session key's stream, whatever the daemon wrote there. */
const DAEMON_WORDS = [
  HOST_PATH,
  'l.log',
  'user-7',
  'private words',
  'log tail',
  'container exited',
  'before coming online',
];

// ------------------------------------------------------------------ fixtures

const MESSAGE: ConversationMessage = {
  id: 'm-2',
  channel: 'app-chat',
  from: 'hewo-1',
  to: 'alice',
  kind: 'output',
  text: `the key is ${SECRET}`,
  at: AT,
  conversation: 'm-1',
  user: 'alice',
  thread: THREAD,
  asks: true,
  topic: 'build',
  key: 'send-7',
  files: [{ id: 'f1', name: 'out.png', size: OUT_SIZE, sha256: 'ab' }],
  attachments: [{ path: '/channel/upload-0123456789abcdef/in.txt', size: IN_SIZE, sha256: 'cd' }],
  approved: { approval: 'a', module: 'm', tool: 't', arguments: '{}', outcome: { ok: true, result: 'private result' } },
  redelivered: { savedAt: AT, originalConversation: 'm-0', originalMessage: 'm-0' },
  restarted: { attempt: 1 },
  call: {
    id: 'k-1',
    role: 'gather',
    context: { from: 'alice', text: 'ctx' },
    requests: [{ to: 'b-1', text: 'q?' }],
    answers: [{ from: 'b-1', outcome: 'answered', text: 'a!' }],
  },
};

/** What a session key's stream carries of MESSAGE: `thread`, and no `approved`, `key`, `redelivered`, `restarted` or path. */
const MESSAGE_WRITTEN = {
  id: 'm-2',
  from: 'hewo-1',
  to: 'alice',
  kind: 'output',
  text: 'the key is [redacted]',
  at: AT,
  conversation: 'm-1',
  user: 'alice',
  thread: THREAD,
  asks: true,
  topic: 'build',
  call: {
    id: 'k-1',
    role: 'gather',
    context: { from: 'alice', text: 'ctx' },
    requests: [{ to: 'b-1', text: 'q?' }],
    answers: [{ from: 'b-1', outcome: 'answered', text: 'a!' }],
  },
  files: [{ name: 'out.png', size: OUT_SIZE, sha256: 'ab' }],
  attachments: [{ name: 'in.txt', size: IN_SIZE, sha256: 'cd' }],
};

const LABELLED = { handle: 'a-1', conversation: 'm-1', thread: THREAD } as const;

const MODEL_START: ModelStartEvent = { type: 'model_start', ...LABELLED, call: 'c-1', model: 'chat-model' };
const TOOL_DONE: ToolDoneEvent = {
  type: 'tool_done',
  ...LABELLED,
  call: 't-1',
  module: 'web',
  tool: 'search',
  at: AT,
  durationMs: DURATION_MS,
  outcome: 'ok',
};

interface Kind {
  readonly name: string;
  readonly event: WatchEvent;
  readonly written: object;
}

/** Each kind `GET /v1/channel` writes to a session key, as the daemon makes it with a `thread`, and what is written. */
const WATCHED: readonly Kind[] = [
  {
    name: 'message',
    event: { type: 'message', message: MESSAGE },
    written: { type: 'message', message: MESSAGE_WRITTEN },
  },
  { name: 'model_start', event: MODEL_START, written: { ...MODEL_START } },
  {
    name: 'model_done',
    event: { type: 'model_done', ...LABELLED, call: 'c-1', outcome: 'ok', model: 'chat-model' },
    written: { type: 'model_done', ...LABELLED, call: 'c-1', outcome: 'ok', model: 'chat-model' },
  },
  {
    name: 'tool_start',
    event: {
      type: 'tool_start',
      ...LABELLED,
      call: 't-1',
      module: 'web',
      tool: 'search',
      summary: `q=${SECRET}`,
      at: AT,
      estimateSeconds: ESTIMATE_SECONDS,
      firstRunHere: true,
      rung: 'deep-search-2',
    },
    written: {
      type: 'tool_start',
      ...LABELLED,
      call: 't-1',
      module: 'web',
      tool: 'search',
      summary: 'q=[redacted]',
      at: AT,
      estimateSeconds: ESTIMATE_SECONDS,
      rung: 'deep-search-2',
    },
  },
  {
    name: 'tool_progress',
    event: {
      type: 'tool_progress',
      ...LABELLED,
      call: 't-1',
      module: 'web',
      tool: 'search',
      step: 1,
      total: TOTAL_STEPS,
      elapsedMs: ELAPSED_MS,
      leftMs: LEFT_MS,
      at: AT,
    },
    written: {
      type: 'tool_progress',
      ...LABELLED,
      call: 't-1',
      module: 'web',
      tool: 'search',
      step: 1,
      total: TOTAL_STEPS,
      elapsedMs: ELAPSED_MS,
      leftMs: LEFT_MS,
      at: AT,
    },
  },
  { name: 'tool_done', event: TOOL_DONE, written: { ...TOOL_DONE } },
  {
    name: 'agent_joined',
    event: { type: 'agent_joined', agent: 'a-1' },
    written: { type: 'agent_joined', agent: 'a-1' },
  },
  {
    name: 'agent_left',
    event: { type: 'agent_left', agent: 'a-1', detail: `stopped ${SECRET}` },
    written: { type: 'agent_left', agent: 'a-1', detail: AGENT_LEFT_SENTENCE },
  },
  {
    name: 'error',
    event: { type: 'error', reason: 'internal', detail: `boom ${SECRET}` },
    written: { type: 'error', reason: 'internal', detail: errorSentence('internal') },
  },
];

const NAMING_A_THREAD = ['model_start', 'model_done', 'tool_start', 'tool_progress', 'tool_done'];
const NAMING_NONE = ['agent_joined', 'agent_left', 'error'];
const kindsNamed = (names: readonly string[]): readonly Kind[] => WATCHED.filter((each) => names.includes(each.name));

const RUN: AppRunState = {
  app: 'chat',
  team: 'chat-team',
  channel: 'app-chat',
  up: true,
  roster: [{ member: 'hewo', entry: true, model: 'chat-model' }],
  tools: [{ module: 'image_generation', tool: 'generate', model: 'fast-model', rungs: ['fast', 'best'] }],
  agents: [{ handle: 'hewo-1', member: 'hewo' }],
};

/** A notice far over the 256 KB a text is cut at: copied whole it still hashes to the digest the daemon recorded. */
const NOTICE_TEXT = `A pack's notice, kept whole. ${'x'.repeat(OVER_CAP_BYTES)}`;
const LISTS = {
  licences: [
    {
      id: 'apache-2.0',
      models: [{ id: 'chat-model', source: 'https://example.org/LICENSE', fingerprint: 'f'.repeat(LABEL_MAX) }],
    },
  ],
  notices: [{ pack: 'image_generation', text: NOTICE_TEXT, fingerprint: 'e'.repeat(LABEL_MAX) }],
};
const AGREEMENT: AgreementOffer = { ...LISTS, digest: sha256(canonicalJson(LISTS)) };

/** A message of the owner's conversation, which a shared person's streams must never carry. */
const OWNERS_MESSAGE: ConversationMessage = {
  ...MESSAGE,
  text: 'the owner private words',
  user: 'owner-user',
  conversation: 'm-owner',
};

// ------------------------------------------------------------------ the builders' third argument

describe('relayMessage and relayEvent, the third argument { thread } (T7a)', () => {
  it('gives, without the argument and with one that asks for none, the bytes the builders gave before it', () => {
    // Pinned from the builders as they were before the argument, the order of the keys too.
    expect(JSON.stringify(relayEvent(MODEL_START, clean))).toBe(
      '{"event":{"type":"model_start","handle":"a-1","conversation":"m-1","call":"c-1","model":"chat-model"},"conversation":"m-1"}',
    );
    expect(JSON.stringify(relayEvent(TOOL_DONE, clean))).toBe(
      `{"event":{"type":"tool_done","handle":"a-1","conversation":"m-1","call":"t-1","module":"web","tool":"search","at":"${AT}","durationMs":${String(DURATION_MS)},"outcome":"ok"},"conversation":"m-1"}`,
    );
    expect(JSON.stringify(relayMessage(MESSAGE, clean))).toBe(
      `{"message":{"id":"m-2","from":"hewo-1","to":"alice","kind":"output","text":"the key is [redacted]","at":"${AT}","conversation":"m-1","user":"alice","asks":true,"topic":"build","call":{"id":"k-1","role":"gather","context":{"from":"alice","text":"ctx"},"requests":[{"to":"b-1","text":"q?"}],"answers":[{"from":"b-1","outcome":"answered","text":"a!"}]},"files":[{"name":"out.png","size":${String(OUT_SIZE)},"sha256":"ab"}],"attachments":[{"name":"in.txt","size":${String(IN_SIZE)},"sha256":"cd"}]},"conversation":"m-1","user":"alice","id":"m-2","asks":true}`,
    );
    WATCHED.filter((each) => each.name !== 'message').forEach(({ name, event }) => {
      const plain = JSON.stringify(relayEvent(event, clean));
      expect(JSON.stringify(relayEvent(event, clean, {})), name).toBe(plain);
      expect(JSON.stringify(relayEvent(event, clean, { thread: false })), name).toBe(plain);
      expect(plain, name).not.toContain(THREAD);
    });
    const plain = JSON.stringify(relayMessage(MESSAGE, clean));
    expect(JSON.stringify(relayMessage(MESSAGE, clean, {}))).toBe(plain);
    expect(JSON.stringify(relayMessage(MESSAGE, clean, { thread: false }))).toBe(plain);
    expect(plain).not.toContain(THREAD);
  });

  it('carries the thread on a message and on each of the five kinds that name one', () => {
    expect(relayMessage(MESSAGE, clean, { thread: true })?.message['thread']).toBe(THREAD);
    kindsNamed(NAMING_A_THREAD).forEach(({ name, event }) => {
      expect(relayEvent(event, clean, { thread: true })?.event['thread'], name).toBe(THREAD);
    });
  });

  it('changes nothing else: the output with the thread taken out is the output without the argument', () => {
    kindsNamed(NAMING_A_THREAD).forEach(({ name, event }) => {
      const { thread, ...rest } = relayEvent(event, clean, { thread: true })?.event ?? {};
      expect(thread, name).toBe(THREAD);
      expect(rest, name).toEqual(relayEvent(event, clean)?.event);
    });
    const { thread, ...rest } = relayMessage(MESSAGE, clean, { thread: true })?.message ?? {};
    expect(thread).toBe(THREAD);
    expect(rest).toEqual(relayMessage(MESSAGE, clean)?.message);
  });

  it('carries no thread on a kind that names none, whatever the input holds', () => {
    kindsNamed(NAMING_NONE).forEach(({ name, event }) => {
      const given = { ...event, thread: THREAD } as WatchEvent;
      expect(relayEvent(given, clean, { thread: true })?.event, name).toEqual(relayEvent(event, clean)?.event);
    });
  });

  it('carries a thread only when it is a label: 1 to 64 of A-Z a-z 0-9 _ -', () => {
    const labels = [THREAD, 'a', 'A_b-9', 'x'.repeat(LABEL_MAX)];
    const refused = ['', 'week 42', 'é', 'x'.repeat(OVER_LABEL), 'a/b', 'a.b', '42\n'];
    labels.forEach((thread) => {
      expect(relayMessage({ ...MESSAGE, thread }, clean, { thread: true })?.message['thread']).toBe(thread);
      expect(relayEvent({ ...MODEL_START, thread }, clean, { thread: true })?.event['thread']).toBe(thread);
    });
    refused.forEach((thread) => {
      expect(relayMessage({ ...MESSAGE, thread }, clean, { thread: true })?.message, thread).not.toHaveProperty(
        'thread',
      );
      expect(relayEvent({ ...MODEL_START, thread }, clean, { thread: true })?.event, thread).not.toHaveProperty(
        'thread',
      );
    });
    const notText: unknown[] = [{ x: 1 }, true, null, ['a']];
    notText.forEach((thread) => {
      expect(relayMessage({ ...MESSAGE, thread }, clean, { thread: true })?.message).not.toHaveProperty('thread');
      expect(
        relayEvent({ ...MODEL_START, thread } as unknown as WatchEvent, clean, { thread: true })?.event,
      ).not.toHaveProperty('thread');
    });
  });

  it('writes no thread key at all for an event or a message that has none', () => {
    const unlabelled = without(MODEL_START, 'thread') as unknown as WatchEvent;
    expect(Object.keys(relayEvent(unlabelled, clean, { thread: true })?.event ?? {})).toEqual([
      'type',
      'handle',
      'conversation',
      'call',
      'model',
    ]);
    expect(relayMessage(without(MESSAGE, 'thread'), clean, { thread: true })?.message).not.toHaveProperty('thread');
  });
});

// ------------------------------------------------------------------ watched: GET /v1/channel

describe('SessionContent.watched: each event of GET /v1/channel', () => {
  it.each(WATCHED)('writes a $name field by field, with its thread and its texts redacted', ({ event, written }) => {
    expect(content().watched(event)).toEqual([written]);
  });

  it.each(WATCHED)(
    'writes a $name with a field nobody named, at any depth, exactly as without it (a planted field fails)',
    ({ event, written }) => {
      const out = content().watched(planted(event));
      expect(out).toEqual([written]);
      expect(JSON.stringify(out)).not.toContain(MARK);
    },
  );

  it("writes an object of its own, never the daemon's", () => {
    WATCHED.forEach(({ name, event }) => {
      const [out] = content().watched(event);
      expect(out, name).toBeDefined();
      expect(out, name).not.toBe(event);
    });
  });

  it('writes nothing of a kind the daemon adds tomorrow, nor of one named as an object has the name, and counts each', () => {
    const c = content();
    const tomorrow = { type: 'zz_new_kind', channel: 'app-chat', text: MARK } as unknown as WatchEvent;
    expect(c.watched(tomorrow)).toEqual([]);
    expect(c.dropped).toBe(1);
    OBJECT_NAMES.forEach((type) => {
      expect(c.watched({ type } as unknown as WatchEvent), type).toEqual([]);
    });
    expect(c.dropped).toBe(1 + OBJECT_NAMES.length);
  });

  it("writes nothing of the channel's own watching line, and does not count it", () => {
    const c = content();
    expect(c.watched({ type: 'watching', channel: 'app-chat', agents: ['hewo-1'] })).toEqual([]);
    expect(c.dropped).toBe(0);
  });

  it('refuses a message the channel never writes the shape of, and counts it', () => {
    const c = content();
    const shouting = { type: 'message', message: { ...MESSAGE, kind: 'shout' } } as unknown as WatchEvent;
    expect(c.watched(shouting)).toEqual([]);
    expect(c.dropped).toBe(1);
  });

  it('carries no thread that is not a label, on a message and on a call event alike', () => {
    const c = content();
    expect(c.watched({ ...MODEL_START, thread: 'week 42' })[0]).not.toHaveProperty('thread');
    const [message] = c.watched({ type: 'message', message: { ...MESSAGE, thread: 'a b' } });
    expect(JSON.stringify(message)).not.toContain('a b');
  });
});

describe("SessionContent.watched: a model's pieces", () => {
  const delta = (call: string, text: string, extra: Record<string, unknown> = {}): WatchEvent => ({
    type: 'model_delta',
    handle: 'a-1',
    conversation: 'm-1',
    thread: THREAD,
    call,
    seq: 0,
    part: 'text',
    text,
    ...extra,
  });
  const done = (call: string, thread: string = THREAD, handle = 'a-1'): WatchEvent => ({
    type: 'model_done',
    handle,
    conversation: 'm-1',
    thread,
    call,
    outcome: 'ok',
    model: 'chat-model',
  });

  it('writes a piece as { type, handle, call, part, text, thread } and no other field', () => {
    const c = content();
    const text = `${FILLER}${FILLER}`;
    expect(c.watched(planted(delta('c-1', text)))).toEqual([
      { type: 'model_delta', handle: 'a-1', call: 'c-1', part: 'text', text: text.slice(0, -HELD), thread: THREAD },
    ]);
  });

  it('writes no thread on a piece of a conversation that has none', () => {
    const c = content();
    const bare = {
      type: 'model_delta',
      handle: 'a-1',
      conversation: 'm-1',
      call: 'c-1',
      seq: 0,
      part: 'text',
      text: FILLER,
    };
    expect(c.watched(bare as ModelDeltaEvent)).toEqual([
      { type: 'model_delta', handle: 'a-1', call: 'c-1', part: 'text', text: FILLER.slice(0, -HELD) },
    ]);
  });

  it("writes no thread on a piece, or at a call's end, that is not a label", () => {
    const c = content();
    const piece = c.watched(delta('c-1', FILLER, { thread: 'week 42' }));
    expect(piece).toHaveLength(1);
    expect(piece[0]).not.toHaveProperty('thread');
    c.watched(delta('c-2', 'AAA fake-secret-fa', { thread: 'week 42' }));
    const ending = c.watched(done('c-2', 'week 42'));
    expect(typesOf(ending)).toEqual(['model_delta', 'model_done']);
    expect(ending[0]).not.toHaveProperty('thread');
    expect(ending[1]).not.toHaveProperty('thread');
  });

  it("writes nothing of a reasoning piece or of a tool call's arguments, and does not count them", () => {
    const c = content();
    expect(c.watched(delta('c-1', `thinking ${MARK} ${FILLER}`, { part: 'thinking' }))).toEqual([]);
    expect(
      c.watched(delta('c-1', `{"q":"${MARK}${FILLER}"}`, { part: 'tool_args', index: 0, name: 'search' })),
    ).toEqual([]);
    expect(typesOf(c.watched(done('c-1')))).toEqual(['model_done']);
    expect(c.dropped).toBe(0);
  });

  it("redacts a secret split over two pieces, and writes the held end at that call's model_done, before it", () => {
    const c = content();
    // 18 characters: fewer than the 24 held back, so none leaves; then 34, of which the 4 before the secret may.
    expect(c.watched(delta('c-1', 'AAA fake-secret-fa'))).toEqual([]);
    const second = c.watched(delta('c-1', 'ke-secret-0 AAA2'));
    expect(deltaTexts(second)).toEqual(['AAA ']);
    const ending = c.watched(done('c-1'));
    expect(typesOf(ending)).toEqual(['model_delta', 'model_done']);
    expect(ending[0]).toEqual({
      type: 'model_delta',
      handle: 'a-1',
      call: 'c-1',
      part: 'text',
      text: '[redacted] AAA2',
      thread: THREAD,
    });
    expect(ending[1]).toEqual(expect.objectContaining({ type: 'model_done', call: 'c-1' }));
    expect(`${deltaTexts(second).join('')}${deltaTexts(ending).join('')}`).toBe('AAA [redacted] AAA2');
  });

  it('writes the end of a call that has not ended at its model_done and at no other time: the class has no end of its own', () => {
    const c = content();
    const written = [...c.watched(delta('c-1', 'AAA fake-secret-fa')), ...c.watched(delta('c-1', 'ke-secret-0 AAA2'))];
    // No model_done has come: what is held is not written, and it holds all of the secret. What T7 does when a stream
    // closes is T7's to test (it drops the instance without a flush); here the instance has nothing to flush with.
    expect(deltaTexts(written)).toEqual(['AAA ']);
    expect(JSON.stringify(written)).not.toContain('fake-secret');
    expect(JSON.stringify(written)).not.toContain('AAA2');
  });

  it("does not write the end of one call at another call's model_done, nor twice", () => {
    const c = content();
    c.watched(delta('c-1', 'AAA fake-secret-fa'));
    expect(deltaTexts(c.watched(done('c-2')))).toEqual([]);
    // What is held is all of 'AAA fake-secret-fa': its end is the front of the secret, redacted as such.
    expect(deltaTexts(c.watched(done('c-1')))).toEqual(['AAA [redacted]']);
    expect(deltaTexts(c.watched(done('c-1')))).toEqual([]);
  });

  it("keeps two model calls at once in one stream apart: each call's text, thread and end are its own", () => {
    const c = content();
    const a = (text: string): WatchEvent => delta('c-a', text, { thread: 'thread-a' });
    const b = (text: string): WatchEvent => delta('c-b', text, { thread: 'thread-b', handle: 'b-1' });
    const out: object[] = [];
    out.push(...c.watched(a('AAA fake-secret-fa')), ...c.watched(b('BBB fake-secret-fake')));
    expect(out).toEqual([]);
    out.push(...c.watched(a('ke-secret-0 AAA2')));
    expect(deltaTexts(out, 'c-a')).toEqual(['AAA ']);
    expect(deltaTexts(out, 'c-b')).toEqual([]);
    out.push(...c.watched(b('-secret-0 BBB2')));
    expect(deltaTexts(out, 'c-b')).toEqual(['BBB ']);
    const endA = c.watched(done('c-a', 'thread-a'));
    // B's end is not written at A's end.
    expect(deltaTexts(endA)).toEqual(['[redacted] AAA2']);
    expect(endA[0]).toEqual({
      type: 'model_delta',
      handle: 'a-1',
      call: 'c-a',
      part: 'text',
      text: '[redacted] AAA2',
      thread: 'thread-a',
    });
    const endB = c.watched(done('c-b', 'thread-b', 'b-1'));
    expect(endB[0]).toEqual({
      type: 'model_delta',
      handle: 'b-1',
      call: 'c-b',
      part: 'text',
      text: '[redacted] BBB2',
      thread: 'thread-b',
    });
    out.push(...endA, ...endB);
    expect(deltaTexts(out, 'c-a').join('')).toBe('AAA [redacted] AAA2');
    expect(deltaTexts(out, 'c-b').join('')).toBe('BBB [redacted] BBB2');
  });

  it("keeps two streams at once apart, though both name the same call: a half of a secret is never joined to another's", () => {
    const first = content();
    const second = content();
    expect(first.watched(delta('c-1', 'x fake-secret-fa'))).toEqual([]);
    // Were the state shared, this piece would complete the secret and let the first stream's words out into this one.
    expect(second.watched(delta('c-1', 'ke-secret-0 y'))).toEqual([]);
    expect(deltaTexts(first.watched(done('c-1')))).toEqual(['x [redacted]']);
    expect(deltaTexts(second.watched(done('c-1')))).toEqual(['[redacted] y']);
  });

  it('counts for its own stream alone', () => {
    const first = content();
    const second = content();
    first.watched({ type: 'zz_new_kind' } as unknown as WatchEvent);
    expect(first.dropped).toBe(1);
    expect(second.dropped).toBe(0);
  });

  it('shows a word that begins like the secret as the saved message does: the live text and the saved text end the same', () => {
    const c = content();
    const word = `fake-${'n'.repeat(HELD)}`;
    const written = [
      ...c.watched(delta('c-1', `the ${word.slice(0, 5 + 1)}`)),
      ...c.watched(delta('c-1', word.slice(6))),
    ];
    written.push(
      ...c.watched(delta('c-1', ' and more text after it, longer than a secret')),
      ...c.watched(done('c-1')),
    );
    const text = deltaTexts(written).join('');
    expect(text).toBe(clean(`the ${word} and more text after it, longer than a secret`));
    expect(text).toContain(word);
    expect(text).not.toContain('[redacted]');
  });

  it('writes the first piece of a text that begins with the second half of a secret as the saved message does', () => {
    const c = content();
    const whole = `ret-0 is the end of a key, then ${FILLER}${FILLER}`;
    // The first cut falls inside the half: nothing of it may leave until the whole of it is in view.
    const written = [
      ...c.watched(delta('c-1', 'ret')),
      ...c.watched(delta('c-1', whole.slice(3))),
      ...c.watched(done('c-1')),
    ];
    expect(deltaTexts(written).join('')).toBe(clean(whole));
    expect(deltaTexts(written).join('')).toBe(`[redacted] is the end of a key, then ${FILLER}${FILLER}`);
  });

  it('never splits a character of two code units over two pieces', () => {
    const c = content();
    const emoji = '\u{1F600}';
    const whole = emoji.repeat(FILLER_LENGTH);
    const written = [
      ...c.watched(delta('c-1', whole.slice(0, 2 * HELD + 1))),
      ...c.watched(delta('c-1', whole.slice(2 * HELD + 1))),
      ...c.watched(done('c-1')),
    ];
    const pieces = deltaTexts(written);
    expect(pieces.length).toBeGreaterThan(1);
    pieces.forEach((piece) => {
      expect(Buffer.from(piece, 'utf8').toString('utf8'), 'a piece with a lone half of a character').toBe(piece);
    });
    expect(pieces.join('')).toBe(whole);
  });

  it('reads the secrets when it writes, not when it was made', () => {
    let held: readonly string[] = [];
    const c = new SessionContent(
      cleaner(() => held),
      () => held,
    );
    expect(deltaTexts(c.watched(delta('c-1', 'keep this: later-secret'))).join('')).toBe('keep this: later-secret');
    held = ['later-secret'];
    // 49 characters, of which the last 11 (one fewer than the new secret) are held back.
    expect(deltaTexts(c.watched(delta('c-1', ' and later-secret again, with more words after it')))).toEqual([
      ' and [redacted] again, with more wor',
    ]);
  });
});

// ------------------------------------------------------------------ no detail of the daemon's own words (R135)

describe("no detail of the daemon's own words leaves a session key's streams (R135)", () => {
  /** What the daemon says of a team start: its error, and the container's log tail after it. */
  const failed = (reason: Exclude<ErrorReason, 'licences_not_agreed'> = 'agent_start'): AppRunEvent =>
    ({ type: 'error', reason, detail: START_FAILURE }) as AppRunEvent;

  const noDaemonWords = (written: unknown): void => {
    const text = JSON.stringify(written);
    DAEMON_WORDS.forEach((word) => {
      expect(text, word).not.toContain(word);
    });
    expect(text, 'a path').not.toContain('/');
  };

  it('writes a launch error, as the start of a team with a log tail makes it, as its sentence alone', () => {
    const out = content().launch(failed());
    expect(out).toEqual({ type: 'error', reason: 'agent_start', detail: errorSentence('agent_start') });
    noDaemonWords(out);
  });

  it("writes a phase with no detail, whatever the host said in it: a folder, a count of the owner's records, a log", () => {
    const lines = [
      `kept results: 3 records, 12 MB, in ${HOST_PATH}`,
      'hewo-1 already online on app-chat',
      LOG_WORDS,
      '',
    ];
    lines.forEach((detail) => {
      const out = content().launch({ type: 'phase', phase: 'kept_results', detail });
      expect(out, detail).toEqual({ type: 'phase', phase: 'kept_results', detail: '' });
    });
    expect(content().said({ type: 'start', event: { type: 'phase', phase: 'agent', detail: HOST_PATH } })).toEqual({
      type: 'start',
      event: { type: 'phase', phase: 'agent', detail: '' },
    });
  });

  it('writes the failed start of the send stream, and what it carries, as sentences alone', () => {
    const c = content();
    const outs = [
      c.said({ type: 'start', event: failed() }),
      c.said({ type: 'error', reason: 'agent_start', detail: START_FAILURE }),
      c.said({ type: 'not_sent', reason: 'failed', detail: START_FAILURE }),
      c.prompt({ key: 'send-7', text: 'hello', state: 'not_sent', reason: 'failed', detail: START_FAILURE }),
      ...c.watched({ type: 'error', reason: 'agent_start', detail: START_FAILURE }).map((each) => each),
      ...c.watched({ type: 'agent_left', agent: 'hewo-1', detail: START_FAILURE }).map((each) => each),
    ];
    noDaemonWords(outs);
    expect(outs).toHaveLength(['start', 'error', 'not_sent', 'prompt', 'error', 'agent_left'].length);
  });

  it.each(Object.keys(ERROR_WHAT).filter((reason) => reason !== 'licences_not_agreed'))(
    'writes the launch error %s as its sentence',
    (reason) => {
      expect(content().launch(failed(reason as Exclude<ErrorReason, 'licences_not_agreed'>))).toEqual({
        type: 'error',
        reason,
        detail: errorSentence(reason as ErrorReason),
      });
    },
  );

  it.each(CONVERSATION_REASONS)("writes the send stream's error %s, and the channel's, as its sentence", (reason) => {
    const sentence = errorSentence(reason);
    expect(content().said({ type: 'error', reason, detail: START_FAILURE })).toEqual({
      type: 'error',
      reason,
      detail: sentence,
    });
    expect(content().watched({ type: 'error', reason, detail: START_FAILURE })).toEqual([
      { type: 'error', reason, detail: sentence },
    ]);
  });

  it.each(Object.keys(NOT_SENT_WHAT))('writes not_sent %s, and a prompt not sent for it, as its sentence', (reason) => {
    const notSent = reason as NotSent;
    expect(content().said({ type: 'not_sent', reason: notSent, detail: START_FAILURE })).toEqual({
      type: 'not_sent',
      reason,
      detail: notSentSentence(notSent),
    });
    expect(
      content().prompt({ key: 'send-7', text: 'hello', state: 'not_sent', reason: notSent, detail: START_FAILURE }),
    ).toEqual({ key: 'send-7', text: 'hello', state: 'not_sent', reason, detail: notSentSentence(notSent) });
  });

  it("writes a licence refusal with its agreement and the sentence, not the daemon's words", () => {
    const out = content().launch({
      type: 'error',
      reason: 'licences_not_agreed',
      detail: START_FAILURE,
      agreement: AGREEMENT,
    });
    expect(out).toEqual({
      type: 'error',
      reason: 'licences_not_agreed',
      detail: errorSentence('licences_not_agreed'),
      agreement: AGREEMENT,
    });
  });

  it('says each reason in a sentence of its own: one sentence, of words, with what to do', () => {
    const sentences = [
      ...(Object.keys(ERROR_WHAT) as ErrorReason[]).map(errorSentence),
      ...(Object.keys(NOT_SENT_WHAT) as NotSent[]).map(notSentSentence),
    ];
    expect(new Set(Object.values(ERROR_WHAT)).size).toBe(Object.values(ERROR_WHAT).length);
    expect(new Set(Object.values(NOT_SENT_WHAT)).size).toBe(Object.values(NOT_SENT_WHAT).length);
    [...sentences, UNKNOWN_SENTENCE, AGENT_LEFT_SENTENCE].forEach((each) => {
      expect(each).toMatch(/^[A-Z][^.]*; [^.;]+\.$/);
      expect(each).not.toContain('/');
    });
  });

  // One action to each reason whose reader can do something (N1): the words are the review's, and "ask the owner" stays
  // where the owner alone can act.
  const actions: readonly { readonly kind: string; readonly reason: string; readonly action: string }[] = [
    { kind: 'not_sent', reason: 'too_many', action: WAIT_FOR_PROMPTS },
    { kind: 'error', reason: 'slow_reader', action: RELOAD },
    { kind: 'not_sent', reason: 'timeout', action: SEND_AGAIN },
    { kind: 'not_sent', reason: 'stopped', action: SEND_AGAIN },
    { kind: 'error', reason: 'stopped', action: START_AGAIN },
    { kind: 'error', reason: 'budget_exceeded', action: NEW_CONVERSATION },
    { kind: 'error', reason: 'not_awaiting', action: THE_APPLICATION },
    { kind: 'error', reason: 'unknown_topic', action: THE_APPLICATION },
    { kind: 'error', reason: 'unknown_handle', action: THE_APPLICATION },
    { kind: 'error', reason: 'bad_request', action: THE_APPLICATION },
    { kind: 'error', reason: 'partly_up', action: STOP_AND_START },
    { kind: 'not_sent', reason: 'partly_up', action: STOP_AND_START },
    { kind: 'error', reason: 'licences_not_agreed', action: AGREE },
    { kind: 'not_sent', reason: 'licences', action: AGREE },
  ];

  it.each(actions)('tells the reader of $kind $reason what to do: $action', ({ kind, reason, action }) => {
    const out =
      kind === 'error'
        ? content().said({ type: 'error', reason: reason as ConversationErrorReason, detail: START_FAILURE })
        : content().said({ type: 'not_sent', reason: reason as NotSent, detail: START_FAILURE });
    const detail = (out as { detail: string }).detail;
    expect(detail.endsWith(`; ${action}.`), detail).toBe(true);
    // "Ask the owner" only where the owner alone can do something, or where the reader may agree first.
    if (![STOP_AND_START, AGREE].includes(action)) expect(detail).not.toContain('ask the owner');
    // And the launch stream says the same of the same reason (a launch's own reasons: partly_up, stopped, licences).
    if (kind === 'error' && ['partly_up', 'stopped'].includes(reason)) {
      expect(content().launch({ type: 'error', reason, detail: START_FAILURE } as AppRunEvent)).toEqual({
        type: 'error',
        reason,
        detail,
      });
    }
  });

  it('keeps the owner as the one to ask for every other reason, as the one sentence true for either reader', () => {
    const own = (reason: string, table: Readonly<Record<string, string | undefined>>): boolean => reason in table;
    (Object.keys(ERROR_WHAT) as ErrorReason[])
      .filter((reason) => !own(reason, ERROR_ACTION))
      .forEach((reason) => {
        expect(errorSentence(reason), reason).toMatch(
          /; the owner can find the cause in the server's own log, and anyone else should ask the owner\.$/,
        );
      });
    (Object.keys(NOT_SENT_WHAT) as NotSent[])
      .filter((reason) => !own(reason, NOT_SENT_ACTION))
      .forEach((reason) => {
        expect(notSentSentence(reason), reason).toMatch(
          /; the owner can find the cause in the server's own log, and anyone else should ask the owner\.$/,
        );
      });
    expect(UNKNOWN_SENTENCE.endsWith(`; ${HELP}.`)).toBe(true);
    expect(AGENT_LEFT_SENTENCE.endsWith(`; ${HELP}.`)).toBe(true);
  });

  // A reason no table knows: the sentence for it, and the reason written as `internal` (an error) or `failed` (a prompt
  // not sent), never the word itself, which the page's own lookup of a reason would not find (N2).
  const UNKNOWN_REASONS: readonly unknown[] = ['zz_new_reason', ...OBJECT_NAMES, 42, null, undefined, {}, ['internal']];

  it.each(UNKNOWN_REASONS.map((reason) => [reason]))(
    'writes a reason it does not know, %j, as internal and failed, with the sentence',
    (reason) => {
      const c = content();
      const given = { reason, detail: START_FAILURE };
      const error = { type: 'error', reason: 'internal', detail: UNKNOWN_SENTENCE };
      const notSent = { type: 'not_sent', reason: 'failed', detail: UNKNOWN_SENTENCE };
      expect(c.launch({ type: 'error', ...given } as unknown as AppRunEvent)).toEqual(error);
      expect(c.said({ type: 'error', ...given } as unknown as StartedConversationEvent)).toEqual(error);
      expect(c.said({ type: 'not_sent', ...given } as unknown as StartedConversationEvent)).toEqual(notSent);
      expect(c.watched({ type: 'error', ...given } as unknown as WatchEvent)).toEqual([error]);
      const prompt = { key: 'k', text: 't', state: 'not_sent', ...given } as unknown as AppPrompt;
      expect(c.prompt(prompt)).toEqual({
        key: 'k',
        text: 't',
        state: 'not_sent',
        reason: 'failed',
        detail: UNKNOWN_SENTENCE,
      });
    },
  );

  it('writes a reason it does not know on a prompt with no detail as failed too, and adds none to a held prompt', () => {
    const unknown = { key: 'k', text: 't', state: 'not_sent', reason: '__proto__' } as unknown as AppPrompt;
    expect(content().prompt(unknown)).toEqual({ key: 'k', text: 't', state: 'not_sent', reason: 'failed' });
    expect(content().prompt({ key: 'k', text: 't', state: 'held' })).toEqual({ key: 'k', text: 't', state: 'held' });
  });

  it('writes the sentence and the reason failed for a prompt that has a detail and no reason, and none for one with no detail', () => {
    expect(content().prompt({ key: 'k', text: 't', state: 'not_sent', detail: START_FAILURE })).toEqual({
      key: 'k',
      text: 't',
      state: 'not_sent',
      reason: 'failed',
      detail: UNKNOWN_SENTENCE,
    });
    expect(content().prompt({ key: 'k', text: 't', state: 'not_sent', reason: 'failed' })).not.toHaveProperty('detail');
  });

  it("writes an agent's leaving as one sentence, whatever its detail said", () => {
    expect(
      content().watched({ type: 'agent_left', agent: 'hewo-1', detail: `stopped ${SECRET} ${HOST_PATH}` }),
    ).toEqual([{ type: 'agent_left', agent: 'hewo-1', detail: AGENT_LEFT_SENTENCE }]);
  });

  it('counts nothing of a healthy send stream, whatever its events say', () => {
    const c = content();
    c.said({ type: 'start', event: { type: 'phase', phase: 'model', detail: LOG_WORDS } });
    c.said({
      type: 'start',
      event: { type: 'launched', agent: { handle: 'hewo-1', channel: 'app-chat', recipe: 'r', image: 'default' } },
    });
    c.said({ type: 'posted', message: MESSAGE, working: [] });
    expect(c.dropped).toBe(0);
  });
});

// ------------------------------------------------------------------ history and prompts: GET /v1/apps/run

describe("SessionContent.history: a message of the application's history", () => {
  const RECORD = {
    type: 'message',
    run: 'abcd1234',
    id: 'm-2',
    channel: 'app-chat',
    from: 'hewo-1',
    to: 'alice',
    kind: 'output',
    text: `the key is ${SECRET}`,
    at: AT,
    conversation: 'm-1',
    user: 'alice',
    thread: THREAD,
    asks: true,
    topic: 'build',
    files: [{ id: 'f1', name: 'out.png', size: OUT_SIZE, sha256: 'ab' }],
    attachments: [{ path: '/channel/upload-0123456789abcdef/in.txt', size: IN_SIZE, sha256: 'cd' }],
    approved: {
      approval: 'a',
      module: 'm',
      tool: 't',
      arguments: '{}',
      outcome: { ok: true, result: 'private result' },
    },
    call: { id: 'k-1', role: 'question' },
  };
  const WRITTEN: SessionHistoryMessage = {
    id: 'm-2',
    from: 'hewo-1',
    to: 'alice',
    kind: 'output',
    text: 'the key is [redacted]',
    at: AT,
    conversation: 'm-1',
    user: 'alice',
    thread: THREAD,
    asks: true,
    files: [{ name: 'out.png', size: OUT_SIZE, sha256: 'ab' }],
  };

  it("writes the history message's own fields, its text redacted and its files as name, size and hash", () => {
    expect(content().history(RECORD)).toEqual(WRITTEN);
  });

  it('writes the same from the message the run already built from the transcript line', () => {
    const built = historyMessage(RECORD);
    expect(built).toBeDefined();
    expect(content().history(built)).toEqual(WRITTEN);
  });

  it('writes a field nobody named, at any depth, as it writes none (a planted field fails)', () => {
    const out = content().history(planted(RECORD));
    expect(out).toEqual(WRITTEN);
    expect(JSON.stringify(out)).not.toContain(MARK);
    expect(new Set(Object.keys(out ?? {}))).toEqual(
      new Set(['asks', 'at', 'conversation', 'files', 'from', 'id', 'kind', 'text', 'thread', 'to', 'user']),
    );
  });

  it('writes asks false and no files for a message that has neither, and no thread that is not a label', () => {
    const out = content().history({ ...without(RECORD, 'asks', 'files'), thread: 'week 42' });
    expect(out).toEqual({ ...without(WRITTEN, 'thread'), asks: false, files: [] });
    expect(out).not.toHaveProperty('thread');
  });

  it('writes nothing of a line that is no message of a conversation, and counts it', () => {
    const c = content();
    expect(c.history({ ...RECORD, kind: 'shout' })).toBeUndefined();
    expect(c.history({ ...RECORD, conversation: null, user: undefined })).toBeUndefined();
    expect(c.history({ type: 'zz_new_kind' })).toBeUndefined();
    expect(c.history('text')).toBeUndefined();
    expect(c.dropped).toBe(['kind', 'presence', 'kind of line', 'text'].length);
  });
});

describe('SessionContent.prompt: a prompt held or not sent', () => {
  const PROMPT: AppPrompt = {
    key: 'send-7',
    thread: THREAD,
    text: `say ${SECRET}`,
    attached: true,
    state: 'not_sent',
    reason: 'failed',
    detail: `boom ${SECRET}`,
  };

  it('writes each field, its text redacted, its detail as the sentence of its reason, and every other copied as it is', () => {
    expect(content().prompt(PROMPT)).toEqual({
      key: 'send-7',
      thread: THREAD,
      text: 'say [redacted]',
      attached: true,
      state: 'not_sent',
      reason: 'failed',
      detail: notSentSentence('failed'),
    });
  });

  it('writes a held prompt with its three fields alone, a planted field at any depth left out', () => {
    const out = content().prompt(planted({ key: 'send-8', text: 'hello', state: 'held' as const }));
    expect(out).toEqual({ key: 'send-8', text: 'hello', state: 'held' });
    expect(Object.keys(out)).toEqual(['key', 'text', 'state']);
    expect(JSON.stringify(content().prompt(planted(PROMPT)))).not.toContain(MARK);
  });

  it('writes no thread that is not a label', () => {
    const out = content().prompt({ ...PROMPT, thread: 'week 42' });
    expect(out).not.toHaveProperty('thread');
    expect(out.key).toBe('send-7');
  });

  it("cuts a text over 256 KB with the transcript's marker", () => {
    const text = 'x'.repeat(OVER_CAP_BYTES);
    expect(content().prompt({ key: 'k', text, state: 'held' }).text).toBe(
      `${'x'.repeat(CAP_BYTES)} [transcript cut: ${String(OVER_CAP_BYTES)} bytes in full]`,
    );
  });
});

describe('SessionContent.run: the run of the application', () => {
  it('writes each field of the run, and a planted field at any depth does not leave', () => {
    const out = content().run(planted(RUN));
    expect(out).toEqual(RUN);
    expect(JSON.stringify(out)).not.toContain(MARK);
  });

  it("builds the run anew: it shares no object or array with the daemon's", () => {
    const out = content().run(RUN);
    expect(out).toEqual(RUN);
    expect(out).not.toBe(RUN);
    expect(out.roster).not.toBe(RUN.roster);
    expect(out.roster[0]).not.toBe(RUN.roster[0]);
    expect(out.tools[0]).not.toBe(RUN.tools[0]);
    expect(out.tools[0]?.rungs).not.toBe(RUN.tools[0]?.rungs);
    expect(out.agents).not.toBe(RUN.agents);
    expect(out.agents[0]).not.toBe(RUN.agents[0]);
  });
});

// ------------------------------------------------------------------ the launch's stream

interface Launched {
  readonly name: string;
  readonly event: AppRunEvent;
  readonly written: AppRunEvent;
}

describe('SessionContent.launch: the stream of POST /v1/apps/run', () => {
  const written: readonly Launched[] = [
    {
      name: 'member',
      event: { type: 'member', name: 'hewo', recipe: 'hello-world' },
      written: { type: 'member', name: 'hewo', recipe: 'hello-world' },
    },
    {
      name: 'phase',
      event: { type: 'phase', phase: 'model', detail: `pulling ${SECRET}` },
      written: { type: 'phase', phase: 'model', detail: '' },
    },
    { name: 'run', event: { type: 'run', run: RUN }, written: { type: 'run', run: RUN } },
    {
      name: 'error',
      event: { type: 'error', reason: 'agent_start', detail: `no start ${SECRET}` },
      written: { type: 'error', reason: 'agent_start', detail: errorSentence('agent_start') },
    },
    {
      name: 'error partly_up',
      event: { type: 'error', reason: 'partly_up', detail: '1 of 2 members are online' },
      written: { type: 'error', reason: 'partly_up', detail: errorSentence('partly_up') },
    },
    {
      name: 'error stopped',
      event: { type: 'error', reason: 'stopped', detail: 'the daemon is stopping' },
      written: { type: 'error', reason: 'stopped', detail: errorSentence('stopped') },
    },
    {
      name: 'licences_not_agreed',
      event: { type: 'error', reason: 'licences_not_agreed', detail: `licences ${SECRET}`, agreement: AGREEMENT },
      written: {
        type: 'error',
        reason: 'licences_not_agreed',
        detail: errorSentence('licences_not_agreed'),
        agreement: AGREEMENT,
      },
    },
  ];

  it.each(written)('writes a $name with the fields named and no other', ({ event, written: out }) => {
    expect(content().launch(event)).toEqual(out);
  });

  it.each(written)(
    'writes a $name with a field nobody named, at any depth, as without it',
    ({ event, written: out }) => {
      const result = content().launch(planted(event));
      expect(result).toEqual(out);
      expect(JSON.stringify(result)).not.toContain(MARK);
    },
  );

  it('writes a licence agreement whole: the digest of the copy is the digest it carries', () => {
    const result = content().launch({
      type: 'error',
      reason: 'licences_not_agreed',
      detail: 'd',
      agreement: AGREEMENT,
    });
    const agreement = (result as { agreement: AgreementOffer }).agreement;
    expect(agreement.notices[0]?.text).toBe(NOTICE_TEXT);
    expect(sha256(canonicalJson({ licences: agreement.licences, notices: agreement.notices }))).toBe(AGREEMENT.digest);
    expect(agreement).not.toBe(AGREEMENT);
  });

  const others: readonly { readonly name: string; readonly event: AppRunEvent }[] = [
    { name: 'announced', event: { type: 'announced', message: { ...MESSAGE, kind: 'status' } } },
    {
      name: 'launched',
      event: {
        type: 'launched',
        agent: { handle: 'hewo-1', channel: 'app-chat', recipe: 'hello-world', image: 'default' },
      },
    },
    { name: 'team_launched', event: { type: 'team_launched', team: 'chat-team', agents: [] } },
    { name: 'resending', event: { type: 'resending', conversation: 'm-owner', savedAt: AT } },
    { name: 'message', event: { type: 'message', message: OWNERS_MESSAGE, working: ['hewo-1'] } },
    { name: 'status', event: { type: 'status', conversation: 'm-owner', working: ['hewo-1'] } },
    {
      name: 'agent_left',
      event: {
        type: 'agent_left',
        conversation: 'm-owner',
        agent: 'hewo-1',
        detail: 'owner private words',
        working: [],
      },
    },
    {
      name: 'model_delta',
      event: {
        type: 'model_delta',
        handle: 'hewo-1',
        conversation: 'm-owner',
        call: 'c-9',
        seq: 0,
        part: 'text',
        text: 'the owner private words',
      },
    },
    {
      name: 'model_done',
      event: {
        type: 'model_done',
        handle: 'hewo-1',
        conversation: 'm-owner',
        call: 'c-9',
        outcome: 'ok',
        model: 'chat-model',
      },
    },
    { name: 'settled', event: { type: 'settled', conversation: 'm-owner' } },
  ];

  it.each(others)('writes nothing of a $name, and does not count it: it is withheld on purpose', ({ event }) => {
    const c = content();
    expect(c.launch(event)).toBeUndefined();
    expect(c.dropped).toBe(0);
  });

  describe('writes nothing of the conversations a launch re-sends for another person, whatever order they come in', () => {
    const stream: readonly AppRunEvent[] = [
      { type: 'member', name: 'hewo', recipe: 'hello-world' },
      { type: 'phase', phase: 'agent', detail: 'hewo-1 already online on app-chat' },
      { type: 'launched', agent: { handle: 'hewo-1', channel: 'app-chat', recipe: 'hello-world', image: 'default' } },
      ...others.map((each) => each.event),
      { type: 'team_launched', team: 'chat-team', agents: [] },
      { type: 'run', run: RUN },
    ];
    const orders: readonly { readonly name: string; readonly events: readonly AppRunEvent[] }[] = [
      { name: 'in the order the daemon streams them', events: stream },
      { name: 'in the reverse order', events: [...stream].reverse() },
    ];

    it.each(orders)('$name', ({ events }) => {
      const c = content();
      const out = events.map((event) => c.launch(event)).filter((event) => event !== undefined);
      expect(new Set(out.map((event) => event.type))).toEqual(new Set(['member', 'phase', 'run']));
      expect(out).toHaveLength(['member', 'phase', 'run'].length);
      expect(JSON.stringify(out)).not.toContain('owner private words');
      expect(JSON.stringify(out)).not.toContain('m-owner');
      expect(JSON.stringify(out)).not.toContain('already online');
      expect(c.dropped).toBe(0);
    });
  });

  it('counts nothing of a healthy launch: what it withholds on purpose is no refusal', () => {
    const c = content();
    [
      { type: 'member', name: 'hewo', recipe: 'hello-world' },
      { type: 'phase', phase: 'model', detail: 'checking' },
      { type: 'announced', message: { ...MESSAGE, kind: 'status' } },
      { type: 'launched', agent: { handle: 'hewo-1', channel: 'app-chat', recipe: 'hello-world', image: 'default' } },
      { type: 'team_launched', team: 'chat-team', agents: [] },
      { type: 'run', run: RUN },
    ].forEach((event) => c.launch(event as AppRunEvent));
    expect(c.dropped).toBe(0);
  });

  it('writes nothing of a kind the daemon adds tomorrow, nor of one named as an object has the name, and counts each', () => {
    const c = content();
    expect(c.launch({ type: 'zz_new_kind', text: MARK } as unknown as AppRunEvent)).toBeUndefined();
    OBJECT_NAMES.forEach((type) => {
      expect(c.launch({ type } as unknown as AppRunEvent), type).toBeUndefined();
    });
    expect(c.dropped).toBe(1 + OBJECT_NAMES.length);
  });
});

// ------------------------------------------------------------------ the send's stream

interface Said {
  readonly name: string;
  readonly event: StartedConversationEvent;
  readonly written: SaidEvent;
}

describe('SessionContent.said: the stream of POST /v1/conversations', () => {
  const posted: StartedConversationEvent = { type: 'posted', message: MESSAGE, working: ['hewo-1', 'hewo-2'] };
  const written: readonly Said[] = [
    {
      name: 'start',
      event: { type: 'start', event: { type: 'phase', phase: 'model', detail: `pulling ${SECRET}` } },
      written: { type: 'start', event: { type: 'phase', phase: 'model', detail: '' } },
    },
    {
      name: 'start with a licence refusal',
      event: {
        type: 'start',
        event: { type: 'error', reason: 'licences_not_agreed', detail: 'licences', agreement: AGREEMENT },
      },
      written: {
        type: 'start',
        event: {
          type: 'error',
          reason: 'licences_not_agreed',
          detail: errorSentence('licences_not_agreed'),
          agreement: AGREEMENT,
        },
      },
    },
    {
      name: 'posted',
      event: posted,
      written: { type: 'posted', message: { id: 'm-2', conversation: 'm-1', thread: THREAD }, working: [] },
    },
    {
      name: 'not_sent',
      event: { type: 'not_sent', reason: 'licences', detail: `not sent ${SECRET}` },
      written: { type: 'not_sent', reason: 'licences', detail: notSentSentence('licences') },
    },
    {
      name: 'error',
      event: { type: 'error', reason: 'unknown_handle', detail: `no such agent ${SECRET}` },
      written: { type: 'error', reason: 'unknown_handle', detail: errorSentence('unknown_handle') },
    },
  ];

  it.each(written)('writes a $name with the fields named and no other', ({ event, written: out }) => {
    expect(content().said(event)).toEqual(out);
  });

  it.each(written)(
    'writes a $name with a field nobody named, at any depth, as without it',
    ({ event, written: out }) => {
      const result = content().said(planted(event));
      expect(result).toEqual(out);
      expect(JSON.stringify(result)).not.toContain(MARK);
    },
  );

  it('writes a posted message as its id, conversation and thread: no word of the text, the user, the files or the key', () => {
    const out = JSON.stringify(content().said(posted));
    ['the key is', 'alice', 'out.png', 'send-7', 'private result', 'in.txt', 'hewo-1'].forEach((left) => {
      expect(out, left).not.toContain(left);
    });
    const bare = { type: 'posted', message: { id: 'm-2', conversation: 'm-1' }, working: [] };
    const unlabelled = without(MESSAGE, 'thread') as unknown as ConversationMessage;
    expect(content().said({ type: 'posted', message: unlabelled, working: [] })).toEqual(bare);
    expect(content().said({ type: 'posted', message: { ...MESSAGE, thread: 'week 42' }, working: [] })).toEqual(bare);
  });

  it("writes nothing of the start's events that a launch does not write, and counts none of them: they are withheld", () => {
    const c = content();
    expect(c.said({ type: 'start', event: { type: 'message', message: OWNERS_MESSAGE, working: [] } })).toBeUndefined();
    expect(
      c.said({ type: 'start', event: { type: 'resending', conversation: 'm-owner', savedAt: AT } }),
    ).toBeUndefined();
    expect(c.dropped).toBe(0);
  });

  const others: readonly StartedConversationEvent[] = [
    { type: 'phase', phase: 'agent', detail: 'hewo-1 already online' },
    { type: 'announced', message: { ...MESSAGE, kind: 'status' } },
    { type: 'message', message: OWNERS_MESSAGE, working: ['hewo-1'] },
    { type: 'status', conversation: 'm-1', working: [] },
    { type: 'agent_left', conversation: 'm-1', agent: 'hewo-1', detail: 'private words', working: [] },
    {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'c-1',
      seq: 0,
      part: 'text',
      text: 'private words',
    },
    { type: 'model_done', handle: 'hewo-1', conversation: 'm-1', call: 'c-1', outcome: 'ok', model: 'chat-model' },
    {
      type: 'tool_start',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 't-1',
      module: 'web',
      tool: 'search',
      summary: 'private words',
      at: AT,
    },
    {
      type: 'tool_progress',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 't-1',
      module: 'web',
      tool: 'search',
      step: 1,
      total: TOTAL_STEPS,
      elapsedMs: 1,
      at: AT,
    },
    TOOL_DONE,
  ];

  it("writes nothing of the conversation's own events, which the channel's stream carries, and counts none", () => {
    const c = content();
    others.forEach((event) => {
      expect(c.said(event), event.type).toBeUndefined();
    });
    expect(c.dropped).toBe(0);
  });

  it('counts a start whose launch event is of a kind the daemon does not know, once', () => {
    const c = content();
    expect(c.said({ type: 'start', event: { type: 'zz_new_kind' } as unknown as AppRunEvent })).toBeUndefined();
    expect(c.dropped).toBe(1);
  });

  it('writes nothing of a kind the daemon adds tomorrow, nor of one named as an object has the name, and counts each', () => {
    const c = content();
    expect(c.said({ type: 'zz_new_kind', text: MARK } as unknown as StartedConversationEvent)).toBeUndefined();
    OBJECT_NAMES.forEach((type) => {
      expect(c.said({ type } as unknown as StartedConversationEvent), type).toBeUndefined();
    });
    expect(c.dropped).toBe(1 + OBJECT_NAMES.length);
  });
});

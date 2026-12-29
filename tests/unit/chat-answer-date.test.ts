// The date a person asked on (the owner, 2026-12-19: asked about the weather on the studio, Chat answered about another
// date; "Something should have checked that the response was faithful to the request which should have intuitively used
// the current date"). Chat's answering loop (images/chat/src/answer.ts) sends the model the person's newest words followed by
// when they were sent, in the person's zone when the message carries one (chat-vera R4, the describe at the end), else by this
// server's clock and in its zone, said as the server's, with the rule that a question depending on the date is about the date asked, searched for and answered for it.
// The system message stays the recipe's prompt, the same every message, and the note is never saved, so the history holds
// the person's words alone. The model here is scripted: what is proven is what the model is sent and what is kept, not
// what a real model does with it (that is evals/chat's, with the model).
//
// These tests import nothing the change added, so on the loop before it they fail by their assertions, not by an import.
// The rig pins the note's zone (`timeZone`), as the daemon pins the container's to the host's (src/daemon/agents/time-zone.ts).

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StreamedChat } from '../../src/agent-sdk/stream-chat.js';
import type { TurnTools } from '../../src/agent-sdk/tools.js';
import { present } from '../../src/shared/assert-present.js';
import type { ChatRequest, ConversationMessage, ToolCall, ToolDefinition } from '../../src/shared/protocol.js';
import {
  READ_TOOL,
  SEARCH_TOOL,
  WORDS,
  answer,
  asked as askedNote,
  type AnswerDeps,
  type AnswerIo,
} from '../../images/chat/src/answer.js';
import { makeUsageTeller } from '../../images/chat/src/feed.js';
import { Live } from '../../images/chat/src/live.js';
import { openStore, type Store } from '../../images/chat/src/store.js';
import { OWNER_FILE_BYTES, textOf } from '../../images/chat/src/types.js';
import { DEFAULT_CONTEXT_SIZE } from '../helpers/chat-context.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

const ALICE = 'alice';
const CHAT = 'c1';
const PROMPT = 'You are Chat, for this test alone.';
const MAX_TOKENS = 8_192;
/** The zone the rig's loop gives its note in, as the daemon sets the host's (TZ): pinned, so no case depends on the machine. */
const ZONE = 'America/Chicago';
/** Noon UTC: 06:00 on Saturday 19 December 2026 in Chicago. */
const SATURDAY_NOON = '2026-12-19T12:00:00.000Z';
const SUNDAY_NOON = '2026-12-20T12:00:00.000Z';
/** 05:00 UTC on Sunday: still 23:00 on Saturday in Chicago, the hours the owner's server called tomorrow "today". */
const LATE_SATURDAY_IN_CHICAGO = '2026-12-20T05:00:00.000Z';
const WEATHER = "What's the weather in Dallas today?";
/** The person's words and the note after them, as the loop joins them. */
const NOTE_START = '\n\n(Sent ';
/** A search and then the answer: two model calls. Two messages in one chat: two person's turns in the second request. */
const TWO = 2;

const definition = (name: string): ToolDefinition => ({
  type: 'function',
  function: { name, description: `${name} for this test`, parameters: { type: 'object', properties: {} } },
});

type Step = (request: ChatRequest) => StreamedChat;

const said =
  (text: string, calls: readonly ToolCall[] = []): Step =>
  () => ({ ok: true, text, toolCalls: calls });

interface Rig {
  readonly io: AnswerIo;
  readonly deps: AnswerDeps;
  readonly store: Store;
  readonly requests: ChatRequest[];
  readonly log: RecordingAgentLog;
}

const roots: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  stores.splice(0).forEach((store) => {
    store.close();
  });
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true, force: true });
  });
});

function rig(model: readonly Step[]): Rig {
  const root = mkdtempSync(join(tmpdir(), 'chat-answer-date-'));
  roots.push(root);
  mkdirSync(join(root, 'workspace'));
  mkdirSync(join(root, 'temp'));
  const store = openStore({
    folder: join(root, 'workspace'),
    temp: join(root, 'temp'),
    limitOf: () => OWNER_FILE_BYTES,
    log: () => undefined,
  });
  stores.push(store);
  const requests: ChatRequest[] = [];
  const log = new RecordingAgentLog();
  const tools: TurnTools = {
    definitions: [definition(SEARCH_TOOL), definition(READ_TOOL)],
    run: (call) =>
      Promise.resolve(
        JSON.stringify({
          query: String(call.arguments['query']),
          results: [{ title: 'Dallas forecast', url: 'https://weather.example/dallas', content: 'Sunny, 61 F' }],
        }),
      ),
  };
  const io: AnswerIo = {
    chat: (request, onText) => {
      requests.push(structuredClone(request));
      const step = present(model[Math.min(requests.length - 1, model.length - 1)], 'a model step');
      const result = step(request);
      if (result.ok && result.text !== '') onText(result.text);
      return Promise.resolve(result);
    },
    tools,
    post: () => Promise.resolve({}),
    erase: () => Promise.resolve(),
    save: () => Promise.resolve(),
    prompt: PROMPT,
    maxTokens: MAX_TOKENS,
    contextSize: DEFAULT_CONTEXT_SIZE,
  };
  let ids = 0;
  const deps: AnswerDeps = {
    store,
    live: new Live(),
    publish: () => undefined,
    usage: makeUsageTeller(() => true),
    now: () => new Date(SATURDAY_NOON),
    timeZone: ZONE,
    wait: () => Promise.resolve(),
    newId: () => {
      ids += 1;
      return `id-${String(ids)}`;
    },
    log,
  };
  return { io, deps, store, requests, log };
}

let sent = 0;
function say(text: string, at: string, timeZone?: string): ConversationMessage {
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
    at,
    thread: CHAT,
    key: `k${String(sent)}`,
    ...(timeZone === undefined ? {} : { timeZone }),
  };
}

const userTurns = (request: ChatRequest | undefined): string[] =>
  present(request, 'a request')
    .messages.filter((m) => m.role === 'user')
    .map((m) => m.content);

describe("Chat answer: the date the person asked on (the owner's weather case)", () => {
  it('asked about the weather, the model is sent the date of the question and told to search for it and answer for it', async () => {
    const query = 'weather Dallas 19 December 2026';
    const r = rig([
      said('', [{ id: 's1', name: SEARCH_TOOL, arguments: { query } }]),
      said('On Saturday 19 December 2026 Dallas is sunny, 61 F [1].'),
    ]);
    await answer(say(WEATHER, SATURDAY_NOON), r.io, r.deps);
    expect(r.requests).toHaveLength(TWO);
    r.requests.forEach((request) => {
      // The system message is the recipe's prompt and nothing else, the same every message (the prompt-prefix rule).
      expect(request.messages.filter((m) => m.role === 'system')).toEqual([{ role: 'system', content: PROMPT }]);
      const [asked] = userTurns(request);
      const text = present(asked, 'the person’s turn');
      expect(text.startsWith(`${WEATHER}${NOTE_START}Saturday, 19 December 2026 (2026-12-19), `)).toBe(true);
      expect(text).toContain("by this server's clock; the person's own time zone is not known.");
      expect(text).toContain(`06:00 ${ZONE}, by this server's clock`);
      expect(text).toContain("gives today's date: you may state it.");
      expect(text).toContain('That date is today');
      expect(text).toContain(`Put that date in the query of each ${SEARCH_TOOL}`);
      expect(text).toContain('say which date your answer is about');
      expect(text).toContain('never answer with what a source says of another date');
    });
    // The person's row keeps their words alone; the reply is the model's, and its search is kept as it was asked.
    const rows = r.store.thread(ALICE, CHAT);
    expect(rows.map((row) => [row.role, textOf(row.parts)])).toEqual([
      ['user', WEATHER],
      ['assistant', 'On Saturday 19 December 2026 Dallas is sunny, 61 F [1].'],
    ]);
    expect(present(rows[1], 'the reply').searches.map((s) => s.query)).toEqual([query]);
  });

  it('a later message carries its own date, and the earlier one goes back as the person wrote it', async () => {
    const r = rig([said('Sunny.')]);
    await answer(say(WEATHER, SATURDAY_NOON), r.io, r.deps);
    await answer(say('And tomorrow?', SUNDAY_NOON), r.io, r.deps);
    const turns = userTurns(r.requests[1]);
    expect(turns).toHaveLength(TWO);
    expect(turns[0]).toBe(WEATHER);
    expect(turns[1]?.startsWith(`And tomorrow?${NOTE_START}Sunday, 20 December 2026 (2026-12-20), `)).toBe(true);
    // Nothing of the first message's date is sent with the second: no stale "today".
    expect(JSON.stringify(present(r.requests[1], 'the second request').messages)).not.toContain('2026-12-19');
  });

  it('late on a Saturday evening in the server’s zone, "today" is that Saturday, not the next day in UTC', async () => {
    const r = rig([said('Clear tonight.')]);
    await answer(say("What's the weather tonight?", LATE_SATURDAY_IN_CHICAGO), r.io, r.deps);
    const [asked] = userTurns(r.requests[0]);
    expect(
      asked?.startsWith(
        `What's the weather tonight?${NOTE_START}Saturday, 19 December 2026 (2026-12-19), 23:00 ${ZONE}, by this server's clock;`,
      ),
    ).toBe(true);
    expect(asked).not.toContain('2026-12-20');
  });

  it('a message the channel did not date is a fault, logged, and no model is asked to guess the day', async () => {
    const r = rig([said('never')]);
    await answer(say(WEATHER, 'not a date'), r.io, r.deps);
    expect(r.requests).toEqual([]);
    const reply = present(r.store.thread(ALICE, CHAT).at(-1), 'the reply');
    expect([reply.state, textOf(reply.parts)]).toEqual(['failed', WORDS.fault]);
    expect(
      r.log.entries.filter((e) => e.event === 'chat.answer_failed').map((e) => [e.level, e.fields['error']]),
    ).toEqual([['error', 'RangeError']]);
  });
});

// chat-vera R4, A4: when the message carries the person's zone the note gives the time in it and says it is the person's;
// else it says the server's. The rig's server zone here is UTC, so a loop that ignored the message's zone would read the
// next day (04:30 UTC on Sunday) where the person's Saturday evening is.
describe("Chat answer: the person's own time zone (chat-vera R4)", () => {
  /** 04:30 UTC on Sunday 20 December 2026: 22:30 on Saturday 19 December in Chicago, 13:30 on the Sunday in Tokyo. */
  const SENT = '2026-12-20T04:30:00.000Z';

  /** The rig with its server's clock zone UTC, and the one request its one message made. */
  async function requestFor(message: ConversationMessage): Promise<{ r: Rig; request: ChatRequest }> {
    const r = rig([said('Clear tonight.')]);
    await answer(message, r.io, { ...r.deps, timeZone: 'UTC' });
    return { r, request: present(r.requests[0], 'the request') };
  }

  it("gives the date and time in the person's zone, says it is theirs, and names the zone nowhere in the request", async () => {
    const { request } = await requestFor(say(WEATHER, SENT, ZONE));
    const [asked] = userTurns(request);
    expect(
      asked?.startsWith(
        `${WEATHER}${NOTE_START}Saturday, 19 December 2026 (2026-12-19), 22:30 in the person's time zone; the server's clock is not used. `,
      ),
    ).toBe(true);
    expect(asked).not.toContain('2026-12-20');
    expect(asked).not.toContain("by this server's clock");
    expect(asked).not.toContain('is not known');
    expect(JSON.stringify(request)).not.toContain(ZONE);
    expect(JSON.stringify(request)).not.toContain('Chicago');
  });

  it('reads the zone the message carries, not the server’s: Tokyo is already Sunday, and is not named', async () => {
    const { request } = await requestFor(say(WEATHER, SENT, 'Asia/Tokyo'));
    expect(userTurns(request)[0]).toContain(
      `${NOTE_START}Sunday, 20 December 2026 (2026-12-20), 13:30 in the person's time zone;`,
    );
    expect(JSON.stringify(request)).not.toContain('Tokyo');
  });

  it('without a zone says the time is the server’s and the person’s zone unknown, and names no zone of the person', async () => {
    const { request } = await requestFor(say(WEATHER, SENT));
    expect(userTurns(request)[0]).toContain(
      `${NOTE_START}Sunday, 20 December 2026 (2026-12-20), 04:30 UTC, by this server's clock; the person's own time zone is not known.`,
    );
    expect(JSON.stringify(request)).not.toContain(ZONE);
  });

  it('keeps the zone in no row of the store and no line of the log', async () => {
    const { r } = await requestFor(say(WEATHER, SENT, ZONE));
    expect(JSON.stringify(r.store.thread(ALICE, CHAT))).not.toContain(ZONE);
    expect(JSON.stringify(r.log.entries)).not.toContain(ZONE);
  });

  describe("a zone the image's runtime rejects", () => {
    it('the loop writes exactly one chat.time_zone_unusable warn line, with the conversation and no zone, and answers with the server’s note', async () => {
      const real = Intl.DateTimeFormat;
      // The image's ICU rejects the person's zone alone, as `new Intl.DateTimeFormat` does with a RangeError.
      const rejecting = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (
        this: unknown,
        locales?: string | string[],
        options?: Intl.DateTimeFormatOptions,
      ) {
        if (options?.timeZone === 'Asia/Tokyo') throw new RangeError('Invalid time zone specified: Asia/Tokyo');
        return new real(locales, options);
      } as unknown as typeof Intl.DateTimeFormat);
      try {
        const message = say(WEATHER, SENT, 'Asia/Tokyo');
        const r = rig([said('Clear tonight.')]);
        await answer(message, r.io, { ...r.deps, timeZone: 'UTC' });
        const lines = r.log.entries.filter((e) => e.event === 'chat.time_zone_unusable');
        expect(lines).toStrictEqual([
          { level: 'warn', event: 'chat.time_zone_unusable', fields: { conversation: message.conversation } },
        ]);
        expect(JSON.stringify(r.log.entries)).not.toContain('Tokyo');
        expect(JSON.stringify(r.requests)).not.toContain('Tokyo');
        expect(userTurns(r.requests[0])[0]).toContain("04:30 UTC, by this server's clock;");
      } finally {
        rejecting.mockRestore();
      }
    });

    /** A clock that reads 04:30 UTC on Sunday 20 December 2026 in any zone but the person's, which it rejects as ICU does. */
    const clock = (_at: Date, zone: string) => {
      if (zone === 'Asia/Tokyo') throw new RangeError('Invalid time zone specified');
      return { year: 2026, month: 12, day: 20, hour: 4, minute: 30 };
    };

    it("falls back to the server's note, said as the server's, and tells the log once without the value", () => {
      const told = vi.fn<() => void>();
      const text = askedNote({ text: WEATHER, at: SENT, timeZone: 'Asia/Tokyo' }, 'UTC', told, clock);
      expect(text).toContain(
        `${WEATHER}${NOTE_START}Sunday, 20 December 2026 (2026-12-20), 04:30 UTC, by this server's clock;`,
      );
      expect(text).not.toContain('Tokyo');
      expect(told.mock.calls).toEqual([[]]);
    });

    it('lets any other fault through, and tells nothing for a message with no zone', () => {
      const told = vi.fn<() => void>();
      const broken = () => {
        throw new TypeError('not a zone fault');
      };
      expect(() => askedNote({ text: WEATHER, at: SENT, timeZone: ZONE }, 'UTC', told, broken)).toThrow(TypeError);
      askedNote({ text: WEATHER, at: SENT }, 'UTC', told, clock);
      expect(told.mock.calls).toEqual([]);
    });

    it("a server's own zone the runtime rejects is still a fault: it is not the person's to fall back from", () => {
      const told = vi.fn<() => void>();
      expect(() => askedNote({ text: WEATHER, at: SENT }, 'Asia/Tokyo', told, clock)).toThrow(RangeError);
      expect(told.mock.calls).toEqual([]);
    });
  });
});

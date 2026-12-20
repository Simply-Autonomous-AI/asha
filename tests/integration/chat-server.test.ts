// Chat on the real server program (docs/plans/chat.md 6.8, R32, R33; part 3 tasks, T21; R126 O13, R128, R130, R175,
// R197, R198, R199): the store, the API, the answering loop and the erase of a chat, each built and tested alone, here
// together in the real daemon, the agent a real `node` process running the image's own code over its own folder, the
// application's page built by the real bundler (tests/helpers/chat-world.ts). The model and the search are scripted; no
// call leaves the loopback. These are the cases where a lost message, a message answered twice, or one person's words
// left behind after a delete would first be seen:
//
//   - a stop of the agent at each stage of a message, by an event the test waits for (a model request held open, a search
//     held, the reply's post or its acknowledgement held by the world's relay), then a relaunch: one done reply a key, the
//     finished messages kept, none repeated in the chat, with the checkpoint of the last delivery and with a save while
//     answering;
//   - a deleted chat's words in no file under the daemon's home and the agent's folders, the search proved by a planted
//     leftover;
//   - `--reset-state user=`: that person's file and its copy in flight gone, every other file of the saved workspace the
//     same bytes and mode;
//   - two people at once; a repeated create and a repeated send; a stop, a prompt and a delete at once; one person's
//     damaged file.

import { chmod, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { problemOf, type ApiShape } from '../../src/shared/api-document.js';
import { narrowed } from '../../src/shared/state-lines.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { STATE_FULL_ACK_MS } from '../../src/shared/protocol.js';
import { WORDS } from '../../images/chat/src/answer.js';
import {
  DELETE_SESSION_OUTPUT,
  LIST_MESSAGES_OUTPUT,
  LIST_SESSIONS_OUTPUT,
  SESSION,
  STOP_REPLY_OUTPUT,
} from '../../images/chat/src/shapes.js';
import { fileOf } from '../../images/chat/src/store.js';
import { textOf, type Message, type Session } from '../../images/chat/src/types.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { isRecord, until, type Answer, type AppKey } from '../helpers/apps-world.js';
import {
  ChatWorld,
  EXIT,
  extractResult,
  filesHolding,
  lastUserText,
  searchResult,
  tarFiles,
  type ModelPlan,
  type ModelRequest,
  type Relayed,
} from '../helpers/chat-world.js';

let agents: BuiltAgents | undefined;
let world: ChatWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents(['chat']);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, 60_000);

/** A world holding Chat, its daemon started, its team up for this Mac's login: the world and that person's key. */
async function started(): Promise<{ readonly w: ChatWorld; readonly key: AppKey }> {
  world = await ChatWorld.make(present(agents, 'the built agents'));
  await world.start();
  const key = await world.keyOf();
  await world.run(key);
  return { w: world, key };
}

/** The answer's body, after its status is 200 and the body is in the document's shape. */
function decoded(shape: ApiShape, answer: Answer, what: string): unknown {
  expect([answer.status, problemOf(shape, answer.body)], what).toEqual([200, undefined]);
  return answer.body;
}

/** A chat made (or found) by its id. */
async function made(w: ChatWorld, key: AppKey, id: string): Promise<Session> {
  return decoded(SESSION, await w.call(key, 'POST', '/sessions', { body: { id } }), `create ${id}`) as Session;
}

/** Every row of a chat, oldest first (the API gives them newest first, and one page holds a short chat). */
async function rowsOf(w: ChatWorld, key: AppKey, chat: string): Promise<Message[]> {
  const page = decoded(
    LIST_MESSAGES_OUTPUT,
    await w.call(key, 'GET', `/sessions/${chat}/messages`),
    `the rows of ${chat}`,
  ) as { messages: Message[]; next?: number };
  expect(page.next, 'one page holds the chat').toBeUndefined();
  return page.messages.toReversed();
}

/** A chat's rows as `[role, state, text]`. */
async function thread(w: ChatWorld, key: AppKey, chat: string): Promise<string[][]> {
  return (await rowsOf(w, key, chat)).map((row) => [row.role, row.state, textOf(row.parts)]);
}

/** The person's chats' ids, newest used first. */
async function chatIds(w: ChatWorld, key: AppKey): Promise<string[]> {
  const listed = decoded(LIST_SESSIONS_OUTPUT, await w.call(key, 'GET', '/sessions'), 'list') as {
    sessions: Session[];
  };
  return listed.sessions.map((session) => session.id);
}

/** A frame of a conversation that is the agent's reply. */
function isReply(frame: unknown): boolean {
  return (
    isRecord(frame) &&
    frame['type'] === 'message' &&
    isRecord(frame['message']) &&
    frame['message']['kind'] === 'output' &&
    String(frame['message']['from']).startsWith('chat-')
  );
}

/** A frame that says the person's send was posted to the channel. */
const isPosted = (frame: unknown): boolean => isRecord(frame) && frame['type'] === 'posted';

/** The id of the message a `posted` frame names. */
function messageId(frame: unknown): string {
  return String(present(isRecord(frame) && isRecord(frame['message']) ? frame['message'] : undefined, 'posted')['id']);
}

/** The text of a reply frame. */
function replyText(frame: unknown): string {
  return String(present(isRecord(frame) && isRecord(frame['message']) ? frame['message'] : undefined, 'reply')['text']);
}

/** A message sent and its reply waited for: the reply's text. */
async function asked(w: ChatWorld, key: AppKey, chat: string, message: string, sendKey: string): Promise<string> {
  const sent = await w.say(key, { message, key: sendKey, thread: chat });
  const reply = await sent.frame(`the reply to ${sendKey}`, isReply);
  await sent.close();
  return replyText(reply);
}

/** How many `role: tool` turns follow the person's last turn: how far into its message a request is. */
function toolTurnsAfterUser(request: ModelRequest): number {
  const last = request.messages.findLastIndex((turn) => turn.role === 'user');
  return request.messages.slice(last + 1).filter((turn) => turn.role === 'tool').length;
}

/** Whether a relayed request is the agent's post of a reply that holds `text`. */
const isPostOf =
  (text: string) =>
  (request: Relayed): boolean =>
    request.method === 'POST' && request.path === '/agent/v1/channel/messages' && request.body.includes(text);

/** Whether a relayed request is the agent's request to save its folder. */
const isSave = (request: Relayed): boolean => request.method === 'POST' && request.path === '/agent/v1/state/save';

/** A frame of the person's feed that says a reply is done: its event `{t: 'message', state: 'done'}`, as sent or nested. */
const isDoneEvent = (frame: unknown): boolean => {
  const text = JSON.stringify(frame);
  return text.includes('"t":"message"') && text.includes('"state":"done"');
};

/** Whether a relayed request is a delivery's acknowledgement. */
const isAck = (request: Relayed): boolean => request.method === 'POST' && request.path === '/agent/v1/channel/ack';

// A person's working copy in the agent's temporary folder (store.ts: `<temp>/chat-*/u-<32 hex>.db`): accepts
// "/x/tmp/chat-AbC123/u-0123456789abcdef0123456789abcdef.db"; rejects ".../workspace/u-0123….db" and a `.partial`.
// Tester: https://regex101.com/?flavor=javascript&regex=%5C%2Ftmp%5C%2Fchat-%5B%5E%2F%5D%2B%5C%2Fu-%5B0-9a-f%5D%7B32%7D%5C.db%24&testString=%2Fx%2Ftmp%2Fchat-AbC123%2Fu-0123456789abcdef0123456789abcdef.db
const WORKING_COPY = /\/tmp\/chat-[^/]+\/u-[0-9a-f]{32}\.db$/u;

/** The agent's log lines of `event` in the container started last. */
async function logged(w: ChatWorld, event: string): Promise<Record<string, unknown>[]> {
  return (await w.agentLog()).filter((line) => line['event'] === event);
}

// ---------------------------------------------------------------------------------------------------------------------

/** Where the agent is stopped: what is held, so the message is never finished there (T18's stages, over processes). */
const STAGES = [
  'after the user row',
  'in a search',
  'after the search',
  'after the read',
  'mid-stream',
  'after flush before post',
  'after post before ack',
] as const;
type Stage = (typeof STAGES)[number];

/** The reply a message of the stage cases gets: a search, a read of its result, and words citing it. */
const SEARCHING = 'Searching. ';
const FOUND = 'Found it [1].';
const WHOLE = `${SEARCHING}\n\n${FOUND}`;
const READ_URL = 'https://one.example/a';
const SEARCH_CALL = { id: 's1', name: 'tavily__search', arguments: { query: 'the facts' } } as const;
const READ_CALL = { id: 'r1', name: 'tavily__extract', arguments: { urls: [READ_URL] } } as const;

/**
 * The model of a message that searches, reads and answers; held at `stage` while `armed()` says so, and the person's
 * other messages echoed. A re-sent message is told by its words, whatever line a re-send puts before them.
 */
function searchAndRead(text: string, stage: Stage, armed: () => boolean): (request: ModelRequest) => ModelPlan {
  return (request) => {
    if (!lastUserText(request).endsWith(text)) return { content: `You wrote: ${lastUserText(request)}` };
    const at = (here: Stage): boolean => armed() && stage === here;
    switch (toolTurnsAfterUser(request)) {
      case 0:
        return at('after the user row') ? { hold: {} } : { content: SEARCHING, calls: [SEARCH_CALL] };
      case 1:
        return at('after the search') ? { hold: {} } : { calls: [READ_CALL] };
      default:
        if (at('after the read')) return { hold: {} };
        if (at('mid-stream')) return { hold: { first: 'Found it ' } };
        return { content: FOUND };
    }
  };
}

/** What was counted before a message was sent, so a wait for its stage finds none of an earlier round's. */
interface Before {
  readonly held: number;
  readonly calls: number;
  readonly relayed: number;
  readonly relayHeld: number;
}

/** The counts `heldAt` waits past. */
function beforeOf(w: ChatWorld): Before {
  return {
    held: w.model.heldOpen,
    calls: w.search.calls.length,
    relayed: w.relay.seen.length,
    relayHeld: w.relay.held.length,
  };
}

/** Waits until the agent is held at `stage`, the counts being those before the message was sent. */
async function heldAt(w: ChatWorld, stage: Stage, before: Before): Promise<void> {
  switch (stage) {
    case 'in a search':
      await until('the search to be held', () => (w.search.calls.length > before.calls ? true : undefined));
      return;
    case 'after flush before post':
      await w.relay.holding('the post of the reply', isPostOf(FOUND), before.relayHeld);
      return;
    case 'after post before ack':
      await w.relay.holding('the acknowledgement of the reply', isAck, before.relayHeld);
      return;
    default:
      await until(`the model to be held ${stage}`, () => (w.model.heldOpen > before.held ? true : undefined));
  }
}

/** The relay's hold for `stage`: the reply's post, or the acknowledgement after it, kept and never passed on. */
function relayHold(w: ChatWorld, stage: Stage, before: Before, armed: () => boolean): (request: Relayed) => boolean {
  return (request) => {
    if (!armed()) return false;
    if (stage === 'after flush before post') return isPostOf(FOUND)(request);
    return (
      stage === 'after post before ack' && isAck(request) && w.relay.seen.slice(before.relayed).some(isPostOf(FOUND))
    );
  };
}

describe('Chat in the real daemon, its agent a real process', { timeout: 120_000 }, () => {
  /**
   * Each stage, three times. A: the container killed while the daemon runs, nothing saved since the last acknowledged
   * delivery, or the finished reply's own save (R234). B: killed after a save made while answering. C: killed inside the
   * daemon's stop, whose pending record keeps the delivery for the next run.
   */
  it.each(STAGES)(
    'stopping the container at each stage loses no finished message and repeats none: %s',
    async (stage) => {
      const opened = await started();
      const w = opened.w;
      let key = opened.key;
      await made(w, key, 'c1');
      expect(await asked(w, key, 'c1', 'An earlier question.', 'k0')).toBe('You wrote: An earlier question.');
      await w.settled();
      const earlier = [
        ['user', 'done', 'An earlier question.'],
        ['assistant', 'done', 'You wrote: An earlier question.'],
      ];

      /** One message held at the stage and its container killed (inside the daemon's stop for `inStop`): what it saw. */
      const stopped = async (text: string, sendKey: string, save: boolean, inStop: boolean) => {
        let armed = true;
        w.model.plan = searchAndRead(text, stage, () => armed);
        w.search.answer = (call) => {
          if (armed && stage === 'in a search') return 'hold';
          return call.tool === 'search'
            ? searchResult(String(call.arguments['query']), [READ_URL])
            : extractResult([READ_URL], () => 'The page says what was asked.');
        };
        const before = beforeOf(w);
        w.relay.hold = relayHold(w, stage, before, () => armed);
        const sent = await w.say(key, { message: text, key: sendKey, thread: 'c1' });
        await heldAt(w, stage, before);
        // A save while answering: another chat made by the same person flushes their whole file, the answering row with
        // it, and the daemon promotes that checkpoint before the route answers.
        if (save) await made(w, key, `other-${sendKey}`);
        const asks = w.model.requests.length;
        const logMark = w.logger.entries.length;
        let stopMs = 0;
        if (inStop) {
          const begun = Date.now();
          const stopping = w.stop();
          await until("the daemon's stop to begin the agent's", () =>
            w.logger.entries.slice(logMark).some((entry) => entry.event === 'agent.stopping') ? true : undefined,
          );
          await w.kill();
          await stopping;
          stopMs = Date.now() - begun;
        } else {
          await w.kill();
          // The daemon tells the page that the agent left without a reply (channel.md): the stream's last word.
          await sent.frame(
            'the word that the agent left',
            (frame) => isRecord(frame) && frame['type'] === 'agent_left',
          );
        }
        armed = false;
        w.relay.hold = () => false;
        const sawReply = sent.frames.some(isReply);
        await sent.close();
        if (inStop) {
          await w.start();
          key = await w.keyOf();
        } else await w.untilDown(key);
        await w.run(key);
        await w.settled();
        return { sawReply, asks, stopMs, logMark };
      };

      // A: nothing was saved since the last ack, unless the reply was finished: a finished reply is saved before it is
      // posted (R234). So after the relaunch the chat holds the reply when it was finished, whether or not the person saw
      // it, and nothing of the message otherwise; then the person, told the agent left, sends it again.
      const a = await stopped('Search and read, please.', 'k1', false, false);
      const pairA = [
        ['user', 'done', 'Search and read, please.'],
        ['assistant', 'done', WHOLE],
      ];
      const finished = stage === 'after flush before post' || stage === 'after post before ack';
      expect(a.sawReply).toBe(stage === 'after post before ack');
      if (finished) expect(await thread(w, key, 'c1'), 'a finished reply').toEqual([...earlier, ...pairA]);
      else {
        expect(await thread(w, key, 'c1')).toEqual(earlier);
        expect(await asked(w, key, 'c1', 'Search and read, please.', 'k1-again')).toBe(WHOLE);
        await w.settled();
      }
      expect(await thread(w, key, 'c1')).toEqual([...earlier, ...pairA]);

      // B: the save while answering kept the person's row and the reply as it stood: `answering`, marked interrupted at the
      // relaunch's first open, or `done` when it was finished and flushed before the save.
      const b = await stopped('And once more, please.', 'k2', true, false);
      const rowsB = await thread(w, key, 'c1');
      expect(rowsB.slice(0, 4)).toEqual([...earlier, ...pairA]);
      expect(rowsB.slice(4).map(([role, state]) => [role, state])).toEqual([
        ['user', 'done'],
        ['assistant', finished ? 'done' : 'failed'],
      ]);
      expect(await logged(w, 'chat.store_interrupted'), 'the relaunch marks the answering reply').toHaveLength(
        finished ? 0 : 1,
      );
      // The daemon started again remembers no key, so the page's send again under the same key reaches the agent: its
      // own key answers it once, restarted in place, or posted again from the file without asking a model (1.7).
      await w.restart();
      key = await w.keyOf();
      await w.run(key);
      const asksB = w.model.requests.length;
      expect(await asked(w, key, 'c1', 'And once more, please.', 'k2')).toBe(WHOLE);
      await w.settled();
      if (finished) {
        expect(w.model.requests.length - asksB).toBe(0);
        expect((await logged(w, 'chat.answer_repeated')).map((line) => line['state'])).toEqual(['done']);
      } else {
        expect(w.model.requests.length - asksB).toBeGreaterThan(0);
        expect(await logged(w, 'chat.answer_restarted')).toHaveLength(1);
      }
      const pairB = [
        ['user', 'done', 'And once more, please.'],
        ['assistant', 'done', WHOLE],
      ];
      expect(await thread(w, key, 'c1')).toEqual([...earlier, ...pairA, ...pairB]);
      expect(b.sawReply).toBe(stage === 'after post before ack');

      // C: the daemon's stop keeps the delivery in its pending record; the next run re-sends it, and it is answered once:
      // anew, or, when the reply was finished and saved before its post, posted again from the file with no model asked.
      const c = await stopped('A third time, please.', 'k3', false, true);
      expect(c.sawReply).toBe(stage === 'after post before ack');
      // The agent's exit ends the stop's wait for its ack (R234): far inside the ack deadline, whatever the machine.
      expect(c.stopMs).toBeLessThan(STATE_FULL_ACK_MS);
      await until('the re-sent message to be answered', () =>
        w.logger.entries.slice(c.logMark).some((entry) => entry.event === 'state.redelivered') ? true : undefined,
      );
      await w.settled();
      expect(await thread(w, key, 'c1')).toEqual([
        ...earlier,
        ...pairA,
        ...pairB,
        ['user', 'done', 'A third time, please.'],
        ['assistant', 'done', WHOLE],
      ]);
      if (finished) {
        expect(w.model.requests.length - c.asks).toBe(0);
        expect((await logged(w, 'chat.answer_repeated')).map((line) => line['state'])).toEqual(['done']);
      } else expect(w.model.requests.length - c.asks).toBeGreaterThan(0);
    },
  );

  it("stopping the container at each stage loses no finished message and repeats none: stop while the reply's save waits", async () => {
    const opened = await started();
    const w = opened.w;
    let key = opened.key;
    await made(w, key, 'c1');
    const held = w.model.heldOpen;
    w.model.plan = (request) =>
      lastUserText(request) === 'Answer, then stop.'
        ? { hold: {} }
        : { content: `You wrote: ${lastUserText(request)}` };
    const sent = await w.say(key, { message: 'Answer, then stop.', key: 'k1', thread: 'c1' });
    await until('the answer to be held', () => (w.model.heldOpen > held ? true : undefined));
    // A save of the agent's own just before the reply's (a chat made): the reply's save waits out the 2 s window.
    await made(w, key, 'c2');
    const mark = w.relay.seen.length;
    w.model.release(held, { content: 'The finished words.' });
    // The reply's save, or its post when no save comes first: a save path that is broken fails the assertion below at once.
    const first = await until("the reply's save or its post to reach the daemon", () =>
      w.relay.seen.slice(mark).find((request) => isSave(request) || isPostOf('The finished words.')(request)),
    );
    expect(isSave(first), "the reply's save reaches the daemon before its post").toBe(true);
    const asks = w.model.requests.length;
    // The stop begins while that save waits: refused `stopping` (R240), the agent posts and acks, and the ack's
    // checkpoint keeps the reply. Kept for the stop's own checkpoint, it would wait for the ack the stop waits for.
    const begun = Date.now();
    await w.stop();
    expect(Date.now() - begun).toBeLessThan(STATE_FULL_ACK_MS);
    await sent.close();
    await w.start();
    key = await w.keyOf();
    await w.run(key);
    await w.settled();
    expect(await thread(w, key, 'c1')).toEqual([
      ['user', 'done', 'Answer, then stop.'],
      ['assistant', 'done', 'The finished words.'],
    ]);
    // Finished once: nothing was re-sent, and no model was asked again.
    expect(w.model.requests).toHaveLength(asks);
  });

  it("stopping the container at each stage loses no finished message and repeats none: during the reply's save", async () => {
    const opened = await started();
    const w = opened.w;
    const key = opened.key;
    await made(w, key, 'c1');
    await w.settled();
    const feed = await w.stream(key, '/updates');
    w.relay.hold = isSave;
    const sent = await w.say(key, { message: 'Saved, then seen.', key: 'k1', thread: 'c1' });
    // The reply's save held, or the reply told or posted without one: a save path that is broken fails an assertion below
    // at once, not this wait at its bound.
    await until("the reply's save to be held, or the reply to be told or posted", () =>
      w.relay.held.some(isSave) ||
      feed.frames.some(isDoneEvent) ||
      sent.frames.some(isReply) ||
      w.relay.seen.some(isPostOf('You wrote: Saved, then seen.'))
        ? true
        : undefined,
    );
    expect(w.relay.held.filter(isSave), "the reply's save, held").toHaveLength(1);
    // While the save is held nothing has told the page the reply is done: neither the feed nor the send's stream (R240).
    expect(feed.frames.filter(isDoneEvent)).toEqual([]);
    expect(sent.frames.filter(isReply)).toEqual([]);
    // Nor does a read of the chat: the reply is answering until its save has answered (leftover 35).
    expect(await thread(w, key, 'c1')).toEqual([
      ['user', 'done', 'Saved, then seen.'],
      ['assistant', 'answering', 'You wrote: Saved, then seen.'],
    ]);
    const read = decoded(SESSION, await w.call(key, 'GET', '/sessions/c1'), 'the chat') as Session;
    expect(read.answering, 'the chat, read during the save').toBe(true);
    w.relay.hold = () => false;
    await w.kill();
    await sent.frame('the word that the agent left', (frame) => isRecord(frame) && frame['type'] === 'agent_left');
    expect(feed.frames.filter(isDoneEvent)).toEqual([]);
    await Promise.all([sent.close(), feed.close()]);
    await w.untilDown(key);
    await w.run(key);
    await w.settled();
    // Never saved and never shown: the chat holds nothing of it, and the person, told the agent left, sends it again.
    expect(await thread(w, key, 'c1')).toEqual([]);
    expect(await asked(w, key, 'c1', 'Saved, then seen.', 'k1-again')).toBe('You wrote: Saved, then seen.');
    await w.settled();
    expect(await thread(w, key, 'c1')).toEqual([
      ['user', 'done', 'Saved, then seen.'],
      ['assistant', 'done', 'You wrote: Saved, then seen.'],
    ]);
  });

  it("after a chat is deleted a search of the person's file (working copy and saved copy), the transcripts, the pending record and the logs finds none of its text", async () => {
    const { w, key } = await started();
    // The deleted chat's words: the person's, the query the model searched with, the page it read, and the reply's own.
    const gone = {
      said: 'quincemarmot',
      query: 'quincemarmot ferry times',
      page: 'wombatparsnip',
      reply: 'zephyrlantern',
    };
    const kept = 'giraffemarmalade';
    w.model.plan = (request) => {
      const text = lastUserText(request);
      if (!text.includes(gone.said)) return { content: `You wrote: ${text}` };
      if (toolTurnsAfterUser(request) === 0)
        return { calls: [{ id: 's1', name: 'tavily__search', arguments: { query: gone.query } }] };
      if (toolTurnsAfterUser(request) === 1) return { calls: [{ ...READ_CALL, arguments: { urls: [READ_URL] } }] };
      return { content: `The ferry leaves at ten [1], ${gone.reply}.` };
    };
    w.search.answer = (call) =>
      call.tool === 'search'
        ? searchResult(String(call.arguments['query']), [READ_URL])
        : extractResult([READ_URL], () => `The ${gone.page} timetable.`);
    await made(w, key, 'gone');
    await made(w, key, 'kept');
    expect(await asked(w, key, 'gone', `When does the ${gone.said} ferry leave?`, 'g1')).toContain(gone.reply);
    expect(await asked(w, key, 'kept', `Tell me about ${kept}.`, 'p1')).toBe(`You wrote: Tell me about ${kept}.`);
    await w.settled();

    // A second message of the chat is answered, and its acknowledgement held by the relay: the daemon keeps it in the
    // agent's pending record, unsaved, while the chat is no longer answering, so it can be deleted.
    w.relay.hold = isAck;
    const second = await w.say(key, { message: `And the ${gone.said} return?`, key: 'g2', thread: 'gone' });
    await second.frame('the second reply', isReply);
    const ack = await w.relay.holding('the acknowledgement of the second reply', isAck);
    w.relay.hold = () => false;
    // Every place the search is to cover holds the words before: the test proves nothing of a place that never had them.
    const before = await w.everywhere(gone.said);
    expect(
      before.filter((path) => path.includes('/transcripts/')),
      'the transcripts',
    ).not.toEqual([]);
    expect(
      before.filter((path) => path.endsWith('/pending.json')),
      'the pending record',
    ).not.toEqual([]);
    expect(
      before.filter((path) => path.endsWith('/workspace.tar')),
      'the saved copy',
    ).not.toEqual([]);
    expect(
      before.filter((path) => path.endsWith(`/workspace/${fileOf(key.user)}`)),
      'the file',
    ).not.toEqual([]);
    expect(
      before.filter((path) => WORKING_COPY.test(path)),
      'the working copy',
    ).not.toEqual([]);

    const deleted = await w.call(key, 'DELETE', '/sessions/gone');
    expect(decoded(DELETE_SESSION_OUTPUT, deleted, 'the delete') as { id: string }).toEqual({ id: 'gone' });
    // The acknowledgement comes late, for an entry the erase removed: accepted, and nothing comes back (R64).
    w.relay.release(ack);
    await Promise.all([second.close()]);
    await w.settled();
    expect(await chatIds(w, key)).toEqual(['kept']);

    for (const needle of Object.values(gone)) expect(await w.everywhere(needle), needle).toEqual([]);
    // The kept chat's words are still in the person's file, the saved state and the transcripts: the search reads them.
    const stillKept = await w.everywhere(kept);
    expect(stillKept.some((path) => path.includes('/transcripts/'))).toBe(true);
    expect(stillKept.some((path) => path.endsWith('/workspace.tar'))).toBe(true);
    expect(stillKept.some((path) => WORKING_COPY.test(path))).toBe(true);
    // A leftover planted in the agent's temporary folder and in the home's logs, between other bytes, is found.
    const planted = [join(w.agentFolders()[0] ?? '', 'tmp', 'left.bin'), join(w.home, 'logs', 'left.bin')];
    for (const path of planted)
      await writeFile(path, Buffer.concat([Buffer.alloc(5_000, 7), Buffer.from(gone.reply), Buffer.alloc(9, 0)]));
    expect(await w.everywhere(gone.reply)).toEqual(planted.toSorted(byCodeUnit));
  });

  it("--reset-state user= removes that person's two files and every other file has the same sha256", async () => {
    const { w, key } = await started();
    const bob = await w.keyOf('bob');
    for (const [person, chat, words] of [
      [key, 'ka', 'aardvarkquill'],
      [bob, 'kb', 'baboonlattice'],
    ] as const) {
      await made(w, person, chat);
      expect(await asked(w, person, chat, `About ${words}.`, `${chat}-1`)).toBe(`You wrote: About ${words}.`);
    }
    // What a stopped container's folder may hold besides: the person's copy in flight (a stop during a flush), and a
    // third person's file. Then bob's next change saves the folder, so the daemon's checkpoint holds all of it.
    const partial = join(w.workspace(), `${fileOf(key.user)}.partial`);
    await writeFile(partial, 'a copy cut by a stop, aardvarkquill');
    await writeFile(join(w.workspace(), fileOf('carol')), 'carol\u0000s file');
    await made(w, bob, 'kb2');
    await w.settled();
    await w.stopTeam(key);
    await w.untilDown(key);

    const savedTar = async (): Promise<Map<string, { sha256: string; executable: boolean }>> => {
      const dir = join(w.home, 'state', 'agents', w.channel, 'chat', 'chat');
      const pointer = JSON.parse(await readFile(join(dir, 'current.json'), 'utf8')) as { generation?: number };
      const generations = (await readdir(dir)).filter((name) => name.startsWith('gen-'));
      const gen =
        pointer.generation === undefined
          ? present(generations.at(-1), 'a generation')
          : `gen-${String(pointer.generation)}`;
      const files = tarFiles(await readFile(join(dir, gen, 'workspace.tar')));
      return new Map(
        files.map((file) => [
          file.path,
          { sha256: createHash('sha256').update(file.bytes).digest('hex'), executable: file.executable },
        ]),
      );
    };
    const before = await savedTar();
    const alices = [`workspace/${fileOf(key.user)}`, `workspace/${fileOf(key.user)}.partial`];
    expect([...before.keys()].toSorted(byCodeUnit)).toEqual(
      [...alices, `workspace/${fileOf('bob')}`, `workspace/${fileOf('carol')}`].toSorted(byCodeUnit),
    );
    // What the CLI and the portal both ask before they confirm names the workspace of a person who has nothing else
    // saved (R197): the same narrowing, with the listing the daemon gives.
    const offered = narrowed(await w.stateList(), { channel: w.channel }, true).assets;
    expect(offered.filter((asset) => asset.asset === 'workspace')).toMatchObject([{ erasable: true }]);

    const reset = await w.cli(['--reset-state', `channel=${w.channel}`, `user=${key.user}`, '--yes']);
    expect([reset.code, reset.err]).toEqual([EXIT.ok, '']);
    expect(reset.out).toContain(`erased user ${key.user} from agent ${w.channel}/chat/chat workspace (2 files,`);
    const after = await savedTar();
    expect([...after.keys()].toSorted(byCodeUnit)).toEqual(
      [...before.keys()].filter((path) => !alices.includes(path)).toSorted(byCodeUnit),
    );
    for (const [path, entry] of after) expect(entry, path).toEqual(before.get(path));
    expect(await filesHolding(w.home, 'aardvarkquill')).toEqual([]);

    // The person starts afresh, and bob's chats are as he left them.
    await w.run(key);
    expect(await chatIds(w, key)).toEqual([]);
    expect((await chatIds(w, bob)).toSorted(byCodeUnit)).toEqual(['kb', 'kb2']);
    expect(await thread(w, bob, 'kb')).toEqual([
      ['user', 'done', 'About baboonlattice.'],
      ['assistant', 'done', 'You wrote: About baboonlattice.'],
    ]);
  });

  it("two people at once never see each other's chats", async () => {
    const { w, key } = await started();
    const bob = await w.keyOf('bob');
    const feeds = { mine: await w.stream(key, '/updates'), bobs: await w.stream(bob, '/updates') };
    // The same chat id for both: what keeps them apart is the person, never the id.
    await Promise.all([made(w, key, 'c1'), made(w, bob, 'c1')]);
    const [mine, bobs] = await Promise.all([
      asked(w, key, 'c1', 'My secret is hippoorchard.', 'm1'),
      asked(w, bob, 'c1', 'My secret is lemurcanyon.', 'b1'),
    ]);
    expect([mine, bobs]).toEqual(['You wrote: My secret is hippoorchard.', 'You wrote: My secret is lemurcanyon.']);
    await Promise.all([
      asked(w, key, 'c1', 'Again hippoorchard.', 'm2'),
      asked(w, bob, 'c1', 'Again lemurcanyon.', 'b2'),
    ]);
    await w.settled();

    expect((await thread(w, key, 'c1')).flat().join(' ')).not.toContain('lemurcanyon');
    expect((await thread(w, bob, 'c1')).flat().join(' ')).not.toContain('hippoorchard');
    // Each model request holds one person's words alone: no history of the other was given to the model.
    for (const request of w.model.requests) {
      const text = JSON.stringify(request.messages);
      expect(text.includes('hippoorchard') && text.includes('lemurcanyon'), 'a request with both').toBe(false);
    }
    // Each feed tells its own person's chats alone.
    await feeds.mine.frame('my reply told', (frame) => JSON.stringify(frame).includes('message'));
    expect(JSON.stringify(feeds.mine.frames)).not.toContain('lemurcanyon');
    expect(JSON.stringify(feeds.bobs.frames)).not.toContain('hippoorchard');
    // Each person's words are in their own file alone, and no file holds both: told by the bytes, not by the store's
    // own naming, which a fault in it would bend for the expectation as well.
    const holding = {
      mine: await filesHolding(w.workspace(), 'hippoorchard'),
      bobs: await filesHolding(w.workspace(), 'lemurcanyon'),
    };
    expect(holding).toEqual({
      mine: [join(w.workspace(), fileOf(key.user))],
      bobs: [join(w.workspace(), fileOf('bob'))],
    });
    expect(
      holding.mine.filter((path) => holding.bobs.includes(path)),
      'a file with both',
    ).toEqual([]);
    // Bob's delete of his c1 leaves mine.
    expect((await w.call(bob, 'DELETE', '/sessions/c1')).status).toBe(200);
    expect(await chatIds(w, bob)).toEqual([]);
    expect(await chatIds(w, key)).toEqual(['c1']);
    expect(await thread(w, key, 'c1')).toHaveLength(4);
  });

  it('a repeated send leaves one answer', async () => {
    const opened = await started();
    const w = opened.w;
    let key = opened.key;
    // A repeated create: the same chat, once.
    const first = await made(w, key, 'c1');
    expect(await made(w, key, 'c1')).toEqual(first);
    expect(await chatIds(w, key)).toEqual(['c1']);
    // A send repeated after its answer: the daemon answers the repeat with the message it posted, and posts nothing (R17).
    const once = await w.say(key, { message: 'Once only.', key: 'k1', thread: 'c1' });
    const posted = await once.frame('the send posted', isPosted);
    expect(replyText(await once.frame('the reply', isReply))).toBe('You wrote: Once only.');
    await once.close();
    const asks = w.model.requests.length;
    const repeat = await w.say(key, { message: 'Once only.', key: 'k1', thread: 'c1' });
    expect(messageId(await repeat.frame('the repeat posted', isPosted))).toBe(messageId(posted));
    await repeat.close();
    // A send repeated while its answer is being written: it follows the first, and still one answer.
    const held = w.model.heldOpen;
    w.model.plan = (request) =>
      lastUserText(request) === 'Twice at once.' ? { hold: {} } : { content: `You wrote: ${lastUserText(request)}` };
    const writing = await w.say(key, { message: 'Twice at once.', key: 'k2', thread: 'c1' });
    const writingPosted = await writing.frame('the send posted', isPosted);
    await until('the answer to be held', () => (w.model.heldOpen > held ? true : undefined));
    const twice = await w.say(key, { message: 'Twice at once.', key: 'k2', thread: 'c1' });
    w.model.release(held, { content: 'One answer.' });
    expect(replyText(await writing.frame('the first reply', isReply))).toBe('One answer.');
    expect(messageId(await twice.frame('the repeat posted', isPosted))).toBe(messageId(writingPosted));
    await Promise.all([writing.close(), twice.close()]);
    await w.settled();
    // A daemon started again remembers no key: the repeat reaches the agent, whose own key finds the saved answer and posts
    // it again, asking no model (1.7).
    await w.restart();
    key = await w.keyOf();
    await w.run(key);
    expect(await asked(w, key, 'c1', 'Once only.', 'k1')).toBe('You wrote: Once only.');
    await w.settled();
    expect(w.model.requests).toHaveLength(asks + 1);
    expect((await logged(w, 'chat.answer_repeated')).map((line) => line['state'])).toEqual(['done']);
    expect(await thread(w, key, 'c1')).toEqual([
      ['user', 'done', 'Once only.'],
      ['assistant', 'done', 'You wrote: Once only.'],
      ['user', 'done', 'Twice at once.'],
      ['assistant', 'done', 'One answer.'],
    ]);
  });

  it('stop, then a prompt, then delete at once', async () => {
    const { w, key } = await started();
    await made(w, key, 'c1');
    const held = w.model.heldOpen;
    w.model.plan = (request) =>
      lastUserText(request).includes('slow') ? { hold: { first: 'Thinking about okapiridge' } } : { content: 'Quick.' };
    const slow = await w.say(key, { message: 'A slow okapiridge question.', key: 'k1', thread: 'c1' });
    await until('the answer to be written', () => (w.model.heldOpen > held ? true : undefined));
    const [stopped, prompt, deleted] = await Promise.all([
      w.call(key, 'POST', '/sessions/c1/stop', { body: {} }),
      w.say(key, { message: 'Then a narwhalpebble prompt.', key: 'k2', thread: 'c1' }),
      w.call(key, 'DELETE', '/sessions/c1'),
    ]);
    expect(decoded(STOP_REPLY_OUTPUT, stopped, 'the stop') as { stopped: boolean }).toEqual({ stopped: true });
    // The delete came while the reply was still answering, or after it stopped: refused session_busy, or done. A refused
    // one changed nothing, and the page deletes again (R128, R130).
    if (deleted.status !== 200)
      expect([deleted.status, (deleted.body as { code?: string }).code]).toEqual([409, 'session_busy']);
    await until('the delete to be done', async () =>
      (await w.call(key, 'DELETE', '/sessions/c1')).status === 200 ? true : undefined,
    );
    expect(replyText(await slow.frame('the stopped reply', isReply))).toContain('okapiridge');
    const refused = await prompt.frame("the prompt's answer", isReply);
    await Promise.all([slow.close(), prompt.close()]);
    await w.settled();
    // The prompt went after the delete: it was refused for a deleted chat and did not make it again (R199).
    expect(replyText(refused)).toBe(WORDS.deleted);
    expect(await chatIds(w, key)).toEqual([]);
    expect((await w.call(key, 'GET', '/sessions/c1')).status).toBe(404);
    for (const needle of ['okapiridge', 'narwhalpebble']) expect(await w.everywhere(needle), needle).toEqual([]);
    // And the agent goes on.
    await made(w, key, 'c2');
    expect(await asked(w, key, 'c2', 'Still there?', 'k3')).toBe('Quick.');
  });

  it('a message sent to a deleted chat, whose erase the daemon refuses at first, is erased by a later try and leaves nothing', async () => {
    const { w, key } = await started();
    await made(w, key, 'c1');
    await asked(w, key, 'c1', 'Before the delete.', 'k1');
    expect((await w.call(key, 'DELETE', '/sessions/c1')).status).toBe(200);
    await w.settled();
    // The agent's erase of the message is held, the transcripts made read-only, and the erase let go: the daemon cannot
    // erase the message's lines and answers 500. Writable again, the agent's next try erases them.
    const isErase = (request: Relayed): boolean => request.path === '/agent/v1/channel/erase-thread';
    const earlier = w.relay.answered.filter((each) => isErase(each.request)).length;
    w.relay.hold = isErase;
    const sent = await w.say(key, { message: 'A late pangolinsieve message.', key: 'k2', thread: 'c1' });
    const erase = await w.relay.holding('the first erase', isErase);
    w.relay.hold = () => false;
    const transcripts = join(w.home, 'logs', 'transcripts', w.channel);
    const files = await readdir(transcripts);
    const writable = async (yes: boolean): Promise<void> => {
      await Promise.all(files.map((name) => chmod(join(transcripts, name), yes ? 0o644 : 0o444)));
      await chmod(transcripts, yes ? 0o755 : 0o555);
    };
    await writable(false);
    try {
      w.relay.release(erase);
      expect(await w.relay.answerOf('the first erase', isErase, earlier)).toBe(500);
    } finally {
      await writable(true);
    }
    expect(await w.relay.answerOf('the second erase', isErase, earlier + 1)).toBe(200);
    expect(replyText(await sent.frame('the refusal', isReply))).toBe(WORDS.deleted);
    await sent.close();
    await w.settled();
    expect(await logged(w, 'chat.erase_failed')).toEqual([]);
    expect(await w.everywhere('pangolinsieve')).toEqual([]);
  });

  it("one person's damaged file leaves the others working", async () => {
    const { w, key } = await started();
    const bob = await w.keyOf('bob');
    for (const [person, chat] of [
      [key, 'mine'],
      [bob, 'bobs'],
    ] as const) {
      await made(w, person, chat);
      await asked(w, person, chat, `Hello from ${chat}.`, `${chat}-1`);
    }
    await w.settled();
    // A new process, then the person's file damaged before anything of theirs is opened in it.
    await w.kill();
    await w.untilDown(key);
    await w.run(key);
    const damaged = join(w.workspace(), fileOf(key.user));
    const garbage = Buffer.from('this is not a database at all, '.repeat(64));
    await writeFile(damaged, garbage);

    for (const [method, path] of [
      ['GET', '/sessions'],
      ['POST', '/sessions'],
      ['GET', '/sessions/mine'],
      ['GET', '/sessions/mine/messages'],
      ['DELETE', '/sessions/mine'],
      ['POST', '/sessions/mine/stop'],
    ] as const) {
      const answer = await w.call(
        key,
        method,
        path,
        method === 'POST' ? { body: path === '/sessions' ? { id: 'new' } : {} } : {},
      );
      expect([answer.status, answer.body], `${method} ${path}`).toMatchObject([
        500,
        { code: 'store_damaged', retryable: false },
      ]);
    }
    expect(await asked(w, key, 'mine', 'Can you read me?', 'mine-2')).toBe(WORDS.damaged);
    // Bob goes on: his chats listed, his message answered and saved.
    expect(await chatIds(w, bob)).toEqual(['bobs']);
    expect(await asked(w, bob, 'bobs', 'Still fine?', 'bobs-2')).toBe('You wrote: Still fine?');
    await w.settled();
    expect(await thread(w, bob, 'bobs')).toHaveLength(4);
    // The damaged file is left as it was, for its owner to see: nothing rewrote or removed it.
    expect(await readFile(damaged)).toEqual(garbage);
  });
});

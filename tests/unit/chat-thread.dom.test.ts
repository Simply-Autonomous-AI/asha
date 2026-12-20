// The Watch view's chat thread (src/portal/chat-thread.ts; docs/plans/archive/portal-scene-chat.md R8, demo-scene-refresh R7,
// R14, R16), against a fake DOM (tests/helpers/fake-dom.ts): each message's bubble or note by its row — its classes,
// its sender and addressee, a call's label, its time, its text and files — the consult-refused words, the agent-offline
// mark on a failure status and on no other, the `is writing…` lines kept last, and the scroll that follows the newest
// entry unless the user has scrolled up more than FOLLOW_WITHIN_PX.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AgentColours } from '../../src/portal/agent-colour.js';
import {
  ChatThread,
  consultRefusedWords,
  FOLLOW_WITHIN_PX,
  MAX_PREVIEW_MESSAGES,
  TOOL_TICK_MS,
  type ThreadClock,
  type ThreadFiles,
} from '../../src/portal/chat-thread.js';
import { present } from '../../src/shared/assert-present.js';
import { DOCUMENT_PREVIEW_MAX_BYTES, MAX_INLINE_PREVIEWS } from '../../src/shared/files.js';
import {
  CALL_REFUSAL_REASONS,
  type ConversationMessage,
  type PresenceMessage,
  type ReturnedFile,
  type ToolDoneEvent,
  type ToolProgressEvent,
  type ToolStartEvent,
} from '../../src/shared/protocol.js';
import { asElement, FakeDocument, type FakeElement } from '../helpers/fake-dom.js';

const AT = '2026-10-16T12:34:56.789Z';

/** A conversation message from `alice`, for everyone, an output, unless `fields` say otherwise. */
const said = (fields: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  channel: 'c',
  from: 'alice',
  to: null,
  kind: 'output',
  text: 'hello',
  at: AT,
  conversation: 'conv-1',
  user: 'user',
  ...fields,
});

/** A presence status of `from`'s, outside any conversation. */
const presence = (from: string, text: string, failure?: true): PresenceMessage => ({
  id: 'p1',
  channel: 'c',
  from,
  to: null,
  kind: 'status',
  text,
  at: AT,
  conversation: null,
  ...(failure === undefined ? {} : { failure }),
});

/** A tool call's start (portal-agent-activity R3): director-1's generate, unless `fields` say otherwise. */
const toolStart = (fields: Partial<ToolStartEvent> = {}): ToolStartEvent => ({
  type: 'tool_start',
  handle: 'director-1',
  conversation: 'conv-1',
  call: '0123456789abcdef',
  module: 'image_generation',
  tool: 'generate',
  summary: 'prompt "a red fox", aspect square',
  at: AT,
  ...fields,
});

/** That call's end: ok after 173 s, unless `fields` say otherwise. */
const toolDone = (fields: Partial<ToolDoneEvent> = {}): ToolDoneEvent => ({
  type: 'tool_done',
  handle: 'director-1',
  conversation: 'conv-1',
  call: '0123456789abcdef',
  module: 'image_generation',
  tool: 'generate',
  at: AT,
  durationMs: 173_000,
  outcome: 'ok',
  ...fields,
});

/**
 * That call's progress (image-generation R25): step 3 of 16 after 9,600 ms, with no time left told, unless `fields`
 * say otherwise.
 */
const toolProgress = (fields: Partial<ToolProgressEvent> = {}): ToolProgressEvent => ({
  type: 'tool_progress',
  handle: 'director-1',
  conversation: 'conv-1',
  call: '0123456789abcdef',
  module: 'image_generation',
  tool: 'generate',
  step: 3,
  total: 16,
  elapsedMs: 9_600,
  at: AT,
  ...fields,
});

/** The thread's two trailing containers: the live tool lines, then the `is writing…` lines. */
const TRAILING = ['tool-lines', 'writing-lines'];

/** A thread clock the test moves (portal-agent-activity R6): `now` is `time`; `after`'s ticks run on `advance`. */
class ManualClock implements ThreadClock {
  time = 0;
  /** The ticks due and not yet run or cancelled, each with when it is due. */
  readonly due: { readonly at: number; readonly tick: () => void }[] = [];
  /** How many ticks were cancelled. */
  cancelled = 0;

  readonly now = (): number => this.time;

  readonly after = (ms: number, tick: () => void): (() => void) => {
    const timer = { at: this.time + ms, tick };
    this.due.push(timer);
    return () => {
      const at = this.due.indexOf(timer);
      if (at >= 0) this.due.splice(at, 1);
      this.cancelled += 1;
    };
  };

  /** Moves the clock by `ms`, running each tick as its time comes, in order. */
  advance(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      const next = this.due.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.due.splice(this.due.indexOf(next), 1);
      this.time = next.at;
      next.tick();
    }
    this.time = until;
  }
}

/**
 * A thread in a fresh fake document, watching channel `c` (the channel of `said` and `presence`), its root, and the
 * root's entries but the trailing lines; its clock; the agents' colours it was given.
 */
function thread(): {
  readonly chat: ChatThread;
  readonly root: FakeElement;
  readonly entries: () => FakeElement[];
  readonly clock: ManualClock;
  readonly colours: AgentColours;
} {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const clock = new ManualClock();
  const colours = new AgentColours();
  const chat = new ChatThread(doc.asDocument(), asElement(root), clock, colours);
  chat.watching('c');
  return { chat, root, clock, colours, entries: () => root.children.filter((c) => !TRAILING.includes(c.className)) };
}

/** An entry as one line: its tag and class, then each child's tag, class and text, as a reader of the page sees it. */
function shown(entry: FakeElement): string {
  const parts = entry.descendants().map((d) => {
    const cls = d.className === '' ? '' : `.${d.className.split(' ').join('.')}`;
    return d.children.length > 0
      ? `${d.tagName.toLowerCase()}${cls}`
      : `${d.tagName.toLowerCase()}${cls}"${d.textContent}"`;
  });
  return [`${entry.tagName.toLowerCase()}.${entry.className.split(' ').join('.')}`, ...parts].join(' ');
}

describe('the chat thread (portal-scene-chat R8)', () => {
  it('starts with its tool and writing lines alone, not announced; clear() leaves them alone and empty', () => {
    const { chat, root } = thread();
    expect(root.children.map((c) => [c.className, c.getAttribute('aria-live')])).toEqual([
      ['tool-lines', 'off'],
      ['writing-lines', 'off'],
    ]);
    chat.joined('alice');
    chat.setWriting(['alice']);
    chat.toolStarted(toolStart());
    chat.clear();
    expect(root.children.map((c) => [c.className, c.children.length])).toEqual([
      ['tool-lines', 0],
      ['writing-lines', 0],
    ]);
  });

  it('notes an agent joining and leaving, and does nothing for watching, a delta, done or an error', () => {
    const { chat, root, entries } = thread();
    chat.watching('c');
    chat.delta();
    chat.done();
    chat.error();
    expect(root.children.map((c) => [c.className, c.children.length])).toEqual([
      ['tool-lines', 0],
      ['writing-lines', 0],
    ]);
    chat.joined('alice');
    chat.left('bob');
    expect(entries().map(shown)).toEqual(['div.note p"alice joined"', 'div.note p"bob left"']);
  });

  it("shows a user's message on the right and an agent's on the left, by kind, with sender, addressee, time and text", () => {
    const { chat, entries } = thread();
    chat.message(said({ from: 'user', kind: 'input', to: 'alice', text: 'Please say hi.' }));
    chat.message(said({ kind: 'internal', to: 'bob' }));
    chat.message(said({ kind: 'output', topic: 'plans' }));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-user header span.who"user → alice" time"12:34:56Z" p.text"Please say hi."',
      'article.chat-msg.from-agent.kind-internal header span.who"alice → bob" time"12:34:56Z" p.text"hello"',
      'article.chat-msg.from-agent.kind-output header span.who"alice → topic plans" time"12:34:56Z" p.text"hello"',
    ]);
    const first = entries()[0];
    expect([
      first?.getAttribute('data-from'),
      first
        ?.descendants()
        .find((d) => d.tagName === 'TIME')
        ?.getAttribute('datetime'),
    ]).toEqual(['user', AT]);
  });

  it('keeps a text’s line breaks in its bubble: a user’s, an agent’s and a presence status (R8)', () => {
    const { chat, entries } = thread();
    const text = 'line one\n\nline two\n';
    chat.message(said({ from: 'user', kind: 'input', to: 'alice', text }));
    chat.message(said({ kind: 'internal', to: 'bob', text }));
    chat.message(presence('alice', text));
    expect(entries().map((e) => e.children.filter((c) => c.className === 'text').map((t) => t.textContent))).toEqual([
      [text],
      [text],
      [text],
    ]);
  });

  it("labels a call's question 'asks' and its answer 'answers', and lists a message's files, one line each", () => {
    const { chat, entries } = thread();
    chat.message(said({ kind: 'internal', to: 'bob', call: { id: 'k1', role: 'question' } }));
    chat.message(said({ from: 'bob', kind: 'internal', call: { id: 'k1', role: 'answer', outcome: 'answered' } }));
    chat.message(said({ files: [{ id: 'f1', name: 'notes.md', size: 12, sha256: 'ab' }] }));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-agent.kind-internal.call-question header span.who"alice → bob" span.chat-label"asks" time"12:34:56Z" p.text"hello"',
      'article.chat-msg.from-agent.kind-internal.call-answer header span.who"bob → everyone" span.chat-label"answers" time"12:34:56Z" p.text"hello"',
      'article.chat-msg.from-agent.kind-output header span.who"alice → everyone" time"12:34:56Z" p.text"hello" p.file-line"  file notes.md (12 bytes, sha256 ab)"',
    ]);
  });

  it("shows an agent's presence status as its bubble, marked agent-offline when the harness marks it a failure, and only then", () => {
    const { chat, entries } = thread();
    chat.message(presence('alice', 'Hi'));
    chat.message(presence('alice', 'system failure — offline', true));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-agent.kind-status header span.who"alice → everyone" time"12:34:56Z" p.text"Hi"',
      'article.chat-msg.from-agent.kind-status.agent-offline header span.who"alice → everyone" time"12:34:56Z" p.text"system failure — offline"',
    ]);
  });

  it("notes a status within a conversation, and the harness's, as `<from>: <text>`", () => {
    const { chat, entries } = thread();
    chat.message(said({ kind: 'status', text: 'thinking' }));
    chat.message(presence('asha', 'restart 1 failed: it did not come online in time', true));
    expect(entries().map(shown)).toEqual([
      'div.note p"alice: thinking"',
      'div.note p"asha: restart 1 failed: it did not come online in time"',
    ]);
  });

  it("says an agent's refused consult in words, as a warning; an unknown reason, or the harness's, is a plain status", () => {
    const { chat, entries } = thread();
    chat.message(said({ kind: 'status', text: 'consult refused: nested_call' }));
    chat.message(said({ kind: 'status', text: 'consult refused: constructor' }));
    chat.message(said({ from: 'asha', kind: 'status', text: 'consult refused: nested_call' }));
    expect(entries().map(shown)).toEqual([
      'div.note.warning p"alice could not ask: a call here may not open another call (consult refused: nested_call)"',
      'div.note p"alice: consult refused: constructor"',
      'div.note p"asha: consult refused: nested_call"',
    ]);
  });

  it("gives every reason's words, and none for another status, a reason with none, or the table's inherited keys", () => {
    // Every reason of CALL_REFUSAL_REASONS: the thirteen a consult can be refused for, each in its words (R8), and the
    // four only an answer or a callee's post is refused for, which no `consult refused:` status carries — no words.
    expect(
      Object.fromEntries(
        CALL_REFUSAL_REASONS.map((reason) => [reason, consultRefusedWords('a', `consult refused: ${reason}`)]),
      ),
    ).toEqual({
      not_holding_delivery:
        'a could not ask: it was not handling a message when it asked (consult refused: not_holding_delivery)',
      nested_call: 'a could not ask: a call here may not open another call (consult refused: nested_call)',
      unknown_handle: 'a could not ask: it asked an agent that is not on the channel (consult refused: unknown_handle)',
      self_addressed: 'a could not ask: it asked itself (consult refused: self_addressed)',
      duplicate_addressee: 'a could not ask: it asked the same agent twice (consult refused: duplicate_addressee)',
      too_many_addressees:
        'a could not ask: it asked more than ten agents at once (consult refused: too_many_addressees)',
      empty_text: 'a could not ask: one of its questions had no text (consult refused: empty_text)',
      call_open: 'a could not ask: it already has a call open in this conversation (consult refused: call_open)',
      post_budget:
        'a could not ask: this conversation has used up its posts budget (32 agent posts unless the message set Posts budget; each agent asked takes 2) (consult refused: post_budget)',
      not_a_call: undefined,
      answer_too_large: undefined,
      call_closed: undefined,
      call_answer_only: undefined,
      pending_full: "a could not ask: an agent's record of unsaved messages is full (consult refused: pending_full)",
      conversation_ended:
        'a could not ask: the harness has already ended this conversation (consult refused: conversation_ended)',
      ask_open: 'a could not ask: a question to the user is already waiting (consult refused: ask_open)',
      consult_cap:
        'a could not ask: it has asked that agent as many times as its recipe allows in this conversation (consult refused: consult_cap)',
    });
    for (const text of [
      'thinking',
      'consult refused:',
      'consult refused: toString',
      'consult refused: a b',
      'consult refused: nope',
      'consult refused: call_closed',
    ])
      expect(consultRefusedWords('a', text), text).toBeUndefined();
  });

  it("notes the harness's gather with each addressee's outcome, and its other words to an agent or to everyone", () => {
    const { chat, entries } = thread();
    chat.message(
      said({
        from: 'asha',
        kind: 'internal',
        to: 'alice',
        call: {
          id: 'k1',
          role: 'gather',
          context: { from: 'user', text: 'q' },
          requests: [
            { to: 'bob', text: 'q1' },
            { to: 'carol', text: 'q2' },
            { to: 'dave', text: 'q3' },
          ],
          answers: [
            { from: 'bob', outcome: 'answered', text: 'yes' },
            { from: 'carol', outcome: 'passed', reason: 'not mine' },
          ],
        },
      }),
    );
    chat.message(said({ from: 'asha', kind: 'internal', to: 'bob', text: 'your answer is due' }));
    chat.message(said({ from: 'asha', kind: 'output', to: 'user', text: 'the conversation ended' }));
    chat.message(said({ from: 'asha', kind: 'internal', to: null, text: 'to everyone' }));
    expect(entries().map(shown)).toEqual([
      'div.note.gather p"collected 2/3 answers" p.note-line"bob: yes" p.note-line"carol: passed: not mine"',
      'div.note p"asha → bob: your answer is due"',
      'div.note p"asha: the conversation ended"',
      'div.note p"asha: to everyone"',
    ]);
  });

  it('notes a failure or a warning by its kind, its lines under it', () => {
    const { chat, entries } = thread();
    chat.note('the watch stopped', ['one', 'two'], 'failure');
    expect(entries().map(shown)).toEqual(['div.note.failure p"the watch stopped" p.note-line"one" p.note-line"two"']);
  });

  it('keeps one `is writing…` line per amber agent, always last, and leaves them be when the list is the same', () => {
    const { chat, root } = thread();
    chat.setWriting(['alice', 'bob']);
    chat.joined('carol');
    const lines = root.children.at(-1);
    expect(lines?.children.map((c) => [c.getAttribute('data-handle'), c.textContent])).toEqual([
      ['alice', 'alice is writing…'],
      ['bob', 'bob is writing…'],
    ]);
    expect(root.children.map((c) => c.className)).toEqual(['note', 'tool-lines', 'writing-lines']);
    const before = lines?.children;
    chat.setWriting(['alice', 'bob']);
    expect(lines?.children).toEqual(before);
    expect(lines?.children[0]).toBe(before?.[0]);
    chat.setWriting([]);
    expect(lines?.children).toEqual([]);
  });

  it(`follows the newest entry when the user is within ${String(FOLLOW_WITHIN_PX)} px of the end, and not when further up`, () => {
    const { chat, root } = thread();
    Object.assign(root, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 600 - FOLLOW_WITHIN_PX });
    chat.joined('a');
    expect(root.scrollTop).toBe(1_000);
    Object.assign(root, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 600 - FOLLOW_WITHIN_PX - 1 });
    chat.joined('b');
    expect(root.scrollTop).toBe(600 - FOLLOW_WITHIN_PX - 1);
    Object.assign(root, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 600 });
    chat.setWriting(['a']);
    expect(root.scrollTop).toBe(1_000);
  });
});

describe("each agent's colour (portal-agent-activity R2)", () => {
  it('marks every agent bubble with its member’s colour in the order first seen, director-1 and director-2 alike, and no user’s bubble or note', () => {
    const { chat, entries } = thread();
    chat.message(said({ from: 'director-1', kind: 'output' }));
    chat.message(said({ from: 'director-2', kind: 'internal', to: 'writer-1' }));
    chat.message(said({ from: 'writer-1', kind: 'output' }));
    chat.message(presence('critic-1', 'Hi'));
    chat.message(presence('critic-1', 'system failure — offline', true));
    chat.message(said({ from: 'alice', kind: 'input', to: 'director-1' }));
    chat.message(said({ from: 'asha', kind: 'output', to: 'alice' }));
    chat.joined('writer-1');
    expect(entries().map((e) => [e.className, e.getAttribute('data-colour')])).toEqual([
      ['chat-msg from-agent kind-output', '0'],
      ['chat-msg from-agent kind-internal', '0'],
      ['chat-msg from-agent kind-output', '1'],
      ['chat-msg from-agent kind-status', '2'],
      ['chat-msg from-agent kind-status agent-offline', '2'],
      ['chat-msg from-user', null],
      ['note', null],
      ['note', null],
    ]);
  });

  it('colours the director and the analyst of one channel apart, by the colours the page seeded, a tool line as its bubble', () => {
    const { chat, entries, root, colours } = thread();
    // The watch view seeds the roster, members in code-unit order: analyst 0, critic 1, director 2, writer 3.
    colours.seed('c', ['director-1', 'analyst-1', 'writer-1', 'critic-1']);
    chat.message(said({ from: 'director-1', kind: 'output' }));
    chat.message(said({ from: 'analyst-1', kind: 'internal', to: 'director-1' }));
    chat.toolStarted(toolStart());
    const tool = present(
      root.children.find((c) => c.className === 'tool-lines'),
      'the tool lines',
    ).children.map((l) => l.getAttribute('data-colour'));
    expect([entries().map((e) => [e.getAttribute('data-from'), e.getAttribute('data-colour')]), tool]).toEqual([
      [
        ['director-1', '2'],
        ['analyst-1', '0'],
      ],
      ['2'],
    ]);
  });

  it('looks a message’s colour up on its own channel, and refuses a tool event before the watch opened', () => {
    const { chat, entries, colours } = thread();
    colours.seed('other', ['analyst-1', 'critic-1']);
    chat.message(said({ from: 'critic-1', channel: 'other' }));
    chat.message(said({ from: 'critic-1' }));
    expect(entries().map((e) => e.getAttribute('data-colour'))).toEqual(['1', '0']);
    const doc = new FakeDocument();
    const unopened = new ChatThread(doc.asDocument(), asElement(doc.createElement('div')), new ManualClock(), colours);
    expect(() => {
      unopened.toolStarted(toolStart());
    }).toThrow('a tool event of director-1 came before the watch opened');
    expect(() => {
      unopened.toolProgress(toolProgress());
    }).toThrow('a tool event of director-1 came before the watch opened');
  });
});

describe("a tool call's live line (portal-agent-activity R6)", () => {
  /** The live lines: each one's call, colour and text. */
  const liveLines = (root: FakeElement) =>
    present(
      root.children.find((c) => c.className === 'tool-lines'),
      'the tool lines',
    ).children.map((l) => [l.className, l.getAttribute('data-call'), l.getAttribute('data-colour'), l.textContent]);

  it('ticks its elapsed time every 1,000 ms while it is live, after the entries and before the writing lines', () => {
    const { chat, root, clock, entries } = thread();
    expect(TOOL_TICK_MS).toBe(1_000);
    chat.setWriting(['writer-1']);
    clock.time = 5_000;
    chat.toolStarted(toolStart());
    expect(liveLines(root)).toEqual([
      [
        'tool-call',
        '0123456789abcdef',
        '0',
        'director-1 → generate (prompt "a red fox", aspect square) · 0:00 elapsed',
      ],
    ]);
    expect(clock.due.map((t) => t.at)).toEqual([6_000]);
    clock.advance(1_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square) · 0:01 elapsed',
    ]);
    clock.advance(101_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square) · 1:42 elapsed',
    ]);
    // A message meanwhile goes above the live line, which stays before the writing lines.
    chat.message(said({ from: 'writer-1', kind: 'internal' }));
    expect(root.children.map((c) => c.className)).toEqual([
      'chat-msg from-agent kind-internal',
      'tool-lines',
      'writing-lines',
    ]);
    expect(entries()).toHaveLength(1);
    expect([clock.due.length, clock.cancelled]).toEqual([1, 0]);
  });

  it('holds its changing counts in a pill filled to the steps done, the words outside it; the pill goes at the end (the owner, 2026-11-15)', () => {
    const { chat, root, clock } = thread();
    clock.time = 5_000;
    chat.toolStarted(toolStart());
    const line = () =>
      present(
        root.children.find((c) => c.className === 'tool-lines'),
        'the tool lines',
      ).children[0];
    // The fill is a custom property, never a style attribute, which the portal's CSP blocks (a754745c's review).
    const parts = () =>
      (line()?.children ?? []).map((c) => [
        c.className,
        c.textContent,
        c.getAttribute('style'),
        c.style.getPropertyValue('--done'),
      ]);
    expect(parts()).toEqual([
      ['tool-sep', ' · ', null, ''],
      ['tool-pill', '0:00 elapsed', null, ''],
    ]);
    clock.advance(4_000);
    chat.toolProgress(toolProgress({ step: 3, total: 16, leftMs: 52_000 }));
    expect(parts()).toEqual([
      ['tool-sep', ' · ', null, ''],
      ['tool-pill', '0:04 elapsed · step 3 of 16 · about 52 s left', null, '19%'],
    ]);
    // 3 / 16 = 18.75 % → 19; the last step fills it.
    chat.toolProgress(toolProgress({ step: 16, total: 16, leftMs: 0 }));
    expect(parts()[1]?.slice(2)).toEqual([null, '100%']);
    chat.toolDone(toolDone());
    expect(line()).toBeUndefined();
    expect(root.children.some((c) => c.textContent.includes('elapsed'))).toBe(false);
    // A call first heard by its progress, the watch opened mid-call, gets the same pill, filled (R1-SEM-002).
    chat.toolProgress(toolProgress({ call: 'fedcba9876543210', step: 8, total: 16, elapsedMs: 9_600, leftMs: 10_000 }));
    expect(parts()).toEqual([
      ['tool-sep', ' · ', null, ''],
      ['tool-pill', '0:09 elapsed · step 8 of 16 · about 10 s left', null, '50%'],
    ]);
  });

  it("no portal source sets a style attribute, which the portal's CSP (style-src 'self') blocks (PRINCIPLES §21)", () => {
    const dir = join(import.meta.dirname, '..', '..', 'src', 'portal');
    const setters = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /setAttribute\(\s*['"]style['"]/.test(readFileSync(join(dir, f), 'utf8')));
    expect(setters).toEqual([]);
  });

  it('at its end the live line goes and a note says how it ended; the ticking stops with the last live line', () => {
    const { chat, root, clock, entries } = thread();
    chat.toolStarted(toolStart());
    chat.toolStarted(toolStart({ handle: 'critic-1', call: 'fedcba9876543210', tool: 'judge', summary: '' }));
    expect(liveLines(root).map((l) => [l[1], l[2], l[3]])).toEqual([
      ['0123456789abcdef', '0', 'director-1 → generate (prompt "a red fox", aspect square) · 0:00 elapsed'],
      ['fedcba9876543210', '1', 'critic-1 → judge · 0:00 elapsed'],
    ]);
    chat.toolDone(toolDone());
    expect([liveLines(root).map((l) => l[1]), clock.due.length, clock.cancelled]).toEqual([['fedcba9876543210'], 1, 0]);
    chat.toolDone(
      toolDone({ handle: 'critic-1', call: 'fedcba9876543210', tool: 'judge', durationMs: 2_400, outcome: 'timeout' }),
    );
    expect([liveLines(root), clock.due.length, clock.cancelled]).toEqual([[], 0, 1]);
    expect(entries().map(shown)).toEqual([
      `div.note.tool p"director-1 → generate (prompt "a red fox", aspect square) · done in 173 s"`,
      'div.note.failure p"critic-1 → judge · failed (timeout) after 2.4 s"',
    ]);
  });

  it('notes the end of a call it never saw begin, naming the tool without its arguments', () => {
    const { chat, root, clock, entries } = thread();
    chat.toolDone(toolDone({ outcome: 'module_unavailable', durationMs: 12_345 }));
    expect([liveLines(root), clock.due.length]).toEqual([[], 0]);
    expect(entries().map(shown)).toEqual([
      'div.note.failure p"director-1 → generate · failed (module_unavailable) after 12 s"',
    ]);
  });

  it("a laddered call's line says its estimate less the elapsed time before any step, never below 0 (image-generation R25)", () => {
    const { chat, root, clock } = thread();
    chat.toolStarted(toolStart({ summary: 'pipeline hidream-i1-fast', estimateSeconds: 48 }));
    const words = 'director-1 → generate (pipeline hidream-i1-fast)';
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:00 elapsed · about 48 s left`]);
    clock.advance(7_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:07 elapsed · about 41 s left`]);
    // Past its estimate: about 0 s left, never below.
    clock.advance(50_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:57 elapsed · about 0 s left`]);
  });

  it("a laddered call's first run here says it has no estimate yet until a step tells the time left (image-generation R26; A21)", () => {
    const { chat, root, clock } = thread();
    chat.toolStarted(toolStart({ summary: 'pipeline hidream-i1-fast', firstRunHere: true }));
    const words = 'director-1 → generate (pipeline hidream-i1-fast)';
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:00 elapsed · first run here, no estimate yet`]);
    clock.advance(7_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:07 elapsed · first run here, no estimate yet`]);
    // Its first step tells no time; the next, by its rate, does.
    chat.toolProgress(toolProgress({ step: 1 }));
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:07 elapsed · step 1 of 16`]);
    chat.toolProgress(toolProgress({ step: 2, leftMs: 30_000 }));
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:07 elapsed · step 2 of 16 · about 30 s left`]);
  });

  it('a progress event says the step and the time left it gives, counting down on the page’s clock to the next (R25)', () => {
    const { chat, root, clock, entries } = thread();
    chat.toolStarted(toolStart({ summary: 'pipeline hidream-i1-fast', estimateSeconds: 48 }));
    const words = 'director-1 → generate (pipeline hidream-i1-fast)';
    clock.advance(10_000);
    // The daemon's 41,600 ms left: about 42 s.
    chat.toolProgress(toolProgress({ leftMs: 41_600 }));
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:10 elapsed · step 3 of 16 · about 42 s left`]);
    clock.advance(1_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:11 elapsed · step 3 of 16 · about 41 s left`]);
    // The next step's figures replace the last's: 28,800 ms.
    chat.toolProgress(toolProgress({ step: 7, elapsedMs: 22_400, leftMs: 28_800 }));
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:11 elapsed · step 7 of 16 · about 29 s left`]);
    clock.advance(40_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([`${words} · 0:51 elapsed · step 7 of 16 · about 0 s left`]);
    // Its end: the line goes and the note is as before, the ticking stopped.
    chat.toolDone(toolDone());
    expect([liveLines(root), clock.due.length, entries().map(shown)]).toEqual([
      [],
      0,
      [`div.note.tool p"${words} · done in 173 s"`],
    ]);
  });

  it('a call with no estimate shows its elapsed time alone, then its step alone while no time left is told; one begun before this watch gets a line at its first progress (R25)', () => {
    const { chat, root, clock } = thread();
    chat.toolStarted(toolStart());
    expect(liveLines(root).map((l) => l[3])).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square) · 0:00 elapsed',
    ]);
    chat.toolProgress(toolProgress({ step: 1, total: 4, elapsedMs: 2_000 }));
    expect(liveLines(root).map((l) => l[3])).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square) · 0:00 elapsed · step 1 of 4',
    ]);
    clock.advance(30_000);
    // critic-1's call began 12 s before its first progress reached this page: its line has no summary.
    chat.toolProgress(
      toolProgress({
        handle: 'critic-1',
        call: 'fedcba9876543210',
        tool: 'judge',
        step: 2,
        total: 8,
        elapsedMs: 12_000,
        leftMs: 36_000,
      }),
    );
    expect(liveLines(root).map((l) => [l[1], l[2], l[3]])).toEqual([
      [
        '0123456789abcdef',
        '0',
        'director-1 → generate (prompt "a red fox", aspect square) · 0:30 elapsed · step 1 of 4',
      ],
      ['fedcba9876543210', '1', 'critic-1 → judge · 0:12 elapsed · step 2 of 8 · about 36 s left'],
    ]);
    clock.advance(1_000);
    expect(liveLines(root).map((l) => l[3])).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square) · 0:31 elapsed · step 1 of 4',
      'critic-1 → judge · 0:13 elapsed · step 2 of 8 · about 35 s left',
    ]);
  });

  it('a new watch drops the live lines and cancels the tick; a late end is then a note alone', () => {
    const { chat, root, clock, entries } = thread();
    chat.toolStarted(toolStart());
    chat.clear();
    expect([liveLines(root), clock.due.length, clock.cancelled]).toEqual([[], 0, 1]);
    clock.advance(5_000);
    chat.toolDone(toolDone());
    expect(entries().map(shown)).toEqual(['div.note.tool p"director-1 → generate · done in 173 s"']);
  });
});

/**
 * A preview loader over fakes (3d-modeler R18): a returned file's bytes are a blob named for the file unless the file
 * is in `failing`; the object URLs are `blob:<name>#<n>`, counted, and every call is recorded.
 */
function previews(failing: readonly string[] = []) {
  /** The files load and save were handed: the whole ReturnedFile each, as the contract passes it. */
  const loaded: ReturnedFile[] = [];
  /** The file each object URL was made for, in order: the blob the loader gave for it. */
  const created: string[] = [];
  /** The type each object URL was asked to carry, in order (portal-agent-activity R1). */
  const types: string[] = [];
  const live = new Set<string>();
  const revoked: string[] = [];
  const saved: ReturnedFile[] = [];
  const blobs = new Map<Blob, string>();
  let made = 0;
  const loader: ThreadFiles = {
    load: (file) => {
      loaded.push(file);
      if (failing.includes(file.name)) return Promise.resolve(undefined);
      const blob = new Blob([file.name]);
      blobs.set(blob, file.name);
      return Promise.resolve(blob);
    },
    createUrl: (blob, type) => {
      created.push(present(blobs.get(blob), 'a URL made for a blob this loader gave'));
      types.push(type);
      made += 1;
      // The blob's text is the file's name, so a URL names what it shows.
      const url = `blob:${String(blob.size)}#${String(made)}`;
      live.add(url);
      return url;
    },
    revokeUrl: (url) => {
      live.delete(url);
      revoked.push(url);
    },
    save: (file) => {
      saved.push(file);
      return Promise.resolve(true);
    },
  };
  const calls = () => ({
    loaded: [...loaded],
    created: [...created],
    live: [...live],
    revoked: [...revoked],
    saved: [...saved],
  });
  return { loader, loaded, live, revoked, saved, types, calls };
}

const file = (name: string): ReturnedFile => ({ id: `id-${name}`, name, size: name.length, sha256: 'ab' });

/** A thread over `loader` in a fresh fake document. */
function previewThread(loader: ThreadFiles) {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const chat = new ChatThread(doc.asDocument(), asElement(root), new ManualClock(), new AgentColours(), loader);
  chat.watching('c');
  return {
    chat,
    root,
    images: () => root.descendants().filter((d) => d.tagName === 'IMG'),
    entries: () => root.children.filter((c) => !TRAILING.includes(c.className)),
  };
}

/** What a reader sees of each message's files: its file lines' texts, and the alts of the images in that message. */
const filesShown = (entry: FakeElement): [string[], (string | null)[]] => [
  entry.children.filter((c) => c.className === 'file-line').map((l) => l.textContent),
  entry
    .descendants()
    .filter((c) => c.tagName === 'IMG')
    .map((i) => i.getAttribute('alt')),
];

describe('inline previews of returned images (3d-modeler R18, A16)', () => {
  it('renders an <img alt> from the loader’s blob beside the unchanged file line', async () => {
    const p = previews();
    const { chat, images, entries } = previewThread(p.loader);
    chat.message(said({ files: [file('preview-1.png'), file('model.step')] }));
    await chat.previewsSettled();
    expect(p.loaded).toEqual([file('preview-1.png')]);
    expect(images().map((i) => [i.getAttribute('alt'), i.getAttribute('src')])).toEqual([
      ['preview-1.png', 'blob:13#1'],
    ]);
    // The image goes into its own message's bubble, after the file lines, which keep their text and button.
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-agent.kind-output header span.who"alice → everyone" time"12:34:56Z" p.text"hello" p.file-line button.download"Download preview-1.png" span.muted"" p.file-line button.download"Download model.step" span.muted"" a.preview-link img.preview""',
    ]);
    expect(entries().map(filesShown)).toEqual([
      [
        [
          '  file preview-1.png (13 bytes, sha256 ab) Download preview-1.png',
          '  file model.step (10 bytes, sha256 ab) Download model.step',
        ],
        ['preview-1.png'],
      ],
    ]);
    // Every call on the fake: the one image loaded and made a URL, nothing revoked or saved.
    expect(p.calls()).toEqual({
      loaded: [file('preview-1.png')],
      created: ['preview-1.png'],
      live: ['blob:13#1'],
      revoked: [],
      saved: [],
    });
  });

  it('wraps each preview in a link that opens its object URL, typed by its extension, in a new tab (portal-agent-activity R1)', async () => {
    const p = previews();
    const { chat, root } = previewThread(p.loader);
    chat.message(said({ files: [file('a.png'), file('b.JPG'), file('c.jpeg')] }));
    await chat.previewsSettled();
    const links = root.descendants().filter((d) => d.tagName === 'A');
    expect(
      links.map((a) => [
        a.className,
        a.getAttribute('href'),
        a.getAttribute('target'),
        a.getAttribute('rel'),
        a.children.map((i) => [i.tagName, i.getAttribute('src'), i.getAttribute('alt')]),
      ]),
    ).toEqual([
      ['preview-link', 'blob:5#1', '_blank', 'noopener', [['IMG', 'blob:5#1', 'a.png']]],
      ['preview-link', 'blob:5#2', '_blank', 'noopener', [['IMG', 'blob:5#2', 'b.JPG']]],
      ['preview-link', 'blob:6#3', '_blank', 'noopener', [['IMG', 'blob:6#3', 'c.jpeg']]],
    ]);
    expect(p.types).toEqual(['image/png', 'image/jpeg', 'image/jpeg']);
    // The links go with their images when the thread clears.
    chat.clear();
    expect(root.descendants().filter((d) => d.tagName === 'A')).toEqual([]);
  });

  it('plays a returned video in its own player, typed by its extension, and leaves a still an image (video-generation R20)', async () => {
    const p = previews();
    const { chat, root, images, entries } = previewThread(p.loader);
    chat.message(said({ files: [file('clip.mp4'), file('walk.webm'), file('preview.png')] }));
    await chat.previewsSettled();
    const videos = root.descendants().filter((d) => d.tagName === 'VIDEO');
    expect(
      videos.map((v) => [v.className, v.getAttribute('src'), v.getAttribute('controls'), v.getAttribute('preload')]),
    ).toEqual([
      ['preview video', 'blob:8#1', '', 'metadata'],
      ['preview video', 'blob:9#2', '', 'metadata'],
    ]);
    expect(p.types).toEqual(['video/mp4', 'video/webm', 'image/png']);
    // Each player sits in its own box with, under it, a link opening the same object URL in a new window (R20, amended
    // 2026-11-15: the owner's click-to-open); the player is not inside the link, so a click on it stays play and pause.
    // The still keeps its zoom link and its <img>.
    expect(
      root
        .descendants()
        .filter((d) => d.tagName === 'A')
        .map((a) => [
          a.className,
          a.getAttribute('href'),
          a.getAttribute('target'),
          a.getAttribute('rel'),
          a.getAttribute('title'),
          a.textContent,
          a.parentNode?.className,
        ]),
    ).toEqual([
      [
        'preview-open',
        'blob:8#1',
        '_blank',
        'noopener',
        'Open clip.mp4 in a new window',
        'Open in new window',
        'preview-video',
      ],
      [
        'preview-open',
        'blob:9#2',
        '_blank',
        'noopener',
        'Open walk.webm in a new window',
        'Open in new window',
        'preview-video',
      ],
      ['preview-link', 'blob:11#3', '_blank', 'noopener', null, '', 'chat-msg from-agent kind-output'],
    ]);
    expect(videos.map((v) => [v.parentNode?.className, v.parentNode?.tagName])).toEqual([
      ['preview-video', 'SPAN'],
      ['preview-video', 'SPAN'],
    ]);
    expect(images().map((i) => [i.getAttribute('alt'), i.getAttribute('src')])).toEqual([['preview.png', 'blob:11#3']]);
    // Each keeps its own file line, which lists all three.
    expect(entries().map(filesShown)).toEqual([
      [
        [
          '  file clip.mp4 (8 bytes, sha256 ab) Download clip.mp4',
          '  file walk.webm (9 bytes, sha256 ab) Download walk.webm',
          '  file preview.png (11 bytes, sha256 ab) Download preview.png',
        ],
        ['preview.png'],
      ],
    ]);
    // Under each player, its link (R20 as amended): the box holds the player, then the link, nothing else.
    expect(
      root
        .descendants()
        .filter((d) => d.className === 'preview-video')
        .map((box) => box.children.map((c) => [c.tagName, c.className])),
    ).toEqual([
      [
        ['VIDEO', 'preview video'],
        ['A', 'preview-open'],
      ],
      [
        ['VIDEO', 'preview video'],
        ['A', 'preview-open'],
      ],
    ]);
    // Clearing the thread takes the players out and revokes every URL behind them.
    chat.clear();
    expect(root.descendants().filter((d) => d.tagName === 'VIDEO')).toEqual([]);
    expect(root.descendants().filter((d) => d.tagName === 'A' || d.className === 'preview-video')).toEqual([]);
    expect(p.calls()).toEqual({
      loaded: [file('clip.mp4'), file('walk.webm'), file('preview.png')],
      created: ['clip.mp4', 'walk.webm', 'preview.png'],
      live: [],
      revoked: ['blob:8#1', 'blob:9#2', 'blob:11#3'],
      saved: [],
    });
  });

  it('shows 8 of 9 images and lists all 9', async () => {
    const p = previews();
    const { chat, root, images } = previewThread(p.loader);
    const names = Array.from({ length: MAX_INLINE_PREVIEWS + 1 }, (_, i) => `preview-${String(i + 1)}.png`);
    chat.message(said({ files: names.map(file) }));
    await chat.previewsSettled();
    const eight = [
      'preview-1.png',
      'preview-2.png',
      'preview-3.png',
      'preview-4.png',
      'preview-5.png',
      'preview-6.png',
      'preview-7.png',
      'preview-8.png',
    ];
    const urls = [
      'blob:13#1',
      'blob:13#2',
      'blob:13#3',
      'blob:13#4',
      'blob:13#5',
      'blob:13#6',
      'blob:13#7',
      'blob:13#8',
    ];
    expect(images().map((i) => [i.getAttribute('alt'), i.getAttribute('src')])).toEqual(
      eight.map((name, i) => [name, urls[i]]),
    );
    expect(p.calls()).toEqual({ loaded: eight.map(file), created: eight, live: urls, revoked: [], saved: [] });
    expect(
      root
        .descendants()
        .filter((d) => d.className === 'file-line')
        .map((l) => l.textContent),
    ).toEqual([
      '  file preview-1.png (13 bytes, sha256 ab) Download preview-1.png',
      '  file preview-2.png (13 bytes, sha256 ab) Download preview-2.png',
      '  file preview-3.png (13 bytes, sha256 ab) Download preview-3.png',
      '  file preview-4.png (13 bytes, sha256 ab) Download preview-4.png',
      '  file preview-5.png (13 bytes, sha256 ab) Download preview-5.png',
      '  file preview-6.png (13 bytes, sha256 ab) Download preview-6.png',
      '  file preview-7.png (13 bytes, sha256 ab) Download preview-7.png',
      '  file preview-8.png (13 bytes, sha256 ab) Download preview-8.png',
      '  file preview-9.png (13 bytes, sha256 ab) Download preview-9.png',
    ]);
  });

  it('keeps the file line and adds no image when the bytes could not be fetched', async () => {
    const p = previews(['preview-1.png']);
    const { chat, images, entries } = previewThread(p.loader);
    chat.message(said({ files: [file('preview-1.png')] }));
    await chat.previewsSettled();
    expect(images()).toEqual([]);
    // Every call on the fake: the one load, which failed, so no URL made or revoked, and no save.
    expect(p.calls()).toEqual({ loaded: [file('preview-1.png')], created: [], live: [], revoked: [], saved: [] });
    expect(entries().map(filesShown)).toEqual([
      [['  file preview-1.png (13 bytes, sha256 ab) Download preview-1.png'], []],
    ]);
  });

  it('revokes the oldest preview message’s URLs and drops its images when the thread keeps more than MAX_PREVIEW_MESSAGES', async () => {
    const p = previews();
    const { chat, entries } = previewThread(p.loader);
    expect(MAX_PREVIEW_MESSAGES).toBe(10);
    for (let n = 1; n <= MAX_PREVIEW_MESSAGES + 1; n += 1) {
      chat.message(said({ id: `m${String(n)}`, files: [file(`p${String(n)}.png`)] }));
      await chat.previewsSettled();
    }
    // Every call on the fake: each message's image loaded and given a URL, the oldest one's revoked, no save.
    const names = [
      'p1.png',
      'p2.png',
      'p3.png',
      'p4.png',
      'p5.png',
      'p6.png',
      'p7.png',
      'p8.png',
      'p9.png',
      'p10.png',
      'p11.png',
    ];
    expect(p.calls()).toEqual({
      loaded: names.map(file),
      created: names,
      live: [
        'blob:6#2',
        'blob:6#3',
        'blob:6#4',
        'blob:6#5',
        'blob:6#6',
        'blob:6#7',
        'blob:6#8',
        'blob:6#9',
        'blob:7#10',
        'blob:7#11',
      ],
      revoked: ['blob:6#1'],
      saved: [],
    });
    // The oldest message keeps its bubble and its file line, only its image gone; each other keeps its own image.
    expect(entries().map(filesShown)).toEqual([
      [['  file p1.png (6 bytes, sha256 ab) Download p1.png'], []],
      [['  file p2.png (6 bytes, sha256 ab) Download p2.png'], ['p2.png']],
      [['  file p3.png (6 bytes, sha256 ab) Download p3.png'], ['p3.png']],
      [['  file p4.png (6 bytes, sha256 ab) Download p4.png'], ['p4.png']],
      [['  file p5.png (6 bytes, sha256 ab) Download p5.png'], ['p5.png']],
      [['  file p6.png (6 bytes, sha256 ab) Download p6.png'], ['p6.png']],
      [['  file p7.png (6 bytes, sha256 ab) Download p7.png'], ['p7.png']],
      [['  file p8.png (6 bytes, sha256 ab) Download p8.png'], ['p8.png']],
      [['  file p9.png (6 bytes, sha256 ab) Download p9.png'], ['p9.png']],
      [['  file p10.png (7 bytes, sha256 ab) Download p10.png'], ['p10.png']],
      [['  file p11.png (7 bytes, sha256 ab) Download p11.png'], ['p11.png']],
    ]);
  });

  it('revokes every live URL when the thread is cleared', async () => {
    const p = previews();
    const { chat, images } = previewThread(p.loader);
    chat.message(said({ files: [file('a.png'), file('b.jpg')] }));
    await chat.previewsSettled();
    expect([...p.live]).toEqual(['blob:5#1', 'blob:5#2']);
    chat.clear();
    expect(images()).toEqual([]);
    expect(p.calls()).toEqual({
      loaded: [file('a.png'), file('b.jpg')],
      created: ['a.png', 'b.jpg'],
      live: [],
      revoked: ['blob:5#1', 'blob:5#2'],
      saved: [],
    });
  });

  it('makes no URL for bytes that arrive after the thread was cleared', async () => {
    const p = previews();
    const { chat, images } = previewThread(p.loader);
    chat.message(said({ files: [file('late.png')] }));
    chat.clear();
    await chat.previewsSettled();
    expect(images()).toEqual([]);
    expect(p.calls()).toEqual({ loaded: [file('late.png')], created: [], live: [], revoked: [], saved: [] });
  });

  it('loads no further image of a message cleared mid-load, and aborts the load in flight so it reports nothing', async () => {
    const p = previews();
    const signals: AbortSignal[] = [];
    const pending: ((blob: Blob) => void)[] = [];
    const loader: ThreadFiles = {
      ...p.loader,
      load: (f, signal) => {
        p.loaded.push(f);
        signals.push(signal);
        return new Promise((resolve) => {
          pending.push(resolve);
        });
      },
    };
    const { chat, images } = previewThread(loader);
    chat.message(said({ files: [file('a.png'), file('b.png'), file('c.png')] }));
    expect([p.loaded, signals.map((s) => s.aborted)]).toEqual([[file('a.png')], [false]]);
    chat.clear();
    expect(signals.map((s) => s.aborted)).toEqual([true]);
    expect(pending).toHaveLength(1);
    present(pending[0], 'the load in flight')(new Blob(['a.png']));
    await chat.previewsSettled();
    expect([p.loaded, p.live.size, p.revoked.length, images().length]).toEqual([[file('a.png')], 0, 0, 0]);
  });

  it('aborts the loads of the oldest preview message when the thread trims it, the newer ones not', () => {
    const p = previews();
    const signals = new Map<string, AbortSignal>();
    const loader: ThreadFiles = {
      ...p.loader,
      load: (f, signal) => {
        signals.set(f.name, signal);
        return new Promise(() => undefined);
      },
    };
    const { chat } = previewThread(loader);
    for (let n = 1; n <= MAX_PREVIEW_MESSAGES + 1; n += 1)
      chat.message(said({ id: `m${String(n)}`, files: [file(`p${String(n)}.png`)] }));
    expect([...signals].filter(([, s]) => s.aborted).map(([name]) => name)).toEqual(['p1.png']);
    expect(signals.size).toBe(MAX_PREVIEW_MESSAGES + 1);
  });

  it('a thread with no loader shows the file lines only', () => {
    const { chat, entries } = thread();
    chat.message(said({ files: [file('preview-1.png')] }));
    // The plain file line: no image, and no Download button either.
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-agent.kind-output header span.who"alice → everyone" time"12:34:56Z" p.text"hello" p.file-line"  file preview-1.png (13 bytes, sha256 ab)"',
    ]);
  });
});

describe('a returned sound, played in its own player (docs/plans/archive/film-crew.md R26)', () => {
  it('plays a .wav as <audio controls preload="metadata"> on an object URL typed audio/wav, revoked with the message', async () => {
    const p = previews();
    const { chat, root, entries } = previewThread(p.loader);
    chat.message(said({ files: [file('take.wav'), file('notes.txt'), file('MIX.WAV'), file('preview.png')] }));
    await chat.previewsSettled();
    const players = root.descendants().filter((d) => d.tagName === 'AUDIO');
    expect(
      players.map((a) => [
        a.className,
        a.getAttribute('src'),
        a.getAttribute('controls'),
        a.getAttribute('preload'),
        a.getAttribute('title'),
        a.parentNode?.className,
      ]),
    ).toEqual([
      ['preview audio', 'blob:8#1', '', 'metadata', 'take.wav', 'chat-msg from-agent kind-output'],
      ['preview audio', 'blob:7#2', '', 'metadata', 'MIX.WAV', 'chat-msg from-agent kind-output'],
    ]);
    expect(p.types).toEqual(['audio/wav', 'audio/wav', 'image/png']);
    // Every file keeps its line; the text file is listed and never fetched.
    expect(entries().map(filesShown)).toEqual([
      [
        [
          '  file take.wav (8 bytes, sha256 ab) Download take.wav',
          '  file notes.txt (9 bytes, sha256 ab) Download notes.txt',
          '  file MIX.WAV (7 bytes, sha256 ab) Download MIX.WAV',
          '  file preview.png (11 bytes, sha256 ab) Download preview.png',
        ],
        ['preview.png'],
      ],
    ]);
    // Clearing the thread takes the players out and revokes every URL behind them.
    chat.clear();
    expect(root.descendants().filter((d) => d.tagName === 'AUDIO')).toEqual([]);
    expect(p.calls()).toEqual({
      loaded: [file('take.wav'), file('MIX.WAV'), file('preview.png')],
      created: ['take.wav', 'MIX.WAV', 'preview.png'],
      live: [],
      revoked: ['blob:8#1', 'blob:7#2', 'blob:11#3'],
      saved: [],
    });
  });

  it('counts a sound against MAX_INLINE_PREVIEWS: of 9 .wav files 8 are played, and all 9 listed', async () => {
    const p = previews();
    const { chat, root, entries } = previewThread(p.loader);
    const names = Array.from({ length: MAX_INLINE_PREVIEWS + 1 }, (_, i) => `take-${String(i + 1)}.wav`);
    chat.message(said({ files: names.map(file) }));
    await chat.previewsSettled();
    expect(
      root
        .descendants()
        .filter((d) => d.tagName === 'AUDIO')
        .map((a) => a.getAttribute('title')),
    ).toEqual(names.slice(0, MAX_INLINE_PREVIEWS));
    expect(p.loaded).toEqual(names.slice(0, MAX_INLINE_PREVIEWS).map(file));
    expect(entries().map(filesShown)[0]?.[0]).toHaveLength(MAX_INLINE_PREVIEWS + 1);
  });
});

describe('a returned document, drawn as text, and an older bubble shown again (docs/plans/archive/film-crew.md R26, A6)', () => {
  /** A loader that answers each file's bytes from `contents` by name, and counts what it was asked and what it made. */
  function documents(contents: Readonly<Record<string, string>>) {
    const loaded: string[] = [];
    const urls: string[] = [];
    const revoked: string[] = [];
    const loader: ThreadFiles = {
      load: (f) => {
        loaded.push(f.name);
        return Promise.resolve(new Blob([present(contents[f.name], `the bytes of ${f.name}`)]));
      },
      createUrl: () => {
        urls.push(`blob:#${String(urls.length + 1)}`);
        return present(urls.at(-1), 'the URL just made');
      },
      revokeUrl: (url) => revoked.push(url),
      save: () => Promise.resolve(true),
    };
    return { loader, loaded, urls, revoked };
  }
  /** Each drawn document of `root`: its class, whether it is open, and each child's tag and text. */
  const drawn = (root: FakeElement) =>
    root
      .descendants()
      .filter((d) => d.tagName === 'DETAILS')
      .map((d) => [d.className, d.children.map((c) => [c.tagName, c.className, c.textContent])]);

  it('draws a .md as its text in <details><summary>name</summary><pre>, never as HTML: an embedded <script> stays text, and no URL is made', async () => {
    const SCRIPT = '# Scene 1\n\n<script>alert(1)</script>\n<b>bold</b> & more\n';
    const d = documents({ 'script-v1.md': SCRIPT, 'NOTES.MD': 'notes', 'data.json': '{}' });
    const { chat, root, entries } = previewThread(d.loader);
    chat.message(said({ files: [file('script-v1.md'), file('data.json'), file('NOTES.MD')] }));
    await chat.previewsSettled();
    // Only the documents were fetched: any other file is its line and its Download button, as before.
    expect(d.loaded).toEqual(['script-v1.md', 'NOTES.MD']);
    expect(drawn(root)).toEqual([
      [
        'preview-document',
        [
          ['SUMMARY', '', 'script-v1.md'],
          ['PRE', '', SCRIPT],
        ],
      ],
      [
        'preview-document',
        [
          ['SUMMARY', '', 'NOTES.MD'],
          ['PRE', '', 'notes'],
        ],
      ],
    ]);
    // The text is one text node of the <pre>: nothing of it became an element.
    const tags = root.descendants().map((x) => x.tagName);
    expect(tags.filter((t) => t === 'SCRIPT' || t === 'B')).toEqual([]);
    expect(
      root
        .descendants()
        .filter((x) => x.tagName === 'PRE')
        .map((pre) => pre.children.length),
    ).toEqual([0, 0]);
    expect([d.urls, d.revoked]).toEqual([[], []]);
    // Every file keeps its line and its button; the documents come after them, in the bubble.
    expect(entries().map(filesShown)).toEqual([
      [
        [
          '  file script-v1.md (12 bytes, sha256 ab) Download script-v1.md',
          '  file data.json (9 bytes, sha256 ab) Download data.json',
          '  file NOTES.MD (8 bytes, sha256 ab) Download NOTES.MD',
        ],
        [],
      ],
    ]);
  });

  it('draws the first 65,536 bytes of a longer document and says how many bytes remain; one of exactly 65,536 is drawn whole', async () => {
    expect(DOCUMENT_PREVIEW_MAX_BYTES).toBe(65_536);
    const d = documents({ 'long.md': 'a'.repeat(65_536) + 'TAIL!', 'exact.md': 'b'.repeat(65_536) });
    const { chat, root } = previewThread(d.loader);
    chat.message(said({ files: [file('long.md'), file('exact.md')] }));
    await chat.previewsSettled();
    expect(drawn(root)).toEqual([
      [
        'preview-document',
        [
          ['SUMMARY', '', 'long.md'],
          ['PRE', '', 'a'.repeat(65_536)],
          ['P', 'muted', '5 more bytes are not shown: Download long.md has the whole file.'],
        ],
      ],
      [
        'preview-document',
        [
          ['SUMMARY', '', 'exact.md'],
          ['PRE', '', 'b'.repeat(65_536)],
        ],
      ],
    ]);
  });

  // The short reviews' R1-COVERAGE-006 and R1-SEM-003: the rule an image has (a load that ends after the thread was
  // cleared draws nothing), for a document whose bytes arrived and whose text is still being read.
  it('draws nothing of a document whose text is read after the thread was cleared', async () => {
    let read!: (text: string) => void;
    const text = new Promise<string>((resolve) => (read = resolve));
    const reading = { asked: 0 };
    // A blob whose first bytes' text the test holds: `slice` answers a blob whose `text()` is the held promise.
    const held = {
      size: 5,
      slice: () => {
        reading.asked += 1;
        return { text: () => text };
      },
    } as unknown as Blob;
    const loader: ThreadFiles = {
      load: () => Promise.resolve(held),
      createUrl: () => {
        throw new Error('a document makes no URL');
      },
      revokeUrl: () => undefined,
      save: () => Promise.resolve(true),
    };
    const { chat, root, entries } = previewThread(loader);
    chat.message(said({ files: [file('late.md')] }));
    // The bytes have arrived and their text is being read when the thread is cleared for a new watch.
    await new Promise((resolve) => setImmediate(resolve));
    expect(reading.asked).toBe(1);
    // The bubble itself, kept: cleared, it is out of the thread, and nothing may be drawn into it afterwards either.
    const bubble = present(entries()[0], 'the bubble');
    chat.clear();
    read('# late');
    await chat.previewsSettled();
    await new Promise((resolve) => setImmediate(resolve));
    expect([entries(), drawn(root), drawn(bubble)]).toEqual([[], [], []]);
  });

  it(`counts against the ${String(MAX_INLINE_PREVIEWS)} previews of a bubble with its images, in the files' order`, async () => {
    const names = ['1.png', '2.md', '3.png', '4.md', '5.png', '6.md', '7.png', '8.md', '9.md', '10.png'];
    const d = documents(Object.fromEntries(names.map((n) => [n, n])));
    const { chat, root, images } = previewThread(d.loader);
    chat.message(said({ files: names.map(file) }));
    await chat.previewsSettled();
    expect(d.loaded).toEqual(names.slice(0, 8));
    expect(images().map((i) => i.getAttribute('alt'))).toEqual(['1.png', '3.png', '5.png', '7.png']);
    expect(drawn(root).map((x) => (x[1] as string[][])[0]?.[2])).toEqual(['2.md', '4.md', '6.md', '8.md']);
  });

  it('an eleventh bubble with files drops the first bubble’s previews and leaves it a Show button, which draws them again as the newest and drops the second’s', async () => {
    const d = documents({
      'a.md': 'A',
      ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${String(i + 1)}.png`, 'x'])),
    });
    const { chat, entries } = previewThread(d.loader);
    chat.message(said({ id: 'm1', files: [file('p1.png'), file('a.md')] }));
    await chat.previewsSettled();
    for (let n = 2; n <= MAX_PREVIEW_MESSAGES; n += 1) {
      chat.message(said({ id: `m${String(n)}`, files: [file(`p${String(n)}.png`)] }));
      await chat.previewsSettled();
    }
    /** Each bubble's previews as a reader sees them: its images' alts, its documents' names, and its Show button. */
    const state = () =>
      entries().map((e) => [
        e
          .descendants()
          .filter((c) => c.tagName === 'IMG')
          .map((i) => i.getAttribute('alt')),
        e
          .descendants()
          .filter((c) => c.tagName === 'SUMMARY')
          .map((x) => x.textContent),
        e.children
          .filter((c) => c.className === 'show-previews')
          .map(
            (b) =>
              `${b.tagName} ${String(b.getAttribute('type'))} ${b.textContent}: ${String(b.getAttribute('title'))}`,
          ),
      ]);
    const live = (n: number) => [[`p${String(n)}.png`], [], []];
    // Ten bubbles, all live: no bubble has a Show button.
    expect(state()).toEqual([[['p1.png'], ['a.md'], []], ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map(live)]);
    chat.message(said({ id: 'm11', files: [file('p11.png')] }));
    await chat.previewsSettled();
    // The button says how many previews it brings back: the first bubble's two, the second's one.
    const dropped = (previews: number) => [
      [],
      [],
      [`BUTTON button Show: Show this message's ${String(previews)} previews again`],
    ];
    expect(state()).toEqual([dropped(2), ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(live)]);
    expect(d.revoked).toEqual(['blob:#1']);
    // Show: the first bubble's previews are fetched and drawn again, its button gone; the second, now the oldest of
    // the ten, is dropped and gets the button.
    const loadedBefore = d.loaded.length;
    present(
      present(entries()[0], 'the first bubble').children.find((c) => c.className === 'show-previews'),
      'its Show button',
    ).click();
    await chat.previewsSettled();
    expect(d.loaded.slice(loadedBefore)).toEqual(['p1.png', 'a.md']);
    expect(state()).toEqual([[['p1.png'], ['a.md'], []], dropped(1), ...[3, 4, 5, 6, 7, 8, 9, 10, 11].map(live)]);
    // The first bubble's first URL and the second bubble's are revoked; ten bubbles' previews are live, no more.
    expect(d.revoked).toEqual(['blob:#1', 'blob:#2']);
    expect(d.urls).toHaveLength(12);
    // Cleared: every preview and every Show button goes with the thread's entries.
    chat.clear();
    expect(entries()).toEqual([]);
    expect(d.revoked).toHaveLength(12);
  });
});

describe('a Download button on every returned file (3d-modeler R18, A16)', () => {
  const buttonsOf = (root: FakeElement): FakeElement[] => root.descendants().filter((d) => d.tagName === 'BUTTON');

  it('offers one on each file line, whatever the file, saving that file only', async () => {
    const p = previews();
    const { chat, root } = previewThread(p.loader);
    chat.message(said({ files: [file('preview-1.png'), file('model.step')] }));
    await chat.previewsSettled();
    const buttons = buttonsOf(root);
    expect(buttons.map((b) => [b.className, b.textContent])).toEqual([
      ['download', 'Download preview-1.png'],
      ['download', 'Download model.step'],
    ]);
    buttons[1]?.click();
    expect(p.calls()).toEqual({
      loaded: [file('preview-1.png')],
      created: ['preview-1.png'],
      live: ['blob:13#1'],
      revoked: [],
      saved: [file('model.step')],
    });
  });

  it('disables the button while the save runs and says what it did', async () => {
    const p = previews();
    const finishers: ((saved: boolean) => void)[] = [];
    const saving: ReturnedFile[] = [];
    const slow: ThreadFiles = {
      ...p.loader,
      save: (f) =>
        new Promise<boolean>((resolve) => {
          saving.push(f);
          finishers.push(resolve);
        }),
    };
    const { chat, root } = previewThread(slow);
    chat.message(said({ files: [file('model.3mf')] }));
    const button = buttonsOf(root)[0];
    const status = root.descendants().find((d) => d.className === 'muted');
    button?.click();
    button?.click();
    expect([button?.disabled, status?.textContent]).toEqual([true, ' downloading…']);
    // The second click, on a disabled button, starts no second save.
    expect([saving, finishers.length, p.saved]).toEqual([[file('model.3mf')], 1, []]);
    finishers[0]?.(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect([button?.disabled, status?.textContent]).toEqual([
      false,
      ` saved through the browser (${String('model.3mf'.length)} bytes, sha256 checked)`,
    ]);
    // model.3mf is no image: nothing loaded, no URL made or revoked; the save went through `slow` alone.
    expect([p.calls(), saving]).toEqual([
      { loaded: [], created: [], live: [], revoked: [], saved: [] },
      [file('model.3mf')],
    ]);
  });

  it('leaves the status empty when the save was refused, and the button usable again', async () => {
    const p = previews();
    const refusedSaves: ReturnedFile[] = [];
    const refused: ThreadFiles = {
      ...p.loader,
      save: (f) => {
        refusedSaves.push(f);
        return Promise.resolve(false);
      },
    };
    const { chat, root } = previewThread(refused);
    chat.message(said({ files: [file('model.3mf')] }));
    const button = buttonsOf(root)[0];
    const status = root.descendants().find((d) => d.className === 'muted');
    button?.click();
    // The click reached the save: the button is busy and says so until the refusal comes back.
    expect([button?.disabled, status?.textContent, refusedSaves]).toEqual([true, ' downloading…', [file('model.3mf')]]);
    await new Promise((resolve) => setImmediate(resolve));
    expect([button?.disabled, status?.textContent, refusedSaves]).toEqual([false, '', [file('model.3mf')]]);
    expect(p.calls()).toEqual({ loaded: [], created: [], live: [], revoked: [], saved: [] });
  });

  it('a thread with no file source lists the lines without buttons', () => {
    const { chat, entries } = thread();
    chat.message(said({ files: [file('model.step')] }));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-agent.kind-output header span.who"alice → everyone" time"12:34:56Z" p.text"hello" p.file-line"  file model.step (10 bytes, sha256 ab)"',
    ]);
  });
});

describe("a user's attachments (docs/plans/archive/image-generation.md R20, A15)", () => {
  const UPLOAD = '/channel/upload-0123456789abcdef';
  /** A stand-in for a file's sha256, by its name: what the page sent and the message's attachment are matched by. */
  const shaOf = (name: string): string => `sha-${name}`;
  /** An attachment at `<UPLOAD>/<name>`, as the watch stream carries it on a user's input. */
  const attachment = (name: string, size = name.length) => ({ path: `${UPLOAD}/${name}`, size, sha256: shaOf(name) });
  /** A user's input from `ann`, its attachments `names`. */
  const input = (names: readonly string[], id = 'in-1'): ConversationMessage =>
    said({ id, from: 'ann', kind: 'input', text: 'edit this', attachments: names.map((n) => attachment(n)) });

  /** A file source whose every call is recorded: an object URL `blob:local#<n>` for each blob, by the File's name. */
  function source() {
    const created: [string, string][] = [];
    const revoked: string[] = [];
    const loaded: ReturnedFile[] = [];
    const loader: ThreadFiles = {
      load: (f) => {
        loaded.push(f);
        return Promise.resolve(undefined);
      },
      createUrl: (blob, type) => {
        created.push([(blob as File).name, type]);
        return `blob:local#${String(created.length)}`;
      },
      revokeUrl: (url) => {
        revoked.push(url);
      },
      save: () => Promise.resolve(true),
    };
    return { loader, created, revoked, loaded };
  }

  it("draws each PNG or JPEG the page sent from its own bytes, typed by its extension, beside every attachment's line; one it does not hold — replayed — is its line alone", () => {
    const s = source();
    const { chat, entries } = previewThread(s.loader);
    chat.sent(shaOf('cat.png'), new File(['cat'], 'cat.png'));
    chat.sent(shaOf('dog.JPG'), new File(['dog'], 'dog.JPG'));
    chat.sent(shaOf('notes.txt'), new File(['notes'], 'notes.txt'));
    chat.message(input(['cat.png', 'dog.JPG', 'notes.txt', 'old.png']));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-user header span.who"ann → everyone" time"12:34:56Z" p.text"edit this" p.file-line.attachment"cat.png (7 bytes)" p.file-line.attachment"dog.JPG (7 bytes)" p.file-line.attachment"notes.txt (9 bytes)" p.file-line.attachment"old.png (7 bytes)" a.preview-link img.preview"" a.preview-link img.preview""',
    ]);
    const links = entries()
      .flatMap((e) => e.descendants())
      .filter((d) => d.tagName === 'A');
    expect([
      links.map((a) => [
        a.getAttribute('href'),
        a.getAttribute('target'),
        a.getAttribute('rel'),
        a.children.map((i) => [i.getAttribute('src'), i.getAttribute('alt')]),
      ]),
      s.created,
      // Nothing fetched back: the bytes are the page's own.
      s.loaded,
      s.revoked,
    ]).toEqual([
      [
        ['blob:local#1', '_blank', 'noopener', [['blob:local#1', 'cat.png']]],
        ['blob:local#2', '_blank', 'noopener', [['blob:local#2', 'dog.JPG']]],
      ],
      [
        ['cat.png', 'image/png'],
        ['dog.JPG', 'image/jpeg'],
      ],
      [],
      [],
    ]);
  });

  it('plays a video the page sent in its bubble, its link under it, typed by its extension; trimmed or cleared, both go and the URL is revoked (video-generation R20 as amended)', () => {
    const s = source();
    const { chat, root, entries } = previewThread(s.loader);
    chat.sent(shaOf('walk.mp4'), new File(['walk'], 'walk.mp4'));
    chat.message(input(['walk.mp4'], 'in-1'));
    const box = (): [string, string, (string | null)[]][] =>
      root
        .descendants()
        .filter((d) => d.className === 'preview-video')
        .map((b) => [
          b.tagName,
          b.className,
          b.children.flatMap((c) => [
            c.tagName,
            c.getAttribute('src') ?? c.getAttribute('href'),
            c.getAttribute('target'),
          ]),
        ]);
    expect([box(), s.created, s.loaded, s.revoked]).toEqual([
      [['SPAN', 'preview-video', ['VIDEO', 'blob:local#1', null, 'A', 'blob:local#1', '_blank']]],
      [['walk.mp4', 'video/mp4']],
      [],
      [],
    ]);
    // Ten newer messages with a held still each trim the first: its box goes and its URL is revoked, its line stays.
    for (let n = 2; n <= MAX_PREVIEW_MESSAGES + 1; n += 1) {
      chat.sent(shaOf(`p${String(n)}.png`), new File(['p'], `p${String(n)}.png`));
      chat.message(input([`p${String(n)}.png`], `in-${String(n)}`));
    }
    expect([box(), s.revoked, present(entries()[0], 'the first bubble').children.map((c) => c.className)]).toEqual([
      [],
      ['blob:local#1'],
      ['', 'text', 'file-line attachment'],
    ]);
    // A sent video's box goes on clear too.
    chat.sent(shaOf('run.webm'), new File(['run'], 'run.webm'));
    chat.message(input(['run.webm'], 'in-12'));
    const before = box().length;
    chat.clear();
    expect([before, box(), s.revoked.at(-1), s.created.at(-1)]).toEqual([
      1,
      [],
      `blob:local#${String(MAX_PREVIEW_MESSAGES + 2)}`,
      ['run.webm', 'video/webm'],
    ]);
  });

  it('forgets a held file once its bubble shows it, and every held file when the thread clears: shown again, it is its line alone', () => {
    const s = source();
    const { chat, images, entries } = previewThread(s.loader);
    chat.sent(shaOf('a.png'), new File(['a'], 'a.png'));
    chat.message(input(['a.png'], 'in-1'));
    chat.message(input(['a.png'], 'in-2'));
    const shownTwice = [images().map((i) => i.getAttribute('src')), entries().length];
    chat.sent(shaOf('b.png'), new File(['b'], 'b.png'));
    chat.clear();
    chat.message(input(['b.png'], 'in-3'));
    expect([shownTwice, images(), entries().map(shown), s.created, s.revoked]).toEqual([
      [['blob:local#1'], 2],
      [],
      [
        'article.chat-msg.from-user header span.who"ann → everyone" time"12:34:56Z" p.text"edit this" p.file-line.attachment"b.png (5 bytes)"',
      ],
      [['a.png', 'image/png']],
      // The clear revoked the one URL it had made.
      ['blob:local#1'],
    ]);
  });

  it('revokes a held image’s URL when the thread trims its message, its line staying', () => {
    const s = source();
    const { chat, entries } = previewThread(s.loader);
    for (let n = 1; n <= MAX_PREVIEW_MESSAGES + 1; n += 1) {
      chat.sent(shaOf(`p${String(n)}.png`), new File(['p'], `p${String(n)}.png`));
      chat.message(input([`p${String(n)}.png`], `in-${String(n)}`));
    }
    const attachedShown = (entry: FakeElement): [string[], (string | null)[]] => [
      entry.children.filter((c) => c.className === 'file-line attachment').map((l) => l.textContent),
      entry
        .descendants()
        .filter((c) => c.tagName === 'IMG')
        .map((i) => i.getAttribute('alt')),
    ];
    expect([s.created.length, s.revoked, entries().slice(0, 2).map(attachedShown)]).toEqual([
      11,
      ['blob:local#1'],
      [
        [['p1.png (6 bytes)'], []],
        [['p2.png (6 bytes)'], ['p2.png']],
      ],
    ]);
  });

  it(`draws at most ${String(MAX_INLINE_PREVIEWS)} of a message's held images, listing every one`, () => {
    const s = source();
    const { chat, images, entries } = previewThread(s.loader);
    const names = Array.from({ length: MAX_INLINE_PREVIEWS + 1 }, (_, i) => `i${String(i)}.png`);
    for (const name of names) chat.sent(shaOf(name), new File(['i'], name));
    chat.message(input(names));
    expect([
      images().length,
      present(entries()[0], 'the bubble').children.filter((c) => c.className === 'file-line attachment').length,
    ]).toEqual([8, 9]);
  });

  it('a thread with no file source lists the attachment lines only, a held image too', () => {
    const { chat, entries } = thread();
    chat.sent(shaOf('cat.png'), new File(['cat'], 'cat.png'));
    chat.message(input(['cat.png']));
    expect(entries().map(shown)).toEqual([
      'article.chat-msg.from-user header span.who"ann → everyone" time"12:34:56Z" p.text"edit this" p.file-line.attachment"cat.png (7 bytes)"',
    ]);
  });
});

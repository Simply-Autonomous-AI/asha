// The Chat page's thread (docs/plans/chat.md, Part 3): the log of one chat, drawn into the element it is given from
// `ThreadProps` and nothing else. `createThread(root, props, kit)` makes `root` the log (class `c-thread`, role `log`,
// polite, named "Conversation", busy while a reply is written or a chat is swapped) and returns a view whose `update`
// draws the new props. It keeps no state but what it drew: two threads on one page show what each is given.
//
// The log holds, in this order: the quiet note when older messages were left out; the greeting when there is no message
// and no reply that has begun (and the messages are not being read); for each saved message its cards (the kit's, one slot
// for each card) and its bubble; the reply being written (one bubble, which takes the place of the saved `answering`
// message's own when the last message is that, so that a reply is never drawn twice), ending in its cursor or, while no
// words come, its thinking mark, and the card of the search or the read that is running; each prompt waiting to be sent, with the notice of one that was not; and the starting step (the kit's) last.
// A reply stands after the message it answers: a saved message of the person's, or else the first prompt waiting that was
// sent, with the prompts that wait behind it after the reply. A reply that has written nothing and searches for nothing is
// not drawn, unless a saved message of the person's stands to be answered: nothing has begun to answer a prompt that is
// still waiting, and an empty bubble with a cursor would say that something had.
//
// A draw does not rebuild what did not change. Every piece the log holds is a slot with a key and a list of the values
// it was made from; a piece whose values are the same as last time is the same element, so a link that has the focus, a
// card that is open and a bar that is running keep going while a reply grows below them. The values are what a piece is
// drawn from and not the objects that carry it: a re-read of the chat gives new objects of the same messages (at the
// start and the end of each reply, and on every channel answer), and a message, a card or a source that reads the same
// is the same piece, so each is keyed by its data written out (`fingerprint`, kept for as long as the object lives).
// The cards are one slot each, by their place among the message's searches and among its reads, so that a reply that
// gains a card as it goes keeps the cards that stood, open or not. The reply being written is a slot of its own, whose
// element is kept for the life of the reply (message.ts, `createReply`): the text goes in as it grows and only the block
// that changed is drawn again. The children of the log are then put in order moving only what is out of place, after
// taking away what is no longer there. A list that repeats an id draws each message once (the second is `id#2`), since
// one record of the server's is no reason to lose another's words.
//
// While a chat is swapped for another (a draw whose first piece is not the one before it: another chat's first message,
// older messages put before the others) the log is `aria-busy` until the next frame, so that a reader does not read the
// whole of it as it is put in.
//
// That the log follows its end while a reply is written is not here: the element that scrolls is the page's, outside
// the thread, and what a browser does with a scroll is a browser case (T23), not one the fake page can show.

import {
  createReply,
  greeting,
  messageBubble,
  notSentNotice,
  olderNote,
  runningSearch,
  waitingBubble,
} from './message.js';
import type { Reply, WaitingChip } from './message.js';
import type { LiveReply, Message, ThreadKit, ThreadProps, View, Waiting } from './shapes.js';

/** One piece of the log: what it is called, what it was made from, and how to make it. */
interface Slot {
  readonly key: string;
  readonly values: readonly unknown[];
  build(): HTMLElement[];
}

/** What a slot made last time. */
interface Made {
  readonly values: readonly unknown[];
  readonly nodes: HTMLElement[];
}

/** The key of the reply being written, whether its text is held by a saved `answering` message or not. */
const REPLY = 'reply';

const sameValues = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((value, i) => Object.is(value, b[i]));

/** What each object that is read again was last written out as: the data is written out once for as long as the object lives. */
const written = new WeakMap<object, string>();

/** An object as the data it holds, written out: two objects with the same data have the same one. */
function fingerprint(value: object): string {
  const known = written.get(value);
  if (known !== undefined) return known;
  const text = JSON.stringify(value);
  written.set(value, text);
  return text;
}

/** What a message's bubble is drawn from: not its cards (their slots hold them), not its id, its place or its time. */
const bubbleOf = (message: Message): string =>
  fingerprint([message.role, message.state, message.interrupted, message.parts, message.sources]);

/** A key that is not in `seen`: the key itself the first time, `key#2`, `key#3` after. */
function uniqueKey(seen: Map<string, number>, key: string): string {
  const count = (seen.get(key) ?? 0) + 1;
  seen.set(key, count);
  return count === 1 ? key : `${key}#${String(count)}`;
}

const isAnswering = (message: Message): boolean => message.state === 'answering';

/** A reply has begun when it has written a word or is searching or reading: before that there is nothing of it to draw. */
const hasBegun = (live: LiveReply): boolean =>
  live.parts.length > 0 || live.searching !== undefined || live.reading !== undefined;

/** What the thinking mark says while a search runs, and while the model is at work with no words coming. */
const SEARCHING = 'Searching the web\u{2026}';
const THINKING = 'Thinking\u{2026}';

/** What the thinking mark says while a read runs: the number of pages when the summary of the call gave it. */
function readingWords(pages: number): string {
  if (pages === 0) return 'Reading pages\u{2026}';
  return `Reading ${String(pages)} ${pages === 1 ? 'page' : 'pages'}\u{2026}`;
}

/**
 * What the reply being written is doing while no words come, for its thinking mark; nothing while its words are coming,
 * when the cursor ends them. A tool that runs is named; otherwise the model is thinking when the reply has no words yet
 * (blank text is none), or when a round began or a tool call ended after its words.
 */
function doingOf(live: LiveReply): string | undefined {
  if (live.searching !== undefined) return SEARCHING;
  if (live.reading !== undefined) return readingWords(live.reading);
  const silent = live.parts.every((part) => part.trim() === '');
  return silent || live.thinking === true ? THINKING : undefined;
}

/** The reply being written is held by a saved message of its own (the last, `answering`), whose bubble holds the live words. */
const isHeld = (props: ThreadProps): boolean => {
  const last = props.messages.at(-1);
  return last?.role === 'assistant' && isAnswering(last);
};

/**
 * Whether the reply being written has a bubble of its own: it has begun, or the saved message of the person's that it
 * answers is the last one (the reply to it is coming, and its cursor says so).
 */
function drawsLive(props: ThreadProps): boolean {
  const { live } = props;
  if (live === undefined || isHeld(props)) return false;
  return hasBegun(live) || props.messages.at(-1)?.role === 'user';
}

/**
 * The index of the waiting prompt the reply being written answers, when its message is not saved: the first that was sent.
 * None (-1) when a saved message holds the message, or no reply is being written, or no prompt was sent.
 */
function answeredWaiting(props: ThreadProps): number {
  if (props.live === undefined || isHeld(props) || props.messages.at(-1)?.role === 'user') return -1;
  return props.waiting.findIndex((waiting) => waiting.state === 'held');
}

/** What a waiting prompt says it waits for, from what the page knows now; `replyAbove` is a reply drawn above it. */
function chipFor(waiting: Waiting, props: ThreadProps, replyAbove: boolean): WaitingChip | 'Not sent' {
  if (waiting.state === 'not_sent') return 'Not sent';
  if (props.starting !== undefined) return 'Waiting for Chat to start';
  return replyAbove || props.messages.some(isAnswering) ? 'Waiting for the reply above' : 'Waiting to be sent';
}

/** One slot for each search and each read of an agent's message, in the order the mock draws them: searches, then reads. */
function cardSlots(doc: Document, message: Message, kit: ThreadKit, key: string): Slot[] {
  if (message.role !== 'assistant') return [];
  return [
    ...message.searches.map((search, i) => ({
      key: `${key}:search:${String(i)}`,
      values: [fingerprint(search)],
      build: () => [kit.search(doc, search)],
    })),
    ...message.reads.map((read, i) => ({
      key: `${key}:read:${String(i)}`,
      values: [fingerprint(read)],
      build: () => [kit.read(doc, read)],
    })),
  ];
}

/** The slot of the reply being written: its text so far and what it is doing, and the element that holds it, which the thread keeps. */
function replySlot(live: LiveReply, reply: () => Reply): Slot {
  const doing = doingOf(live);
  return {
    key: REPLY,
    values: [doing, ...live.parts],
    build: () => {
      const writing = reply();
      writing.update(live.parts, doing);
      return [writing.node];
    },
  };
}

/** The saved messages: for each its cards and its bubble, the bubble of the one being written holding the live text. */
function messageSlots(
  doc: Document,
  props: ThreadProps,
  kit: ThreadKit,
  seen: Map<string, number>,
  reply: () => Reply,
): Slot[] {
  const last = props.messages.at(-1);
  const writing = props.live !== undefined && last?.role === 'assistant' && isAnswering(last) ? last : undefined;
  return props.messages.flatMap((message) => {
    const key = uniqueKey(seen, `m:${message.id}`);
    const bubble: Slot =
      message === writing && props.live !== undefined
        ? replySlot(props.live, reply)
        : { key: `${key}:bubble`, values: [bubbleOf(message)], build: () => [messageBubble(doc, message, kit)] };
    return [...cardSlots(doc, message, kit, key), bubble];
  });
}

/**
 * The reply being written when no saved message holds it and it has begun, and the card of the search or the read that
 * is running.
 */
function liveSlots(doc: Document, props: ThreadProps, kit: ThreadKit, reply: () => Reply): Slot[] {
  const { live } = props;
  if (live === undefined) return [];
  const bubble: Slot[] = drawsLive(props) ? [replySlot(live, reply)] : [];
  const { searching, reading } = live;
  const running: Slot[] =
    searching === undefined
      ? []
      : [{ key: 'searching', values: [searching], build: () => [runningSearch(doc, searching, kit)] }];
  const read: Slot[] =
    reading === undefined ? [] : [{ key: 'reading', values: [reading], build: () => [kit.reading(doc, reading)] }];
  return [...bubble, ...running, ...read];
}

/**
 * Each prompt waiting to be sent, and under one that was not sent its notice: one list of slots for each prompt. `answers`
 * is the index of the prompt the reply being written answers (-1 for none): the reply is below it, and above those after.
 */
function waitingSlots(doc: Document, props: ThreadProps, seen: Map<string, number>, answers: number): Slot[][] {
  return props.waiting.map((waiting, index) => {
    const key = uniqueKey(seen, `w:${waiting.key}`);
    const chip = chipFor(waiting, props, drawsLive(props) && (answers < 0 || index > answers));
    const bubble: Slot = {
      key,
      values: [waiting.text, waiting.state, chip],
      build: () => [waitingBubble(doc, waiting, chip)],
    };
    const notice: Slot[] =
      waiting.state === 'not_sent'
        ? [
            {
              key: `${key}:notice`,
              values: [waiting.reason, waiting.detail, waiting.refusal],
              build: () => [notSentNotice(doc, waiting)],
            },
          ]
        : [];
    return [bubble, ...notice];
  });
}

/** The slots of the log for `props`, in the order they are drawn. `reply` gives the element of the reply being written. */
function slotsOf(doc: Document, props: ThreadProps, kit: ThreadKit, reply: () => Reply): Slot[] {
  const seen = new Map<string, number>();
  const note: Slot[] = props.olderLeftOut ? [{ key: 'note', values: [], build: () => [olderNote(doc)] }] : [];
  const begun = props.live !== undefined && hasBegun(props.live);
  const hello: Slot[] =
    props.messages.length === 0 && !begun && props.reading !== true
      ? [{ key: 'greeting', values: [], build: () => [greeting(doc)] }]
      : [];
  const step = props.starting;
  const starting: Slot[] =
    step === undefined
      ? []
      : [
          {
            key: 'starting',
            values: step === true ? [] : [step.member, step.phase],
            build: () => [kit.starting(doc, step === true ? undefined : step)],
          },
        ];
  const answers = answeredWaiting(props);
  const waits = waitingSlots(doc, props, seen, answers);
  const live = liveSlots(doc, props, kit, reply);
  // A reply stands after the message it answers: that is a prompt still waiting, and then the prompts behind it stand after.
  const before = answers < 0 ? waits.length : answers + 1;
  return [
    ...note,
    ...hello,
    ...messageSlots(doc, props, kit, seen, reply),
    ...(answers < 0 ? live : []),
    ...waits.slice(0, before).flat(),
    ...(answers < 0 ? [] : live),
    ...waits.slice(before).flat(),
    ...starting,
  ];
}

/** Puts the children of `root` in the order of `wanted`, after taking away the ones that are not in it. */
function arrange(root: HTMLElement, wanted: readonly HTMLElement[]): void {
  const keep = new Set<Element>(wanted);
  let child = root.firstElementChild;
  while (child !== null) {
    const next = child.nextElementSibling;
    if (!keep.has(child)) child.remove();
    child = next;
  }
  let place = root.firstElementChild;
  for (const node of wanted) {
    if (node === place) place = place.nextElementSibling;
    else root.insertBefore(node, place);
  }
}

/**
 * Makes `root` the log of a chat and draws `props` into it. `kit` makes the cards, the sources row and the starting step.
 * `update` draws the next props, keeping the elements of what did not change; it throws once the view is destroyed.
 */
export function createThread(root: HTMLElement, props: ThreadProps, kit: ThreadKit): View<ThreadProps> {
  const doc = root.ownerDocument;
  let made = new Map<string, Made>();
  let destroyed = false;
  /** The reply being written, from its first piece to its last: the next reply is another. */
  let reply: Reply | undefined;
  /** The key of the first piece of the log as it was drawn, and whether a swap of the head waits for the next frame. */
  let head: string | undefined;
  let swapping = false;
  let frame: number | undefined;
  let writing = false;

  root.classList.add('c-thread');
  root.setAttribute('role', 'log');
  root.setAttribute('aria-live', 'polite');
  root.setAttribute('aria-label', 'Conversation');
  root.replaceChildren();

  const showBusy = (): void => {
    root.setAttribute('aria-busy', writing || swapping ? 'true' : 'false');
  };
  /** Marks the log busy until the next frame, when what was put in it all at once has been read past. */
  const swap = (): void => {
    const win = doc.defaultView;
    if (win === null) return;
    swapping = true;
    frame ??= win.requestAnimationFrame(() => {
      frame = undefined;
      swapping = false;
      if (!destroyed) showBusy();
    });
  };
  const replyOf = (): Reply => (reply ??= createReply(doc));

  const draw = (next: ThreadProps): void => {
    const now = new Map<string, Made>();
    const wanted: HTMLElement[] = [];
    const slots = slotsOf(doc, next, kit, replyOf);
    for (const slot of slots) {
      const before = made.get(slot.key);
      const kept = before !== undefined && sameValues(before.values, slot.values) ? before : undefined;
      const one = kept ?? { values: slot.values, nodes: slot.build() };
      now.set(slot.key, one);
      wanted.push(...one.nodes);
    }
    if (!now.has(REPLY)) reply = undefined;
    made = now;
    arrange(root, wanted);
    const first = slots[0]?.key;
    if (head !== undefined && first !== head) swap();
    head = first;
    writing = next.live !== undefined || next.messages.some(isAnswering);
    showBusy();
  };
  draw(props);

  return {
    update(next) {
      if (destroyed) throw new Error('The thread was destroyed: it draws no more.');
      draw(next);
    },
    destroy() {
      destroyed = true;
      if (frame !== undefined) doc.defaultView?.cancelAnimationFrame(frame);
      made = new Map();
      reply = undefined;
      root.replaceChildren();
    },
  };
}

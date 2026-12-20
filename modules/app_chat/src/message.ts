// The bubbles of the Chat page's thread (docs/plans/chat.md, Part 3; the mock chat-v1.html): the greeting of an empty chat,
// the quiet note above a long one, a message with its cards before it and its sources row inside it, the reply being
// written with its cursor, or its thinking mark while no words come, and a prompt that is waiting to be sent, each built
// with createElement and set as text. The avatars are the person's icon and the agent's robot (icons.ts).
// thread.ts decides which of these the log holds and keeps the ones that did not change; this file only draws one, and
// keeps the one that is being written (`createReply`): its element lives as long as the reply, and as the text grows only
// the block that changed is drawn again.
//
// Words are read two ways. The reply of the agent is markdown (markdown.ts: a safe subset, citations as links to the saved
// sources), and its links are drawn only once it is saved: while it is being written (the reply of `createReply`, and a
// saved row that is still `answering`) nobody has checked its addresses, so a link's words stand as text and a citation as
// its number, with every look beside them kept (R223). Everything else is plain (`renderPlain`): the person's own message and their waiting prompts, a message of a
// role this page does not know, and a part of a kind it does not know, whose text is shown as written or, when it has
// none, as a sentence that says the part needs a newer page. A message of an unknown role is drawn as an agent's would
// be, with no cards and no sources row, since nothing is known of what it is.
//
// The cards (search, read), the sources row and the starting step are the kit's (`ThreadKit`): this file asks for them
// and puts them where the mock has them, and draws none of its own.

import { el } from './dom.js';
import { icon } from './icons.js';
import { readMarkdown, renderMarkdown, renderPlain } from './markdown.js';
import type { LinkMode } from './markdown.js';
import type { Message, Part, Search, Source, ThreadKit, Waiting } from './shapes.js';

/** What the agent is called to a reader: the name of its bubbles and of its cursor, and the greeting's. */
const CHAT_NAME = 'Chat';
/** What the person's bubbles are called to a reader. */
const PERSON_NAME = 'You';

/** What the greeting of an empty chat says: the mock's words. */
const GREETING = `Hi \u{2014} I\u{2019}m ${CHAT_NAME}. I can talk things through, search the web and read pages, and I show you which sources I used. What would you like to know?`;
/** The quiet note above a chat whose first messages are no longer sent to the model. */
const OLDER_NOTE = 'Earlier messages in this chat are no longer sent to the model. They stay saved here.';
/** What is drawn for a part of a kind this page does not know and that carries no text. */
const NEWER_PAGE = 'This part needs a newer version of the page.';

/** What a waiting prompt says it waits for. */
export type WaitingChip = 'Waiting for Chat to start' | 'Waiting for the reply above' | 'Waiting to be sent';

const WORDS_OF_STATE: Readonly<Record<string, string>> = {
  stopped: 'Stopped',
  failed: 'Failed',
};

/**
 * The avatar of one of the two sides: a person's head and shoulders for the person, a robot for the agent (the owner,
 * 2026-12-19, in place of the mock's word YOU and its chat glyph). It is hidden from a reader: the bubble it stands in is
 * named "You" or "Chat", which says the same once.
 */
function avatar(doc: Document, side: 'agent' | 'user'): HTMLElement {
  const node = el(doc, 'div', `c-msg__avatar c-msg__avatar--${side}`);
  node.setAttribute('aria-hidden', 'true');
  node.append(icon(doc, side === 'user' ? 'user' : 'robot'));
  return node;
}

/** One bubble: a group named by who wrote it, with its avatar and its body, in the class of its side and of what more it is. */
function bubble(doc: Document, side: 'agent' | 'user', body: readonly Node[], more = ''): HTMLElement {
  const node = el(doc, 'div', ['c-msg', `c-msg--${side}`, more].filter((name) => name !== '').join(' '));
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', side === 'user' ? PERSON_NAME : CHAT_NAME);
  const inside = el(doc, 'div', 'c-msg__body');
  inside.append(...body);
  node.append(avatar(doc, side), inside);
  return node;
}

/** The cursor of a reply that is being written: a mark with a name, since the reply it follows is not finished. */
function makeCursor(doc: Document): HTMLElement {
  const mark = el(doc, 'span', 'c-cursor');
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', `${CHAT_NAME} is writing`);
  return mark;
}

/** The tags the end of a block's last line is found in: the last child of each, down to the words. */
const HOLDERS = new Set(['ul', 'ol', 'li', 'pre', 'div', 'table', 'thead', 'tbody', 'tr']);
/** The blocks an item can end in, which the cursor goes into; after the words of an item that ends in anything else. */
const ITEM_BLOCKS = new Set(['ul', 'ol', 'pre', 'p', 'blockquote', 'div', 'h3', 'h4', 'h5', 'h6']);
const tagOf = (node: Element): string => node.tagName.toLowerCase();

/** The element that holds the end of the last line of `block`: its last list item, its last code line, its last cell. */
function lineEnd(block: Element): Element {
  const last = block.lastElementChild;
  if (last === null || !HOLDERS.has(tagOf(block))) return block;
  if (tagOf(block) === 'li' && !ITEM_BLOCKS.has(tagOf(last))) return block;
  return lineEnd(last);
}

/**
 * Puts the cursor at the end of the last line of the last block of `md`, so that the block is still the last child and
 * the bubble is no taller for it. It stands alone in `md` only before the first word, and after a rule, which holds no text.
 */
function placeCursor(md: HTMLElement, cursor: HTMLElement): void {
  const last = md.lastElementChild === cursor ? cursor.previousElementSibling : md.lastElementChild;
  const home = last === null || tagOf(last) === 'hr' ? md : lineEnd(last);
  if (home.lastChild !== cursor) home.append(cursor);
}

/** The `c-msg__md` of a bubble: the blocks of the words, and the cursor at the end of them when the reply is still being written. */
function words(doc: Document, blocks: readonly HTMLElement[], cursor: boolean): HTMLElement {
  const md = el(doc, 'div', 'c-msg__md');
  md.append(...blocks);
  if (cursor) placeCursor(md, makeCursor(doc));
  return md;
}

/** A part of a reply as blocks: text as markdown for the agent, anything else (and every part of anyone else) plainly. */
function blocksOf(
  doc: Document,
  part: Part,
  sources: readonly Source[],
  markdown: boolean,
  links: LinkMode,
): HTMLElement[] {
  if (part.kind === 'text' && part.text !== undefined) {
    return markdown ? renderMarkdown(doc, part.text, sources, links) : renderPlain(doc, part.text);
  }
  return part.text === undefined ? renderPlain(doc, NEWER_PAGE) : renderPlain(doc, part.text);
}

/** The chip that ends a reply which did not end well, in the mock's own wrapper; none for one that did. */
function endChip(doc: Document, message: Message): HTMLElement[] {
  const text = message.interrupted === true ? 'Interrupted' : WORDS_OF_STATE[message.state];
  if (text === undefined) return [];
  const wrapper = el(doc, 'div');
  wrapper.append(el(doc, 'span', 'c-msg__chip c-msg__chip--end', text));
  return [wrapper];
}

/** The greeting of an empty chat. */
export function greeting(doc: Document): HTMLElement {
  return bubble(doc, 'agent', [words(doc, renderPlain(doc, GREETING), false)]);
}

/** The quiet note that says the first messages of a long chat are no longer sent. */
export function olderNote(doc: Document): HTMLElement {
  const note = el(doc, 'div', 'c-notice c-notice--quiet', OLDER_NOTE);
  note.setAttribute('role', 'note');
  return note;
}

/**
 * A saved message as a bubble. A reply is read as markdown with its sources for citations, and has its sources row after
 * its words and its chip after that; anything else is drawn as written. A reply that is still being written (`answering`)
 * shows the cursor, and no sources row and no chip yet, and no link either: its words are not checked (R223).
 */
export function messageBubble(doc: Document, message: Message, kit: ThreadKit): HTMLElement {
  const agent = message.role !== 'user';
  const markdown = message.role === 'assistant';
  const writing = message.state === 'answering';
  // A row that is still `answering` is a reply being written: nobody has checked its addresses yet, so no link (R223).
  const links: LinkMode = writing ? 'words' : 'links';
  const blocks = message.parts.flatMap((part) => blocksOf(doc, part, message.sources, markdown, links));
  const body: Node[] = [words(doc, blocks, writing)];
  if (markdown && !writing && message.sources.length > 0) body.push(kit.sources(doc, message.sources));
  if (!writing) body.push(...endChip(doc, message));
  return bubble(doc, agent ? 'agent' : 'user', body);
}

/** The reply that is being written: its bubble, which lives as long as the reply does, and what to give it as the text grows. */
export interface Reply {
  readonly node: HTMLElement;
  /**
   * Draws the text so far, one string for each round of the model: the blocks it drew before and that did not change stay.
   * `doing` is what the reply is doing while no words come ("Thinking…", "Searching the web…"): its thinking mark stands
   * after the words in place of the cursor. With no `doing` the words are coming, and the cursor ends them.
   */
  update(parts: readonly string[], doing?: string): void;
}

/** The thinking mark of a reply that is not writing words now: three dots that move, and the words of what it does. */
interface Thinking {
  readonly node: HTMLElement;
  say(words: string): void;
}

/**
 * The thinking mark: a row of its own after the words (no paragraph, so it is not taken for the reply's words), as tall as
 * one line of them, so that the first words take its place without moving what stands around it. The dots are hidden from
 * a reader, who reads the words; they stand still under reduced motion (the stylesheet), and the words say it all.
 */
function makeThinking(doc: Document): Thinking {
  const node = el(doc, 'div', 'c-thinking');
  const dots = el(doc, 'span', 'c-thinking__dots');
  dots.setAttribute('aria-hidden', 'true');
  dots.append(el(doc, 'i'), el(doc, 'i'), el(doc, 'i'));
  const words = el(doc, 'span', 'c-thinking__words');
  node.append(dots, words);
  return {
    node,
    say(text) {
      if (words.textContent !== text) words.textContent = text;
    },
  };
}

/** A block the reply drew: what it was read from, and its element. */
interface Shown {
  readonly key: string;
  readonly node: HTMLElement;
}

/**
 * The bubble of a reply as it is written. It is made once, with its avatar, its body and its text, and kept: each `update`
 * reads all the text again (a text is read as a whole, since one line can change what the one before it is) and keeps
 * every block, from the first, whose reading is what it drew last time, so that a focus (a table's wrapper), a selection
 * and the fade of the bubble go on; the blocks from the first that differs are drawn again, and the cursor goes to the end
 * of the last. It draws no link at all (R223): its text is not checked yet, so the words of a link are text and a citation has
 * the look of one and no link (R230), whatever sources the saved row may hold; the saved bubble that takes its place draws them.
 */
export function createReply(doc: Document): Reply {
  const md = el(doc, 'div', 'c-msg__md');
  const cursor = makeCursor(doc);
  const thinking = makeThinking(doc);
  placeCursor(md, cursor);
  const node = bubble(doc, 'agent', [md]);
  let shown: Shown[] = [];
  return {
    node,
    update(parts, doing) {
      const read = parts.flatMap((text) => readMarkdown(text, [], 'words'));
      let keep = 0;
      while (keep < shown.length && keep < read.length && shown[keep]?.key === read[keep]?.key()) keep += 1;
      for (const old of shown.slice(keep)) old.node.remove();
      const added = read.slice(keep).map((block) => ({ key: block.key(), node: block.draw(doc) }));
      shown = [...shown.slice(0, keep), ...added];
      const blocks = added.map((block) => block.node);
      if (doing === undefined) {
        // The words are coming: the mark goes first, so that the cursor finds the last block.
        thinking.node.remove();
        md.append(...blocks);
        placeCursor(md, cursor);
        return;
      }
      cursor.remove();
      thinking.say(doing);
      // A mark that stands keeps its element, and its dots keep moving: new blocks go in before it.
      if (thinking.node.parentElement === md) thinking.node.before(...blocks);
      else md.append(...blocks, thinking.node);
    },
  };
}

/** The card of the search that is running, which has no result to show yet: the kit is asked for its running form. */
export function runningSearch(doc: Document, query: string, kit: ThreadKit): HTMLElement {
  const search: Search = { query, at: '', ok: true, results: 0, sites: 0 };
  return kit.search(doc, search, true);
}

/** A prompt that is waiting to be sent, or was not: the person's bubble in its waiting form, the chip first. */
export function waitingBubble(doc: Document, waiting: Waiting, chip: WaitingChip | 'Not sent'): HTMLElement {
  const first = el(doc, 'span', 'c-msg__chip', chip);
  return bubble(doc, 'user', [first, words(doc, renderPlain(doc, waiting.text), false)], 'c-msg--waiting');
}

/**
 * The notice under a prompt that was not sent: the title, then the words the server gave (its refusal, or else its
 * detail), then the code of the reason in the meta style. A server that gave neither leaves the title alone.
 */
export function notSentNotice(doc: Document, waiting: Waiting): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--error');
  notice.setAttribute('role', 'alert');
  notice.append(el(doc, 'span', 'c-notice__title', 'Not sent.'));
  const said = waiting.refusal ?? waiting.detail;
  if (said !== undefined && said !== '') notice.append(` ${said}`);
  if (waiting.reason !== undefined) {
    notice.append(' ', el(doc, 'span', 'c-notice__meta', waiting.reason));
  }
  return notice;
}

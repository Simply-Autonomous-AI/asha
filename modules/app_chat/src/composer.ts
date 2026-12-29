// The Chat page's composer and its sender (docs/plans/chat.md, Part 3, 6.4 and 6.7): the box where a person writes and
// sends, and the one function that hands a text to the host.
//
// THE BOX. A textarea that grows with its text to 140 px, Send, and Stop while a reply is being written. Enter sends and
// Shift+Enter is a line; the Enter that confirms an input method's composition sends nothing, in the order of every
// engine (Chromium and Firefox send the key with `isComposing`, Safari ends the composition first and sends it with
// `isComposing` false and keyCode 229, so both are read). A message of nothing but white space and invisible characters
// is blank and sends nothing. A text over 32,768 bytes, or over 40,000 once written as JSON (a quote, a backslash or a
// line break takes two bytes), is refused in words and stays in the box. The box is emptied when a text is taken, never
// later, so a text is not left in a live box while it is sent, and a second press finds it empty.
//
// ONE TEXT FOR EACH CHAT. A draft belongs to its chat: the box holds one text for each chat for the life of the page,
// the chat that has no id yet (a new chat) included, and shows the open chat's (`props.chat`). A change of chat keeps what
// was typed and shows the other chat's text. `named(id)` is for the moment a new chat gets its id: what was typed for it
// is now the box of `id`. A text sent is handed to `on.send` with the chat it was written for.
//
// A TEXT PUT BACK. `props.putBack` is an event, not a value that is compared: each `n` is applied once, so words that fail
// twice are put back twice. It names its chat and goes into that chat's box, never into the open one's. The words go first,
// then a blank line, then what the box holds, so nothing typed since is lost and a second failure keeps the first (words
// the box already holds are not put in front of themselves). A box is not rewritten in the middle of a composition: a
// change of chat, a put-back and a take, for the box being written in, wait for its end, in the order they came.
//
// WORDS THAT DID NOT GO ARE SENT FROM ONE PLACE. Words put back are also in a notice, with Try again; they may be sent from
// the box or from the notice and never from both. The composer keeps each put-back live while its words are in the box as
// they were put back (the whole box, or between its edges and blank lines), and tells the page, once, with `on.retire(n)`,
// when they are not: edited, sent from the box, or taken out. With `take` the page takes live words out of the box, which
// Try again does when it sends them; words that are not live (typed by the person, or edited) are never taken.
//
// THE SENDER. `createSender` makes one function of `host.say`: the text goes to a chat under a key, with `start: true`
// (a send starts the team when it is stopped) and `onStart` told each step of that start. A send is made once and a
// failure ends it, with the words it gave: nothing is sent again but by the person, through Try again, which calls the
// sender with the same text and chat. A repeat of a send that failed, or whose answer was lost, keeps its key, so a send
// that went but was not heard is recognised and not posted twice (the same key with another text or chat is a 409,
// `key_reused`); a send that went has its key forgotten, so the same words sent on purpose again are a new message. So
// does `forget(thread, text)`, which the page calls when it no longer doubts a message whose answer was lost (it arrived,
// or the person let its notice go): the daemon saves nothing for a key it already has, so words typed again under the key of
// a message that arrived would never be sent. It keeps with the key whether an attempt was lost: a message whose answer
// was lost may have arrived, so a repeat of it that is refused, for whatever reason (a session that ended and a closed
// switch included), is a lost answer still, for the refusal says nothing of the first attempt. The sender answers it as
// `unconfirmed`, with the words of that refusal, until the message went or its key is forgotten (with the twenty most
// recent failures' keys), and never says of it that it was not sent. The promise it returns settles when `say` has answered, so that the page may read the run then; the
// sender reads no run itself. It names the chat it sent for, and the page puts a failure's words back into that chat's box.

import {
  TIME_ZONE_MINOR,
  type ApplicationHost,
  type LaunchStep,
  type SayOptions,
} from '../../../src/app-kit/contract.js';
import { MAX_TEXT_BYTES, MAX_TEXT_JSON_BYTES, button, el, iconButton, jsonTextBytes, show, utf8Bytes } from './dom.js';
import { failureOf, type NotSentFailure } from './not-sent.js';
import type { ComposerOn, ComposerProps, PutBack, View } from './shapes.js';

/** The tallest the box grows, in pixels: the mock's. */
const MAX_HEIGHT = 140;

/** What an input method's key is given as `keyCode` in every engine: the key is the method's, not the page's. */
const IME_KEY_CODE = 229;

const PLACEHOLDER = 'Message Chat\u{2026}';

/** The key of the box of a chat that has no id yet: an id is never empty. */
const NEW_CHAT = '';

const COUNT = new Intl.NumberFormat('en-US');
const count = (n: number): string => COUNT.format(n);

/**
 * A message with nothing in it that shows: white space, and the characters that draw nothing (zero-width spaces and
 * joiners, a word joiner, a soft hyphen, the Hangul fillers, a byte order mark, variation selectors, and the like), and the
 * blank braille pattern, which no property of Unicode marks as ignorable. It accepts a zero-width space and a line break, and rejects a letter beside one.
 */
const BLANK = /^[\s\p{Default_Ignorable_Code_Point}\u2800]*$/u;

/** The part of a keyboard event that Safari's order leaves: `keyCode` alone is deprecated, and still the one sure sign. */
interface LegacyKey {
  readonly keyCode: number;
}

/** Whether a keydown belongs to an input method, whichever order the engine sends it in. */
function isComposition(event: KeyboardEvent): boolean {
  const legacy: LegacyKey = event;
  return event.isComposing || legacy.keyCode === IME_KEY_CODE;
}

/**
 * The words that refuse `text`, or undefined when it may be sent: more than 32,768 bytes of UTF-8, or more than 40,000
 * bytes once it is written as a JSON string (what the server could not read back). A person is told in bytes with the
 * limit beside them, and that the text is still in the box.
 */
export function sizeProblem(text: string): string | undefined {
  const bytes = utf8Bytes(text);
  if (bytes > MAX_TEXT_BYTES)
    return `This message is too long to send: it holds ${count(bytes)} bytes of text, and a message may hold at most ${count(MAX_TEXT_BYTES)}. Shorten it or send it in two; it is still in the box.`;
  const written = jsonTextBytes(text);
  if (written > MAX_TEXT_JSON_BYTES)
    return `This message has too many quotation marks, backslashes and line breaks: written out it takes ${count(written)} bytes, and a message may take at most ${count(MAX_TEXT_JSON_BYTES)}. Shorten it or send it in two; it is still in the box.`;
  return undefined;
}

/** A place for words above the box: a live region that stays rendered, and a block in it shown only while it has words. */
function wordsPlace(
  doc: Document,
  role: 'status' | 'alert',
): { readonly live: HTMLElement; readonly block: HTMLElement; readonly text: HTMLElement } {
  const live = el(doc, 'div');
  live.setAttribute('role', role);
  const block = el(doc, 'div', 'c-storage');
  const text = el(doc, 'p');
  block.append(text);
  show(block, false);
  live.append(block);
  return { live, block, text };
}

/** What joins the words put back to what the box held: a blank line. */
const GAP = '\n\n';

/** Whether `text` holds `words` as they were put back: all of it, or between its edges and blank lines. */
function holds(text: string, words: string): boolean {
  return (
    text === words ||
    text.startsWith(`${words}${GAP}`) ||
    text.endsWith(`${GAP}${words}`) ||
    text.includes(`${GAP}${words}${GAP}`)
  );
}

/** What the box holds with `words` taken out of it: all of it, or the words and the blank line that joins them to the rest. */
function without(text: string, words: string): string {
  if (text === words) return '';
  if (text.startsWith(`${words}${GAP}`)) return text.slice(words.length + GAP.length);
  if (text.endsWith(`${GAP}${words}`)) return text.slice(0, text.length - words.length - GAP.length);
  const middle = `${GAP}${words}${GAP}`;
  const at = text.indexOf(middle);
  return at < 0 ? text : `${text.slice(0, at)}${GAP}${text.slice(at + middle.length)}`;
}

/** Words put back into a chat's box, still held there as they were put back. */
interface Live {
  readonly n: number;
  readonly key: string;
  readonly text: string;
}

/** The composer: a view, and what the page asks of it besides updating. */
export interface Composer extends View<ComposerProps> {
  /** Puts the focus in the box: for the page that redrew what had it (a notice whose Try again was pressed). */
  focus(): void;
  /** The chat that had no id has one: what was typed for it is now the box of `id`. */
  named(id: string): void;
}

/**
 * The composer in `root`. `on.send` is given the text, trimmed, with the chat it was written for, once it passed the size
 * rules and the box was emptied; `on.stop` is called by Stop, which shows while `busy`. `locked` changes nothing here: the
 * box stays usable whatever the team is doing, since a send starts it.
 */
export function createComposer(root: HTMLElement, initial: ComposerProps, on: ComposerOn): Composer {
  const doc = root.ownerDocument;
  let props = initial;
  let refusal: string | undefined;
  let destroyed = false;
  /** The key of the chat whose text the box shows, and the one the page last asked for (the same, but in a composition). */
  let open = initial.chat ?? NEW_CHAT;
  let wanted = open;
  /** The number of the last put-back applied. */
  let lastBack: number | undefined;
  let composing = false;
  /** The texts of the chats the box does not show; a chat with no text has none. */
  const held = new Map<string, string>();
  /** What waits for the end of a composition, in the order it came: a put-back, a take, a naming. */
  const waiting: (() => void)[] = [];
  /** The put-backs whose words are still in their box as they were put back. */
  let live: Live[] = [];

  const field = el(doc, 'textarea');
  field.setAttribute('rows', '1');
  field.setAttribute('aria-label', 'Message Chat');
  field.setAttribute('placeholder', PLACEHOLDER);

  const notice = wordsPlace(doc, 'status');
  const refused = wordsPlace(doc, 'alert');
  const above = el(doc, 'div');
  above.append(notice.live, refused.live);

  const stop = button(doc, 'c-stop', '', () => {
    on.stop();
    field.focus();
  });
  stop.setAttribute('aria-label', 'Stop');
  const square = el(doc, 'i');
  square.setAttribute('aria-hidden', 'true');
  stop.append(square, el(doc, 'span', '', 'Stop'));

  const send = iconButton(
    doc,
    'send',
    'Send',
    () => {
      submit();
    },
    'c-send',
  );
  const box = el(doc, 'div', 'c-composer__box');
  box.append(field, stop, send);
  const inner = el(doc, 'div', 'c-composer__inner');
  inner.append(above, box);

  /** The box as tall as its text, to the most it grows to. */
  function grow(): void {
    field.style.setProperty('height', 'auto');
    field.style.setProperty('height', `${String(Math.min(field.scrollHeight, MAX_HEIGHT))}px`);
  }

  /** One place's words: written only when they change, so that the same words are not announced again. */
  function say(place: { readonly block: HTMLElement; readonly text: HTMLElement }, line: string): void {
    if (place.text.textContent !== line) place.text.textContent = line;
    show(place.block, line !== '');
  }

  /** The words above the box: the page's notice, and the box's own refusal, each only while it has words. */
  function drawAbove(): void {
    const line = props.notice ?? '';
    say(notice, line);
    say(refused, refusal ?? '');
    above.classList.toggle('c-composer__above', line !== '' || refusal !== undefined);
  }

  /** The refusal the box's text is under now: the words of its size, or none. */
  function judge(): void {
    refusal = sizeProblem(field.value.trim());
    drawAbove();
  }

  /** What the box of the chat `key` holds. */
  function textOf(key: string): string {
    return key === open ? field.value : (held.get(key) ?? '');
  }

  /** Sets the box of the chat `key` to `text`; the one that is shown is redrawn and judged again. */
  function setBox(key: string, text: string): void {
    if (key === open) {
      field.value = text;
      judge();
      grow();
    } else if (text === '') held.delete(key);
    else held.set(key, text);
  }

  /** Puts `text` in front of what the box of `key` holds, after a blank line, unless the box holds it already. */
  function putFirst(key: string, text: string): void {
    const had = textOf(key);
    if (had.trim() === '') setBox(key, text);
    else if (had !== text) setBox(key, `${text}${GAP}${had}`);
  }

  /** The box shows the chat `key`: what was typed for the other is kept, and the text of `key` is shown. */
  function openChat(key: string): void {
    if (key === open) return;
    if (field.value === '') held.delete(open);
    else held.set(open, field.value);
    open = key;
    field.value = held.get(key) ?? '';
    held.delete(key);
    judge();
    grow();
  }

  /** Tells the page, once for each, of the put-backs whose words are no longer in their box as they were put back. */
  function retireUnheld(): void {
    const gone = live.filter((entry) => !holds(textOf(entry.key), entry.text));
    if (gone.length === 0) return;
    live = live.filter((entry) => !gone.includes(entry));
    for (const entry of gone) on.retire(entry.n);
  }

  /** One put-back: its words go into the box of its chat, or the words put back there come out of it. */
  function applyBack(back: PutBack): void {
    const key = back.chat ?? NEW_CHAT;
    if (back.take === true) {
      // Only words put back and still held as put back come out: never what a person typed, or what was edited.
      if (!live.some((entry) => entry.key === key && entry.text === back.text)) return;
      const had = textOf(key);
      const rest = without(had, back.text);
      if (rest !== had) setBox(key, rest);
    } else {
      putFirst(key, back.text);
      if (back.text !== '' && holds(textOf(key), back.text)) live.push({ n: back.n, key, text: back.text });
    }
    retireUnheld();
  }

  /** What was waiting for the end of a composition, and the chat the page last asked for. */
  function catchUp(): void {
    openChat(wanted);
    waiting.splice(0).forEach((later) => {
      later();
    });
  }

  /** Takes the text, if it may be sent: empties the box before telling the page, and puts the text back if the page throws. */
  function submit(): void {
    if (BLANK.test(field.value)) return;
    const text = field.value.trim();
    judge();
    field.focus();
    if (refusal !== undefined) return;
    const taken = field.value;
    const chat = open;
    field.value = '';
    grow();
    // The words put back that were in the box are being sent from it: their notices go before the page is told.
    retireUnheld();
    try {
      on.send(text, chat === NEW_CHAT ? undefined : chat);
    } catch (error) {
      putFirst(chat, taken);
      throw error;
    }
  }

  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || isComposition(event)) return;
    event.preventDefault();
    submit();
  });
  field.addEventListener('input', () => {
    grow();
    if (refusal !== undefined) judge();
    retireUnheld();
  });
  field.addEventListener('compositionstart', () => {
    composing = true;
  });
  field.addEventListener('compositionend', () => {
    composing = false;
    catchUp();
  });

  root.classList.add('c-composer');
  root.append(inner);
  show(stop, props.busy);
  drawAbove();
  grow();
  if (props.putBack !== undefined) {
    lastBack = props.putBack.n;
    applyBack(props.putBack);
  }

  return {
    update(next) {
      if (destroyed) return;
      const before = props;
      props = next;
      // A hidden button would drop the focus: it goes to the box first.
      if (before.busy && !next.busy && doc.activeElement === stop) field.focus();
      show(stop, next.busy);
      drawAbove();
      wanted = next.chat ?? NEW_CHAT;
      if (!composing) openChat(wanted);
      const back = next.putBack;
      if (back === undefined || back.n === lastBack) return;
      lastBack = back.n;
      if (composing && (back.chat ?? NEW_CHAT) === open)
        waiting.push(() => {
          applyBack(back);
        });
      else applyBack(back);
    },
    focus() {
      field.focus();
    },
    named(id) {
      live = live.map((entry) => (entry.key === NEW_CHAT ? { ...entry, key: id } : entry));
      if (wanted === NEW_CHAT) wanted = id;
      if (open === NEW_CHAT) {
        open = id;
        return;
      }
      const typed = held.get(NEW_CHAT);
      if (typed === undefined) return;
      held.delete(NEW_CHAT);
      const move = (): void => {
        putFirst(id, typed);
        retireUnheld();
      };
      if (composing && id === open) waiting.push(move);
      else move();
    },
    destroy() {
      destroyed = true;
      live = [];
      inner.remove();
      root.classList.remove('c-composer');
    },
  };
}

/**
 * What `createSender`'s function answers: the send went, or it did not, with the reason and what the page needs of it,
 * and the chat it was made for (none when no chat was open). `joined` says that this call was a repeat of a send still
 * open, which it joined and did not make again: the page draws nothing more for it.
 */
export type SendResult =
  | { readonly sent: true; readonly thread: string; readonly joined?: true }
  | ({ readonly sent: false; readonly joined?: true } & NotSentFailure);

/** How many failed sends the sender keeps a key for: the older ones are forgotten. */
const KEPT_KEYS = 20;

/** The key of a send that failed or was not heard, and whether an attempt of it was lost: it may have arrived. */
interface Kept {
  readonly key: string;
  readonly lost: boolean;
}

/** Bytes of a key before it is written as hex: 24 digits. */
const KEY_BYTES = 12;
const HEX = 16;
const HEX_DIGITS_A_BYTE = 2;

/**
 * A key for a send: `m-` and 24 hex digits, a label the daemon accepts, and never one that starts with `w-`, which the
 * presses of a widget have.
 */
export function newMessageKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  return `m-${Array.from(bytes, (byte) => byte.toString(HEX).padStart(HEX_DIGITS_A_BYTE, '0')).join('')}`;
}

/** A send that did not go for want of anything to send it to, in its own words: nothing was sent. */
const unsent = (detail: string): SendResult => ({ sent: false, reason: 'failed', detail });

/**
 * What `createSender` makes: the function that sends a text to a chat, and `forget(thread, text)`, which the page calls
 * when it no longer doubts a message it kept the key of: the message is known to have arrived, or the person let its
 * notice go. The same words sent after that are a new message under a new key (the daemon saves nothing for a key it has).
 */
export interface Sender {
  (text: string, thread?: string): Promise<SendResult>;
  forget(thread: string, text: string): void;
}

/**
 * `options` with the person's IANA zone as the browser resolves it now (`Intl`), for a host that states contract 1.7 or
 * later and no other; unchanged when the host is older or the browser resolves none (docs/plans/chat-vera.md R3). Read at
 * each send, kept nowhere. No locale is sent.
 */
export function withTimeZone(
  host: Pick<ApplicationHost, 'contract'>,
  options: SayOptions | undefined,
  resolve: () => string | undefined = () => new Intl.DateTimeFormat().resolvedOptions().timeZone,
): SayOptions | undefined {
  if (host.contract.minor < TIME_ZONE_MINOR) return options;
  const zone = resolve();
  return zone === undefined || zone === '' ? options : { ...options, timeZone: zone };
}

/**
 * The function that sends a text to the chat it is given, or the open chat (`chat()`), under a key from `newKey` that a
 * repeat of the same text to the same chat keeps. `onStart` is told each step of the team's start, as `say` gives it. See
 * the top of this file.
 */
export function createSender(
  host: Pick<ApplicationHost, 'say'>,
  chat: () => string | undefined,
  newKey: () => string,
  onStart: (step: LaunchStep) => void,
): Sender {
  /** The key of each send that failed or was not heard, and whether an attempt was lost, by chat and text, the oldest first. */
  const kept = new Map<string, Kept>();
  /** The sends still open, by the same: a second call for one joins it. */
  const open = new Map<string, Promise<SendResult>>();

  /** One send. It never rejects: what went wrong is its result. */
  async function attempt(id: string, thread: string, text: string, before: Kept): Promise<SendResult> {
    let result: SendResult;
    try {
      const answer = await host.say(text, undefined, { thread, key: before.key, start: true, onStart });
      result = answer.ok ? { sent: true, thread } : { sent: false, ...failureOf(answer), thread };
    } catch (error) {
      // The request may have left: nothing is known of the message, and the repeat keeps its key.
      const detail = error instanceof Error ? error.message : String(error);
      result = { sent: false, reason: 'unconfirmed', ...(detail === '' ? {} : { detail }), thread };
    }
    // A refusal of a repeat says nothing of an attempt whose answer was lost: that message may have arrived. It stays a lost
    // answer, with the host's words of this refusal, so the page draws the same notice with Try again and puts nothing in the box.
    if (!result.sent && before.lost && result.reason !== 'unconfirmed')
      result = {
        sent: false,
        reason: 'unconfirmed',
        ...(result.detail === undefined ? {} : { detail: result.detail }),
        thread,
      };
    kept.delete(id);
    if (!result.sent) {
      kept.set(id, { key: before.key, lost: result.reason === 'unconfirmed' });
      const oldest = kept.keys().next();
      if (kept.size > KEPT_KEYS && oldest.done !== true) kept.delete(oldest.value);
    }
    return result;
  }

  /** `attempt`, and the send is no longer open when its result is out: before whoever waits for it goes on. */
  async function settle(id: string, thread: string, text: string, before: Kept): Promise<SendResult> {
    try {
      return await attempt(id, thread, text, before);
    } finally {
      open.delete(id);
    }
  }

  const send = async (text: string, given?: string): Promise<SendResult> => {
    const thread = given ?? chat();
    if (thread === undefined) return unsent('No chat is open to send this message to.');
    const id = JSON.stringify([thread, text]);
    const joined = open.get(id);
    if (joined !== undefined) return { ...(await joined), joined: true };
    const sending = settle(id, thread, text, kept.get(id) ?? { key: newKey(), lost: false });
    open.set(id, sending);
    return sending;
  };

  return Object.assign(send, {
    forget: (thread: string, text: string): void => {
      kept.delete(JSON.stringify([thread, text]));
    },
  });
}

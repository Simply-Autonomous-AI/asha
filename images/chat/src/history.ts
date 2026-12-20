// What a chat's model is sent of the earlier conversation (docs/plans/chat.md 6.5; part 3 tasks, T9; N11, R126, R169, R188): the newest
// whole exchanges that fit a byte budget, as plain role and words. No part JSON, no sources, no title, address or excerpt of a page, and
// no citation mark of Chat's own replies: an old `[2]` points to a numbering that is gone, so the model must not see it to repeat it.
// The person's own words go as written, a mark in them included (R169).
//
// The size is the one the eval scorer's `windowOf` counts (evals/chat/score.ts): the UTF-8 bytes of each turn's words, a reply's with
// its citation marks cut out, nothing for keys or JSON escapes, and a fixed cost for each turn (the scorer counts none yet). The scorer's
// folder is not the image's to import, so this is its own.
//
// Loads under `node --experimental-strip-types`: no enum, no parameter property.

import { withoutMarks } from './sources.js';
import { textOf, utf8Bytes, type Part } from './types.js';

/**
 * What each turn costs the model's window beyond its words, in bytes: the tokens a chat template spends on the role and the ends of a
 * turn (about ten), at the two bytes a token the budget of the loop reckons by (T18, [O4]). Without it a chat of many short turns
 * would be reckoned to fit when its template made it overrun the window.
 */
export const TURN_COST_BYTES = 20;

/** What a reply that said nothing is sent as, so that an empty turn does not leave two turns of one role side by side. */
export const NOT_FINISHED_REPLY = '(This reply was not finished.)';

/** A saved message as `window` reads it: its role and its parts, and nothing of the rest of it. */
export interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly parts: readonly Part[];
}

/** A message as the model is sent it. */
export interface Turn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

interface Exchange {
  readonly turns: readonly Turn[];
  readonly bytes: number;
}

/** The words of a reply of Chat's: each text part with every citation mark outside code cut out of it, the part alone, so that a fence one part leaves open is no code to the next. */
const repliedText = (parts: readonly Part[]): string =>
  parts
    .flatMap((part) => (part.kind === 'text' && typeof part.text === 'string' ? [withoutMarks(part.text)] : []))
    .join('\n\n');

/** The turn of a message: a person's words as written; a reply's with its citation marks cut out, or the short sentence when nothing is left. */
function turnOf(message: HistoryMessage): Turn {
  if (message.role === 'user') return { role: 'user', content: textOf(message.parts) };
  const words = repliedText(message.parts);
  return { role: 'assistant', content: words.trim() === '' ? NOT_FINISHED_REPLY : words };
}

/**
 * The turns split into exchanges: each starts at a message of the person and holds the replies that follow it, so a question is
 * never sent without its answer nor an answer without its question. A reply with no question before it, or a question not
 * answered yet, is an exchange of its own.
 */
function exchangesOf(turns: readonly Turn[]): Exchange[] {
  const groups: Turn[][] = [];
  turns.forEach((turn) => {
    const last = groups.at(-1);
    if (turn.role === 'user' || last === undefined) groups.push([turn]);
    else last.push(turn);
  });
  return groups.map((group) => ({
    turns: group,
    bytes: group.reduce((total, turn) => total + TURN_COST_BYTES + utf8Bytes(turn.content), 0),
  }));
}

/**
 * The newest whole exchanges of `messages` whose turns come to at most `maxBytes` together (each turn: its words in UTF-8 bytes and
 * `TURN_COST_BYTES`), oldest first, each as `{role, content}` with the citation marks outside code taken out of a reply's words (N11,
 * R169), a reply with no words as `NOT_FINISHED_REPLY`, and whether any older exchange was left out. The first exchange, counting
 * back from the newest, that does not fit ends the window: none is skipped to take an older one.
 */
export function window(
  messages: readonly HistoryMessage[],
  maxBytes: number,
): { messages: Turn[]; olderLeftOut: boolean } {
  const exchanges = exchangesOf(messages.map(turnOf));
  const cut = exchanges.reduceRight<{ start: number; bytes: number; full: boolean }>(
    (state, exchange, index) => {
      const fits = !state.full && maxBytes > 0 && state.bytes + exchange.bytes <= maxBytes;
      return fits ? { start: index, bytes: state.bytes + exchange.bytes, full: false } : { ...state, full: true };
    },
    { start: exchanges.length, bytes: 0, full: false },
  );
  return { messages: exchanges.slice(cut.start).flatMap((exchange) => exchange.turns), olderLeftOut: cut.start > 0 };
}

// Who sent a request, and when (docs/plans/archive/applications.md, Version 1, R89; the owner, 2026-12-04, confused by a
// request a test had typed as his user): one line for the Running and Results views; and the request's title, its
// first words (docs/plans/archive/image-generation.md R46; the owner, 2026-12-06: "give the job a shorter title, maybe just
// the first few words of the prompt followed by '...'"), the whole prompt shown under it as written. Pure: the page
// hands it the request's user, its own, the conversations it sent itself since it was opened, and the reader's offset
// from UTC.
//
// What a message carries is its conversation's user id and nothing of where it was typed, so a request under the
// page's own user that this page did not send since it was opened is said to be exactly that: from another page (the
// server's own, the website's, another tab) or an earlier visit. A user id the cloud made for an invited person, `c`
// and 31 hex characters (the relay's rule), is named as one.
//
// Since the low-text round (docs/plans/archive/low-text-round.md R2 (a), R6; the owner, 2026-12-06) the line is no longer
// shown: the views draw a time pill (`clockWords`) and an avatar with an icon (`whoOf`, `initialOf`), and the words
// above are those marks' names and tooltips.

import type { Request } from '../../../src/app-kit/activity.js';

/**
 * An invited person's user id: accepts "c0123456789abcdef0123456789abcde" (`c` and 31 lower-case hex); rejects
 * "user-1" and "c123".
 * Tester: https://regex101.com/?regex=%5Ec%5B0-9a-f%5D%7B31%7D%24&testString=c0123456789abcdef0123456789abcde
 */
const INVITED = /^c[0-9a-f]{31}$/;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const MINUTE_MS = 60_000;
const NOON = 12;
const TWO_DIGITS = 2;

/**
 * The reader's wall clock at an ISO time, for a reader `offsetMinutes` east of UTC: shifted, then read as UTC, so no
 * locale and no zone of the machine's is in it. Null for an unreadable time.
 */
function wallClock(at: string, offsetMinutes: number): Date | null {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : new Date(ms + offsetMinutes * MINUTE_MS);
}

/** A wall clock's time of day: the hour 1 to 12, two-digit minutes, AM or PM. */
function timeOfDay(local: Date): string {
  const hours = local.getUTCHours();
  const minutes = String(local.getUTCMinutes()).padStart(TWO_DIGITS, '0');
  const hour = hours % NOON === 0 ? NOON : hours % NOON;
  return `${String(hour)}:${minutes} ${hours < NOON ? 'AM' : 'PM'}`;
}

/**
 * An ISO time as a reader `offsetMinutes` east of UTC reads it: "Dec 4, 9:14 PM". An unreadable time is ''.
 */
export function timeWords(at: string, offsetMinutes: number): string {
  const local = wallClock(at, offsetMinutes);
  if (local === null) return '';
  const month = MONTHS[local.getUTCMonth()] ?? '';
  return `${month} ${String(local.getUTCDate())}, ${timeOfDay(local)}`;
}

/**
 * The time of day alone, as that reader reads it: "3:00 PM" (low-text-round R2 (a): the time pill's text). An
 * unreadable time is '', and then no pill is drawn.
 */
export function clockWords(at: string, offsetMinutes: number): string {
  const local = wallClock(at, offsetMinutes);
  return local === null ? '' : timeOfDay(local);
}

/**
 * Which of four senders a request has (low-text-round R6 (a)): the page's own user from this page (`here`), the same
 * user from another page or an earlier visit (`elsewhere`), a person the cloud invited (`invited`), or another user.
 */
export type Who = 'here' | 'elsewhere' | 'invited' | 'other';

/** `me` is the page's own user, `here` whether this page sent the request since it was opened. */
export function whoOf(request: Pick<Request, 'user'>, me: string, here: boolean): Who {
  if (request.user === me) return here ? 'here' : 'elsewhere';
  return INVITED.test(request.user) ? 'invited' : 'other';
}

/** Who sent `request`, in words: the avatar's name and tooltip, and the first half of the time pill's. */
export function whoWords(request: Pick<Request, 'user'>, me: string, here: boolean): string {
  const who = whoOf(request, me, here);
  if (who === 'here') return 'Sent by you, from this page';
  if (who === 'elsewhere') return 'Sent as you, from another page or an earlier visit';
  if (who === 'invited') return 'Sent by an invited person';
  return `Sent by user ${request.user}`;
}

/** The line: who, then when. */
export function senderWords(
  request: Pick<Request, 'user' | 'at'>,
  me: string,
  here: boolean,
  offsetMinutes: number,
): string {
  const when = timeWords(request.at, offsetMinutes);
  const who = whoWords(request, me, here);
  return when === '' ? `${who}.` : `${who} · ${when}`;
}

/** The most words a title holds. */
export const TITLE_WORDS = 5;
/** The most characters (user-perceived: graphemes) a title holds before its `…`. */
export const TITLE_CHARS = 40;
/** What ends a cut title. */
export const ELLIPSIS = '…';

// Made at load: every browser the site supports has it (Safari 17, Firefox 130 and current Chrome, the web plan
// cloud-connect-wake-telemetry's floor; Intl.Segmenter shipped in Chrome 87, Safari 14.1 and Firefox 125, MDN
// browser-compat-data javascript/builtins/Intl/Segmenter.json, read 2026-12-06; short review 2026-12-06 L2).
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** How many user-perceived characters the text holds, an emoji or a combined letter one. */
const lengthOf = (text: string): number => [...graphemes.segment(text)].length;

/**
 * The `@`s a host puts before a name it gave the user itself: accepts the "@" of "@owner" and the "@@" of "@@sam";
 * rejects "owner" and the "@" inside "a@b".
 * Tester: https://regex101.com/?regex=%5E%40%2B&testString=%40owner
 */
const HOST_MARK = /^@+/;

/**
 * The avatar's one character (low-text-round R6 (a)): the first user-perceived character of the sender's id, in upper
 * case; none for an invited person, whose id is the cloud's opaque one, so a letter of it would say nothing true. A
 * host that names the user itself marks the name with `@` (the website's `@owner`, whose tab never learns the server's
 * stored id): the mark is not the name's letter, so the avatar reads `O`, not `@`.
 */
export function initialOf(who: Who, user: string): string {
  if (who === 'invited') return '';
  const [first] = graphemes.segment(user.replace(HOST_MARK, ''));
  return first === undefined ? '' : first.segment.toUpperCase();
}

// A run of white space, which separates words: accepts the " " and "\n\t " in "a red\n\t kite"; rejects "a" and "-".
// Tester: https://regex101.com/?regex=%5Cs%2B&flags=gu&testString=a%20red%0A%09%20kite
const SPACES = /\s+/u;

/**
 * The title of a request whose words are `prompt`: its words, each run of white space one space; whole when it has at
 * most TITLE_WORDS words and TITLE_CHARS characters; else the longest run of its first words within both bounds, then
 * `…`; and when even its first word is longer than TITLE_CHARS (a URL, or words with no spaces as Chinese or Japanese
 * are written), that word's first TITLE_CHARS characters, never cutting inside one, then `…`.
 */
export function titleOf(prompt: string): string {
  const words = prompt
    .trim()
    .split(SPACES)
    .filter((word) => word !== '');
  const whole = words.join(' ');
  if (words.length <= TITLE_WORDS && lengthOf(whole) <= TITLE_CHARS) return whole;
  const fits = (count: number): boolean => lengthOf(words.slice(0, count).join(' ')) <= TITLE_CHARS;
  // A longer run of words is never shorter, so the runs that fit are the first ones.
  const count = Array.from({ length: TITLE_WORDS }, (_, n) => n + 1).filter(fits).length;
  if (count > 0) return `${words.slice(0, count).join(' ')}${ELLIPSIS}`;
  const first = [...graphemes.segment(words[0] ?? '')].slice(0, TITLE_CHARS);
  return `${first.map((each) => each.segment).join('')}${ELLIPSIS}`;
}

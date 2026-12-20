// The Chat page's tool cards (docs/plans/chat.md, Part 3): one for each search and each page read a reply made, drawn as
// the mock draws them (chat-v1.html, `toolCard`): a head that is a button, with a dot for the state, the words and a
// chevron, and a body of the call's own rows that opens and closes on the head. A card claims no more than its record
// holds. A `Search` and a `Read` carry no reason for a failure, and a record that is not `ok` may be of a call that was
// refused before it was made, so a failed search says that it failed, a failed read is headed "Tried to read" and says
// how many pages could not be read, a read that came back in part is headed "Read 1 of 2 pages", and none of them names
// a cause the page was not told. A call that found nothing is neither a success nor a failure: its dot and its words
// are the neutral ones.
//
// Everything a card shows that a model or a page chose (a query, an address) goes in as text. The addresses a read was
// asked for are text and never links; the host in a card's head and after "came from" is the host the parser reads in
// the address, so a name placed before an `@` is not taken for it. A link is made by the kit's link() alone, in
// sources-row.ts.

import { button, el, show } from './dom.js';
import type { Read, Search } from './shapes.js';

/** The tools the Chat team is granted (docs/plans/chat.md, 6.2), as the mock names them in a card's first row. */
const SEARCH_TOOL = 'tavily/search';
const READ_TOOL = 'tavily/extract';
/** The depth the search is asked for (the plan: the basic depth). */
const SEARCH_DEPTH = 'basic';

const MIDDLE_DOT = '\u{b7}';
const ARROW = '\u{2192}';
const GEAR = '\u{2699}';
const CHEVRON_CLOSED = '\u{25b8}';
const CHEVRON_OPEN = '\u{25be}';
const OPEN_QUOTE = '\u{201c}';
const CLOSE_QUOTE = '\u{201d}';

/** How a call stands: still running, over and good, over and failed, or over and found nothing (neither). */
type CardState = 'run' | 'ok' | 'err' | 'none';

/** A row of a card's body: the key, the value, and a second value after it. */
type Row = readonly [key: string, value: string, note?: string];
/** A line of a card's body after its rows: what the call came to, in the colour of how it went. */
interface Result {
  readonly text: string;
  readonly state: CardState;
}

interface CardSpec {
  readonly verb: string;
  readonly name: string;
  readonly state: CardState;
  readonly label: string;
  readonly rows: readonly Row[];
  readonly results: readonly Result[];
  /** What stands under the head, open or closed: the fix of a call not made because its capability is off. */
  readonly fix?: HTMLElement;
}

/** The dot of a state, by the mock's class. */
const DOTS: Readonly<Record<CardState, string>> = {
  run: 'c-dot--run',
  ok: 'c-dot--ok',
  err: 'c-dot--err',
  none: 'c-dot--off',
};
/** The class of the words that say a state, by the mock's: a call still running or over with nothing has none, and so the card's own grey. */
const WORDS: Readonly<Record<CardState, string>> = { run: '', ok: 'ok', err: 'err', none: '' };

/** How a call stands: `empty` is whether it came back with nothing, which is no success to colour as one. */
const stateOf = (running: boolean, ok: boolean, empty: boolean): CardState => {
  if (running) return 'run';
  if (!ok) return 'err';
  return empty ? 'none' : 'ok';
};

/** A whole number as the page's English writes it: `6,240`. */
const grouped = (n: number): string => n.toLocaleString('en-US');

/** `5 results`, `1 result`: the number and the noun, in the plural unless the number is one. */
const counted = (n: number, noun: string): string => `${grouped(n)} ${noun}${n === 1 ? '' : 's'}`;

// What hides, draws nothing or reorders in a text a model or a page wrote: a control character, a format character
// (zero-width, bidirectional marks, embeddings, overrides and isolates, the soft hyphen, a tag), a line or paragraph
// separator, any default-ignorable character (a filler, a variation selector), the Braille blank and the object
// replacement character.
// Accepts "\u{202e}", "\u{200b}", "\u{3164}", "\u{2800}" and "\n"; rejects "a" and " ".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BCc%7D%5Cp%7BCf%7D%5Cp%7BZl%7D%5Cp%7BZp%7D%5Cp%7BDefault_Ignorable_Code_Point%7D%5Cu%7B2800%7D%5Cu%7Bfffc%7D%5D&flags=gu&testString=a%E2%80%AE%E2%80%8B%E3%85%A4%E2%A0%80b%0Ac%20d
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}\u{fffc}]/gu;

/** The URL the parser reads in `address`, or undefined when it reads none. */
function parsed(address: string): URL | undefined {
  try {
    return new URL(address);
  } catch {
    // Not an address: the caller shows it as the text it is. A model or a page may have written anything.
    return undefined;
  }
}

/** The text with what hides, draws nothing or reorders taken out and its ends trimmed. */
export const plain = (text: string): string => text.replaceAll(UNSEEN, '').trim();

/**
 * What a card or a pill calls an address: the host the parser reads in an http or https address, with its port when it
 * is not the scheme's own, so that a name before an `@` is not the host and a letter of another script shows as the
 * host really is (`xn--...`). Any other text is the text itself, made plain: it is shown, never opened.
 */
export function hostOf(address: string): string {
  const url = parsed(address);
  if (url !== undefined && (url.protocol === 'http:' || url.protocol === 'https:') && url.host !== '') return url.host;
  return plain(address);
}

/** Each distinct host of `urls`, in the order they were asked. */
const hostsOf = (urls: readonly string[]): string[] => [...new Set(urls.map(hostOf))];

/** One row of a body: `key: value`, and a note after the value when there is one. */
function rowOf(doc: Document, [key, value, note]: Row): HTMLElement {
  const row = el(doc, 'div');
  const shown = el(doc, 'span', 'v', value);
  shown.setAttribute('dir', 'auto');
  row.append(el(doc, 'span', 'k', key), ': ', shown);
  if (note !== undefined) {
    const aside = el(doc, 'span', 'v', note);
    aside.setAttribute('dir', 'auto');
    row.append(` ${MIDDLE_DOT} `, aside);
  }
  return row;
}

/** The line a call came to: an arrow and the words, in the colour of how it went. */
function resultOf(doc: Document, { text, state }: Result): HTMLElement {
  const row = el(doc, 'div');
  row.append(`${ARROW} `, el(doc, 'span', WORDS[state], text));
  return row;
}

/** A card: closed, its head a button that opens and closes it, and says so by `aria-expanded`. */
function card(doc: Document, spec: CardSpec): HTMLElement {
  const root = el(doc, 'div', 'c-toolcall');
  const body = el(doc, 'div', 'c-toolcall__body');
  body.append(...spec.rows.map((row) => rowOf(doc, row)), ...spec.results.map((result) => resultOf(doc, result)));
  show(body, false);

  const chevron = el(doc, 'span', 'c-toolcall__chevron', CHEVRON_CLOSED);
  chevron.setAttribute('aria-hidden', 'true');
  const head = button(doc, 'c-toolcall__head', '', () => {
    const open = root.classList.toggle('c-toolcall--open');
    head.setAttribute('aria-expanded', String(open));
    chevron.textContent = open ? CHEVRON_OPEN : CHEVRON_CLOSED;
    show(body, open);
  });
  head.setAttribute('aria-expanded', 'false');

  const gear = el(doc, 'span', 'ic', GEAR);
  gear.setAttribute('aria-hidden', 'true');
  const name = el(doc, 'span', 'c-toolcall__name', spec.name);
  name.setAttribute('dir', 'auto');
  const label = el(doc, 'span', 'c-toolcall__label');
  label.append(`${spec.verb} `, name);
  const state = el(doc, 'span', 'c-toolcall__state');
  state.append(el(doc, 'span', `c-dot ${DOTS[spec.state]}`), el(doc, 'span', WORDS[spec.state], spec.label));
  head.append(gear, label, state, chevron);

  root.append(head, body);
  if (spec.fix !== undefined) root.append(spec.fix);
  return root;
}

/** The fix a card of a call not made because its capability is off carries (capabilities.ts): a button, or who can. */
export type OffAction = (doc: Document, module: string) => HTMLElement;

/** A call not made because its capability is off: its card says so, with the fix under its head, open or closed. */
function offCard(
  doc: Document,
  verb: string,
  name: string,
  tool: string,
  offAction: OffAction | undefined,
): HTMLElement {
  const fix = offAction?.(doc, tool.split('/')[0] ?? tool);
  if (fix !== undefined) fix.classList.add('c-toolcall__fix');
  return card(doc, {
    verb,
    name,
    state: 'err',
    label: 'off',
    rows: [['tool', tool]],
    results: [{ text: 'not made: it is off on this server', state: 'err' }],
    ...(fix === undefined ? {} : { fix }),
  });
}

/**
 * A search as a card: "Searching for" the query while it runs, "Searched" when it is over, the number of results in its
 * head and "5 results from 4 sites" in its body, or "failed" and that it failed, which is all the record says.
 */
export function searchCard(doc: Document, search: Search, running = false, offAction?: OffAction): HTMLElement {
  if (search.off === true)
    return offCard(doc, `Search ${MIDDLE_DOT}`, `${OPEN_QUOTE}${search.query}${CLOSE_QUOTE}`, SEARCH_TOOL, offAction);
  const state = stateOf(running, search.ok, search.results === 0);
  const found = `${counted(search.results, 'result')} from ${counted(search.sites, 'site')}`;
  const results: Record<CardState, readonly Result[]> = {
    run: [],
    ok: [{ text: found, state }],
    none: [{ text: found, state }],
    err: [{ text: 'the search failed', state }],
  };
  const labels: Record<CardState, string> = {
    run: 'searching',
    ok: counted(search.results, 'result'),
    none: counted(search.results, 'result'),
    err: 'failed',
  };
  return card(doc, {
    verb: running ? 'Searching for' : `Searched ${MIDDLE_DOT}`,
    name: `${OPEN_QUOTE}${search.query}${CLOSE_QUOTE}`,
    state,
    label: labels[state],
    rows: [
      ['tool', SEARCH_TOOL],
      ['query', search.query],
      ['depth', SEARCH_DEPTH],
    ],
    results: results[state],
  });
}

/**
 * Why pages could not be read, from how many of how many: the record holds no more. A read that is not `ok` may be of a
 * call that was refused before it was made, so a count short of every page says nothing of pages there, only that the
 * read failed; a count of all of them says none could be read.
 */
function unread(read: Read): string {
  const asked = read.urls.length;
  if (read.failed >= asked && read.failed > 0) {
    return asked === 1 ? 'the page could not be read' : 'none of the pages could be read';
  }
  if (read.failed === 0 || !read.ok) return 'the read failed';
  return `${grouped(read.failed)} of ${grouped(asked)} pages could not be read`;
}

/**
 * What a read's head says it did, with the number of pages: "Reading" while it runs; "Read 2 pages" when it returned
 * whole; "Read 1 of 2 pages" when some came back and some did not; "Tried to read 2 pages" when the record is not `ok`,
 * which may be a call that was refused and never made.
 */
function readVerb(read: Read, running: boolean): string {
  const asked = read.urls.length;
  if (running) return 'Reading';
  if (!read.ok) return `Tried to read ${counted(asked, 'page')} ${MIDDLE_DOT}`;
  if (read.failed === 0) return `Read ${counted(asked, 'page')} ${MIDDLE_DOT}`;
  return `Read ${grouped(Math.max(0, asked - read.failed))} of ${counted(asked, 'page')} ${MIDDLE_DOT}`;
}

/**
 * A read as a card: "Reading" the hosts while it runs, and when it is over how many pages were read and their hosts,
 * "returned" or "failed" in its head and, in its body, the tool, the addresses it was asked for as text, where the page
 * really came from when it was not there, and "read, 6,240 characters" or how many pages could not be read. A read of
 * a host that was not asked for says so in its head too, so that a sign-in page in place of an article shows without
 * opening the card: "came from login.example" for one address, and for several "one came from login.example", since the
 * record has one `cameFrom` for any number of addresses and does not tell which of them it was. A page that came under
 * another address on a host that was asked for (a slash, a scheme, a default port, a change of case) is no sign of
 * anything and the head says nothing of it; the row of the addresses has it either way.
 */
export function readCard(doc: Document, read: Read, running = false, offAction?: OffAction): HTMLElement {
  if (read.off === true) return offCard(doc, `Read ${MIDDLE_DOT}`, hostsOf(read.urls).join(', '), READ_TOOL, offAction);
  const state = stateOf(running, read.ok, read.chars === 0);
  const labels: Record<CardState, string> = { run: 'reading', ok: 'returned', none: 'returned', err: 'failed' };
  const results: Result[] = [];
  if (!running && read.ok) results.push({ text: `read, ${counted(read.chars, 'character')}`, state });
  if (!running && (!read.ok || read.failed > 0)) results.push({ text: unread(read), state: 'err' });
  const from = read.cameFrom === undefined ? '' : hostOf(read.cameFrom);
  const asked = read.urls.map(plain).join(', ');
  const asking = hostsOf(read.urls);
  const elsewhere = from !== '' && !asking.includes(from);
  const said = read.urls.length === 1 ? 'came from' : 'one came from';
  return card(doc, {
    verb: readVerb(read, running),
    name: elsewhere ? `${asking.join(', ')}, ${said} ${from}` : asking.join(', '),
    state,
    label: labels[state],
    rows: [['tool', READ_TOOL], from === '' ? ['pages', asked] : ['pages', asked, `came from ${from}`]],
    results,
  });
}

/**
 * The read that is running, as a card: "Reading · 2 pages" and the running dot. The summary of a call gives a list as its
 * size alone (the daemon's `urls [2 items]`), so the card says how many pages and not which: their hosts are in the card
 * the saved reply draws when the read is over. A count the summary did not give (`pages` 0) says "pages".
 */
export function readingCard(doc: Document, pages: number): HTMLElement {
  const asked = pages > 0 ? counted(pages, 'page') : 'pages';
  return card(doc, {
    verb: `Reading ${MIDDLE_DOT}`,
    name: asked,
    state: 'run',
    label: 'reading',
    rows: [
      ['tool', READ_TOOL],
      ['pages', asked],
    ],
    results: [],
  });
}

// What a reply says about the web pages it found (docs/plans/chat.md 6.5; part 3 tasks, T9; R101, R119, R126, R137, R169, R186, R188):
// each page of a search or a read gets a number within the message (`Numberer`), the model is shown its results with that
// number (`shown`), every citation `[n]` in its text is checked against the numbers it was given (`checkCitations`), and a
// markdown link to an address nobody offered is made plain text (`checkLinks`). The text of the web and the text of the model
// are hostile: every scanner here reads its text in linear time, with no loop and no backtracking pattern that grows
// with the input, and none of them throws on what it reads (`shown` tells the model of an answer it cannot read, and passes none of it on).
//
// What counts as code (R224: code is left as the model wrote it, inline and fenced). Lines end at a line feed, a carriage return,
// or both. For the citation check: a fenced block, from a line of three or more backticks or tildes (white space before them, as
// in a list item, allowed) to a line of at least as many of the same character and nothing else, or to the end of the text when none
// closes it; and an inline span, from a run of backticks to the next run of the same length in the same paragraph. A mark in code
// stays: wrongly kept, it is drawn as text, since no source has its number. That reading is CommonMark's, in which a backslash does
// not escape a backtick, and the page's is not: `\`[9]`` is code here and a citation to the page, which draws a link only to a source
// that was saved, so nothing comes of it. For the link check, which is a security rule (in doubt, it is not a link), code is read
// as the page reads it, and what is not certainly code is judged:
//  1. Inline code, line by line: a backslash before an ASCII punctuation mark keeps it, and a run of backticks opens a span that a
//     later run of exactly its length on the same line closes. A run that none closes may be closed by the page on a later line, so
//     it and the rest of its paragraph (to a blank line or a fence) are judged; a line with a bar in it is cut into the cells of a
//     table by the page, and a span may not survive that, so it is judged.
//  2. A fenced block that starts at column 0 is code to the line that closes it, or to the end of the text. One that starts after
//     spaces (a fence in a list item) is code only when a line of its own mark closes it and every line between is blank or
//     indented as deeply, with spaces; else the page may end it with its item, and nothing after it is taken for code.
//  3. A fence opened on a list or quote line (`- ```js`, `> ~~~`) is read by the page and not here: nothing after it is taken for code.
// A fence line with a bar in it (the page may read it as a row of a table), or with a tab before its marks, is read the same way.
//
// How far a text is settled (looks again, up to a number of times, as said at `checkCitations` and `checkLinks`): a chain of edits
// that each make the next needed is followed to its end up to that number. Deeper than three marks inside marks, or six links in
// links, a leftover stays: a mark of a number nobody numbered (and, when the chain makes a valid mark appear in its last look, one
// that is not counted as cited), or a reference definition, which the page draws as text and as no link. The first reader that
// draws a reference link must be told.
//
// Loads under `node --experimental-strip-types`: no enum, no parameter property.

import {
  MAX_CAME_FROM_BYTES,
  MAX_SOURCES,
  MAX_SOURCE_EXCERPT_BYTES,
  MAX_SOURCE_N,
  MAX_SOURCE_TITLE_BYTES,
  cutBytes,
  keptUrl,
  shownUrl,
  type Source,
} from './types.js';

type Json = Record<string, unknown>;
type Span = readonly [start: number, end: number];

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Mark {
  readonly start: number;
  readonly end: number;
  readonly digits: readonly string[];
}

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const countOf = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** `pieces` joined, with a space where a closing bracket would meet an opening parenthesis: an edit never makes a link where there was none. */
function joinedApart(pieces: readonly string[]): string {
  const parts: string[] = [];
  const state = { last: '' };
  pieces.forEach((piece) => {
    if (piece === '') return;
    if (state.last === ']' && piece.startsWith('(')) parts.push(' ');
    parts.push(piece);
    state.last = piece.slice(-1);
  });
  return parts.join('');
}

/**
 * The pieces of `text` with each edit made in its place, in one pass: the edits are in no order but never overlap. With `apart`, no
 * closing bracket is left next to an opening parenthesis where two pieces meet.
 */
function applyEdits(text: string, edits: readonly Edit[], apart = false): string {
  if (edits.length === 0) return text;
  const pieces: string[] = [];
  const end = edits
    .toSorted((a, b) => a.start - b.start)
    .reduce((at, edit) => {
      if (edit.start < at) throw new Error('two edits of one text overlap');
      pieces.push(text.slice(at, edit.start), edit.text);
      return edit.end;
    }, 0);
  pieces.push(text.slice(end));
  return apart ? joinedApart(pieces) : pieces.join('');
}

// ---- clean ----------------------------------------------------------------------------------------------------------

// A control character, a character nobody sees, or a mark that turns text the other way round: "a\u0007b" holds one, "ab" holds
// none. \p{Cc} is the C0 controls, the delete and the C1 controls; then the zero-width space, the word joiner, the byte order
// mark, the line and the paragraph separator, the embeddings, overrides and isolates, and the tag characters, which spell
// words no one sees. The marks that mixed right-to-left and left-to-right text needs (the Arabic letter mark, the left and the right mark) are not here.
// https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BCc%7D%5Cu200B%5Cu2060%5CuFEFF%5Cu2028%5Cu2029%5Cu202A-%5Cu202E%5Cu2066-%5Cu2069%5Cu%7BE0000%7D-%5Cu%7BE007F%7D%5D&flags=gu&testString=a%07b%E2%80%8Bc%E2%80%AEd
const DISCARDED = /[\p{Cc}\u200B\u2060\uFEFF\u2028\u2029\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/**
 * `text` for a title or a snippet that is saved (R126 O2, R188): every C0 control but the line feed, the delete, every C1 control,
 * every character nobody sees and every mark that turns text the other way round written as a space (the left and right marks and
 * the Arabic letter mark stay, since Hebrew and Arabic need them), a lone surrogate as the replacement character, and the
 * whole cut at a character boundary to `maxBytes` UTF-8 bytes. A control character takes six bytes of JSON and a quote or a
 * line feed two, so with none but the two the saved size is at most two bytes of JSON for each byte kept.
 */
export function clean(text: string, maxBytes: number): string {
  const spaced = text.toWellFormed().replace(DISCARDED, (char) => (char === '\n' ? char : ' '));
  return cutBytes(spaced, maxBytes);
}

const tidy = (text: string, maxBytes: number): string => clean(text.trim(), maxBytes).trim();

// ---- the numberer ---------------------------------------------------------------------------------------------------

const withoutFragment = (kept: string): string => kept.split('#', 1)[0] ?? kept;

/**
 * The key two spellings of one address share: `keptUrl`'s form (a parsed address, http or https, a backslash written %5C) without
 * its fragment, with no bound on its length; or undefined when `keptUrl` says it is no address.
 */
export function addressKey(address: string): string | undefined {
  const kept = keptUrl(address, Number.POSITIVE_INFINITY);
  return kept === undefined ? undefined : withoutFragment(kept);
}

/** What a page tells of itself when it is numbered: its title, its text (of which the start is kept), and where it really was (R137). */
export interface PageFacts {
  readonly title: string;
  readonly text: string;
  readonly returnedAs?: string;
}

/**
 * The numbers of one message (R119, R126 O5): one `n` for each distinct address without its fragment, from 1 in the order the
 * searches and the reads of the message met them; the set of the numbers its text has cited; and the rule that no more than
 * `MAX_SOURCES` distinct sources are cited. One `Numberer` is made for a message and shown to each of its text parts in turn.
 */
export class Numberer {
  readonly #list: Source[] = [];
  readonly #numbers = new Map<string, number>();
  readonly #cited = new Set<number>();

  /**
   * The number of the page at `address`: the one it already has, else the next. Undefined when `keptUrl` refuses the address (no
   * address, not http or https, over its bound once kept), or when `MAX_SOURCE_N` are numbered: such a page is not offered.
   */
  add(address: string, facts: PageFacts): number | undefined {
    const kept = keptUrl(address);
    if (kept === undefined) return undefined;
    const known = this.#numbers.get(withoutFragment(kept));
    if (known !== undefined || this.#list.length >= MAX_SOURCE_N) return known;
    const n = this.#list.length + 1;
    const cameFrom = facts.returnedAs === undefined ? undefined : shownUrl(facts.returnedAs, MAX_CAME_FROM_BYTES);
    this.#list.push({
      n,
      title: tidy(facts.title, MAX_SOURCE_TITLE_BYTES),
      url: kept,
      excerpt: tidy(facts.text, MAX_SOURCE_EXCERPT_BYTES),
      ...(cameFrom === undefined ? {} : { cameFrom }),
    });
    this.#numbers.set(withoutFragment(kept), n);
    return n;
  }

  /** A copy of the source numbered `n`, or undefined when no page has that number. */
  source(n: number): Source | undefined {
    const found = Number.isInteger(n) ? this.#list[n - 1] : undefined;
    return found === undefined ? undefined : { ...found };
  }

  /** A copy of every source numbered so far, by `n`. */
  all(): Source[] {
    return this.#list.map((source) => ({ ...source }));
  }

  /**
   * Cites `n`: 'unknown' for a number no page has, 'over' for a ninth distinct source (not cited), else 'ok' and `n` is among the
   * cited from now on.
   */
  cite(n: number): 'ok' | 'unknown' | 'over' {
    if (!Number.isInteger(n) || this.#list[n - 1] === undefined) return 'unknown';
    if (this.#cited.has(n)) return 'ok';
    if (this.#cited.size >= MAX_SOURCES) return 'over';
    this.#cited.add(n);
    return 'ok';
  }

  /** A copy of the sources the message has cited so far, sorted by `n`: what a saved message lists. */
  cited(): Source[] {
    return [...this.#cited]
      .toSorted((a, b) => a - b)
      .flatMap((n) => {
        const source = this.source(n);
        return source === undefined ? [] : [source];
      });
  }
}

// ---- what the model is shown ----------------------------------------------------------------------------------------

const UNCITABLE = 'its address cannot be cited';

// The marks of a heading at the start of a line: "## Node 26" starts with "## ", "Node 26" with none.
// https://regex101.com/?flavor=javascript&regex=%5E%23%2B%5Cs*&testString=%23%23%20Node%2026%0ANode%2026
const HEADING_MARKS = /^#+\s*/;

/** A page's title: its first line without the marks of a heading, else the host of its address. */
const pageTitle = (text: string, address: string): string =>
  text
    .split('\n')
    .map((line) => line.trim().replace(HEADING_MARKS, '').trim())
    .find((line) => line !== '') ?? new URL(address).hostname;

/** `item` with `n` first and its address as it is kept, every other field as the tool gave it. */
const numberedItem = (item: Json, n: number, kept: string): Json => ({
  n,
  ...Object.fromEntries(
    Object.entries(item)
      .filter(([key]) => key !== 'n')
      .map(([key, value]) => [key, key === 'url' ? kept : value]),
  ),
});

function numberedResult(item: Json, numberer: Numberer): Json | undefined {
  const address = stringOf(item.url);
  const n = numberer.add(address, { title: stringOf(item.title), text: stringOf(item.content) });
  const kept = keptUrl(address);
  return n === undefined || kept === undefined ? undefined : numberedItem(item, n, kept);
}

/** A search's answer with each result numbered; a result with no address to cite is left out and counted in `results_left_out`. */
function numberedSearch(whole: Json, items: readonly unknown[], numberer: Numberer): Json {
  const numbered = items.map((item) => (isRecord(item) ? numberedResult(item, numberer) : undefined));
  const results = numbered.filter((item): item is Json => item !== undefined);
  const dropped = numbered.length - results.length;
  return { ...whole, results, ...(dropped > 0 ? { results_left_out: countOf(whole.results_left_out) + dropped } : {}) };
}

type Page =
  | { readonly kind: 'page'; readonly page: Json }
  | { readonly kind: 'failed'; readonly entry: Json }
  | { readonly kind: 'none' };

function numberedPage(item: Json, numberer: Numberer): Page {
  const address = stringOf(item.url);
  const kept = keptUrl(address);
  const text = stringOf(item.text);
  const returnedAs = typeof item.returned_as === 'string' ? item.returned_as : undefined;
  const facts = (title: string): PageFacts => ({ title, text, ...(returnedAs === undefined ? {} : { returnedAs }) });
  const n = kept === undefined ? undefined : numberer.add(address, facts(pageTitle(text, kept)));
  if (n !== undefined && kept !== undefined) return { kind: 'page', page: numberedItem(item, n, kept) };
  return address === '' ? { kind: 'none' } : { kind: 'failed', entry: { url: address, reason: UNCITABLE } };
}

/**
 * A read's answer with each page numbered; a page with no address to cite goes to `failed`, and an entry that is no page
 * counts in `entries_left_out`.
 */
function numberedRead(whole: Json, items: readonly unknown[], numberer: Numberer): Json {
  const pages = items.map((item): Page => (isRecord(item) ? numberedPage(item, numberer) : { kind: 'none' }));
  const failed = pages.flatMap((page) => (page.kind === 'failed' ? [page.entry] : []));
  const none = pages.filter((page) => page.kind === 'none').length;
  const earlier = Array.isArray(whole.failed) ? (whole.failed as unknown[]) : [];
  return {
    ...whole,
    pages: pages.flatMap((page) => (page.kind === 'page' ? [page.page] : [])),
    ...(failed.length > 0 || 'failed' in whole ? { failed: [...earlier, ...failed] } : {}),
    ...(none > 0 ? { entries_left_out: countOf(whole.entries_left_out) + none } : {}),
  };
}

/** What the model is told of an answer it cannot be shown: plain words, none of the answer, and nothing to number. */
const unreadable = (why: string): string =>
  JSON.stringify({ error: `the tool's answer ${why}, so none of it is shown` });

/** `text` as JSON, or undefined when it is none: the caller tells the model, so no error is lost. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * What a search or a read answered (`{query, results, results_left_out?}`, `{pages, failed, entries_left_out?}`: plan 1.2), written
 * for the model with `n` in each result and page: the number the model cites it by. Everything else in the answer is as the tool gave
 * it. A refusal (`{"error":...}` and nothing else) is returned as it is; an error beside results or pages is numbered with them, and
 * beside anything else is not shown. An answer that is no JSON object, one the harness cut (`{result_cut, partial}`)
 * and one that holds neither results nor pages is not passed on, whatever it holds, since web text must not reach the model unnumbered:
 * the model is given `{"error":"the tool's answer ..., so none of it is shown"}` in its place, and nothing is numbered. `shown` never throws.
 */
export function shown(toolJson: string, numberer: Numberer): string {
  const answer = parsedJson(toolJson);
  if (!isRecord(answer)) return unreadable('was not a JSON object');
  if (typeof answer.error === 'string' && Object.keys(answer).length === 1) return toolJson;
  if (Array.isArray(answer.results))
    return JSON.stringify(numberedSearch(answer, answer.results as unknown[], numberer));
  if (Array.isArray(answer.pages)) return JSON.stringify(numberedRead(answer, answer.pages as unknown[], numberer));
  return unreadable('result_cut' in answer ? 'was cut short' : 'held neither results nor pages');
}

// ---- code ----------------------------------------------------------------------------------------------------------

interface Fence {
  readonly char: string;
  readonly length: number;
  readonly start: number;
  /** The spaces before the opening marks of a fence the link check reads after them (a list item's): every line of it keeps them. */
  readonly margin?: string;
}

interface Line {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

// A line break of any kind: "a\r\nb", "a\rb" and "a\nb" each hold one, as the page splits lines.
// https://regex101.com/?flavor=javascript&regex=%5Cr%5Cn%7C%5Cr%7C%5Cn&flags=g&testString=a%0D%0Ab%0Da%0Ab
const LINE_BREAK = /\r\n|\r|\n/g;

// What starts a fenced block: spaces and tabs, then three or more backticks or tildes. "  ```js" and "~~~~" start one, "``" and " `` `" do not.
// https://regex101.com/?flavor=javascript&regex=%5E%28%5B%20%5Ct%5D%2A%29%28%60%7B3%2C%7D%7C~%7B3%2C%7D%29&testString=%20%20%60%60%60js
const FENCE_START = /^([ \t]*)(`{3,}|~{3,})/;

// A run of backticks: "``a`" holds two, a run of two and a run of one.
// https://regex101.com/?flavor=javascript&regex=%60%2B&flags=g&testString=%60%60a%60
const BACKTICKS = /`+/g;

// The marks of list items and quotes at the start of a line, with the white space before each: "- " and "1. > " hold two, "a" none.
// Accepts (finds) "- " and "  1. > "; rejects "a - " and "``` ".
// https://regex101.com/?flavor=javascript&regex=%5E%28%3F%3A%5B%20%5Ct%5D%2A%28%3F%3A%5B-%2A%2B%3E%5D%7C%5Cd%7B1%2C9%7D%5B.%29%5D%29%29%2B&flags=&testString=-%20%60%60%60js%0A%20%201.%20%3E%20~~~%0Aa%20-%20
const BLOCK_MARKS = /^(?:[ \t]*(?:[-*+>]|\d{1,9}[.)]))+/;

// What the page reads in a line of inline code: a backslash with the ASCII punctuation mark it keeps, or a run of backticks.
// Accepts (finds) "\`" and "``"; rejects "\a" and "a".
// https://regex101.com/?flavor=javascript&regex=%5C%5C%5B%21-%2F%3A-%40%5B-%60%7B-~%5D%7C%60%2B&flags=gu&testString=%5C%60a%60%60
const ESCAPE_OR_TICKS = /\\[!-/:-@[-`{-~]|`+/gu;

/** The lines of `text` as the page splits them, each with where it starts and where its words end. */
function linesOf(text: string): Line[] {
  const breaks = [...text.matchAll(LINE_BREAK)];
  return [0, ...breaks.map((found) => found.index + found[0].length)].map((start, index) => {
    const end = breaks[index]?.index ?? text.length;
    return { text: text.slice(start, end), start, end };
  });
}

interface Opening {
  readonly char: string;
  readonly length: number;
  /** The white space before the marks: the page may read a line that has some inside a list item. */
  readonly margin: string;
}

/** The fence a line opens: a backtick fence may have no backtick after its marks, or it is a span of code; the words after are no concern. */
function openingOf(line: Line): Opening | undefined {
  const found = FENCE_START.exec(line.text);
  const marks = found?.[2];
  if (found === null || marks === undefined) return undefined;
  const char = marks.charAt(0);
  if (char === '`' && line.text.includes('`', found[0].length)) return undefined;
  return { char, length: marks.length, margin: found[1] ?? '' };
}

/** Whether `line` ends `fence`: as the page reads it, a line of its character at least as long as its opening, set apart by white space of any kind. */
function closesFence(line: Line, fence: Fence): boolean {
  const bare = line.text.trim();
  return bare.length >= fence.length && bare.replaceAll(fence.char, '') === '';
}

/** The spans of inline code in `text` from `from` to `to`: a run of backticks to the next run of the same length. */
function inlineSpans(text: string, from: number, to: number): Span[] {
  const runs = [...text.slice(from, to).matchAll(BACKTICKS)].map((run) => ({
    at: from + run.index,
    length: run[0].length,
  }));
  const closers = runs.map((): number | undefined => undefined);
  const later = new Map<number, number>();
  [...runs.keys()].toReversed().forEach((index) => {
    const length = runs[index]?.length ?? 0;
    closers[index] = later.get(length);
    later.set(length, index);
  });
  const spans: Span[] = [];
  const state = { skipTo: 0 };
  runs.forEach((run, index) => {
    const closer = closers[index];
    const end = closer === undefined ? undefined : runs[closer];
    if (index < state.skipTo || closer === undefined || end === undefined) return;
    spans.push([run.at, end.at + end.length]);
    state.skipTo = closer + 1;
  });
  return spans;
}

/** Whether `line` opens a fence after the marks of a list item or a quote ("- ```js", "> ~~~"), which the page reads and this reading does not. */
function opensFenceInBlock(line: Line): boolean {
  const marks = BLOCK_MARKS.exec(line.text)?.[0];
  return marks !== undefined && FENCE_START.test(line.text.slice(marks.length));
}

/** The place in `values` (sorted) of the first that is `from` or more: a binary search. */
function firstAtLeast(values: readonly number[], from: number, low = 0, high = values.length): number {
  if (low >= high) return low;
  const middle = (low + high) >> 1;
  return (values[middle] ?? Number.POSITIVE_INFINITY) < from
    ? firstAtLeast(values, from, middle + 1, high)
    : firstAtLeast(values, from, low, middle);
}

/**
 * The inline code of one line as the page reads it (the first rule at the head of this file): the spans a later run of backticks
 * of the same length on the line closes, and whether a run was left that none closes. The closer is looked for among every run of
 * the line, an escaped backtick among them, as the page does, and by length, so a line of many runs is read in time that grows
 * with its length and not with its square.
 */
function lineCode(line: Line): { spans: Span[]; open: boolean } {
  const startsByLength = new Map<number, number[]>();
  [...line.text.matchAll(BACKTICKS)].forEach((run) => {
    const starts = startsByLength.get(run[0].length) ?? [];
    starts.push(run.index);
    startsByLength.set(run[0].length, starts);
  });
  const state = { spans: [] as Span[], skipTo: 0, open: false };
  [...line.text.matchAll(ESCAPE_OR_TICKS)]
    .filter((token) => token[0].startsWith('`'))
    .forEach((token) => {
      if (state.open || token.index < state.skipTo) return;
      const length = token[0].length;
      const starts = startsByLength.get(length) ?? [];
      const closer = starts[firstAtLeast(starts, token.index + length)];
      if (closer === undefined) {
        state.open = true;
        return;
      }
      state.spans.push([line.start + token.index, line.start + closer + length]);
      state.skipTo = closer + length;
    });
  return { spans: state.spans, open: state.open };
}

/** Which check asks for the code of a text: the two do not read it alike, see the head of this file. */
type Reading = 'citations' | 'links';

/** What `codeSpans` knows as it reads line by line. */
interface CodeState {
  fence: Fence | undefined;
  /** Where the text that inline code of the citation check is looked for in begins. */
  segment: number;
  /** After a line the page may read in a way that is not seen here: nothing is code from there on. */
  stopped: boolean;
  /** Within a paragraph that holds a run of backticks no run on its line closes: the page may close it on a later line. */
  tainted: boolean;
}

/** The spans of `text` that are code for `reading`, sorted and apart: see the head of this file. */
function codeSpans(text: string, reading: Reading): Span[] {
  const links = reading === 'links';
  const spans: Span[] = [];
  const state: CodeState = { fence: undefined, segment: 0, stopped: false, tainted: false };
  const flush = (to: number): void => {
    if (!links) inlineSpans(text, state.segment, to).forEach((span) => spans.push(span));
  };
  const endParagraph = (line: Line): void => {
    flush(line.start);
    state.segment = line.end;
    state.tainted = false;
  };
  const inFence = (line: Line, fence: Fence): void => {
    if (fence.margin !== undefined && line.text.trim() !== '' && !line.text.startsWith(fence.margin)) {
      state.stopped = true;
      return;
    }
    if (!closesFence(line, fence)) return;
    spans.push([fence.start, line.end]);
    state.fence = undefined;
    state.segment = line.end;
    state.tainted = false;
  };
  const inText = (line: Line): void => {
    if (line.text.trim() === '') {
      endParagraph(line);
      return;
    }
    if (!links) return;
    if (opensFenceInBlock(line)) {
      state.stopped = true;
      return;
    }
    if (state.tainted) return;
    const code = lineCode(line);
    if (!line.text.includes('|')) code.spans.forEach((span) => spans.push(span));
    state.tainted = code.open;
  };
  linesOf(text).forEach((line) => {
    if (state.stopped) return;
    if (state.fence !== undefined) {
      inFence(line, state.fence);
      return;
    }
    const opening = openingOf(line);
    if (opening === undefined) {
      inText(line);
      return;
    }
    const onlySpaces = opening.margin.replaceAll(' ', '') === '';
    if (links && (line.text.includes('|') || !onlySpaces)) {
      state.stopped = true;
      return;
    }
    flush(line.start);
    state.fence = {
      char: opening.char,
      length: opening.length,
      start: line.start,
      ...(links && opening.margin !== '' ? { margin: opening.margin } : {}),
    };
  });
  if (state.fence !== undefined && state.fence.margin === undefined) spans.push([state.fence.start, text.length]);
  else if (state.fence === undefined) flush(text.length);
  return spans;
}

/** The place in `spans` (sorted, apart) of the first that starts at or after `from`: a binary search. */
function firstFrom(spans: readonly Span[], from: number, low = 0, high = spans.length): number {
  if (low >= high) return low;
  const middle = (low + high) >> 1;
  const starts = spans[middle]?.[0] ?? Number.POSITIVE_INFINITY;
  return starts < from ? firstFrom(spans, from, middle + 1, high) : firstFrom(spans, from, low, middle);
}

/** Whether `index` is inside one of `spans` (sorted, apart): a binary search, so a long text of many spans stays linear. */
function insideSpan(spans: readonly Span[], index: number, low = 0, high = spans.length): boolean {
  if (low >= high) return false;
  const middle = (low + high) >> 1;
  const span = spans[middle];
  if (span === undefined) return false;
  if (index < span[0]) return insideSpan(spans, index, low, middle);
  return index >= span[1] ? insideSpan(spans, index, middle + 1, high) : true;
}

// A run of backslashes: "\\\[" holds three, and an odd run before a bracket escapes it.
// https://regex101.com/?flavor=javascript&regex=%5C%5C%2B&flags=g&testString=%5C%5C%5C%5B
const BACKSLASHES = /\\+/g;

const PAIR = 2;

/** The places in `text` that a backslash escapes: the character after an odd run of backslashes. */
function escapedAt(text: string): Set<number> {
  return new Set(
    [...text.matchAll(BACKSLASHES)].filter((run) => run[0].length % PAIR === 1).map((run) => run.index + run[0].length),
  );
}

// ---- citations ------------------------------------------------------------------------------------------------------

// The marks that reorder text on a line, which the page takes out of a text before it reads it, and so is it done here.
// Accepts (finds) "a\u202eb" and "\u2066"; rejects "ab" and "\u200f".
// https://regex101.com/?flavor=javascript&regex=%5B%5Cu202A-%5Cu202E%5Cu2066-%5Cu2069%5D&flags=gu&testString=a%E2%80%AEb
const REORDERING = /[\u202A-\u202E\u2066-\u2069]/gu;

/** `text` as the page reads it: without the marks that reorder text, which would otherwise stand between a bracket and a number. */
const readAsPage = (text: string): string => text.replaceAll(REORDERING, '');

/** How many times the citations of a text are looked at: a mark that taking another out makes is looked at in its turn, up to this often. */
const MAX_PASSES = 3;

// A citation mark as the page draws it (R188): "[1]", "[2, 14]" and "[1,2]" are marks, of numbers of one to three digits, the first not 0;
// "[01]", "[0]", "[1000]", "[1e3]", "[ 1]", "[1,]" and "[^1]" are none; a "(" straight after the "]" makes it the start of a link, not a mark.
// https://regex101.com/?flavor=javascript&regex=%5C%5B%28%5B1-9%5D%5Cd%7B0%2C2%7D%28%3F%3A%5Cs%2A%2C%5Cs%2A%5B1-9%5D%5Cd%7B0%2C2%7D%29%2A%29%5C%5D%28%3F%21%5C%28%29&flags=g&testString=%5B1%5D%20%5B2%2C%2014%5D%20%5B3%2C%0A4%5D%20%5B01%5D%20%5B1000%5D%20%5B1%5D%28x%29
const MARK = /\[([1-9]\d{0,2}(?:\s*,\s*[1-9]\d{0,2})*)\](?!\()/g;

// A blank line, which ends a paragraph: a list of numbers that holds one is no mark, "[1,<blank line>2]" is two lines of text.
// Accepts (finds) "a\n\nb" and "a\r\n \r\nb"; rejects "a\nb", "a\r\nb" and "a b".
// https://regex101.com/?flavor=javascript&regex=%28%3F%3A%5Cr%5Cn%7C%5Cr%28%3F%21%5Cn%29%7C%5Cn%29%5B%5E%5CS%5Cr%5Cn%5D%2A%28%3F%3A%5Cr%5Cn%7C%5Cr%7C%5Cn%29&flags=&testString=a%0A%0Ab%20a%0D%0A%20%0D%0Ab%20a%0Ab%20a%0D%0Ab
const BLANK_LINE = /(?:\r\n|\r(?!\n)|\n)[^\S\r\n]*(?:\r\n|\r|\n)/;

/** The citation marks of `text` outside code and not escaped by a backslash, in order, with no blank line in one. */
function citationMarks(text: string): Mark[] {
  const spans = codeSpans(text, 'citations');
  const escaped = escapedAt(text);
  return [...text.matchAll(MARK)]
    .filter((found) => !insideSpan(spans, found.index) && !escaped.has(found.index) && !BLANK_LINE.test(found[0]))
    .map((found) => ({
      start: found.index,
      end: found.index + found[0].length,
      digits: (found[1] ?? '').split(',').map((digits) => digits.trim()),
    }));
}

// What follows a mark that must keep the space before it: a letter or a digit, which a joined word would swallow, or the start of
// another mark or a parenthesis: "a [9][1]" becomes "a [1]", "a [9]b" becomes "a b".
// https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BL%7D%5Cp%7BN%7D%5B(%5D&testString=a%20%5B9%5D%5B1%5D
const KEEPS_SPACE = /[\p{L}\p{N}[(]/u;

// Spaces and tabs, no line end: "  \tx" holds two spaces and a tab before the x. Read from a set position (sticky).
// https://regex101.com/?flavor=javascript&regex=%5B%5E%5CS%5Cn%5D*&flags=y&testString=%20%20%09x
const HORIZONTAL = /[^\S\n]*/y;

interface Removal {
  readonly edit: Edit;
  /** Whether what stands after the edit starts its line, as far as any text goes. */
  readonly startsLine: boolean;
}

/**
 * The edit that takes `mark` out. With `tidy`, the white space that set it apart goes too: the spaces before it when something stands
 * before it on its line and what follows it does not need them, else the spaces after it when it starts its line (`lineAtFloor`: the
 * text from `floor` on does, the edit before having ended there); without, the mark alone.
 */
function removal(text: string, mark: Mark, floor: number, lineAtFloor: boolean, tidy: boolean): Removal {
  const alone = { start: mark.start, end: mark.end, text: '' };
  if (!tidy) return { edit: alone, startsLine: false };
  const before = text.slice(floor, mark.start);
  const gap = before.slice(before.trimEnd().length);
  const lead = mark.start - gap.slice(gap.lastIndexOf('\n') + 1).length;
  const startsLine = lead === 0 || text[lead - 1] === '\n' || (lineAtFloor && lead === floor);
  if (!startsLine)
    return { edit: KEEPS_SPACE.test(text.charAt(mark.end)) ? alone : { ...alone, start: lead }, startsLine: false };
  HORIZONTAL.lastIndex = mark.end;
  return { edit: { ...alone, end: mark.end + (HORIZONTAL.exec(text)?.[0].length ?? 0) }, startsLine: true };
}

/**
 * `text` with each of `marks` made of the numbers `keep` says yes to, in order of the text: a mark none is left of is removed, and a
 * list of numbers that is left is written as one mark for each (`[1, 2]` as `[1][2]`, as the page draws it). A mark of one number
 * that is kept stays as it was written.
 */
function rewriteMarks(text: string, marks: readonly Mark[], keep: (digits: string) => boolean, tidy: boolean): string {
  const edits: Edit[] = [];
  marks.reduce(
    (at, mark) => {
      const kept = mark.digits.filter((digits) => keep(digits));
      if (kept.length === 1 && mark.digits.length === 1) return at;
      const made =
        kept.length > 0
          ? {
              edit: { start: mark.start, end: mark.end, text: kept.map((digits) => `[${digits}]`).join('') },
              startsLine: false,
            }
          : removal(text, mark, at.floor, at.lineStart, tidy);
      edits.push(made.edit);
      return { floor: made.edit.end, lineStart: made.startsLine };
    },
    { floor: 0, lineStart: false },
  );
  return applyEdits(text, edits);
}

/**
 * `text` with every citation mark of one number outside code taken out, and nothing else changed but the marks that reorder text (the
 * page takes them out before it reads): what the model is sent of an old reply. A list of numbers in a saved reply is text (R224), since
 * `checkCitations` has written each citation of it as marks of one number.
 */
export function withoutMarks(text: string): string {
  const read = readAsPage(text);
  return rewriteMarks(
    read,
    citationMarks(read).filter((mark) => mark.digits.length === 1),
    () => false,
    false,
  );
}

/**
 * The numbers `text` cites, as the page reads it: its citation marks of one number outside code (R224), each once. A saved
 * reply lists a source only while its number is among them (P2): a cut can take a mark out of the text.
 */
export function citedNumbers(text: string): ReadonlySet<number> {
  const read = readAsPage(text);
  return new Set(
    citationMarks(read)
      .filter((mark) => mark.digits.length === 1)
      .map((mark) => Number(mark.digits[0])),
  );
}

/**
 * Checks the citations of one text part of a reply against `numberer` (R119, R126 O5, R188, R224): a mark outside code of a number no
 * page was given is taken out, and so is the mark of a ninth distinct source of the message, with the white space that set it apart; a
 * number cited stays cited in `numberer` for the next part. A list of numbers (`[1, 2]`) is a citation only when every number of it
 * names a source of the reply, and is then written as one mark for each (`[1][2]`); a list with another number in it is text as it was
 * written (`for x in [1, 10]`), and a list never spans the end of a paragraph. Returns the text, the sources the message has cited so
 * far sorted by `n` (the list a saved message keeps), and the numbers removed, each once, in the order they were first removed. Only
 * what the page draws as a citation is a mark: one to three digits, the first not 0 (`[01]` and `[1000]` are text). The marks that
 * reorder text are taken out of the text first, as the page does, so that none stands between a bracket and a number.
 *
 * A mark that taking another out makes (`[[9]99]` becomes `[99]`) is looked at in its turn, up to three times in all: the text returned
 * is one that a further look would not change unless marks lie inside marks more than three deep, where what is left is a mark of a
 * number no source has, which the page draws as text.
 */
export function checkCitations(text: string, numberer: Numberer): { text: string; cited: Source[]; removed: number[] } {
  const removed = new Set<number>();
  const keep = (digits: string): boolean => {
    const n = Number(digits);
    if (numberer.cite(n) === 'ok') return true;
    removed.add(n);
    return false;
  };
  const namesSources = (mark: Mark): boolean =>
    mark.digits.length === 1 || mark.digits.every((digits) => numberer.source(Number(digits)) !== undefined);
  const settled = Array.from({ length: MAX_PASSES }).reduce<{ text: string; done: boolean }>(
    (state) => {
      if (state.done) return state;
      const next = rewriteMarks(state.text, citationMarks(state.text).filter(namesSources), keep, true);
      return { text: next, done: next === state.text };
    },
    { text: readAsPage(text), done: false },
  );
  return { text: settled.text, cited: numberer.cited(), removed: [...removed] };
}

// ---- links ----------------------------------------------------------------------------------------------------------

/** What may be linked: an address is `ok` when it is offered (offered.ts). */
export interface Allowing {
  ok(address: string): boolean;
}

const BRACKET_PAREN = 2;
const ANGLE_PAIR = 2;
/** What the finder of the next ")" holds before it has found one, and when it found none. */
const UNSET = -2;
const NONE = -1;
/** How much longer than its address a label may be and still be compared with it: a label of a megabyte is never copied to be compared. */
const LABEL_ROOM = 64;
/**
 * How many times the links of a text are looked at: a pass that changes nothing ends it. An edit can make what a later look must judge
 * (the address written in place of a link may start a line, and so a fenced block; two angle brackets taken out may join a bracket to
 * a parenthesis), so a chain of them needs a look each; the longest the random walks of the tests made is four.
 */
const MAX_LINK_PASSES = 6;

// The characters that open or close a link or a name in angle brackets: "[a](b) <c>" holds "[", "]" and "<".
// https://regex101.com/?flavor=javascript&regex=%5B%5C%5B%5C%5D%3C%5D&flags=g&testString=%5Ba%5D(b)%20%3Cc%3E
const BRACKETS = /[[\]<]/g;

// The characters that count in the parentheses of a link: "(" and ")" and a backslash, which keeps the character after it.
// https://regex101.com/?flavor=javascript&regex=%5B()%5C%5C%5D&flags=g&testString=a_(b)%5C)
const PARENTHESES = /[()\\]/g;

// A "[" that starts its line, after any spaces: "  [1]: x" has one, "a [1]" has none.
// https://regex101.com/?flavor=javascript&regex=%5E%5B%20%5Ct%5D*%5C%5B&flags=gm&testString=%20%20%5B1%5D%3A%20x%0Aa%20%5B1%5D
const LINE_OPENS = /^[ \t]*\[/gm;

// What follows "]:" of a definition, read from a set position (sticky): spaces, then an address in angle brackets or up to a space:
// " <https://a.example> t" gives "<https://a.example>", " https://a.example t" gives "https://a.example".
// https://regex101.com/?flavor=javascript&regex=%5B%20%5Ct%5D*(%3C%5B%5E%3C%3E%5Cn%5D*%3E%7C%5CS%2B)&flags=y&testString=%20%3Chttps%3A%2F%2Fa.example%3E%20t
const DEFINITION_ADDRESS = /[ \t]*(<[^<>\n]*>|\S+)/y;

// An address in angle brackets with no space, read from a set position (sticky): "<https://a.example>" is one, "<not a link>" is not.
// https://regex101.com/?flavor=javascript&regex=%3C(%5B%5E%5Cs%3C%3E%5D%2B)%3E&flags=y&testString=%3Chttps%3A%2F%2Fa.example%3E
const AUTOLINK = /<([^\s<>]+)>/y;

// A run of opening angle brackets: "<<a<" holds one of two and one of one.
// https://regex101.com/?flavor=javascript&regex=%3C%2B&flags=g&testString=%3C%3Ca%3C
const OPENING_ANGLES = /<+/g;

// A run of closing angle brackets, possibly none, read from a set position (sticky): ">>a" holds two.
// https://regex101.com/?flavor=javascript&regex=%3E%2A&flags=y&testString=%3E%3Ea
const CLOSING_ANGLES = />*/y;

// A character no address that is linked may hold: white space, a control character, a bracket of a link or of a name, a quote, a
// backtick or a backslash.
// Accepts (finds) "a b", "a\u0000", "a]", "a\"" and "a\\"; rejects "https://a.example/x".
// https://regex101.com/?flavor=javascript&regex=%5B%5Cs%5Cp%7BCc%7D%5B%5C%5D%3C%3E%22%60%5C%5C%5D&flags=u&testString=a%20b
const UNSAFE_ADDRESS = /[\s\p{Cc}[\]<>"`\\]/u;

// How an address that is linked starts as it is written: "https://" or "HTTP://", never "https:" and a name.
// Accepts "https://a.example" and "HTTP://a.example"; rejects "https:a.example" and "/a".
// https://regex101.com/?flavor=javascript&regex=%5Ehttps%3F%3A%5C%2F%5C%2F&flags=i&testString=HTTPS%3A%2F%2Fa.example
const WRITTEN_START = /^https?:\/\//i;

// What a page takes for the edge of an address: spaces, tabs and line ends, and no other white space.
// Accepts "" and " \t\n"; rejects "\u00a0" and " a".
// https://regex101.com/?flavor=javascript&regex=%5E%5B%20%5Ct%5Cr%5Cn%5D*%24&testString=%20%09%0A
const EDGE_SPACE = /^[ \t\r\n]*$/;

/** `address` as plain text that no reader takes for the start of a link or of a name in angle brackets: those four characters percent-encoded. */
const inert = (address: string): string =>
  address.replaceAll('[', '%5B').replaceAll(']', '%5D').replaceAll('<', '%3C').replaceAll('>', '%3E');

/** What stands between the parentheses of a link, as an address: without the white space round it or the angle brackets round that. */
function addressText(inner: string): string {
  const trimmed = inner.trim();
  return trimmed.length >= ANGLE_PAIR && trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed.slice(1, -1)
    : trimmed;
}

/** Whether what `trim` takes off the ends of `inner` is spaces, tabs and line ends only: no other white space is the edge of an address on the page. */
function edgesPlain(inner: string): boolean {
  const head = inner.length - inner.trimStart().length;
  const tail = inner.length - inner.trimEnd().length;
  return EDGE_SPACE.test(inner.slice(0, head)) && EDGE_SPACE.test(inner.slice(inner.length - tail));
}

/**
 * Whether the link whose parentheses hold `inner` may stay a link: an address that was offered, written whole as one (`http://` or
 * `https://`, no white space, bracket, quote, backtick or backslash in it, only spaces, tabs and line ends round it), so that it is the
 * address every reader makes of it. Anything else is not: where there is doubt whether something is a link, it is not one.
 */
function linkable(inner: string, offered: Allowing): boolean {
  const address = addressText(inner);
  return edgesPlain(inner) && WRITTEN_START.test(address) && !UNSAFE_ADDRESS.test(address) && offered.ok(address);
}

/** A function that finds the first ")" at or after a position, remembering the last answer: asked from left to right it reads the text once. */
function closerFinder(text: string): (from: number) => number {
  const cache = { from: 0, at: UNSET };
  return (from) => {
    const reusable = cache.at !== UNSET && cache.from <= from && (cache.at === NONE || from <= cache.at);
    if (!reusable) {
      cache.from = from;
      cache.at = text.indexOf(')', from);
    }
    return cache.at;
  };
}

/** For each "(" of `text` that a ")" closes, the place of that ")": parentheses balanced as in a link, a backslash keeping the character after it. */
function parenMatches(text: string): Map<number, number> {
  const matches = new Map<number, number>();
  const state = { opens: [] as number[], kept: UNSET };
  text.matchAll(PARENTHESES).forEach((token) => {
    if (token.index === state.kept) return;
    if (token[0] === '\\') state.kept = token.index + 1;
    else if (token[0] === '(') state.opens.push(token.index);
    else {
      const open = state.opens.pop();
      if (open !== undefined) matches.set(open, token.index);
    }
  });
  return matches;
}

/**
 * What stands between the parentheses of a link whose "(" is at `open`, and where the link ends: up to the ")" that closes that
 * parenthesis; else up to the first ")" after it. Undefined when no ")" follows at all.
 */
function destination(
  text: string,
  open: number,
  matches: ReadonlyMap<number, number>,
  closer: (from: number) => number,
): { inner: string; end: number } | undefined {
  const close = matches.get(open) ?? closer(open + 1);
  return close === NONE ? undefined : { inner: text.slice(open + 1, close), end: close + 1 };
}

/**
 * The edits that make the link `[label](inner)` plain text: its label stays, and the address follows it (once, when they are the same).
 * With no opening bracket (`open` undefined) the address alone follows what stands before the closing bracket.
 */
function unlinkEdits(text: string, open: number | undefined, close: number, end: number, address: string): Edit[] {
  const after = ` (${inert(address)})`;
  if (open === undefined) return [{ start: close, end, text: after }];
  const label = close - open - 1 > address.length + LABEL_ROOM ? undefined : text.slice(open + 1, close).trim();
  const bang = text[open - 1] === '!' ? 1 : 0;
  const tails: [boolean, string][] = [
    [label === '', inert(address)],
    [label === address, ''],
  ];
  const tail = tails.find(([applies]) => applies)?.[1] ?? after;
  return [
    { start: open - bang, end: open + 1, text: '' },
    { start: close, end, text: tail },
  ];
}

/**
 * `text` with every markdown link, image, definition and autolink outside code whose address is not `offered` made plain text, in one
 * look at it: the label of a link and the address after it (`[here](https://x.example/)` becomes `here (https://x.example/)`), the
 * address alone of the rest. Every closing bracket with a parenthesis straight after it is judged as the end of a link, whether an
 * opening bracket matches it or not, and whatever stands round it: a table cell, a heading, a quote, a list item. A link stays only if
 * `linkable` says so (see there). A bracket that a backslash escapes closes no link unless a parenthesis follows it. An address in angle
 * brackets that nobody offered is written without them, and without the angle brackets next to them, so that nothing that is left is
 * an autolink; an angle bracket round something that is no address hides nothing. The address written in place of a link is made
 * inert so that it opens no link of its own, and an edit never leaves a closing bracket next to an opening parenthesis (a space is put
 * between them). The marks that reorder text are taken out first, as the page takes them out. Only a fenced block begun with no white space
 * before its marks is code here (see the head of this file). A fence ends a paragraph on the page, and so a link, and an edit made
 * across one would take away what makes the rest of the text code: where the parenthesis of a link runs into a fence, nothing is
 * cut, and a space is put between the bracket and the parenthesis instead, so that no reader takes them for a link.
 */
function linkPass(text: string, offered: Allowing): string {
  const spans = codeSpans(text, 'links');
  const escaped = escapedAt(text);
  const definitionOpens = new Set([...text.matchAll(LINE_OPENS)].map((found) => found.index + found[0].length - 1));
  const angleRuns = new Map([...text.matchAll(OPENING_ANGLES)].map((run) => [run.index + run[0].length, run.index]));
  const closer = closerFinder(text);
  const matches = parenMatches(text);
  const edits: Edit[] = [];
  const opens: number[] = [];
  const state = { skipTo: 0 };

  const link = (open: number | undefined, close: number): void => {
    const found = destination(text, close + 1, matches, closer);
    if (found === undefined || linkable(found.inner, offered)) return;
    if ((spans[firstFrom(spans, close)]?.[0] ?? Number.POSITIVE_INFINITY) < found.end) {
      edits.push({ start: close + 1, end: close + 1, text: ' ' });
      return;
    }
    state.skipTo = found.end;
    unlinkEdits(text, open, close, found.end, addressText(found.inner)).forEach((edit) => edits.push(edit));
  };

  const definition = (open: number, close: number): void => {
    const from = close + BRACKET_PAREN;
    DEFINITION_ADDRESS.lastIndex = from;
    const found = DEFINITION_ADDRESS.exec(text);
    const token = found?.[1];
    if (found === null || token === undefined) return;
    const address = token.startsWith('<') ? token.slice(1, -1) : token;
    if (addressKey(address) === undefined || offered.ok(address)) return;
    const start = from + found[0].length - token.length;
    state.skipTo = start + token.length;
    edits.push(
      { start: open, end: open + 1, text: '' },
      { start: close, end: close + 1, text: '' },
      { start, end: state.skipTo, text: inert(address) },
    );
  };

  const autolink = (at: number): void => {
    AUTOLINK.lastIndex = at;
    const found = AUTOLINK.exec(text);
    const inner = found?.[1];
    if (found === null || inner === undefined || addressKey(inner) === undefined || offered.ok(inner)) return;
    const start = Math.max(state.skipTo, angleRuns.get(at + 1) ?? at);
    const after = at + found[0].length;
    CLOSING_ANGLES.lastIndex = after;
    state.skipTo = after + (CLOSING_ANGLES.exec(text)?.[0].length ?? 0);
    edits.push({ start, end: state.skipTo, text: inert(inner) });
  };

  const closeBracket = (at: number): void => {
    const next = text[at + 1];
    if (escaped.has(at)) {
      if (next === '(') link(undefined, at);
      return;
    }
    const open = opens.pop();
    if (next === '(') link(open, at);
    else if (next === ':' && open !== undefined && definitionOpens.has(open)) definition(open, at);
  };

  const handlers: Record<string, (at: number) => void> = {
    '[': (at) => {
      opens.push(at);
    },
    ']': closeBracket,
    '<': autolink,
  };
  text.matchAll(BRACKETS).forEach((token) => {
    if (token.index >= state.skipTo && !insideSpan(spans, token.index)) handlers[token[0]]?.(token.index);
  });
  return applyEdits(text, edits, true);
}

/**
 * `text` with every markdown link, image, definition and autolink outside code whose address is not `offered` made plain text (see
 * `linkPass`), looked at again until a look changes nothing, up to six looks: what is returned is a text that a further look would
 * not change, unless one made of edits that each make the next more than six deep, and none of them leaves a link behind that the page would draw.
 * Text with nothing to change is returned as it came, but for the marks that reorder text, which are taken out.
 */
export function checkLinks(text: string, offered: Allowing): string {
  return Array.from({ length: MAX_LINK_PASSES }).reduce<{ text: string; done: boolean }>(
    (state) => {
      if (state.done) return state;
      const next = linkPass(state.text, offered);
      return { text: next, done: next === state.text };
    },
    { text: readAsPage(text), done: false },
  ).text;
}

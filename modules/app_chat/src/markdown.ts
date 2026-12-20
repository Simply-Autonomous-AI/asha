// The Chat page's reading of a reply's markdown into elements (docs/plans/chat.md, Part 3). The text comes from a model
// and from the pages it read, so it is hostile: nothing here sets markup, an address or a style, every piece of text goes
// in as text, and every address goes through the kit's `link()` (src/app-kit/links.ts), which draws a link only for a
// plain http or https address, with the real host written after the words.
//
// The subset: paragraphs (a single line break is a break); headings (`#` to `######`, a space and a word), drawn as `h3`
// to `h6` so that they come under the page's own outline (its `h1`, and the `h2` of the chat's panel): one level is added
// to the two the page has, and the fourth to the sixth are all `h6`; quotes (`>` lines, the text after the sign, the line
// breaks kept); rules (three `-`, `*` or `_` alone on a line); tables (a header row, a delimiter row of the same number
// of cells, and the rows after, at most MAX_COLUMNS wide and MAX_ROWS long; a table over either, or whose delimiter does
// not read, is the text as it was written (a run past the caps is read once, to the line that ends it, and is one
// paragraph), and a row with more cells than the header ends the table and is text); unordered
// lists (`-`, `*`, `+`) and ordered lists (`1.`, `1)`), nested by indent, a few levels deep, an ordered one breaking into
// a paragraph only when it begins at 1; bold (`**x**`, `__x__`), italic (`*x*`, `_x_`, never inside a word for `_`);
// inline code and fenced code (three backticks or tildes, as long a one to close, an unclosed one running to the end of
// the text); links `[words](address "title")` and `[words](<address>)`, whose words are plain; citations `[n]`, a link to
// the saved source numbered n when there is one and the text `[n]` when there is not (a number the saved text lost was
// removed by the server, so a number with no source is no fault); and an image `![words](address)`, which is never
// requested and is drawn as its words, or "image" when it has none. Everything else is text, as written: html, entities
// (`&lt;` stays `&lt;`) and a bare address (`https://a.example` is plain text, never a link). What reorders text on the
// line (embeddings, overrides and isolates) is removed from the text before it is read, in code too; the marks that mixed
// text needs are kept, and each block sets its direction from its own words.
//
// A reply is read again, whole, at each piece the stream sends (readMarkdown), and a block is drawn as what it is the
// moment its line says so: a heading when its first word is in, a quote when its first word is in, a table when its
// delimiter row has as many cells as its header; the piece before it is a paragraph of the text so far. Nothing here
// flips back to text once it is a block as more of the same text arrives, except a table that grows past its caps.
//
// Links are drawn only for a reply that is saved (`LinkMode`): a reply still being written has not been checked, and a
// model can write a link to an address nobody offered, so it is read the same way and drawn with the words of a link as
// text and a citation as the look of one with no link (a `span` of the class `c-cite`, R230), and every look beside them
// (R223). The key of a block is what it was read from, so it is the same in both.
//
// A hostile text cannot make this slow or deep, which the tests hold: every pass over a line is bounded and moves
// forward (a backtick run looks up its closer by the length of the run, not by scanning; an address is read for at most
// MAX_ADDRESS characters), marks open at most MAX_OPEN_MARKS at a time and a run gives at most two elements, lists nest
// at most MAX_NESTED_LISTS deep, so the tree is a few dozen elements deep however the text is written and the time grows
// with its length: no construct that is given up after reading ahead is begun again at the next line (`looks` counts the
// lines the readers of blocks look at, and the tests hold them to a few for each line of every shape).
//
// The reading of marks follows CommonMark's rules for what may open and close a mark (left and right flanking, the
// intraword underscore, the multiple-of-three rule) so that `snake_case_name` and `2 * 3 * 4` stay as they are.

import { MAX_ADDRESS, link } from '../../../src/app-kit/links.js';

import { el } from './dom.js';
import type { Source } from './shapes.js';

/** What a citation needs of a saved source: its number and the address it was read from. */
type Cited = Pick<Source, 'n' | 'url'>;

/** The deepest a list nests inside a list: the lines below that are the text of the last item. */
const MAX_NESTED_LISTS = 4;
/** The most marks that may be open at once, which bounds both the time and how deep the elements nest. */
const MAX_OPEN_MARKS = 12;
/** The most elements one run of marks gives at either end: bold and italic. */
const MAX_ELEMENTS_PER_RUN = 2;
/** The deepest a bracket in an address may nest, as `https://a.example/Foo_(bar)`. */
const MAX_PAREN_DEPTH = 3;
/** The longest title read after an address, which is never shown. */
const MAX_TITLE = 200;
/** The width a list marker is read to take after it: more spaces than this are the text's own. */
const MAX_MARKER_GAP = 4;
/** The spaces a tab at the start of a line is read as. */
const TAB_WIDTH = 4;
/** What two spaces under a marker make: the least a nested line is indented to belong to the item. */
const NESTED_INDENT = 2;
/** The element sums of the multiple-of-three rule. */
const THREE = 3;
/** The most digits of an ordered list's number. */
const MAX_MARKER_DIGITS = 9;
/** The fewest marks of a fence. */
const MIN_FENCE = 3;
const DIGITS = '0123456789';
/** The most spaces a line that begins a heading, a quote or a rule may stand in: four are text. */
const MAX_INDENT = 3;
/** The most `#` of a heading. */
const MAX_HEADING_HASHES = 6;
/** The levels a heading is drawn below the one it is written at: the page has an h1, and the panel of the chat an h2. */
const HEADING_OFFSET = 2;
/** The deepest heading there is. */
const MAX_HEADING_LEVEL = 6;
/** The fewest marks of a rule. */
const MIN_RULE = 3;
/** The most cells in a row of a table drawn as one, and the most rows after its header. */
const MAX_COLUMNS = 12;
const MAX_ROWS = 200;
/** What a reader is told the wrapper of a table is. */
const TABLE_NAME = 'Table';

// What reorders text on a line: embeddings, overrides and isolates. The marks (left-to-right, right-to-left, Arabic
// letter) that one strong mark in a mixed text needs are not here.
// Accepts (finds) "a\u{202e}b" and "\u{2066}"; rejects "ab" and "\u{200f}".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Cu%7B202a%7D-%5Cu%7B202e%7D%5Cu%7B2066%7D-%5Cu%7B2069%7D%5D&flags=gu&testString=a%E2%80%AEb%0Aab%0A%E2%80%8F
const REORDERING = /[\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
// A line break of any kind.
// Accepts (splits) "a\r\nb", "a\rb" and "a\nb"; rejects "ab".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cr%5Cn%7C%5Cr%7C%5Cn&flags=u&testString=a%0D%0Ab%0Da%0Ab
const LINE_BREAK = /\r\n|\r|\n/u;
// A line with nothing on it but white space.
// Accepts "", "  " and "\t"; rejects "a" and " a ".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Cs%2A%24&flags=u&testString=%0A%20%20%0A%09%0Aa%0A%20a%20
const BLANK = /^\s*$/u;
// The white space that opens a line.
// Accepts (finds) "\t- a" and "  b"; rejects "a" and "".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5B%20%5Ct%5D%2B&flags=u&testString=%09-%20a%0A%20%20b%0Aa
const LEADING = /^[ \t]+/u;
// A citation: a number of one to three digits, the first not 0, in brackets and no opening parenthesis straight after,
// which would make it a link. Matches at the position it is given (sticky).
// Accepts "[4]" and "[123]"; rejects "[1234]", "[04]", "[0]", "[a]", "[ 4 ]" and "[4](x)".
// Tester: https://regex101.com/?flavor=javascript&regex=%5C%5B%28%5Cd%7B1%2C3%7D%29%5C%5D%28%3F%21%5C%28%29&flags=y&testString=%5B4%5D
const CITATION = /\[([1-9]\d{0,2})\](?!\()/uy;
// What a backslash may escape: the ASCII punctuation, and so what a mark may be made of.
const ESCAPABLE = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
// A backslash and the punctuation it escapes, in an address.
// Accepts (finds) "\\)" and "\\_"; rejects "\\a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5C%5C%28%5B%21-%2F%3A-%40%5B-%60%7B-%7E%5D%29&flags=gu&testString=a%5C%29b%5C_c%5Cd
const ESCAPED = /\\([!-/:-@[-`{-~])/gu;
// A white space character, and a punctuation or symbol character, as the rules of flanking use them.
const SPACE = /\s/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
// A character of a script written with no spaces between its words, which reads as a space where a mark meets punctuation:
// `**注意：**请` closes its bold at the bar after the colon though a letter follows it.
// Accepts "请", "あ", "カ" and "가"; rejects "a", "é" and "。".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BScript%3DHan%7D%5Cp%7BScript%3DHiragana%7D%5Cp%7BScript%3DKatakana%7D%5Cp%7BScript%3DHangul%7D%5D&flags=u&testString=%E8%AF%B7%0A%E3%81%82%0A%E3%82%AB%0A%EA%B0%80%0Aa%0A%C3%A9%0A%E3%80%82
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * One block of a reply: a paragraph of lines, a fenced block, a heading, a quote, a rule, a table, or a list of items, each
 * a list of blocks.
 */
type Block =
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'quote'; readonly text: string }
  | { readonly kind: 'rule' }
  | { readonly kind: 'table'; readonly head: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly (readonly Block[])[];
    };

interface Item {
  readonly indent: number;
  readonly ordered: boolean;
  readonly number: number;
  readonly content: string;
  readonly contentIndent: number;
}

interface Fence {
  readonly char: string;
  readonly length: number;
  readonly indent: number;
}

/**
 * The lines of a text, its reordering marks gone, a tab at the start of a line as spaces. A text that ends on a line
 * break has no line after it yet (the stream has not sent it), so a fence cut there does not end on an empty line.
 */
function readLines(text: string): string[] {
  const lines = text.replaceAll(REORDERING, '').split(LINE_BREAK);
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line) =>
    line.includes('\t') ? line.replace(LEADING, (white) => white.replaceAll('\t', ' '.repeat(TAB_WIDTH))) : line,
  );
}

/** How many spaces are in a row in `line` from `at`. */
function spacesFrom(line: string, at: number): number {
  let end = at;
  while (line.charAt(end) === ' ') end += 1;
  return end - at;
}

/**
 * How many lines the readers of blocks have looked at since the page began: each test of a line for a block (by its indent),
 * each cutting of a line into the cells of a row and each line of a fence tested for its end. A test takes the count before
 * and after a read and holds the difference to a few for each line of the text, since a clock on a machine that is shared
 * says nothing of the code, and a count says how much work a text asks of it.
 */
export const looks = { lines: 0 };

function indentOf(line: string): number {
  looks.lines += 1;
  return spacesFrom(line, 0);
}

/** A character that is one of `chars`: the empty string, which `includes` takes for one of any, is not. */
const isOneOf = (chars: string, char: string): boolean => char !== '' && chars.includes(char);

/** Where the marker of a list item that starts at `at` ends: a bullet, or one to nine digits and a full stop or bracket. */
function markerEnd(line: string, at: number): number | undefined {
  if (isOneOf('-*+', line.charAt(at))) return at + 1;
  let end = at;
  while (isOneOf(DIGITS, line.charAt(end)) && end - at <= MAX_MARKER_DIGITS) end += 1;
  const digits = end - at;
  return digits >= 1 && digits <= MAX_MARKER_DIGITS && isOneOf('.)', line.charAt(end)) ? end + 1 : undefined;
}

/**
 * The list item a line starts: its indent, a marker, at least one space after it, and the rest of the line. A marker with
 * no space after it is text, so that a mark still being written (`*`, `-`, `1.`) is not an empty item for an instant.
 * Done by hand and not by a pattern: a pattern over a line of any length, in which the spaces after the marker and the
 * text may both take a space, is not linear.
 */
function matchItem(line: string): Item | undefined {
  const indent = indentOf(line);
  const end = markerEnd(line, indent);
  if (end === undefined || line.charAt(end) !== ' ') return undefined;
  const gap = spacesFrom(line, end);
  const marker = line.slice(indent, end);
  const ordered = marker.length > 1;
  return {
    indent,
    ordered,
    number: ordered ? Number.parseInt(marker, 10) : 1,
    content: line.slice(end + gap),
    contentIndent: indent + marker.length + Math.min(gap, MAX_MARKER_GAP),
  };
}

/**
 * The fence a line opens: three or more backticks or tildes after the indent. An opening run of backticks may have no
 * backtick after it on the line, or it is a code span; the words after it (the language) are not kept.
 */
function openFence(line: string): Fence | undefined {
  const indent = indentOf(line);
  const char = line.charAt(indent);
  if (char !== '`' && char !== '~') return undefined;
  let end = indent;
  while (line.charAt(end) === char) end += 1;
  if (end - indent < MIN_FENCE || (char === '`' && line.includes('`', end))) return undefined;
  return { char, length: end - indent, indent };
}

/** A line of the fence's own mark alone, as long as the opening run or longer, closes it. */
function closesFence(line: string, fence: Fence): boolean {
  looks.lines += 1;
  const bare = line.trim();
  return bare.length >= fence.length && bare.replaceAll(fence.char, '') === '';
}

/** The block of a fence opened at `from`: its lines as written to the closing fence, or to the end of the lines. */
function readFence(lines: readonly string[], from: number, fence: Fence): { block: Block; next: number } {
  const code: string[] = [];
  let at = from + 1;
  while (at < lines.length) {
    const line = lines[at] ?? '';
    at += 1;
    if (closesFence(line, fence)) break;
    code.push(line.replace(LEADING, (white) => white.slice(Math.min(white.length, fence.indent))));
  }
  return { block: { kind: 'code', text: code.join('\n') }, next: at };
}

/** The heading a line is: its level (the number of `#`) and its words; a heading has a space and a word after its hashes. */
function matchHeading(line: string): { level: number; text: string } | undefined {
  const indent = indentOf(line);
  if (indent > MAX_INDENT) return undefined;
  let end = indent;
  while (line.charAt(end) === '#' && end - indent <= MAX_HEADING_HASHES) end += 1;
  const level = end - indent;
  if (level > MAX_HEADING_HASHES || line.charAt(end) !== ' ') return undefined;
  const text = line.slice(end).trim();
  return level >= 1 && text !== '' ? { level, text } : undefined;
}

/** What a line says after the `>` of a quote and the one space after it; nothing for a line that is no quote line. */
function quoteText(line: string): string | undefined {
  const indent = indentOf(line);
  if (indent > MAX_INDENT || line.charAt(indent) !== '>') return undefined;
  const rest = line.slice(indent + 1);
  return (rest.startsWith(' ') ? rest.slice(1) : rest).trim();
}

/** A quote begins at a `>` with a word after it, so that the sign alone, as the stream first sends it, is text. */
const startsQuote = (line: string): boolean => (quoteText(line) ?? '') !== '';

/** A line of three or more of one of `-`, `*` and `_`, spaces between them allowed, and nothing else, standing at most three in. */
function isRule(line: string): boolean {
  const indent = indentOf(line);
  const mark = line.charAt(indent);
  if (indent > MAX_INDENT || !isOneOf('-*_', mark)) return false;
  let marks = 0;
  for (const char of line.slice(indent)) {
    if (char === mark) marks += 1;
    else if (char !== ' ') return false;
  }
  return marks >= MIN_RULE;
}

/** The block of a quote begun at `from`: every line after it that begins with the sign, one line of text for each. */
function readQuote(lines: readonly string[], from: number): { block: Block; next: number } {
  const said: string[] = [];
  let at = from;
  while (at < lines.length) {
    const text = quoteText(lines[at] ?? '');
    if (text === undefined) break;
    said.push(text);
    at += 1;
  }
  while (said.at(-1) === '') said.pop();
  return { block: { kind: 'quote', text: said.join('\n') }, next: at };
}

/**
 * The cells of a table row: the text between the bars that are not escaped, trimmed, the bar at either end of the row not
 * a cell's. A line with no bar is no row.
 */
function splitRow(line: string): string[] | undefined {
  looks.lines += 1;
  const cells: string[] = [];
  let from = 0;
  let bar = line.indexOf('|');
  while (bar !== -1) {
    if (line.charAt(bar - 1) !== '\\') {
      cells.push(line.slice(from, bar).trim());
      from = bar + 1;
    }
    bar = line.indexOf('|', bar + 1);
  }
  if (cells.length === 0) return undefined;
  cells.push(line.slice(from).trim());
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells;
}

/** A cell of a delimiter row: dashes, with a colon at either end or both. */
function isDelimiterCell(cell: string): boolean {
  const start = cell.startsWith(':') ? 1 : 0;
  const end = cell.length > start && cell.endsWith(':') ? cell.length - 1 : cell.length;
  return end > start && cell.slice(start, end).replaceAll('-', '') === '';
}

/** The cells of the header row at line `at` when the line after it is a delimiter row of as many cells and there are few enough. */
function tableHead(lines: readonly string[], at: number): string[] | undefined {
  const head = splitRow(lines[at] ?? '');
  if (head === undefined || head.length === 0 || head.length > MAX_COLUMNS) return undefined;
  const rule = splitRow(lines[at + 1] ?? '');
  return rule?.length === head.length && rule.every(isDelimiterCell) ? head : undefined;
}

/**
 * What the reader of a block made of the lines at a place: the block and the line after it, or, for a run of lines that is
 * too long to be a table, only the line after the run, since its lines are then the text they are.
 */
type Read = { readonly block: Block; readonly next: number } | { readonly over: number };

/**
 * The block of a table whose header is at `from`: the rows after its delimiter row, each padded to the header's width. A
 * row with more cells than the header, and a line with no bar, ends it. A table of more than MAX_ROWS rows is no table: the
 * run, to the line that ends it, is given back as `over`, so that its lines are text, and not one of them is tried as the
 * header of a table again (each would be read to the end of the run, a line at a time).
 */
function readTable(lines: readonly string[], from: number): Read | undefined {
  const head = tableHead(lines, from);
  if (head === undefined) return undefined;
  const rows: string[][] = [];
  let at = from + NESTED_INDENT;
  let count = 0;
  while (at < lines.length) {
    const cells = splitRow(lines[at] ?? '');
    if (cells === undefined || cells.length > head.length) break;
    if (count < MAX_ROWS) rows.push([...cells, ...Array.from({ length: head.length - cells.length }, () => '')]);
    count += 1;
    at += 1;
  }
  return count > MAX_ROWS ? { over: at } : { block: { kind: 'table', head, rows }, next: at };
}

/** Whether the line at `at` begins a block that is neither a list item nor a paragraph: a fence, a rule, a heading, a quote, a table. */
function startsOtherBlock(lines: readonly string[], at: number): boolean {
  const line = lines[at] ?? '';
  return (
    openFence(line) !== undefined ||
    isRule(line) ||
    matchHeading(line) !== undefined ||
    startsQuote(line) ||
    tableHead(lines, at) !== undefined
  );
}

/**
 * Whether the line at `at` ends the paragraph above it: any other block does, and so does a list item that begins a list
 * (a bullet, or a number that is 1), but not one that is any other number, as `2023. Great year` after a line of text.
 */
function interrupts(lines: readonly string[], at: number, depth: number): boolean {
  if (startsOtherBlock(lines, at)) return true;
  const item = depth < MAX_NESTED_LISTS ? matchItem(lines[at] ?? '') : undefined;
  return item !== undefined && (!item.ordered || item.number === 1);
}

/**
 * How a line after the first of an item belongs to it: indented enough, a lazy line of the same paragraph (one that begins
 * no item and no other block), or not at all.
 */
function belongs(
  lines: readonly string[],
  at: number,
  item: Item,
  blanks: number,
  paragraph: boolean,
): 'inside' | 'lazy' | 'no' {
  const line = lines[at] ?? '';
  if (indentOf(line) >= Math.min(item.contentIndent, item.indent + NESTED_INDENT)) return 'inside';
  const lazy = blanks === 0 && paragraph && matchItem(line) === undefined && !startsOtherBlock(lines, at);
  return lazy ? 'lazy' : 'no';
}

/** Puts `count` blank lines on the end of `lines`, one at a time: a spread of that many would overrun the stack. */
function addBlanks(lines: string[], count: number): void {
  for (let i = 0; i < count; i += 1) lines.push('');
}

/**
 * The blocks of the item whose first line is `from`, and the line after the last that belongs to it. A line belongs to
 * the item above it when it is indented two spaces past the marker (or to the text after it, when the marker is
 * narrower), when it is a line of the same paragraph with nothing between, or when it is blank and a line that belongs
 * follows; the lines of an item are read as blocks again, a level deeper.
 */
function readItem(
  lines: readonly string[],
  from: number,
  item: Item,
  depth: number,
): { blocks: Block[]; next: number } {
  const body: string[] = [item.content];
  let blanks = 0;
  let at = from + 1;
  let paragraph = item.content.trim() !== '';
  while (at < lines.length) {
    const line = lines[at] ?? '';
    if (BLANK.test(line)) {
      blanks += 1;
    } else {
      const kind = belongs(lines, at, item, blanks, paragraph);
      if (kind === 'no') break;
      addBlanks(body, blanks);
      body.push(kind === 'inside' ? line.slice(Math.min(indentOf(line), item.contentIndent)) : line);
      blanks = 0;
      paragraph = true;
    }
    at += 1;
  }
  return { blocks: parseBlocks(body, depth + 1), next: at };
}

/**
 * The block of a list whose first item `first` is at `from`: the items that follow it of the same kind of marker. A line
 * that is a rule is none, whatever else it could be (`* * *` is no item holding an item).
 */
function readList(lines: readonly string[], from: number, first: Item, depth: number): { block: Block; next: number } {
  const items: Block[][] = [];
  let at = from;
  let item: Item | undefined = first;
  while (item !== undefined && item.ordered === first.ordered) {
    const read = readItem(lines, at, item, depth);
    items.push(read.blocks);
    at = read.next;
    item = at < lines.length && !isRule(lines[at] ?? '') ? matchItem(lines[at] ?? '') : undefined;
  }
  return { block: { kind: 'list', ordered: first.ordered, start: first.number, items }, next: at };
}

/** The block that begins at line `at` when it is not a paragraph, and the line after it; nothing when it is a paragraph. */
function readBlock(lines: readonly string[], at: number, depth: number): Read | undefined {
  const line = lines[at] ?? '';
  const fence = openFence(line);
  if (fence !== undefined) return readFence(lines, at, fence);
  if (isRule(line)) return { block: { kind: 'rule' }, next: at + 1 };
  const heading = matchHeading(line);
  if (heading !== undefined) return { block: { kind: 'heading', ...heading }, next: at + 1 };
  if (startsQuote(line)) return readQuote(lines, at);
  const table = readTable(lines, at);
  if (table !== undefined) return table;
  const item = depth < MAX_NESTED_LISTS ? matchItem(line) : undefined;
  return item === undefined ? undefined : readList(lines, at, item, depth);
}

/** The blocks of lines: each block that has a mark of its own, and otherwise a paragraph of the lines up to the next. */
function parseBlocks(lines: readonly string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let at = 0;
  while (at < lines.length) {
    if (BLANK.test(lines[at] ?? '')) {
      at += 1;
      continue;
    }
    const read = readBlock(lines, at, depth);
    if (read !== undefined && 'block' in read) {
      blocks.push(read.block);
      at = read.next;
      continue;
    }
    const start = at;
    at = read === undefined ? at + 1 : read.over;
    while (at < lines.length && !BLANK.test(lines[at] ?? '') && !interrupts(lines, at, depth)) at += 1;
    blocks.push({
      kind: 'paragraph',
      text: lines
        .slice(start, at)
        .map((one) => one.trim())
        .join('\n'),
    });
  }
  return blocks;
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline: what a paragraph's text holds.

/** A run of `*` or `_`, and what reading it settled: the elements it closes (in order), the ones it opens (inner first). */
interface Run {
  readonly kind: 'run';
  readonly char: '*' | '_';
  readonly length: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  readonly closes: number[];
  readonly opens: number[];
}

type Token =
  | { readonly kind: 'text'; text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'open'; readonly text: string }
  | Run
  | { readonly kind: 'link'; readonly words: string; readonly url: string }
  | { readonly kind: 'image'; readonly words: string }
  | { readonly kind: 'citation'; readonly n: number }
  | { readonly kind: 'break' };

/** The runs of backticks of a text, by length: where each starts, and how many of them a closer search has passed. */
interface TickRun {
  readonly starts: number[];
  passed: number;
}

function tickRuns(text: string): Map<number, TickRun> {
  const runs = new Map<number, TickRun>();
  let at = text.indexOf('`');
  while (at !== -1) {
    let end = at + 1;
    while (text.charAt(end) === '`') end += 1;
    const run = runs.get(end - at) ?? { starts: [], passed: 0 };
    run.starts.push(at);
    runs.set(end - at, run);
    at = text.indexOf('`', end);
  }
  return runs;
}

/** Where the next run of exactly `length` backticks starts at or after `from`; the search only ever moves forward. */
function closerOf(runs: ReadonlyMap<number, TickRun>, length: number, from: number): number | undefined {
  const run = runs.get(length);
  if (run === undefined) return undefined;
  while ((run.starts[run.passed] ?? from) < from) run.passed += 1;
  return run.starts[run.passed];
}

const isSpace = (char: string): boolean => char === '' || SPACE.test(char);
const isPunctuation = (char: string): boolean => PUNCTUATION.test(char);

/** The end of the white space that runs from `from`. */
function skipSpace(text: string, from: number): number {
  let end = from;
  while (end < text.length && ' \t\n'.includes(text.charAt(end))) end += 1;
  return end;
}

/** An address in angle brackets, `at` the `<`: the address, and where it ends past the `>`. */
function readAngled(text: string, at: number): { url: string; end: number } | undefined {
  let end = at + 1;
  while (end < text.length && end - at <= MAX_ADDRESS && !'<>\n'.includes(text.charAt(end))) end += 1;
  return text.charAt(end) === '>' ? { url: text.slice(at + 1, end), end: end + 1 } : undefined;
}

/** How much a character changes the depth of the brackets of a bare address. */
const BRACKET_DEPTH: Readonly<Record<string, number>> = { '(': 1, ')': -1 };

/** An address with no angle brackets, to the white space or the closing parenthesis that is not its own. */
function readBare(text: string, at: number): { url: string; end: number } | undefined {
  let end = at;
  let depth = 0;
  while (end < text.length && end - at <= MAX_ADDRESS && !' \t\n'.includes(text.charAt(end))) {
    const char = text.charAt(end);
    if (char === ')' && depth === 0) break;
    if (char === '\\' && isOneOf(ESCAPABLE, text.charAt(end + 1))) end += 1;
    depth += BRACKET_DEPTH[char] ?? 0;
    if (depth > MAX_PAREN_DEPTH) return undefined;
    end += 1;
  }
  return end - at > MAX_ADDRESS ? undefined : { url: text.slice(at, end).replaceAll(ESCAPED, '$1'), end };
}

/** Where an optional title at `at` ends and the white space after it: `at` when there is none, `undefined` if it never closes. */
function skipTitle(text: string, at: number): number | undefined {
  const quote = text.charAt(at);
  if (quote !== '"' && quote !== "'" && quote !== '(') return at;
  const closer = quote === '(' ? ')' : quote;
  let close = at + 1;
  while (close < text.length && close - at <= MAX_TITLE && text.charAt(close) !== closer) {
    close += text.charAt(close) === '\\' ? NESTED_INDENT : 1;
  }
  return text.charAt(close) === closer ? skipSpace(text, close + 1) : undefined;
}

/** An address and an optional title in parentheses, at `at`, which is the opening parenthesis; or nothing. */
function readDestination(text: string, at: number): { url: string; end: number } | undefined {
  if (text.charAt(at) !== '(') return undefined;
  const start = skipSpace(text, at + 1);
  const address = text.charAt(start) === '<' ? readAngled(text, start) : readBare(text, start);
  if (address === undefined) return undefined;
  const titled = skipTitle(text, skipSpace(text, address.end));
  return titled !== undefined && text.charAt(titled) === ')' ? { url: address.url, end: titled + 1 } : undefined;
}

/** A `[` that may yet open a link or an image: where its token is, and whether it is an image's. */
interface Bracket {
  readonly at: number;
  readonly image: boolean;
}

/**
 * Reads a paragraph's text into tokens in one pass from left to right. Each method takes the index of the character it
 * is at and gives the index to go on from; a character it does not make a token of stays in the text run.
 */
class Reader {
  private readonly tokens: Token[] = [];
  private readonly brackets: Bracket[] = [];
  private readonly ticks: Map<number, TickRun>;
  /** How many of the oldest brackets may no longer open a link, since a link was made after them. */
  private inactive = 0;
  /** Where the text that no token has taken yet begins. */
  private from = 0;

  constructor(private readonly text: string) {
    this.ticks = tickRuns(text);
  }

  read(): Token[] {
    let at = 0;
    while (at < this.text.length) at = this.step(at);
    this.flush(this.text.length);
    return this.tokens;
  }

  private step(at: number): number {
    const char = this.text.charAt(at);
    if (char === '\\') return this.escape(at);
    if (char === '`') return this.code(at);
    if (char === '*' || char === '_') return this.marks(at, char);
    if (char === '[') return this.open(at, false);
    if (char === '!' && this.text.charAt(at + 1) === '[') return this.open(at, true);
    if (char === ']') return this.close(at);
    if (char === '\n') return this.put(at, at + 1, { kind: 'break' });
    return at + 1;
  }

  private flush(to: number): void {
    if (to <= this.from) return;
    const text = this.text.slice(this.from, to);
    const last = this.tokens.at(-1);
    if (last?.kind === 'text') last.text += text;
    else this.tokens.push({ kind: 'text', text });
  }

  /** Puts a token in place of the characters from `at` to `end`, the text before it first; goes on from `end`. */
  private put(at: number, end: number, token: Token): number {
    this.flush(at);
    this.tokens.push(token);
    this.from = end;
    return end;
  }

  private escape(at: number): number {
    const next = this.text.charAt(at + 1);
    if (next !== '\n' && !(next !== '' && ESCAPABLE.includes(next))) return at + 1;
    // The backslash goes; what it escapes stays in the text, and a line break after it is a break.
    this.flush(at);
    this.from = at + 1;
    return next === '\n' ? at + 1 : at + NESTED_INDENT;
  }

  private code(at: number): number {
    let end = at;
    while (this.text.charAt(end) === '`') end += 1;
    const length = end - at;
    const close = closerOf(this.ticks, length, end);
    if (close === undefined) return end;
    const inner = this.text.slice(end, close).replaceAll('\n', ' ');
    const text = inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '' ? inner.slice(1, -1) : inner;
    return this.put(at, close + length, { kind: 'code', text });
  }

  private marks(at: number, char: '*' | '_'): number {
    let end = at;
    while (this.text.charAt(end) === char) end += 1;
    const before = this.text.charAt(at - 1);
    const after = this.text.charAt(end);
    // In the clause for punctuation a neighbour of a script with no spaces reads as a space (`**注意：**请`).
    const spaceBefore = isSpace(before) || UNSPACED_SCRIPT.test(before);
    const spaceAfter = isSpace(after) || UNSPACED_SCRIPT.test(after);
    const left = !isSpace(after) && (!isPunctuation(after) || spaceBefore || isPunctuation(before));
    const right = !isSpace(before) && (!isPunctuation(before) || spaceAfter || isPunctuation(after));
    const canOpen = char === '*' ? left : left && (!right || isPunctuation(before));
    const canClose = char === '*' ? right : right && (!left || isPunctuation(after));
    if (!canOpen && !canClose) return end;
    return this.put(at, end, { kind: 'run', char, length: end - at, canOpen, canClose, closes: [], opens: [] });
  }

  private open(at: number, image: boolean): number {
    if (!image) {
      CITATION.lastIndex = at;
      const cited = CITATION.exec(this.text);
      if (cited !== null) return this.put(at, at + cited[0].length, { kind: 'citation', n: Number(cited[1]) });
    }
    const width = image ? NESTED_INDENT : 1;
    this.put(at, at + width, { kind: 'open', text: image ? '![' : '[' });
    this.brackets.push({ at: this.tokens.length - 1, image });
    return at + width;
  }

  private close(at: number): number {
    const bracket = this.brackets.pop();
    if (bracket === undefined) return at + 1;
    const height = this.brackets.length;
    const active = bracket.image || height >= this.inactive;
    this.inactive = Math.min(this.inactive, height);
    const destination = active ? readDestination(this.text, at + 1) : undefined;
    if (destination === undefined) return at + 1;
    this.flush(at);
    const label = this.tokens.splice(bracket.at + 1);
    this.tokens.pop();
    resolveMarks(label);
    const words = plain(label);
    if (bracket.image) this.tokens.push({ kind: 'image', words });
    else {
      // A link in a link is no link: the ones before this are no longer open.
      this.inactive = height;
      this.tokens.push({ kind: 'link', words, url: destination.url });
    }
    this.from = destination.end;
    return destination.end;
  }
}

/** A run of marks that has opened and not yet closed: the characters it has left to give. */
interface Opener {
  readonly run: Run;
  left: number;
  readonly order: number;
}

/** CommonMark's multiple-of-three rule, which keeps `*foo**bar*` from reading `**` as closing the `*`. */
const blocked = (opener: Run, closer: Run): boolean =>
  (opener.canClose || closer.canOpen) &&
  (opener.length + closer.length) % THREE === 0 &&
  !(opener.length % THREE === 0 && closer.length % THREE === 0);

/**
 * Closes what `token` can with the openers of its own character: the nearest it may, taking one or two characters of each,
 * and dropping every opener of the other character that came after it so that the elements nest. At most
 * MAX_ELEMENTS_PER_RUN elements close at one run. It gives the characters of the run that were not used.
 */
function closeWith(token: Run, stack: Opener[], other: Opener[]): number {
  let left = token.length;
  while (token.canClose && left > 0 && token.closes.length < MAX_ELEMENTS_PER_RUN) {
    const at = stack.findLastIndex((opener) => !blocked(opener.run, token));
    const opener = stack[at];
    if (opener === undefined) break;
    const use = opener.left >= NESTED_INDENT && left >= NESTED_INDENT ? NESTED_INDENT : 1;
    opener.run.opens.push(use);
    token.closes.push(use);
    opener.left -= use;
    left -= use;
    stack.length = at + 1;
    while ((other.at(-1)?.order ?? -1) > opener.order) other.pop();
    if (opener.left === 0 || opener.run.opens.length >= MAX_ELEMENTS_PER_RUN) stack.pop();
  }
  return left;
}

/**
 * Settles which runs of marks pair, in one pass: a run that can close takes the nearest opener of its character it may.
 * At most MAX_OPEN_MARKS are open at once and a run gives at most MAX_ELEMENTS_PER_RUN elements at either end, which
 * bounds the depth of the elements and the work.
 */
function resolveMarks(tokens: readonly Token[]): void {
  const stacks: Record<'*' | '_', Opener[]> = { '*': [], _: [] };
  let order = 0;
  for (const token of tokens) {
    if (token.kind !== 'run') continue;
    const left = closeWith(token, stacks[token.char], stacks[token.char === '*' ? '_' : '*']);
    if (token.canOpen && left > 0 && stacks['*'].length + stacks._.length < MAX_OPEN_MARKS) {
      stacks[token.char].push({ run: token, left, order });
      order += 1;
    }
  }
}

/** The characters of a run that no element took: they are text. */
const spare = (run: Run): number =>
  run.length - run.closes.reduce((sum, one) => sum + one, 0) - run.opens.reduce((sum, one) => sum + one, 0);

/** The words of tokens as plain text, as an image's description and a link's words are: no mark, no element. */
function plain(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      switch (token.kind) {
        case 'text':
        case 'code':
        case 'open':
          return token.text;
        case 'run':
          return token.char.repeat(spare(token));
        case 'link':
        case 'image':
          return token.words;
        case 'citation':
          return `[${String(token.n)}]`;
        case 'break':
          return ' ';
      }
    })
    .join('');
}

// ---------------------------------------------------------------------------------------------------------------------
// Drawing

/**
 * Whether the links of a reply are drawn. A saved reply's are (`links`): the answering loop checked its addresses. A reply
 * that is still being written has not been checked, and a model can write a link to an address nobody offered, so it
 * draws the words of a link as text and a citation as the look of one with no link (`words`), and not one `a` (R223, R230).
 */
export type LinkMode = 'links' | 'words';

interface Drawing {
  readonly doc: Document;
  readonly cited: ReadonlyMap<number, Cited>;
  readonly links: LinkMode;
}

/**
 * The link of a reply's own markup. A text of digits alone is the citation's form, which shows the host in a tooltip only
 * (links.ts), so a model's link that says `4` would pass for a citation: its words are drawn in brackets, which show the
 * host beside them as for any other words.
 */
function markdownLink(doc: Document, url: string, words: string): HTMLElement {
  const made = link(doc, url, words);
  return made.hasAttribute('title') ? link(doc, url, `[${words}]`) : made;
}

/** A citation of a saved source as the mock draws it: a `c-cite` link whose words are the number in brackets. */
function citation(doc: Document, source: Cited): Node {
  const made = link(doc, source.url, String(source.n));
  if (made.tagName !== 'A') return doc.createTextNode(`[${String(source.n)}]`);
  made.classList.add('c-cite');
  made.prepend('[');
  made.append(']');
  return made;
}

/** A citation of a reply being written (R230): the look of a citation, in the colour of a link, and no link: no source is saved yet. */
function writingCitation(doc: Document, n: number): HTMLElement {
  return el(doc, 'span', 'c-cite', `[${String(n)}]`);
}

/** A link of a reply's markup: a link when the reply is saved, and only its words (as text) while it is being written. */
function linkOf(drawing: Drawing, url: string, words: string): Node | string {
  return drawing.links === 'links' ? markdownLink(drawing.doc, url, words) : words;
}

/**
 * A citation: a link to the saved source numbered `n` when the reply is saved and has one, and otherwise the text `[n]`; in a
 * reply being written (`words`) the look of a citation with no link, whatever sources the saved row may hold.
 */
function citationOf(drawing: Drawing, n: number): Node {
  const source = drawing.links === 'links' ? drawing.cited.get(n) : undefined;
  if (source !== undefined) return citation(drawing.doc, source);
  return drawing.links === 'words' ? writingCitation(drawing.doc, n) : drawing.doc.createTextNode(`[${String(n)}]`);
}

/** The tokens of a paragraph into `into`, the open elements of its marks a stack. */
function drawInline(drawing: Drawing, tokens: readonly Token[], into: HTMLElement): void {
  const { doc } = drawing;
  const open: HTMLElement[] = [into];
  const top = (): HTMLElement => open.at(-1) ?? into;
  for (const token of tokens) {
    switch (token.kind) {
      case 'text':
      case 'open':
        top().append(token.text);
        break;
      case 'code':
        top().append(el(doc, 'code', '', token.text));
        break;
      case 'break':
        top().append(doc.createElement('br'));
        break;
      case 'link':
        top().append(linkOf(drawing, token.url, token.words));
        break;
      case 'image':
        // An image is never requested: its description is all there is, and "image" when it has none.
        top().append(token.words === '' ? 'image' : token.words);
        break;
      case 'citation':
        top().append(citationOf(drawing, token.n));
        break;
      case 'run': {
        token.closes.forEach(() => {
          if (open.length > 1) open.pop();
        });
        if (spare(token) > 0) top().append(token.char.repeat(spare(token)));
        [...token.opens].reverse().forEach((used) => {
          const mark = doc.createElement(used === NESTED_INDENT ? 'strong' : 'em');
          top().append(mark);
          open.push(mark);
        });
        break;
      }
    }
  }
}

/** An empty list of the mock's class, an ordered one numbered from `start` unless that is 1. */
function drawList(doc: Document, ordered: boolean, start: number): HTMLElement {
  if (!ordered) {
    const bullets = el(doc, 'ul', 'c-md-ul');
    bullets.setAttribute('dir', 'auto');
    return bullets;
  }
  const numbered = el(doc, 'ol', 'c-md-ol');
  numbered.setAttribute('dir', 'auto');
  if (start !== 1) numbered.start = start;
  return numbered;
}

/** The text of a block as marks and words into `into`, which is a paragraph, a heading, a quote or a cell. */
function drawText(drawing: Drawing, text: string, into: HTMLElement): HTMLElement {
  const tokens = new Reader(text).read();
  resolveMarks(tokens);
  drawInline(drawing, tokens, into);
  return into;
}

/** An element that sets its direction from its own words, with the mock's class when it has one. */
function textElement<K extends 'p' | 'blockquote' | 'th' | 'td'>(
  doc: Document,
  tag: K,
  className = '',
): HTMLElementTagNameMap[K] {
  const node = el(doc, tag, className);
  node.setAttribute('dir', 'auto');
  return node;
}

/** A heading: the level the page's own outline leaves, at most the sixth. */
function drawHeading(drawing: Drawing, level: number, text: string): HTMLElement {
  const node = drawing.doc.createElement(`h${String(Math.min(level + HEADING_OFFSET, MAX_HEADING_LEVEL))}`);
  node.className = 'c-md-h';
  node.setAttribute('dir', 'auto');
  return drawText(drawing, text, node);
}

/** A row of a table: `cells` as th or td. */
function drawRow(drawing: Drawing, tag: 'th' | 'td', cells: readonly string[]): HTMLElement {
  const row = el(drawing.doc, 'tr');
  for (const cell of cells) row.append(drawText(drawing, cell, textElement(drawing.doc, tag)));
  return row;
}

/**
 * A table in a wrapper of its own that scrolls sideways when the table is wider than the bubble, which the keyboard can
 * reach (tabindex) and which a reader is told the name of; the page itself never scrolls sideways.
 */
function drawTable(drawing: Drawing, head: readonly string[], rows: readonly (readonly string[])[]): HTMLElement {
  const { doc } = drawing;
  const wrapper = el(doc, 'div', 'c-md-table-wrap');
  wrapper.setAttribute('role', 'group');
  wrapper.setAttribute('aria-label', TABLE_NAME);
  wrapper.setAttribute('tabindex', '0');
  const table = el(doc, 'table', 'c-md-table');
  table.append(el(doc, 'thead'));
  table.firstElementChild?.append(drawRow(drawing, 'th', head));
  if (rows.length > 0) {
    const body = el(doc, 'tbody');
    for (const row of rows) body.append(drawRow(drawing, 'td', row));
    table.append(body);
  }
  wrapper.append(table);
  return wrapper;
}

function drawBlock(drawing: Drawing, block: Block): HTMLElement {
  const { doc } = drawing;
  switch (block.kind) {
    case 'code': {
      const pre = el(doc, 'pre');
      pre.setAttribute('dir', 'ltr');
      pre.append(el(doc, 'code', '', block.text));
      return pre;
    }
    case 'paragraph':
      return drawText(drawing, block.text, textElement(doc, 'p'));
    case 'heading':
      return drawHeading(drawing, block.level, block.text);
    case 'quote':
      return drawText(drawing, block.text, textElement(doc, 'blockquote', 'c-md-quote'));
    case 'rule':
      return el(doc, 'hr', 'c-md-rule');
    case 'table':
      return drawTable(drawing, block.head, block.rows);
    case 'list': {
      const list = drawList(doc, block.ordered, block.start);
      for (const item of block.items) list.append(drawItem(drawing, item));
      return list;
    }
  }
}

/** An item: its first paragraph is the item's own text, as the mock draws one, and what follows is blocks. */
function drawItem(drawing: Drawing, blocks: readonly Block[]): HTMLElement {
  const item = el(drawing.doc, 'li');
  item.setAttribute('dir', 'auto');
  blocks.forEach((block, i) => {
    if (i === 0 && block.kind === 'paragraph') drawText(drawing, block.text, item);
    else item.append(drawBlock(drawing, block));
  });
  return item;
}

/** A block of a reply as it was read, not yet drawn: what it is made from (its key) and a way to draw it. */
export interface ReadBlock {
  /** The block as data, written out: two blocks with the same key draw the same element. */
  key(): string;
  draw(doc: Document): HTMLElement;
}

/**
 * The blocks of a text as they were read, in order. `sources` are the saved sources of the message: a citation `[n]` is a
 * link to the one numbered n, and the text `[n]` where none is, when `links` is `links`; with `words` no link is drawn at
 * all (see `LinkMode`) and a citation is a span of the citation's look (R230), and a block has the same key either way, since
 * the key is what the block was read from. The reply being written reads the whole text again at each piece and draws only the
 * blocks whose key is not the one it drew before.
 */
export function readMarkdown(text: string, sources: readonly Cited[], links: LinkMode): ReadBlock[] {
  const cited = new Map(sources.map((source) => [source.n, source]));
  return parseBlocks(readLines(text), 0).map((block) => ({
    key: () => JSON.stringify(block),
    draw: (doc) => drawBlock({ doc, cited, links }, block),
  }));
}

/** The blocks of a reply as elements, ready to go in the reply's `c-msg__md`. */
export function renderMarkdown(doc: Document, text: string, sources: readonly Cited[], links: LinkMode): HTMLElement[] {
  return readMarkdown(text, sources, links).map((block) => block.draw(doc));
}

/**
 * A text as written, as paragraphs with a break for each line break and nothing else read: the person's own words, and
 * any reply of a kind this page does not know.
 */
export function renderPlain(doc: Document, text: string): HTMLElement[] {
  const paragraphs: string[][] = [];
  let open = false;
  for (const line of readLines(text)) {
    if (BLANK.test(line)) open = false;
    else if (open) paragraphs.at(-1)?.push(line);
    else {
      paragraphs.push([line]);
      open = true;
    }
  }
  return paragraphs.map((lines) => {
    const paragraph = el(doc, 'p');
    paragraph.setAttribute('dir', 'auto');
    lines.forEach((line, i) => {
      if (i > 0) paragraph.append(doc.createElement('br'));
      paragraph.append(line);
    });
    return paragraph;
  });
}

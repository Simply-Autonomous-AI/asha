// A command argument's pattern (docs/plans/archive/extension-modules.md R31), held to what V8 matches in time linear in the
// value (the cleanup review's R2-SECURITY-006). The daemon runs a manifest's pattern on every string an agent gives the
// argument, synchronously, as `new RegExp(pattern, 'u')`. V8's engine, Irregexp, backtracks, and "for some patterns,
// however, Irregexp's runtime can blow up exponentially in the size of the input string"
// (https://v8.dev/blog/non-backtracking-regexp, published 2021-01-11, read 2026-10-23). With Node 22.13.1 (V8 12.4,
// measured 2026-10-23) ^([a-z0-9]+-?)+$ took 19 ms at 22 characters and then '!', four times more for each 2; and with
// no group at all ^\w*\w*\w*\w*\w*\w*\w*\w*\w*\w*!$ took 2 s at 30 characters, ^[a-z]*[a-z]*[a-z]*[a-z]*[a-z]*[a-z]*$
// 3.5 s at 100 — so refusing groups and nested quantifiers would not be enough. V8's linear engine is no way out: it is
// experimental, behind --enable-experimental-regexp-engine (Node 22.13.1 refuses its `l` flag without it), and its
// fallback skips every pattern with the u flag (the same post).
//
// So a pattern is `^`, a sequence of atoms — a character, an escape, `.` or a class, each with an optional greedy
// quantifier — and `$`; and an atom that repeats a varying number of times matches no character that an atom able to
// come right after it matches: the next atom, and each after it while every atom between may match nothing. When such
// an atom gives a character back, what follows it then fails on that very character, at once; so the rest of the
// pattern is never tried again from another split, and a match takes time linear in the value (times the pattern's
// length).

import { present } from './assert-present.js';

/** A set of code points: inclusive ranges, ascending, none overlapping or adjacent. */
type CodePointSet = readonly (readonly [number, number])[];

/** One atom of a pattern: its text (with its quantifier), the code points it matches, and how many times. */
export interface PatternAtom {
  readonly source: string;
  readonly set: CodePointSet;
  readonly min: number;
  readonly max: number;
}

/** A pattern is outside the subset; its message says why. */
class PatternRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatternRefused';
  }
}

const LAST_CODE_POINT = 0x10ffff;

function normalise(ranges: readonly (readonly [number, number])[]): CodePointSet {
  const out: [number, number][] = [];
  for (const [low, high] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last !== undefined && low <= last[1] + 1) last[1] = Math.max(last[1], high);
    else out.push([low, high]);
  }
  return out;
}

function complement(set: CodePointSet): CodePointSet {
  const out: [number, number][] = [];
  let next = 0;
  for (const [low, high] of set) {
    if (low > next) out.push([next, low - 1]);
    next = high + 1;
  }
  if (next <= LAST_CODE_POINT) out.push([next, LAST_CODE_POINT]);
  return out;
}

function intersects(a: CodePointSet, b: CodePointSet): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const [aLow, aHigh] = present(a[i], 'a range of the first set');
    const [bLow, bHigh] = present(b[j], 'a range of the second set');
    if (aLow <= bHigh && bLow <= aHigh) return true;
    if (aHigh < bHigh) i += 1;
    else j += 1;
  }
  return false;
}

/**
 * \d, \w and \s, and the line terminators `.` never matches, for a pattern with the u flag and no i flag (ECMA-262,
 * §22.2.2.9 CompileToCharSet's CharacterClassEscape and §22.2.2.9.3 WordCharacters, and Atom :: . —
 * https://tc39.es/ecma262/multipage/text-processing.html, read 2026-10-23): each compared with Node's own engine over
 * every code point by tests/unit/argument-pattern.test.ts.
 */
const DIGIT: CodePointSet = [[0x30, 0x39]];
const WORD: CodePointSet = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
];
const SPACE: CodePointSet = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
const LINE_TERMINATOR: CodePointSet = [
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029],
];
const CLASS_ESCAPES: ReadonlyMap<string, CodePointSet> = new Map([
  ['d', DIGIT],
  ['D', complement(DIGIT)],
  ['w', WORD],
  ['W', complement(WORD)],
  ['s', SPACE],
  ['S', complement(SPACE)],
]);
const CONTROL_ESCAPES: ReadonlyMap<string, number> = new Map([
  ['t', 0x09],
  ['n', 0x0a],
  ['v', 0x0b],
  ['f', 0x0c],
  ['r', 0x0d],
]);
/** What an escape may name as itself with the u flag: a syntax character, or "/". */
const SYNTAX_CHARACTERS = '^$\\.*+?()[]{}|/';
const HEX_DIGIT = /^[0-9A-Fa-f]$/;
const BRACES = /^\{(\d+)(?:,(\d*))?\}/;

const ANCHORED = 'must be anchored: begin with ^ and end with $';
const LINEAR = 'so that the daemon matches a value in time linear in its length (R31)';
const UNCLOSED_CLASS = 'a class "[" is not closed';
const ESCAPE_UNCLOSED = '"\\u{" must be followed by hex digits and "}"';
const ESCAPES =
  '\\d \\D \\w \\W \\s \\S, \\t \\n \\v \\f \\r \\0, \\xHH, \\uHHHH, \\u{H…}, a syntax character, and in a class \\b and \\-';

/** A pattern's characters, read one code point at a time. */
class Scanner {
  private at = 0;
  private readonly chars: readonly string[];

  constructor(text: string) {
    // Array.from reads by code point, so a character above U+FFFF is one, as the u flag reads it.
    this.chars = Array.from(text);
  }

  get position(): number {
    return this.at;
  }

  peek(ahead = 0): string | undefined {
    return this.chars[this.at + ahead];
  }

  /** The next character, read; refused with `missing` when there is none. */
  take(missing: string): string {
    const c = this.chars[this.at];
    if (c === undefined) throw new PatternRefused(missing);
    this.at += 1;
    return c;
  }

  /** Skips `count` characters the caller has peeked. */
  skip(count: number): void {
    this.at += count;
  }

  rest(): string {
    return this.chars.slice(this.at).join('');
  }

  since(start: number): string {
    return this.chars.slice(start, this.at).join('');
  }
}

/** An escape or a class's member as read: the code points it matches, and the one character it is when it is one. */
interface Member {
  readonly set: CodePointSet;
  readonly character: number | undefined;
}

function character(cp: number): Member {
  return { set: [[cp, cp]], character: cp };
}

function codePoint(c: string): number {
  return present(c.codePointAt(0), 'the code point of a character read');
}

function hexDigits(s: Scanner, count: number, escape: string): number {
  let text = '';
  for (let i = 0; i < count; i += 1) {
    const c = s.peek();
    if (c === undefined || !HEX_DIGIT.test(c))
      throw new PatternRefused(`"\\${escape}" must be followed by ${String(count)} hex digits`);
    s.skip(1);
    text += c;
  }
  return Number.parseInt(text, 16);
}

/** `\uHHHH` or `\u{H…}`, after its `u`: a whole code point, never half a surrogate pair. */
function unicodeEscape(s: Scanner): number {
  if (s.peek() !== '{') {
    const unit = hexDigits(s, 4, 'u');
    if (unit >= 0xd800 && unit <= 0xdfff)
      throw new PatternRefused(`"\\u${unit.toString(16)}" is half of a surrogate pair: write the code point as \\u{…}`);
    return unit;
  }
  s.skip(1);
  let text = '';
  for (let c = s.take(ESCAPE_UNCLOSED); c !== '}'; c = s.take(ESCAPE_UNCLOSED)) {
    if (!HEX_DIGIT.test(c)) throw new PatternRefused(ESCAPE_UNCLOSED);
    text += c;
  }
  const value = Number.parseInt(text, 16);
  if (Number.isNaN(value) || value > LAST_CODE_POINT) throw new PatternRefused(`"\\u{${text}}" is not a code point`);
  return value;
}

/** An escape, after its `\`: a character, or a class escape's set. */
function readEscape(s: Scanner, inClass: boolean): Member {
  const c = s.take('it ends in "\\"');
  const set = CLASS_ESCAPES.get(c);
  if (set !== undefined) return { set, character: undefined };
  const control = CONTROL_ESCAPES.get(c);
  if (control !== undefined) return character(control);
  if (SYNTAX_CHARACTERS.includes(c) || (inClass && c === '-')) return character(codePoint(c));
  if (inClass && c === 'b') return character(0x08);
  if (c === '0' && !/^\d$/.test(s.peek() ?? '')) return character(0);
  if (c === 'x') return character(hexDigits(s, 2, 'x'));
  if (c === 'u') return character(unicodeEscape(s));
  throw new PatternRefused(`"\\${c}" is not an escape it may use (${ESCAPES}), ${LINEAR}`);
}

/** One member of a class (helper of {@link readClassItem}). A literal "-" is read only first or last in the class. */
function readClassMember(s: Scanner, first: boolean): Member {
  const c = s.take(UNCLOSED_CLASS);
  if (c === '\\') return readEscape(s, true);
  if (c === '-' && !first && s.peek() !== ']')
    throw new PatternRefused('a "-" in a class stands for itself only first, last or escaped as \\-');
  return character(codePoint(c));
}

/** One item of a class: a member, or a range from one character to another (helper of {@link readClass}). */
function readClassItem(s: Scanner, first: boolean): CodePointSet {
  const start = s.position;
  const low = readClassMember(s, first);
  if (s.peek() !== '-' || s.peek(1) === ']') return low.set;
  s.skip(1);
  const high = readClassMember(s, false);
  if (low.character === undefined || high.character === undefined || low.character > high.character)
    throw new PatternRefused(`the range "${s.since(start)}" must run from one character to a later one`);
  return [[low.character, high.character]];
}

/** A class, after its `[`. */
function readClass(s: Scanner): CodePointSet {
  const negated = s.peek() === '^';
  if (negated) s.skip(1);
  const ranges: (readonly [number, number])[] = [];
  let first = true;
  while (s.peek() !== ']') {
    ranges.push(...readClassItem(s, first));
    first = false;
  }
  s.skip(1);
  const set = normalise(ranges);
  return negated ? complement(set) : set;
}

/** One atom, without its quantifier. */
function readAtom(s: Scanner): CodePointSet {
  const c = s.take(ANCHORED);
  switch (c) {
    case '[':
      return readClass(s);
    case '.':
      return complement(LINE_TERMINATOR);
    case '\\':
      return readEscape(s, false).set;
    case '(':
    case ')':
    case '|':
      throw new PatternRefused(`"${c}": a group or an alternation is refused, ${LINEAR}`);
    case '^':
    case '$':
      throw new PatternRefused(`"${c}" stands only at its start (^) and its end ($)`);
    case '*':
    case '+':
    case '?':
    case '{':
    case '}':
    case ']':
      throw new PatternRefused(`"${c}" stands alone, with nothing before it to repeat or open: write \\${c}`);
    default:
      return character(codePoint(c)).set;
  }
}

/** `{n}`, `{n,}` or `{n,m}`, at the `{`. */
function readBraces(s: Scanner): readonly [number, number] {
  const m = BRACES.exec(s.rest());
  if (m === null) throw new PatternRefused('"{" is not a quantifier {n}, {n,} or {n,m}');
  s.skip(m[0].length);
  const min = Number(m[1]);
  let max = min;
  if (m[2] !== undefined) max = m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
  if (min > max) throw new PatternRefused(`"${m[0]}" counts down`);
  return [min, max];
}

/** An atom's quantifier, if it has one: how many times it matches, [1, 1] for none. Only a greedy one is read. */
function readQuantifier(s: Scanner): readonly [number, number] {
  const start = s.position;
  let bounds: readonly [number, number];
  switch (s.peek()) {
    case '*':
      bounds = [0, Number.POSITIVE_INFINITY];
      s.skip(1);
      break;
    case '+':
      bounds = [1, Number.POSITIVE_INFINITY];
      s.skip(1);
      break;
    case '?':
      bounds = [0, 1];
      s.skip(1);
      break;
    case '{':
      bounds = readBraces(s);
      break;
    default:
      return [1, 1];
  }
  if (s.peek() === '?') throw new PatternRefused(`"${s.since(start)}?" is a lazy quantifier, refused ${LINEAR}`);
  return bounds;
}

/**
 * A pattern's atoms, between its `^` and its `$`; throws PatternRefused when it is outside the subset's syntax.
 * Exported for the tests, which compare each atom's set with what Node's engine matches.
 */
export function patternAtoms(pattern: string): readonly PatternAtom[] {
  const s = new Scanner(pattern);
  if (s.peek() !== '^') throw new PatternRefused(ANCHORED);
  s.skip(1);
  const atoms: PatternAtom[] = [];
  for (let c = s.peek(); c !== undefined; c = s.peek()) {
    if (c === '$' && s.peek(1) === undefined) return atoms;
    const start = s.position;
    const set = readAtom(s);
    const [min, max] = readQuantifier(s);
    atoms.push({ source: s.since(start), set, min, max });
  }
  throw new PatternRefused(ANCHORED);
}

/** The first atom that repeats a varying number of times and shares a character with one able to follow it. */
function backtrackProblem(atoms: readonly PatternAtom[]): string | undefined {
  for (const [i, atom] of atoms.entries()) {
    if (atom.min === atom.max) continue;
    for (const next of atoms.slice(i + 1)) {
      if (intersects(atom.set, next.set))
        return `"${atom.source}" repeats a varying number of times and "${next.source}", which can follow it, matches a character it matches: refused ${LINEAR}`;
      if (next.min > 0) break;
    }
  }
  return undefined;
}

/** Why `pattern` is outside the subset the daemon matches in linear time; undefined when it is inside it. */
export function argumentPatternProblem(pattern: string): string | undefined {
  try {
    return backtrackProblem(patternAtoms(pattern));
  } catch (error) {
    if (error instanceof PatternRefused) return error.message;
    throw error;
  }
}

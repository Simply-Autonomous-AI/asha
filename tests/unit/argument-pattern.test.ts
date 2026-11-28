// A command argument's pattern held to what V8 matches in linear time (src/shared/argument-pattern.ts; R31, the cleanup
// review's R2-SECURITY-006): the patterns the shipped modules and the fixtures use pass; the finding's nested pattern,
// and patterns with no group whose adjacent repeats overlap, are refused; every syntax outside the subset is refused
// with its reason; and the set each atom is read as is the one Node's own engine matches, over every code point.

import { describe, expect, it } from 'vitest';

import { argumentPatternProblem, patternAtoms } from '../../src/shared/argument-pattern.js';

const LINEAR = 'so that the daemon matches a value in time linear in its length (R31)';
const ESCAPES =
  '\\d \\D \\w \\W \\s \\S, \\t \\n \\v \\f \\r \\0, \\xHH, \\uHHHH, \\u{H…}, a syntax character, and in a class \\b and \\-';
const overlap = (atom: string, next: string): string =>
  `"${atom}" repeats a varying number of times and "${next}", which can follow it, matches a character it matches: refused ${LINEAR}`;
const notAnEscape = (escape: string): string => `"${escape}" is not an escape it may use (${ESCAPES}), ${LINEAR}`;

/** What Node's engine matches with `source` as one atom: every code point, as inclusive ranges. */
function engineSets(sources: readonly string[]): [number, number][][] {
  const patterns = sources.map((s) => new RegExp(`^${s}$`, 'u'));
  const sets: [number, number][][] = sources.map(() => []);
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const ch = String.fromCodePoint(cp);
    patterns.forEach((pattern, i) => {
      if (!pattern.test(ch)) return;
      const set = sets[i] as [number, number][];
      const last = set.at(-1);
      if (last?.[1] === cp - 1) last[1] = cp;
      else set.push([cp, cp]);
    });
  }
  return sets;
}

describe('argumentPatternProblem (R31, R2-SECURITY-006)', () => {
  it("accepts every pattern the shipped aws_cli module and the tests' fixtures use", () => {
    const patterns = [
      '^[A-Za-z0-9][A-Za-z0-9.@_-]{0,99}$',
      '^[0-9a-f-]{36}$',
      '^s3://asha-demo-[a-z0-9-]{1,40}/[A-Za-z0-9._/-]{1,200}$',
      '^[a-z][a-z0-9-]{0,63}$',
      '^[^-][^\\n]*$',
      '^s3://asha-demo-[a-z0-9-]+/.+$',
      '^[a-z]*$',
      '^a$',
    ];
    expect(patterns.map((p) => [p, argumentPatternProblem(p)])).toEqual(patterns.map((p) => [p, undefined]));
  });

  it('refuses the nested pattern of the finding, and adjacent repeats that overlap with no group at all', () => {
    expect({
      nested: argumentPatternProblem('^([a-z0-9]+-?)+$'),
      twoStars: argumentPatternProblem('^[a-z]*[a-z]*$'),
      tenWords: argumentPatternProblem('^\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*\\w*!$'),
      digitsInWords: argumentPatternProblem('^\\w+\\d$'),
      boundedOverlap: argumentPatternProblem('^[a-z]{2,3}[a-z]$'),
      throughAnOptional: argumentPatternProblem('^[a-z]*\\d?[a-z]$'),
      throughToTheEnd: argumentPatternProblem('^a+b?c*a?$'),
      dotThenAnything: argumentPatternProblem('^.*x$'),
    }).toEqual({
      nested: `"(": a group or an alternation is refused, ${LINEAR}`,
      twoStars: overlap('[a-z]*', '[a-z]*'),
      tenWords: overlap('\\w*', '\\w*'),
      digitsInWords: overlap('\\w+', '\\d'),
      boundedOverlap: overlap('[a-z]{2,3}', '[a-z]'),
      throughAnOptional: overlap('[a-z]*', '[a-z]'),
      throughToTheEnd: overlap('a+', 'a?'),
      dotThenAnything: overlap('.*', 'x'),
    });
  });

  it('looks past an optional atom only, and never past one that must match or an atom repeated a fixed number of times', () => {
    const patterns = [
      // \d must match once: what follows it cannot meet [a-z]* giving a letter back.
      '^[a-z]*\\d[a-z]$',
      // Fixed counts have no choice to undo.
      '^[a-z]{3}[a-z]$',
      '^[a-z][a-z]{2}[a-z]*$',
      // Optional atoms disjoint from the repeat, then the end.
      '^[a-z]*\\d?_?$',
      '^\\d+[a-f]?-[a-z]+$',
    ];
    expect(patterns.map((p) => [p, argumentPatternProblem(p)])).toEqual(patterns.map((p) => [p, undefined]));
  });

  it('refuses every syntax outside the subset, saying why', () => {
    const cases: Record<string, string> = {
      '[a-z]+': 'must be anchored: begin with ^ and end with $',
      '^[a-z]+': 'must be anchored: begin with ^ and end with $',
      '^a\\$': 'must be anchored: begin with ^ and end with $',
      '^a|b$': `"|": a group or an alternation is refused, ${LINEAR}`,
      '^(?:a)$': `"(": a group or an alternation is refused, ${LINEAR}`,
      '^a)$': `")": a group or an alternation is refused, ${LINEAR}`,
      '^a$b$': '"$" stands only at its start (^) and its end ($)',
      '^a^b$': '"^" stands only at its start (^) and its end ($)',
      '^*$': '"*" stands alone, with nothing before it to repeat or open: write \\*',
      '^a**$': '"*" stands alone, with nothing before it to repeat or open: write \\*',
      '^]$': '"]" stands alone, with nothing before it to repeat or open: write \\]',
      '^a*?$': `"*?" is a lazy quantifier, refused ${LINEAR}`,
      '^a{1,3}?$': `"{1,3}?" is a lazy quantifier, refused ${LINEAR}`,
      '^a{2,1}$': '"{2,1}" counts down',
      '^a{x}$': '"{" is not a quantifier {n}, {n,} or {n,m}',
      '^\\b$': notAnEscape('\\b'),
      '^\\B$': notAnEscape('\\B'),
      '^(a)\\1$': `"(": a group or an alternation is refused, ${LINEAR}`,
      '^a\\1$': notAnEscape('\\1'),
      '^\\k<a>$': notAnEscape('\\k'),
      '^\\p{L}$': notAnEscape('\\p'),
      '^\\cJ$': notAnEscape('\\c'),
      '^\\-$': notAnEscape('\\-'),
      '^a\\': 'it ends in "\\"',
      '^\\x4$': '"\\x" must be followed by 2 hex digits',
      '^\\u12$': '"\\u" must be followed by 4 hex digits',
      '^\\ud83d\\ude00$': '"\\ud83d" is half of a surrogate pair: write the code point as \\u{…}',
      '^\\u{110000}$': '"\\u{110000}" is not a code point',
      '^\\u{}$': '"\\u{}" is not a code point',
      '^\\u{12$': '"\\u{" must be followed by hex digits and "}"',
      '^\\u{12': '"\\u{" must be followed by hex digits and "}"',
      '^[a-z$': 'a class "[" is not closed',
      '^[a-': 'a class "[" is not closed',
      '^[a-z-0]$': 'a "-" in a class stands for itself only first, last or escaped as \\-',
      '^[z-a]$': 'the range "z-a" must run from one character to a later one',
      '^[\\d-z]$': 'the range "\\d-z" must run from one character to a later one',
      '^[a-\\w]$': 'the range "a-\\w" must run from one character to a later one',
    };
    expect(Object.fromEntries(Object.keys(cases).map((p) => [p, argumentPatternProblem(p)]))).toEqual(cases);
  });

  it('reads each atom with its quantifier: its text, its code points and how many times', () => {
    expect(patternAtoms('^[^-][a-z\\d_]{0,9}\\.\\u{1F600}?x{2,}\\0\\t$')).toEqual([
      {
        source: '[^-]',
        set: [
          [0, 0x2c],
          [0x2e, 0x10ffff],
        ],
        min: 1,
        max: 1,
      },
      {
        source: '[a-z\\d_]{0,9}',
        set: [
          [0x30, 0x39],
          [0x5f, 0x5f],
          [0x61, 0x7a],
        ],
        min: 0,
        max: 9,
      },
      { source: '\\.', set: [[0x2e, 0x2e]], min: 1, max: 1 },
      { source: '\\u{1F600}?', set: [[0x1f600, 0x1f600]], min: 0, max: 1 },
      { source: 'x{2,}', set: [[0x78, 0x78]], min: 2, max: Number.POSITIVE_INFINITY },
      { source: '\\0', set: [[0, 0]], min: 1, max: 1 },
      { source: '\\t', set: [[9, 9]], min: 1, max: 1 },
    ]);
  });

  it("reads every class escape, `.` and each kind of class as the set Node's engine matches, over every code point", () => {
    const sources = [
      '.',
      '\\d',
      '\\D',
      '\\w',
      '\\W',
      '\\s',
      '\\S',
      '\\n',
      '\\v',
      '\\f',
      '\\r',
      '\\/',
      '\\x41',
      '\\u00e9',
      '\\u{1F600}',
      '[^-]',
      '[^\\n]',
      '[a-z0-9._-]',
      '[-a]',
      '[\\d\\s]',
      '[^\\w\\-]',
      '[!--]',
      '[\\b\\t-\\r]',
      '[\\x41-\\u{5A}]',
      '[[(|)\\]]',
      '[]',
      '[^]',
    ];
    const read = sources.map((s) => {
      const atoms = patternAtoms(`^${s}$`);
      expect(atoms.map((a) => [a.source, a.min, a.max])).toEqual([[s, 1, 1]]);
      return (atoms[0] as { set: unknown }).set;
    });
    const engine = engineSets(sources);
    expect(Object.fromEntries(sources.map((s, i) => [s, read[i]]))).toEqual(
      Object.fromEntries(sources.map((s, i) => [s, engine[i]])),
    );
  });
});

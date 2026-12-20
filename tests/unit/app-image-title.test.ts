// A request's title (docs/plans/archive/image-generation.md R46, A66): the prompt's first words cut at a word's end, then `…`,
// or the whole prompt when it is short — exact values for a short prompt, one at each bound exactly, one past each, a
// long single word, Chinese with no spaces and emoji, none cut inside a character.

import { describe, expect, it } from 'vitest';

import { ELLIPSIS, TITLE_CHARS, TITLE_WORDS, titleOf } from '../../modules/app_image_generation/src/sender.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const charsOf = (text: string): readonly string[] => [...graphemes.segment(text)].map((each) => each.segment);

describe('titleOf (R46)', () => {
  it('holds its bounds: five words, forty characters', () => {
    expect([TITLE_WORDS, TITLE_CHARS, ELLIPSIS]).toEqual([5, 40, '…']);
  });

  it('gives a short prompt whole, with no …, each run of white space one space', () => {
    expect(titleOf('a blue mug')).toBe('a blue mug');
    expect(titleOf('  a  blue\n\tmug ')).toBe('a blue mug');
  });

  it('gives a prompt of exactly five words and of exactly forty characters whole', () => {
    expect(titleOf('one two three four five')).toBe('one two three four five');
    expect(titleOf('x'.repeat(40))).toBe('x'.repeat(40));
    expect(titleOf(`${'a'.repeat(19)} ${'b'.repeat(20)}`)).toBe(`${'a'.repeat(19)} ${'b'.repeat(20)}`);
  });

  it('cuts past five words, or past forty characters, at the end of a word', () => {
    expect(titleOf('one two three four five six')).toBe('one two three four five…');
    expect(titleOf('A sleek, futuristic smartphone with a glossy black finish and glowing blue accents')).toBe(
      'A sleek, futuristic smartphone with…',
    );
    expect(titleOf('abcdefghij abcdefghij abcdefghij abcdefghij')).toBe('abcdefghij abcdefghij abcdefghij…');
    expect(titleOf(`${'a'.repeat(19)} ${'b'.repeat(21)}`)).toBe(`${'a'.repeat(19)}…`);
  });

  it('cuts a first word longer than forty characters at forty', () => {
    expect(titleOf('x'.repeat(41))).toBe(`${'x'.repeat(40)}…`);
    expect(titleOf('https://example.com/a/very/long/path/that/never/ends please')).toBe(
      'https://example.com/a/very/long/path/tha…',
    );
  });

  it('cuts Chinese, written with no spaces, at forty characters', () => {
    const prompt = '一只在黄昏时分站在灯塔旁边的橙色猫咪，背景是紫色的天空和闪烁的星星，画面温暖而宁静';
    expect(titleOf(prompt)).toBe(`${charsOf(prompt).slice(0, 40).join('')}…`);
    expect(titleOf('灯塔旁的猫')).toBe('灯塔旁的猫');
  });

  it('never cuts inside an emoji, though one is many code units', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const title = titleOf(family.repeat(45));
    expect(title).toBe(`${family.repeat(40)}…`);
    expect(charsOf(title)).toHaveLength(41);
    expect(titleOf(`a 🏮 at dusk ${family}`)).toBe(`a 🏮 at dusk ${family}`);
  });

  // Short review 2026-12-06 M4: on the word-cut path too a character is a grapheme, not a code point. A word of eight
  // `é` written as e and a combining acute (U+0301) is eight characters and sixteen code points.
  it('counts a letter with a combining mark as one character when it cuts at a word', () => {
    const word = 'e\u0301'.repeat(8);
    const words = (count: number): string => Array.from({ length: count }, () => word).join(' ');
    // Five such words: 44 characters (84 code points), cut to four; four: 35 characters (67 code points), whole.
    expect([charsOf(words(5)).length, Array.from(words(5)).length]).toEqual([44, 84]);
    expect(titleOf(words(5))).toBe(`${words(4)}…`);
    expect(titleOf(words(4))).toBe(words(4));
  });

  // Short review 2026-12-06 L1: a prompt of no words has no title; the page shows its own words in its place.
  it('gives an empty or white-space-only prompt no title', () => {
    expect([titleOf(''), titleOf(' \n\t '), titleOf('\u00a0\u3000')]).toEqual(['', '', '']);
  });
});

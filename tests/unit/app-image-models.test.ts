// The model sheet's numbers and the reading's one word (docs/plans/low-text-round.md, package P2; R4, R5; A5, A6's tag
// half): which rungs a reply's sheet holds and in which order, each rung's seconds read from the reply's own lines, the
// time in words, the bar's width, and `readKind`. Exact values, against the reply in the team's wording.

import { describe, expect, it } from 'vitest';

import { barWidth, durWords, readKind, sheetOf } from '../../modules/app_image_generation/src/models.js';
import { replyParts } from '../../modules/app_image_generation/src/reply.js';
import { RUN_UP } from '../fixtures/apps/generation.js';

const TOOLS = RUN_UP.tools;
const BENCH = (seconds: number): string => `not yet run here (${String(seconds)} s on the M3 Ultra studio benchmark)`;

/** The studio's reply of A5: made with hidream-i1-fast in 89 s, the eight others not yet run there. */
const STUDIO_REPLY = [
  'Read as: a new picture.',
  'SEEN: a blue ceramic mug on a plain table, one handle.',
  'ACCEPT',
  'Made with hidream-i1-fast (16 steps) in 89 s; it holds about 75.2 GiB of memory.',
  'Also here, faster to better:',
  `- flux-2-klein-4b: 4 steps, about 15.1 GiB, ${BENCH(9)} — available`,
  `- z-image-turbo: 8 steps, about 30.2 GiB, ${BENCH(25)} — available`,
  `- ovis-image-7b: 50 steps, about 24.6 GiB, ${BENCH(228)} — available`,
  `- z-image: 50 steps, about 30.2 GiB, ${BENCH(318)} — available`,
  `- chroma1-hd: 40 steps, about 26.9 GiB, ${BENCH(322)} — available`,
  `- qwen-image-2512: 50 steps, about 57.7 GiB, ${BENCH(635)} — available`,
  `- hidream-o1: 50 steps, about 28.6 GiB, ${BENCH(345)} — available`,
  `- hidream-i1-full: 50 steps, about 33.4 GiB, ${BENCH(478)} — available`,
  'Say "higher quality" or "faster", or name one, to use another.',
].join('\n');

/** An edit's reply made with hidream-o1, the one rung both ladders hold; its lines name the edit ladder's others. */
const EDIT_REPLY = [
  'Read as: an edit of b1.png.',
  'Made with hidream-o1 (50 steps) in 797 s; it holds about 28.6 GiB of memory.',
  'Also here, faster to better:',
  `- omnigen-v1: 50 steps, about 25.2 GiB, ${BENCH(1021)} — available`,
  `- longcat-image-edit: 50 steps, about 42.4 GiB, ${BENCH(415)} — available`,
  `- joyai-image-edit: 40 steps, about 95.9 GiB, ${BENCH(921)} — available`,
  `- firered-image-edit-1-1: 40 steps, about 81.4 GiB, ${BENCH(646)} — available`,
  `- hidream-e1-1: 28 steps, about 76.1 GiB, ${BENCH(433)} — available`,
  `- qwen-image-edit-2511-lightning: 4 steps, about 82.6 GiB, about 62 s here (3 runs; 55 s on the M3 Ultra studio benchmark) — available`,
  `- qwen-image-edit-2511: 50 steps, about 81.1 GiB, ${BENCH(869)} — available`,
  'Say "higher quality" or "faster", or name one, to use another.',
].join('\n');

const sheet = (text: string): ReturnType<typeof sheetOf> => sheetOf(replyParts(text, TOOLS), TOOLS);
/** The studio's reply with one rung's line replaced. */
const withLine = (rung: string, line: string): string =>
  STUDIO_REPLY.split('\n')
    .map((each) => (each.startsWith(`- ${rung}:`) ? line : each))
    .join('\n');

describe('the time in words (low-text-round R4 (d))', () => {
  it('reads seconds under a minute and whole minutes from there', () => {
    const seconds = [9, 25, 89, 228, 318, 322, 635, 345, 478, 0.4, 59.4, 59.6, 60];
    expect(seconds.map(durWords)).toEqual([
      '9 s',
      '25 s',
      '1 min',
      '4 min',
      '5 min',
      '5 min',
      '11 min',
      '6 min',
      '8 min',
      '0 s',
      '59 s',
      '60 s',
      '1 min',
    ]);
  });
});

describe('the bar’s width (low-text-round R4 (e))', () => {
  it('is the logarithm’s share of the largest, never under 4', () => {
    const seconds = [9, 25, 89, 228, 318, 322, 635, 345, 478];
    expect(seconds.map((s) => barWidth(s, 635))).toEqual([34, 50, 70, 84, 89, 89, 100, 91, 96]);
    // A second or less is the least bar; and so is every rung when the largest is a second or less.
    expect([barWidth(1, 635), barWidth(0.5, 635), barWidth(2, 635)]).toEqual([4, 4, 11]);
    expect([barWidth(1, 1), barWidth(0.5, 1), barWidth(0.5, 0.5)]).toEqual([4, 4, 4]);
  });
});

describe('the sheet’s models (low-text-round R4 (a) to (c))', () => {
  it('holds the generate ladder’s nine in the tool’s order, each with its seconds, words and width', () => {
    expect(sheet(STUDIO_REPLY).map((m) => [m.id, m.current, m.seconds, m.words, m.width, m.fits])).toEqual([
      ['flux-2-klein-4b', false, 9, '9 s', 34, true],
      ['z-image-turbo', false, 25, '25 s', 50, true],
      ['hidream-i1-fast', true, 89, '1 min', 70, true],
      ['ovis-image-7b', false, 228, '4 min', 84, true],
      ['z-image', false, 318, '5 min', 89, true],
      ['chroma1-hd', false, 322, '5 min', 89, true],
      ['qwen-image-2512', false, 635, '11 min', 100, true],
      ['hidream-o1', false, 345, '6 min', 91, true],
      ['hidream-i1-full', false, 478, '8 min', 96, true],
    ]);
  });

  it('gives each other rung its line’s words after the id, and the rung that made the picture its own sentence', () => {
    const models = sheet(STUDIO_REPLY);
    expect([models[0]?.detail, models[2]?.detail, models[8]?.detail]).toEqual([
      `4 steps, about 15.1 GiB, ${BENCH(9)} — available`,
      'Made with hidream-i1-fast, 16 steps, 89 seconds, about 75.2 GiB of memory',
      `50 steps, about 33.4 GiB, ${BENCH(478)} — available`,
    ]);
  });

  it('reads a rung’s seconds on this host before the studio’s benchmark, and gives no meter where a line has no time', () => {
    const here = sheet(
      withLine(
        'z-image-turbo',
        '- z-image-turbo: 8 steps, about 30.2 GiB, about 41 s here (2 runs; 89 s on the M3 Ultra studio benchmark) — available',
      ),
    );
    expect([here[1]?.id, here[1]?.seconds, here[1]?.words, here[1]?.width]).toEqual(['z-image-turbo', 41, '41 s', 58]);
    const none = sheet(withLine('z-image', '- z-image: 50 steps, about 30.2 GiB — available'));
    expect([none[4]?.id, none[4]?.seconds, none[4]?.words, none[4]?.width, none[4]?.fits]).toEqual([
      'z-image',
      null,
      null,
      null,
      true,
    ]);
    // The others' bars are still shares of the largest seconds the sheet holds.
    expect(none.map((m) => m.width)).toEqual([34, 50, 70, 84, null, 89, 100, 91, 96]);
    // A fraction of a second is read whole: "about 0.8 s here".
    const quick = sheet(
      withLine('flux-2-klein-4b', '- flux-2-klein-4b: 4 steps, about 15.1 GiB, about 0.8 s here (1 run) — available'),
    );
    expect([quick[0]?.seconds, quick[0]?.words, quick[0]?.width]).toEqual([0.8, '1 s', 4]);
  });

  it('marks a rung that does not fit this machine, which its line says in place of "available"', () => {
    const models = sheet(
      withLine(
        'qwen-image-2512',
        `- qwen-image-2512: 50 steps, about 57.7 GiB, ${BENCH(635)} — needs 60.1 GiB, this machine has 48 GiB`,
      ),
    );
    expect(models.map((m) => m.fits)).toEqual([true, true, true, true, true, true, false, true, true]);
    expect(models[6]?.seconds).toBe(635);
  });

  it('gives an edit’s reply the edit tool’s rungs in its order, never the generate ladder’s (hidream-o1 is in both)', () => {
    expect(sheet(EDIT_REPLY).map((m) => [m.id, m.current, m.seconds])).toEqual([
      ['omnigen-v1', false, 1021],
      ['longcat-image-edit', false, 415],
      ['hidream-o1', true, 797],
      ['joyai-image-edit', false, 921],
      ['firered-image-edit-1-1', false, 646],
      ['hidream-e1-1', false, 433],
      ['qwen-image-edit-2511-lightning', false, 62],
      ['qwen-image-edit-2511', false, 869],
    ]);
  });

  it('keeps only the rung that made the picture and the rungs the reply’s lines name', () => {
    const few = STUDIO_REPLY.split('\n')
      .filter((line) => !line.startsWith('- z-image') && !line.startsWith('- hidream-o1'))
      .join('\n');
    expect(sheet(few).map((m) => m.id)).toEqual([
      'flux-2-klein-4b',
      'hidream-i1-fast',
      'ovis-image-7b',
      'chroma1-hd',
      'qwen-image-2512',
      'hidream-i1-full',
    ]);
    // Alone, the rung that made the picture is the sheet's one pill, its bar the whole.
    const alone = sheet('Made with z-image (50 steps) in 160 s.');
    expect(alone.map((m) => [m.id, m.current, m.words, m.width, m.detail])).toEqual([
      ['z-image', true, '3 min', 100, 'Made with z-image, 50 steps, 160 seconds'],
    ]);
  });

  it('holds nothing for a reply with no listed rung, or whose rungs no one tool lists together', () => {
    expect(sheet('Read as: a new picture.\nMade with flux-9 (4 steps) in 3 s.')).toEqual([]);
    const mixed = `Made with z-image (50 steps) in 160 s.\n- omnigen-v1: 50 steps, about 25.2 GiB, ${BENCH(1021)} — available`;
    expect(sheet(mixed)).toEqual([]);
  });
});

describe('how the request was read, in one word (low-text-round R5)', () => {
  it('reads the five forms of image-generation R31, and no other', () => {
    const lines = [
      'Read as: a new picture.',
      'Read as: an edit of b2.png.',
      'Read as: an edit of your upload mug.png.',
      'Read as: b1 drawn again with a change: on a marble table.',
      'Read as: the edit b2 made again with a change: green instead of red, on b1.png.',
      'Read as: something else.',
      'Read as: a picture of a mug redrawn again.',
    ];
    expect(lines.map(readKind)).toEqual(['new', 'edit', 'edit', 'redo', 'redo', null, null]);
    expect(readKind(null)).toBeNull();
  });
});

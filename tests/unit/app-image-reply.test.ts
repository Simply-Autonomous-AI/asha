// The director's reply read into its parts for the Results card (docs/plans/applications.md, Version 1, "The page";
// the lead, 2026-12-04): an edit's reply in the team's exact wording, the fixture generation's reply, a REVISE, a reply
// with no `Made with` line, and a rung no tool lists, each against exact values.

import { describe, expect, it } from 'vitest';

import { ASK_PART, askAgain, fromUpload, replyParts } from '../../modules/app_image_generation/src/reply.js';
import { REPLY_TEXT, RUN_UP } from '../fixtures/apps/generation.js';

const TOOLS = RUN_UP.tools;
const BENCH = (seconds: number): string => `not yet run here (${String(seconds)} s on the M3 Ultra studio benchmark)`;

/** An edit's reply as the live team gave it (2026-12-04), its verdict on the SEEN line. */
const EDIT_REPLY = [
  'Read as: an edit of b1.png.',
  'SEEN: A boat is on a calm lake at sunrise, surrounded by mountains, with the boat colored bright yellow. ACCEPT',
  'Made with qwen-image-edit-2511-lightning (4 steps) in 62 s; it holds about 82.6 GiB of memory.',
  'Also here, faster to better:',
  `- omnigen-v1: 50 steps, about 25.2 GiB, ${BENCH(1021)} — available`,
  `- longcat-image-edit: 50 steps, about 42.4 GiB, ${BENCH(415)} — available`,
  `- hidream-o1: 50 steps, about 28.6 GiB, ${BENCH(797)} — available`,
  `- joyai-image-edit: 40 steps, about 95.9 GiB, ${BENCH(921)} — available`,
  `- firered-image-edit-1-1: 40 steps, about 81.4 GiB, ${BENCH(646)} — available`,
  `- hidream-e1-1: 28 steps, about 76.1 GiB, ${BENCH(433)} — available`,
  `- qwen-image-edit-2511: 50 steps, about 81.1 GiB, ${BENCH(869)} — available`,
  'Say "higher quality" or "faster", or name one, to use another.',
].join('\n');

describe('replyParts (the Results card)', () => {
  it('reads an edit’s reply: the reading, the sentence and verdict, the rung, and the seven others in order', () => {
    expect(replyParts(EDIT_REPLY, TOOLS)).toEqual({
      readAs: 'Read as: an edit of b1.png.',
      seen: 'A boat is on a calm lake at sunrise, surrounded by mountains, with the boat colored bright yellow.',
      verdict: 'accept',
      made: { model: 'qwen-image-edit-2511-lightning', steps: 4, seconds: 62, memory: 82.6 },
      others: [
        { model: 'omnigen-v1', detail: `50 steps, about 25.2 GiB, ${BENCH(1021)} — available` },
        { model: 'longcat-image-edit', detail: `50 steps, about 42.4 GiB, ${BENCH(415)} — available` },
        { model: 'hidream-o1', detail: `50 steps, about 28.6 GiB, ${BENCH(797)} — available` },
        { model: 'joyai-image-edit', detail: `40 steps, about 95.9 GiB, ${BENCH(921)} — available` },
        { model: 'firered-image-edit-1-1', detail: `40 steps, about 81.4 GiB, ${BENCH(646)} — available` },
        { model: 'hidream-e1-1', detail: `28 steps, about 76.1 GiB, ${BENCH(433)} — available` },
        { model: 'qwen-image-edit-2511', detail: `50 steps, about 81.1 GiB, ${BENCH(869)} — available` },
      ],
      rest: [],
    });
  });

  it('reads the fixture generation’s reply, its verdict on its own line', () => {
    const parts = replyParts(REPLY_TEXT, TOOLS);
    expect([parts.readAs, parts.seen, parts.verdict, parts.made, parts.rest]).toEqual([
      'Read as: a new picture.',
      'a blue ceramic mug on a plain table, one handle.',
      'accept',
      { model: 'hidream-i1-fast', steps: 16, seconds: 89, memory: 33.4 },
      [],
    ]);
    expect(parts.others.map((o) => o.model)).toEqual([
      'flux-2-klein-4b',
      'z-image-turbo',
      'ovis-image-7b',
      'z-image',
      'chroma1-hd',
      'qwen-image-2512',
      'hidream-o1',
      'hidream-i1-full',
    ]);
    expect(parts.others[1]?.detail).toBe(
      '8 steps, about 30.2 GiB, about 20 s here (1 run; 24 s on the M3 Ultra studio benchmark) — available',
    );
  });

  it('reads REVISE, on the line or the next, and a rung line without memory', () => {
    const onLine = replyParts(
      'SEEN: two handles. REVISE: give it one handle.\nMade with z-image (50 steps) in 160.5 s.',
      TOOLS,
    );
    expect([onLine.seen, onLine.verdict, onLine.made]).toEqual([
      'two handles.',
      'revise',
      { model: 'z-image', steps: 50, seconds: 160.5, memory: null },
    ]);
    const next = replyParts('SEEN: two handles.\nREVISE\nMade with z-image (50 steps) in 160 s.', TOOLS);
    expect([next.seen, next.verdict, next.rest]).toEqual(['two handles.', 'revise', []]);
  });

  it('with no Made with line, has no rung, and keeps every other line in rest (the card falls back)', () => {
    const parts = replyParts('Read as: a new picture.\nThe writer gave no caption, so nothing was drawn.\n\n', TOOLS);
    expect(parts).toEqual({
      readAs: 'Read as: a new picture.',
      seen: null,
      verdict: null,
      made: null,
      others: [],
      rest: ['The writer gave no caption, so nothing was drawn.'],
    });
  });

  it('reads no model that no tool lists: not the rung, not a chip', () => {
    const parts = replyParts(
      'Made with flux-9 (4 steps) in 3 s.\nMade with z-image (50 steps) in 160 s.\n- flux-9: 4 steps — available\n- omnigen-v1: 50 steps',
      TOOLS,
    );
    expect([parts.made?.model, parts.others, parts.rest]).toEqual([
      'z-image',
      [{ model: 'omnigen-v1', detail: '50 steps' }],
      ['Made with flux-9 (4 steps) in 3 s.', '- flux-9: 4 steps — available'],
    ]);
    expect(replyParts('Made with flux-9 (4 steps) in 3 s.', []).made).toBeNull();
  });

  it('drops every line of the Also here list whose model no tool lists; a dash line outside it stays in rest', () => {
    const parts = replyParts(
      [
        '- before the list',
        'Made with z-image (50 steps) in 160 s.',
        'Also here, faster to better:',
        '- flux-2-klein-4b: 4 steps, about 15.1 GiB — available',
        '- not-a-rung: 9 steps',
        '- omnigen-v1: 50 steps',
        'Say "higher quality" or "faster", or name one, to use another.',
        '- after the list',
      ].join('\n'),
      [{ rungs: ['z-image', 'omnigen-v1'] }],
    );
    expect([parts.others, parts.rest, Object.keys(parts)]).toEqual([
      [{ model: 'omnigen-v1', detail: '50 steps' }],
      ['- before the list', '- after the list'],
      ['readAs', 'seen', 'verdict', 'made', 'others', 'rest'],
    ]);
  });
});

describe('askAgain (a "Try another" chip’s request, image-generation R43 (f))', () => {
  it('sends the request as written with the chip’s part in brackets after it', () => {
    expect(askAgain('a blue mug', ASK_PART.model('hidream-i1-full'))).toBe(
      'a blue mug (use the hidream-i1-full model)',
    );
    expect(askAgain('a blue mug', ASK_PART.faster)).toBe('a blue mug (a quick picture, on a faster model)');
    expect(askAgain('a blue mug', ASK_PART.higher)).toBe('a blue mug (a higher-quality picture, on a better model)');
    expect(askAgain('In b1.png, make it red', ASK_PART.model('omnigen-v1'))).toBe(
      'In b1.png, make it red (use the omnigen-v1 model)',
    );
  });

  it('takes off a part an earlier chip added, so one request never names two', () => {
    expect(askAgain('a blue mug (use the z-image model)', ASK_PART.model('chroma1-hd'))).toBe(
      'a blue mug (use the chroma1-hd model)',
    );
    expect(askAgain('a blue mug (a quick picture, on a faster model)', ASK_PART.higher)).toBe(
      'a blue mug (a higher-quality picture, on a better model)',
    );
    expect(askAgain('a blue mug (a higher-quality picture, on a better model)', ASK_PART.model('z-image'))).toBe(
      'a blue mug (use the z-image model)',
    );
  });

  it('leaves the person’s own brackets, and a part that is not at the end', () => {
    expect(askAgain('a mug (on a table)', ASK_PART.faster)).toBe(
      'a mug (on a table) (a quick picture, on a faster model)',
    );
    expect(askAgain('(use the z-image model) a mug', ASK_PART.model('z-image'))).toBe(
      '(use the z-image model) a mug (use the z-image model)',
    );
  });
});

describe('fromUpload: whether the reply reads its source as an upload (review CR-M2)', () => {
  const read = (line: string): boolean => fromUpload(replyParts(`${line}\nACCEPT`, TOOLS));
  it('is true for the team’s two readings that name an upload, and false for a build’s file or a new picture', () => {
    expect(
      [
        'Read as: an edit of your upload mug.png.',
        'Read as: the edit b2 made again with a change: green instead of red, on your upload mug.png.',
        'Read as: an edit of b2.png.',
        'Read as: a new picture.',
        'Read as: b1 drawn again with a change: on a marble table.',
        'Made with care, from your upload mug.png.',
      ].map(read),
    ).toEqual([true, true, false, false, false, false]);
  });
});

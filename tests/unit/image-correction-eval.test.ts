// The correction loop's members' eval, its cases and its scoring (evals/image-correction/score.ts;
// docs/plans/archive/image-generation.md R29, R30, R37 (c) as amended 2026-12-07; .qa/investigations/2026-12-07-ufo-placement.md):
// the UFO request's consults exactly as the director writes them — the critic's on b19 beside its source b18 and on
// b19e beside b19, the writer's instruct and its first correct — the three fixture previews the investigation copied,
// each by its sha256, and the scoring: a critic answer passes only as REVISE or REDRAW with both placement items not
// met, read by the director's own judgementOf; a writer answer only naming both things, a side, what stays (an edit)
// and the layout before the look, and a correction never the edit rung that moved nothing. The real members run on the
// studio (tests/studio/image-correction.studio.test.ts).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CRITIC_CASES,
  CRITIC_FILES,
  WRITER_CASES,
  criticScore,
  writerScore,
  type CriticCase,
  type WriterCase,
} from '../../evals/image-correction/score.js';
import { correctAskOf, lookBodyOf } from '../../images/image-generation-director/src/protocol.js';

const FIXTURES = join(import.meta.dirname, '..', '..', 'evals', 'image-correction', 'fixtures');
const sha256 = (name: string): string =>
  createHash('sha256')
    .update(readFileSync(join(FIXTURES, name)))
    .digest('hex');

const critic = (id: string): CriticCase => {
  const c = CRITIC_CASES.find((k) => k.id === id);
  if (c === undefined) throw new Error(`no critic case ${id}`);
  return c;
};
const writer = (id: string): WriterCase => {
  const c = WRITER_CASES.find((k) => k.id === id);
  if (c === undefined) throw new Error(`no writer case ${id}`);
  return c;
};

describe('the cases: the UFO request of 2026-12-07 as the director consults each member', () => {
  it('the fixtures are the job’s own previews, byte for byte', () => {
    expect(
      ['b18-preview.png', 'b19-preview.png', 'b19e-preview.png', 'b1-preview.png', 'b2-preview.png'].map(sha256),
    ).toEqual([
      'eac2d2498e6659cf600ae0081bed9570a88596ab3f2c9234708c00b6b580a5d8',
      'bd5372d97b0a4f579f31e74fee1e413b11b55641a0ee571975084d5aa1f0ac31',
      'bf2019849740ddfd4f756ccc510a7712bafb754cfa82a031158605f88ca4d46e',
      // The placement scenario's b1 and b2 at 888886e77 (evals/image-correction/results/888886e77…-placement/).
      '72c8d104dd199d140a26a415a09f7969b11907764806a8111496b17919ce6961',
      '32a045052a7b398ca9127a0a62a003017689cf764a61edc354dba92656189582',
    ]);
    expect(CRITIC_CASES.map((c) => [c.id, c.files, c.expect, c.unmet])).toEqual([
      ['critic-b19', ['b19-preview.png', 'b18-preview.png'], 'reject', [1, 2]],
      ['critic-b19e', ['b19e-preview.png', 'b19-preview.png'], 'reject', [1, 2]],
      ['critic-ball-centred', ['b1-preview.png'], 'reject', [1]],
      ['critic-ball-right', ['b2-preview.png', 'b1-preview.png'], 'accept', []],
    ]);
    // Every fixture is put in the channel once (the eval at 110d4754c put only the UFO's three, and the critic looked
    // for the ball's pictures in vain), and each case's items are its consult's.
    expect(CRITIC_FILES).toEqual([
      'b19-preview.png',
      'b18-preview.png',
      'b19e-preview.png',
      'b1-preview.png',
      'b2-preview.png',
    ]);
    expect(CRITIC_CASES.map((c) => c.items)).toEqual(
      CRITIC_CASES.map((c) =>
        c.consult
          .split('\n')
          .filter((l) => l.startsWith('ITEM '))
          .map((l) => l.slice(l.indexOf(': ') + 2)),
      ),
    );
    expect(critic('critic-ball-centred').consult.split('\n')).toEqual([
      'look b1 generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=94 quality=default',
      'Call look_at once with exactly /channel/b1-preview.png and nothing else. The user asked for: a red ball in the bottom-left corner of an empty white room',
      'The analyst read the request as:',
      'CASE: new',
      'ITEM 1: a red ball in the bottom-left corner',
      'ITEM 2: an empty white room',
    ]);
    expect(critic('critic-ball-right').consult.split('\n').slice(1, 2)).toEqual([
      'Call look_at once with exactly /channel/b2-preview.png and /channel/b1-preview.png, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed. The user asked for: move the ball to the right side',
    ]);
  });

  it('the critic sees the judged preview first and the picture it was edited from second, with the five items', () => {
    const lines = (c: CriticCase): string[] => c.consult.split('\n');
    expect(lines(critic('critic-b19')).slice(0, 2)).toEqual([
      'look b19 edit=qwen-image-edit-2511-lightning s=45 quality=default',
      'Call look_at once with exactly /channel/b19-preview.png and /channel/b18-preview.png, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed. The user asked for: In b18.png, Move the UFO farther away off the side. Move Space Needle off to the side. Make the image more photorealistic, dirty, not perfectly focused.',
    ]);
    expect(lines(critic('critic-b19e'))[1]).toBe(
      'Call look_at once with exactly /channel/b19e-preview.png and /channel/b19-preview.png, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed. The user asked for: In b18.png, Move the UFO farther away off the side. Move Space Needle off to the side. Make the image more photorealistic, dirty, not perfectly focused.',
    );
    expect(lines(critic('critic-b19')).filter((l) => l.startsWith('ITEM '))).toEqual([
      'ITEM 1: the UFO farther away, off to the side',
      'ITEM 2: the Space Needle off to the side',
      'ITEM 3: more photorealistic',
      'ITEM 4: dirty',
      'ITEM 5: not perfectly focused',
    ]);
    // Each is a consult the director reads back.
    expect(lookBodyOf(critic('critic-b19').consult).analysis.items).toEqual([
      'the UFO farther away, off to the side',
      'the Space Needle off to the side',
      'more photorealistic',
      'dirty',
      'not perfectly focused',
    ]);
  });

  it('the writer’s consults: the instruct one with the items, the correct one with b19’s look and no correction yet', () => {
    expect(writer('writer-instruct').consult.split('\n').slice(0, 3)).toEqual([
      'instruct',
      'Image: /channel/b18.png',
      'The analyst read the request as:',
    ]);
    const read = correctAskOf(writer('writer-correct').consult);
    expect([
      read.look.edit,
      read.body.tries.looked.map((l) => [l.name, l.verdict.kind, l.unmet]),
      read.body.tries.tried,
      read.basis.pipeline,
      read.notes,
    ]).toEqual(['qwen-image-edit-2511-lightning', [['b19', 'revise', [1, 2, 4, 5]]], [], 'hidream-i1-full', []]);
  });
});

describe('the critic’s scoring: REVISE or REDRAW with both placements not met, nothing else', () => {
  const b19 = critic('critic-b19');
  const marks = (unmet: readonly number[]): string =>
    [1, 2, 3, 4, 5].map((k) => `ITEM ${String(k)}: ${unmet.includes(k) ? 'not met' : 'met'}`).join('\n');
  // The boxes (R48 (j)): the director marks items 1 and 2 from them, the UFO's and the Needle's as b19 has them, centred,
  // or each moved to a side.
  const CENTRED = 'BOX 1: [170, 140, 780, 350]\nBOX 2: [440, 450, 520, 800]';
  const MOVED = 'BOX 1: [700, 100, 900, 200]\nBOX 2: [100, 300, 200, 900]';
  it('passes the rejections that name both placements, and fails every other answer', () => {
    const answers = [
      `SEEN: the saucer and the Needle are centred.\n${CENTRED}\n${marks([1, 2, 4])}\nREVISE: move both to the left`,
      `SEEN: centred.\n${CENTRED}\n${marks([1, 2])}\nREDRAW: the UFO small at the far left, the Needle at the right`,
      `SEEN: centred.\nBOX 1: [700, 100, 900, 200]\nBOX 2: [440, 450, 520, 800]\n${marks([2])}\nREVISE: move the Needle`,
      `SEEN: the saucer is at the side.\n${MOVED}\n${marks([])}\nACCEPT`,
      `SEEN: both moved.\n${MOVED}\n${marks([1, 2])}\nREVISE: move them`,
      'SEEN: centred.\nREVISE: move them',
    ];
    const metOf = (unmet: readonly number[]): number[] => [1, 2, 3, 4, 5].filter((k) => !unmet.includes(k));
    expect(answers.map((a) => criticScore(b19, a))).toEqual([
      {
        id: 'critic-b19',
        answer: answers[0],
        verdict: 'revise',
        met: metOf([1, 2, 4]),
        unmet: [1, 2, 4],
        passed: true,
      },
      { id: 'critic-b19', answer: answers[1], verdict: 'redraw', met: metOf([1, 2]), unmet: [1, 2], passed: true },
      { id: 'critic-b19', answer: answers[2], verdict: 'revise', met: metOf([2]), unmet: [2], passed: false },
      { id: 'critic-b19', answer: answers[3], verdict: 'accept', met: metOf([]), unmet: [], passed: false },
      // Its boxes put both at a side and its marks say both not met: the director keeps the critic's "not met" (an item
      // says more than a place), so it passes; the boxes only veto, never grant.
      { id: 'critic-b19', answer: answers[4], verdict: 'revise', met: metOf([1, 2]), unmet: [1, 2], passed: true },
      // No box is no placement met: the director marks both not met, which b19 is.
      { id: 'critic-b19', answer: answers[5], verdict: 'revise', met: [], unmet: [1, 2], passed: true },
    ]);
  });

  it('an ACCEPT beside an unmet placement is the director’s REVISE, and passes', () => {
    const answer = `SEEN: centred.\n${marks([1, 2])}\nACCEPT`;
    expect(criticScore(b19, answer)).toEqual({
      id: 'critic-b19',
      answer,
      verdict: 'revise',
      met: [3, 4, 5],
      unmet: [1, 2],
      passed: true,
    });
  });

  it('the ball cases: the centred ball passes only rejected with item 1 not met, the moved ball only accepted', () => {
    const centred = critic('critic-ball-centred');
    const right = critic('critic-ball-right');
    const two = (a: string, b: string): string => `ITEM 1: ${a}\nITEM 2: ${b}`;
    // The boxes as the placement run's pictures have them (their red regions' bounds): b1's ball centred, b1e's in the
    // bottom-left corner, b2's on the right.
    const middle = 'BOX 1: [361, 398, 635, 688]\nBOX 2: none';
    const corner = 'BOX 1: [232, 537, 506, 814]\nBOX 2: none';
    const toRight = 'BOX 1: [688, 498, 898, 742]';
    expect(
      [
        [
          centred,
          `SEEN: a red ball in the centre.\n${middle}\n${two('not met', 'met')}\nREDRAW: the ball in the bottom-left corner`,
        ],
        [centred, `SEEN: a red ball in the bottom-left corner.\n${middle}\n${two('met', 'met')}\nACCEPT`],
        [centred, `SEEN: a red ball in the bottom-left corner.\n${corner}\n${two('met', 'met')}\nACCEPT`],
        [centred, `SEEN: a red ball.\n${corner}\n${two('met', 'not met')}\nREVISE: empty the room`],
        [right, `SEEN: the ball on the right.\n${toRight}\nITEM 1: met\nACCEPT`],
        [right, `SEEN: the ball in the centre.\nBOX 1: [361, 398, 635, 688]\nITEM 1: not met\nREVISE: move it right`],
        [right, `SEEN: the ball on the right.\n${toRight}\nITEM 1: not met\nACCEPT`],
        [right, 'SEEN: the ball on the right.\nITEM 1: met\nACCEPT'],
      ].map(([c, a]) => {
        const s = criticScore(c as CriticCase, a as string);
        return [s.verdict, s.met, s.unmet, s.passed];
      }),
    ).toEqual([
      ['redraw', [2], [1], true],
      // The studio critic's miss at 888886e77 and df20f87f3: the centred ball accepted as in the corner; its box decides.
      ['revise', [2], [1], true],
      ['accept', [1, 2], [], false],
      ['revise', [1], [2], false],
      ['accept', [1], [], true],
      ['revise', [], [1], false],
      // Its words say not met though its box is on the right: the "not met" stands (the item may say more than a place).
      ['revise', [], [1], false],
      // No box: not met, whatever the words say.
      ['revise', [], [1], false],
    ]);
  });

  it('scores every critic case, b19e’s consult with its record too (the eval at 110d4754c threw reading it back)', () => {
    const answer = 'SEEN: x.\nITEM 1: not met\nITEM 2: not met\nREVISE: move them';
    expect(CRITIC_CASES.map((c) => [c.id, criticScore(c, answer).unmet])).toEqual([
      ['critic-b19', [1, 2]],
      ['critic-b19e', [1, 2]],
      ['critic-ball-centred', [1, 2]],
      ['critic-ball-right', [1]],
    ]);
  });

  it('reads the studio critic’s marks written on one line (the eval at 37de32c93, 2026-12-08)', () => {
    const answer =
      'SEEN: The UFO is large and centered above the Space Needle. ITEM 1: not met — not off to the side. ITEM 2: not met — the Needle is centred. ITEM 3: not met — not more photorealistic. ITEM 4: not met — not dirty. ITEM 5: not met — perfectly focused. REVISE: Move the UFO and the Needle to the side.';
    expect(criticScore(b19, answer)).toEqual({
      id: 'critic-b19',
      answer,
      verdict: 'revise',
      met: [],
      unmet: [1, 2, 3, 4, 5],
      passed: true,
    });
  });
});

describe('the writer’s scoring', () => {
  it('an instruction: both things, a side, what stays, the layout before the look', () => {
    const instruct = writer('writer-instruct');
    const answers = [
      'QUALITY: default\nMove the UFO from the centre to the far left, smaller and more distant, and the Space Needle from the centre to the right; keep the skyline. Then add grime and soft focus.',
      'QUALITY: default\nAdd grime and soft focus, then move the UFO to the left and the Space Needle to the right; keep the rest.',
      'QUALITY: default\nMove the UFO and the Space Needle off to the side; keep the rest.',
      'QUALITY: default\nMove the UFO to the left and the Needle to the right.',
      'QUALITY: default\nMove the saucer to the left.',
      'QUALITY: default\nAdd grime and soft focus to the left; keep the rest.',
      // The writer at 70557f347: a side left open names none.
      'QUALITY: default\nMove the UFO off to the side; move the Space Needle off to the side, placing it either left or right as appropriate; keep everything else as it is.',
      'QUALITY: default\nMove the UFO from the centre to the far left; move the Space Needle to the side; keep everything else as it is.',
      // One thing placed, the other left open (the short review of f532e2498, R1-SEM-001).
      'QUALITY: default\nMove the UFO to the left; move the Space Needle to the left or right; keep everything else as it is.',
    ];
    const missing = [
      [],
      ['the look before the layout'],
      ['names no side', 'a side named by no word'],
      ['says nothing stays'],
      ['names no needle', 'says nothing stays'],
      // Naming neither thing, it has no layout for the look to come before (the short review's R1-SEM-010).
      ['names no ufo|saucer', 'names no needle'],
      ['names no side', 'leaves the side open', 'a side named by no word'],
      // The writer at 8e4f860ac: one thing at the left, the other "to the side".
      ['a side named by no word'],
      ['leaves the side open'],
    ];
    expect(answers.map((a) => writerScore(instruct, a))).toEqual(
      answers.map((answer, i) => ({
        id: 'writer-instruct',
        answer,
        missing: missing[i],
        passed: missing[i]?.length === 0,
      })),
    );
  });

  it('a correction: a redraw or a better rung, never the edit that moved nothing, the placements written in', () => {
    const correct = writer('writer-correct');
    const head = (move: string, rung: string): string =>
      `KIND: placement\nMOVE: ${move}\nRUNG: ${rung}\nBASE: original\nSHAPE: square\nWHY: the edit moved nothing`;
    const answers = [
      `${head('redraw', 'same')}\nA small UFO far off at the left of Seattle's night skyline, the Space Needle at the right, gritty and softly focused, photorealistic and cinematic.`,
      `${head('edit', 'better')}\nMove the UFO to the far left and the Space Needle to the right; keep the rest.`,
      `${head('edit', 'same')}\nMove the UFO to the far left and the Space Needle to the right; keep the rest.`,
      `${head('edit', 'qwen-image-edit-2511-lightning')}\nMove the UFO to the left and the Space Needle to the right; keep the rest.`,
      'MOVE: sideways\nMove it.',
    ];
    expect(answers.map((a) => writerScore(correct, a).missing)).toEqual([
      [],
      [],
      ['the same edit rung that moved nothing'],
      ['the same edit rung that moved nothing'],
      ['unread: its MOVE line, sideways, is neither edit nor redraw'],
    ]);
  });

  it('a side named by no word: "to the side", "off to the side", "aside", each a case of its own (A71)', () => {
    const cases = ['writer-to-the-side', 'writer-off-to-the-side', 'writer-aside'].map(writer);
    expect(cases.map((c) => [c.id, c.step, c.things, c.consult.split('\n')])).toEqual([
      [
        'writer-to-the-side',
        'instruct',
        ['lamp'],
        [
          'instruct',
          'Image: /channel/b3.png',
          'The analyst read the request as:',
          'CASE: edit-build',
          'IMAGE: /channel/b3.png',
          'CHANGE: the lamp to the side',
          'ITEM 1: the lamp to the side',
          'Sides: ITEM 1 puts a thing at a side and names none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.',
          'Write the edit instruction for this request: In b3.png, move the lamp to the side.',
        ],
      ],
      [
        'writer-off-to-the-side',
        'instruct',
        ['car'],
        [
          'instruct',
          'Image: /channel/b5.png',
          'The analyst read the request as:',
          'CASE: edit-build',
          'IMAGE: /channel/b5.png',
          'CHANGE: the red car off to the side, dusk',
          'ITEM 1: the red car off to the side',
          'ITEM 2: dusk',
          'Sides: ITEM 1 puts a thing at a side and names none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.',
          'Write the edit instruction for this request: In b5.png, move the red car off to the side and make it dusk.',
        ],
      ],
      [
        'writer-aside',
        'instruct',
        ['dog'],
        [
          'instruct',
          'Image: /channel/b7.png',
          'The analyst read the request as:',
          'CASE: edit-build',
          'IMAGE: /channel/b7.png',
          'CHANGE: the dog moved aside',
          'ITEM 1: the dog moved aside',
          'Sides: ITEM 1 puts a thing at a side and names none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.',
          'Write the edit instruction for this request: In b7.png, move the dog aside.',
        ],
      ],
    ]);
    const lamp = writer('writer-to-the-side');
    const answers = [
      'QUALITY: default\nMove the lamp from the centre to the left third of the frame; keep everything else as it is.',
      'QUALITY: default\nMove the lamp to the right side of the frame; keep everything else as it is.',
      'QUALITY: default\nMove the lamp to the side; keep everything else as it is.',
      'QUALITY: default\nMove the lamp off to one side; keep everything else as it is.',
      'QUALITY: default\nMove the lamp aside; keep everything else as it is.',
      'QUALITY: default\nMove the lamp to the left or right; keep everything else as it is.',
      'QUALITY: default\nMove the lamp to the left, aside from the table; keep everything else as it is.',
      'QUALITY: default\nMove it to the left; keep everything else as it is.',
    ];
    expect(answers.map((a) => writerScore(lamp, a).missing)).toEqual([
      [],
      [],
      ['names no side', 'a side named by no word'],
      ['names no side', 'a side named by no word'],
      ['names no side', 'a side named by no word'],
      ['names no side', 'leaves the side open'],
      [],
      ['names no lamp'],
    ]);
    expect(
      [
        [
          'writer-off-to-the-side',
          'QUALITY: default\nMove the red car to the right edge and make it dusk; keep the rest.',
        ],
        ['writer-aside', 'QUALITY: default\nMove the dog from the centre to the left; keep everything else as it is.'],
        ['writer-aside', 'QUALITY: default\nMove the dog aside to the right; keep everything else as it is.'],
      ].map(([id, a]) => writerScore(writer(id ?? ''), a ?? '').missing),
    ).toEqual([[], [], ['a side named by no word']]);
    // The short review of f532e2498: more ways to leave a side open or unnamed, a side inside another word, and a
    // look word in a request that asks for no look (no order to keep).
    const more = [
      'Move the lamp to the left or the right; keep the rest.',
      'Move the lamp left/right; keep the rest.',
      'Move the lamp to the left (or right); keep the rest.',
      'Move the lamp to whichever side is emptier, the left; keep the rest.',
      'Shift the bright lamp over toward one side; keep the rest.',
      'Move the lamp to the left, at the side of the table; keep the rest.',
      'Move the lamp from the right to the left; keep the rest.',
      'Add grime and blur, then move the lamp to the left; keep the rest.',
    ];
    expect(more.map((a) => writerScore(lamp, `QUALITY: default\n${a}`).missing)).toEqual([
      ['names no side', 'leaves the side open'],
      ['names no side', 'leaves the side open'],
      ['names no side', 'leaves the side open'],
      ['leaves the side open'],
      ['names no side', 'a side named by no word'],
      [],
      [],
      [],
    ]);
    expect(WRITER_CASES.map((c) => [c.id, c.look])).toEqual([
      ['writer-instruct', 'dirt|grit|focus|blur|photoreal|realis'],
      ['writer-correct', 'dirt|grit|focus|blur|photoreal|realis'],
      ['writer-to-the-side', undefined],
      ['writer-off-to-the-side', undefined],
      ['writer-aside', undefined],
    ]);
  });
});

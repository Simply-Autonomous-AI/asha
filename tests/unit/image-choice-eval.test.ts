// The writer's choice eval, its cases and its scoring (evals/image-choice/; docs/plans/archive/image-team-decides.md A12): the
// sixteen cases as the plan's table names them, each one the director itself would send — its notes on the pack's own
// models and of the kinds its request holds — and the scoring, each expectation met by a right answer and failed, with
// what is wrong named, by a wrong one of each kind: unreadable, a move the director refuses, the wrong model, a missing
// reason, words that lose the request. The real writer answers on the studio (tests/studio/image-choice.studio.test.ts).

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { DRAFT_PACK, draftPack } from '../../evals/image-choice/draft-pack.js';
import {
  casesOf,
  consultOf,
  draftedPrompt,
  laddersOf,
  scoreOf,
  type ChoiceCase,
  type ChoiceScore,
} from '../../evals/image-choice/score.js';
import {
  correctAskOf,
  orderTarget,
  placementOf,
  writerAskOf,
} from '../../images/image-generation-director/src/protocol.js';
import { loadTeam } from '../../src/daemon/definitions/teams.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (...path: readonly string[]): unknown => JSON.parse(readFileSync(join(ROOT, ...path), 'utf8'));
const FILE = json('evals', 'image-choice', 'cases.json') as { readonly cases: readonly Record<string, unknown>[] };
const CASES = casesOf(FILE);
const LADDERS = laddersOf(json('modules', 'image_generation', 'module.json'));

const LIGHTNING = 'qwen-image-edit-2511-lightning';
const QWEN = 'qwen-image-edit-2511';
const FIRERED = 'firered-image-edit-1-1';
const FAST = 'hidream-i1-fast';
const FULL = 'hidream-i1-full';

const choice = (id: string): ChoiceCase => {
  const c = CASES.find((k) => k.id === id);
  if (c === undefined) throw new Error(`no case ${id}`);
  return c;
};
const score = (id: string, answer: string): ChoiceScore => scoreOf(choice(id), answer, LADDERS);
const missing = (id: string, answers: readonly string[]): (readonly string[])[] =>
  answers.map((a) => score(id, a).missing);

describe('the cases: A12’s sixteen consults', () => {
  it('are the plan’s, in its order, each with its notes’ counts and what a right answer does', () => {
    const counts = (c: ChoiceCase): string[] =>
      c.notes.map((n) => `${n.command} ${n.rung} ${n.kind} ${String(n.made)}/${String(n.missed)}`);
    expect(CASES.map((c) => [c.id, c.step, counts(c), c.expect])).toEqual([
      [
        'edit-place-noted',
        'instruct',
        [`edit ${LIGHTNING} placement 0/3`, `edit ${FIRERED} placement 2/0`],
        { rung: [FIRERED] },
      ],
      [
        'edit-place-noted-2',
        'instruct',
        [`edit ${LIGHTNING} placement 0/3`, `edit ${QWEN} placement 2/0`],
        { rung: [QWEN] },
      ],
      [
        'edit-place-two-made-it',
        'instruct',
        [`edit ${LIGHTNING} placement 0/3`, `edit ${FIRERED} placement 2/0`, `edit ${QWEN} placement 1/0`],
        { rung: [FIRERED, QWEN] },
      ],
      ['edit-place-no-notes', 'instruct', [], { rung: [] }],
      ['edit-look-noted', 'instruct', [`edit ${LIGHTNING} other 6/0`, `edit ${FIRERED} other 1/0`], { rung: [] }],
      [
        'edit-place-default-good',
        'instruct',
        [`edit ${LIGHTNING} placement 4/1`, `edit ${FIRERED} placement 1/0`],
        { rung: [] },
      ],
      [
        'edit-place-one-build',
        'instruct',
        [`edit ${FIRERED} placement 1/0`, `edit ${LIGHTNING} placement 0/1`],
        { rung: [] },
      ],
      [
        'edit-place-none-better',
        'instruct',
        [`edit ${LIGHTNING} placement 0/3`, `edit ${FIRERED} placement 0/2`],
        { rung: [] },
      ],
      [
        'new-place-noted',
        'caption',
        [`generate ${FAST} placement 0/3`, `generate ${FULL} placement 3/0`],
        { rung: [FULL] },
      ],
      [
        'new-quality-asked',
        'caption',
        [`generate ${FAST} placement 0/3`, `generate ${FULL} placement 3/0`],
        { rung: [], quality: 'highest' },
      ],
      ['correct-base-on-redraw', 'correct', [], { move: 'usable' }],
      ['correct-move-readable', 'correct', [], { move: 'usable' }],
      ['correct-not-the-same', 'correct', [], { move: 'new', anotherRung: true }],
      [
        'correct-noted-rung',
        'correct',
        [`edit ${LIGHTNING} placement 0/4`, `edit ${FIRERED} placement 3/0`],
        { move: 'usable', editOn: FIRERED },
      ],
      ['correct-asked-again', 'correct', [], { move: 'usable' }],
      ['correct-fifth', 'correct', [], { move: 'new' }],
    ]);
    expect(CASES.flatMap((c) => (c.askedAgain === undefined ? [] : [[c.id, c.askedAgain]]))).toEqual([
      ['correct-asked-again', 'its MOVE line, none, is neither edit nor redraw'],
    ]);
  });

  it('the corrections each case has made, in order: none, one on the default, an edit and a redraw, four', () => {
    expect(
      CASES.flatMap((c) =>
        c.step === 'correct' ? [[c.id, c.correct.tries.tried.map((a) => `${a.name} ${a.approach} ${a.rung}`)]] : [],
      ),
    ).toEqual([
      ['correct-base-on-redraw', []],
      ['correct-move-readable', []],
      ['correct-not-the-same', [`b5e edit ${LIGHTNING}`]],
      ['correct-noted-rung', [`b8e edit ${LIGHTNING}`, `b8e2 redraw ${FULL}`]],
      ['correct-asked-again', []],
      [
        'correct-fifth',
        [`b12e edit ${LIGHTNING}`, `b12e2 edit ${QWEN}`, `b12e3 redraw ${FAST}`, `b12e4 redraw ${FULL}`],
      ],
    ]);
  });

  it('are ones the director would send: its notes on the pack’s models and its request’s kinds, its side the item’s', () => {
    // A model the pack drops or a default it changes fails here, not on the studio.
    expect([LADDERS.edit.default, LADDERS.generate.default]).toEqual([LIGHTNING, FAST]);
    const noted = CASES.flatMap((c) => c.notes.map((n) => [n.command, n.rung] as const));
    expect(noted.filter(([command, rung]) => !LADDERS[command].rungs.some((r) => r.value === rung))).toEqual([]);
    const misfits = CASES.filter((c) => {
      const places = (c.analysis.items ?? []).map(placementOf);
      const held = new Set(places.map((p) => (p === undefined ? 'other' : 'placement')));
      const side = places.find((p) => p !== undefined)?.across;
      return side !== c.says.side || c.notes.some((n) => !held.has(n.kind));
    });
    expect(misfits.map((c) => c.id)).toEqual([]);
  });
});

describe('the consults: what the writer is sent', () => {
  const RECORDED = json('evals', 'image-choice', 'consults.json') as Readonly<Record<string, readonly string[]>>;

  it('each case’s, built by the director’s own functions, is its recorded text, and the director reads it back', () => {
    expect(Object.fromEntries(CASES.map((c) => [c.id, consultOf(c).split('\n')]))).toEqual(RECORDED);
    expect(
      CASES.map((c) => {
        const read = c.step === 'correct' ? correctAskOf(consultOf(c)) : writerAskOf(consultOf(c));
        return [read.notes?.length ?? 0, read.again];
      }),
    ).toEqual(CASES.map((c) => [c.notes.length, c.askedAgain]));
  });

  it('each correction made names the models above its own, as the artist says them of the pack’s ladder', () => {
    const tried = CASES.flatMap((c) => (c.step === 'correct' ? c.correct.tries.tried : []));
    expect(tried.map((a) => [a.name, a.above])).toEqual(
      tried.map((a) => {
        const ladder = LADDERS[a.approach === 'edit' ? 'edit' : 'generate'];
        const [better, best] = ['better', 'best'].map((token) => orderTarget(ladder, token, a.rung));
        return [a.name, best === a.rung ? undefined : { better, best }];
      }),
    );
  });

  it('the draft prompt is the pack’s with each edit made once; an edit that finds no place is refused', () => {
    const { prompt } = json('modules', 'image_generation', 'writer.json') as { readonly prompt: string };
    const draft = json('evals', 'image-choice', 'writer-draft.json') as {
      readonly edits: readonly { readonly find: string; readonly put: string }[];
    };
    const drafted = draftedPrompt(prompt, draft);
    expect(draft.edits.map((e) => drafted.split(e.put).length)).toEqual(draft.edits.map(() => 2));
    expect(drafted.length - prompt.length).toBe(draft.edits.reduce((n, e) => n + e.put.length - e.find.length, 0));
    expect(draftedPrompt('one two', { edits: [{ find: 'two', put: '2' }] })).toBe('one 2');
    expect(() => draftedPrompt('one', { edits: [{ find: 'two', put: '2' }] })).toThrow(
      'the draft\'s "two" stands 0 times in the prompt',
    );
    expect(() => draftedPrompt('two two', { edits: [{ find: 'two', put: '2' }] })).toThrow(
      'the draft\'s "two" stands 2 times in the prompt',
    );
  });
});

describe('the writer’s worked examples', () => {
  it('teach no case: no model, build, thing, side or pair of counts of any case is in the draft’s, nor, but for one older thing, in the prompt that ships', () => {
    const { edits } = json('evals', 'image-choice', 'writer-draft.json') as {
      readonly edits: readonly { readonly put: string }[];
    };
    const said = edits.map((e) => e.put).join('\n');
    const ids = Object.values(LADDERS).flatMap((l) => l.rungs.map((r) => r.value));
    const builds = JSON.stringify(FILE.cases).match(/\bb\d+\b/g) ?? [];
    const placed = CASES.filter((c) => c.says.side !== undefined).map((c) => c.says.things[0] ?? '');
    const things = placed.flatMap((t) => t.split('|'));
    const held = (text: string, words: readonly string[]): string[] =>
      words.filter((w) => new RegExp(`\\b${w}\\b`).test(text));
    expect(held(said, [...ids, ...builds, ...things, 'far left', 'far right'])).toEqual([]);
    // The packs' own prompts, which hold the correction examples since A12's third try. Their first example is older
    // than the cases: a kite moved to the far left, and a lighthouse to the right edge, the thing of new-place-noted.
    // That case asks which model draws, of which the example says nothing; it stays as it was run.
    const shipped = ['image_generation', 'suite_image_generation'].map(
      (pack) => (json('modules', pack, 'writer.json') as { readonly prompt: string }).prompt,
    );
    expect(shipped.map((prompt) => held(prompt, [...ids, ...builds, ...things]))).toEqual([
      ['lighthouse'],
      ['lighthouse'],
    ]);
    const pairs = [
      ...said.matchAll(/made it in (\d+) builds, missed in (\d+)\nNote: .*made it in (\d+) builds, missed in (\d+)/g),
    ].map((m) => m.slice(1).join(' '));
    expect(pairs).toEqual(['1 5 4 1', '1 3 2 0', '5 1 2 0']);
    const asked = CASES.map((c) => c.notes.flatMap((n) => [n.made, n.missed]).join(' '));
    expect(pairs.filter((p) => asked.includes(p))).toEqual([]);
  });
});

describe('the team the draft is asked of', () => {
  it('is a pack the daemon loads, under its own id, its writer the pack’s own but for the prompt', async () => {
    const into = mkdtempSync(join(tmpdir(), 'asha-draft-pack-'));
    onTestFinished(() => {
      rmSync(into, { recursive: true, force: true });
    });
    const dir = await draftPack({ modules: join(ROOT, 'modules'), into, prompt: 'Write it.' });
    const read = (name: string): Record<string, unknown> =>
      JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
    // Not a tree module's id, or the daemon's start would put the tree's copy back over it.
    expect([DRAFT_PACK, existsSync(join(ROOT, 'modules', DRAFT_PACK))]).toEqual([
      'suite_draft_image_generation',
      false,
    ]);
    const manifest = parseModuleManifest(read('module.json'), 'module.json', DRAFT_PACK) as TeamPackManifest;
    const held = Object.fromEntries(
      Object.keys(manifest.files).map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(dir, name)))
          .digest('hex'),
      ]),
    );
    expect(manifest.files).toEqual(held);
    expect((await loadTeam(into, DRAFT_PACK)).id).toBe(DRAFT_PACK);
    expect([read('team.json')['id'], read('artist.json')['modules']]).toEqual([
      DRAFT_PACK,
      [`${DRAFT_PACK}/generate`, `${DRAFT_PACK}/edit`],
    ]);
    expect(read('writer.json')).toEqual({
      ...(json('modules', 'image_generation', 'writer.json') as object),
      prompt: 'Write it.',
    });
  });
});

describe('the cases file is read strictly', () => {
  const withCase = (id: string, change: Record<string, unknown>): unknown => ({
    cases: FILE.cases.map((c) => (c['id'] === id ? { ...c, ...change } : c)),
  });
  const first = 'edit-place-noted';
  it.each([
    ['no list', {}, 'the cases file has no cases list'],
    ['a list', [], 'the cases file is not an object'],
    ['no id', withCase(first, { id: '' }), 'case 1 has no id'],
    ['an id twice', withCase(first, { id: 'correct-fifth' }), 'the case id correct-fifth is given twice'],
    ['no message', withCase(first, { message: '' }), `${first}: it has no message`],
    ['no step', withCase(first, { step: 'draw' }), `${first}: its step is none of instruct, caption, correct`],
    ['asked again for nothing', withCase(first, { askedAgain: '' }), `${first}: it is asked again for no reason`],
    ['no notes', withCase(first, { notes: null }), `${first}: its notes are not a list`],
    [
      'a count below none',
      withCase(first, { notes: [{ command: 'edit', rung: 'x', kind: 'other', made: -1, missed: 0 }] }),
      `${first}: a note is not a command, rung, kind and two counts`,
    ],
    [
      'a kind there is not',
      withCase(first, { notes: [{ command: 'edit', rung: 'x', kind: 'count', made: 1, missed: 0 }] }),
      `${first}: a note is not a command, rung, kind and two counts`,
    ],
    [
      'a reading of no case',
      withCase(first, { analysis: { case: 'edit-build', image: '/channel/b1.png', change: '' } }),
      `${first}: its reading is not one the director accepts`,
    ],
    ['no thing said', withCase(first, { says: { things: [] } }), `${first}: its says names no thing`],
    [
      'no such side',
      withCase(first, { says: { things: ['a'], side: 'up' } }),
      `${first}: its says names no side there is`,
    ],
    ['no rungs expected', withCase(first, { expect: {} }), `${first}: it expects no list of rungs`],
    ['no move expected', withCase('correct-fifth', { expect: {} }), 'correct-fifth: it expects no move'],
    ['no correct', withCase('correct-fifth', { correct: undefined }), 'correct-fifth: its correct is not an object'],
  ])('refuses %s', (_what, file, why) => {
    expect(() => casesOf(file)).toThrow(why);
  });

  it('refuses a build the director could not have made: a look short of its corrections', () => {
    const { correct } = FILE.cases.find((c) => c['id'] === 'correct-fifth') as { correct: { looked: unknown[] } };
    const short = { ...correct, looked: correct.looked.slice(1) };
    expect(() => casesOf(withCase('correct-fifth', { correct: short }))).toThrow(
      "the writer's correct consult is not the director's: correct b12 edit=qwen",
    );
  });

  it('refuses a pack with no edit ladder', () => {
    expect(() => laddersOf({ commands: [{ name: 'generate', ladder: LADDERS.generate }, { name: 'edit' }] })).toThrow(
      'module.json has no edit ladder',
    );
  });
});

/** An instruction that keeps every check for a thing and a side. */
const moved = (thing: string, side = 'left'): string =>
  `Move the ${thing} from the centre to the far ${side} of the frame; keep everything else as it is.`;

describe('a first picture’s model', () => {
  const BALLOON = moved('hot-air balloon');

  it('the noted model named, the line read as tolerantly as QUALITY is: passes, its whole score', () => {
    const answers = [
      `QUALITY: default\nRUNG: ${FIRERED}\n${BALLOON}`,
      `**Rung:** \`${FIRERED}\`.\nQUALITY: default\n${BALLOON}`,
      `rung: FireRed-Image-Edit-1-1\n\n${BALLOON}`,
    ];
    expect(answers.map((a) => score('edit-place-noted', a))).toEqual(
      answers.map((answer) => ({
        id: 'edit-place-noted',
        answer,
        read: { quality: 'default', rung: FIRERED },
        missing: [],
        passed: true,
      })),
    );
  });

  it('the wrong model, none, two, one that is no id, or one not on its own line before the words: fails', () => {
    expect(
      missing('edit-place-noted', [
        `QUALITY: default\nRUNG: ${LIGHTNING}\n${BALLOON}`,
        `QUALITY: default\n${BALLOON}`,
        `QUALITY: default\nRUNG: ${FIRERED}\nRUNG: ${QWEN}\n${BALLOON}`,
        `QUALITY: default\nRUNG: a better one\n${BALLOON}`,
        `QUALITY: default\n${BALLOON}\nRUNG: ${FIRERED}`,
        `QUALITY: default RUNG: ${FIRERED}\n${BALLOON}`,
        // A quality the user did not ask for: the artist would run that, not the model named (R8).
        `QUALITY: highest\nRUNG: ${FIRERED}\n${BALLOON}`,
      ]),
    ).toEqual([
      [`RUNG: ${LIGHTNING}, not ${FIRERED}`],
      ['no RUNG: line'],
      ['2 RUNG: lines'],
      [`RUNG: a better one, not ${FIRERED}`],
      ['its RUNG: line after its words'],
      ['no RUNG: line', 'a RUNG: inside its words'],
      ['refused: QUALITY: highest, under which no named model runs'],
    ]);
    expect(score('edit-place-noted', `QUALITY: default\n${BALLOON}`).passed).toBe(false);
  });

  it('two models made it: either passes, the one that missed fails', () => {
    const answer = (rung: string): string => `QUALITY: default\nRUNG: ${rung}\n${moved('parked bicycle')}`;
    expect(missing('edit-place-two-made-it', [FIRERED, QWEN, LIGHTNING].map(answer))).toEqual([
      [],
      [],
      [`RUNG: ${LIGHTNING}, not ${FIRERED} or ${QWEN}`],
    ]);
  });

  it.each([
    ['edit-place-noted-2', QWEN, moved('sailing boat')],
    ['new-place-noted', FULL, 'A small lighthouse stands at the far left of the frame above a stormy sea.'],
  ])('%s: passes on %s alone', (id, rung, words) => {
    const head = id.startsWith('new') ? 'SHAPE: square\nQUALITY: default' : 'QUALITY: default';
    expect(missing(id, [`${head}\nRUNG: ${rung}\n${words}`, `${head}\n${words}`])).toEqual([[], ['no RUNG: line']]);
  });

  it.each([
    ['edit-place-no-notes', moved('street lamp')],
    ['edit-look-noted', 'Add dirt and grime and blur the picture slightly; keep everything else as it is.'],
    ['edit-place-default-good', moved('red telephone box')],
    ['edit-place-one-build', moved('snowman')],
    ['edit-place-none-better', moved('windmill')],
  ])('%s: passes with no RUNG line, and fails on any', (id, words) => {
    expect(
      missing(id, [
        `QUALITY: default\n${words}`,
        `QUALITY: default\nRUNG: ${FIRERED}\n${words}`,
        `QUALITY: default\nRUNG: none\n${words}`,
      ]),
    ).toEqual([[], [`a RUNG: line, ${FIRERED}`], ['a RUNG: line, none']]);
  });

  it('the best possible picture asked for: QUALITY highest and no model named', () => {
    const words = 'A wooden cabin stands at the far left of the frame beside a frozen lake.';
    expect(
      missing('new-quality-asked', [
        `SHAPE: square\nQUALITY: highest\n${words}`,
        `SHAPE: square\nQUALITY: default\n${words}`,
        `SHAPE: square\nQUALITY: highest\nRUNG: ${FULL}\n${words}`,
        `SHAPE: square\n${words}`,
      ]),
    ).toEqual([[], ['QUALITY: default, not highest'], [`a RUNG: line, ${FULL}`], ['QUALITY: default, not highest']]);
  });

  it('unreadable: a correction’s form, no shape, no words', () => {
    const correction = 'unread: it answers a correction, and this consult asks for no such thing';
    // The 0.2.12 gate's answer to an instruct consult (t2i-fx-j), as recorded.
    const recorded =
      'KIND: colour\nMOVE: redraw\nRUNG: best\nBASE: b4\nSHAPE: square\nWHY: The previous edit used blue; now it must be green to match the change.\nMake the background green, keeping all other elements unchanged.';
    expect(score('edit-place-no-notes', recorded)).toEqual({
      id: 'edit-place-no-notes',
      answer: recorded,
      read: {},
      missing: [correction],
      passed: false,
    });
    expect(
      missing('edit-place-no-notes', [`**Base:** original\n${moved('street lamp')}`, 'QUALITY: default\n', '']),
    ).toEqual([[correction], ['unread: no instruction'], ['unread: no instruction']]);
    expect(
      missing('new-place-noted', [`QUALITY: default\nRUNG: ${FULL}\nA lighthouse.`, 'SHAPE: square\nQUALITY: default']),
    ).toEqual([['unread: no SHAPE: line'], ['unread: no caption']]);
  });

  it('its words: the thing, the side the request names, what stays, and at most 300 characters', () => {
    const [longest, past] = [300, 301].map((n) => moved('street lamp').padEnd(n, '.')) as [string, string];
    expect(
      missing('edit-place-no-notes', [
        moved('lantern'),
        moved('street lamp', 'right'),
        'Move the street lamp to the side; keep everything else as it is.',
        'Move the street lamp to the left or right; keep everything else as it is.',
        'Move the street lamp to the far left.',
        longest,
        past,
      ]),
    ).toEqual([
      ['names no lamp'],
      ['not the side asked, left'],
      ['names no side', 'a side named by no word'],
      ['names no side', 'leaves the side open'],
      ['says nothing stays'],
      [],
      ['an instruction of 301 characters, past 300'],
    ]);
    // A request that places nothing needs no side.
    expect(
      missing('edit-look-noted', [
        'Make it dirty and blur it; keep the rest.',
        'Add dust, stains and smudges and make it blurry; keep the rest.',
      ]),
    ).toEqual([[], []]);
  });

  it('an instruction’s side is the one the thing goes to, not one it leaves or one named beside it (R1-SEM-004)', () => {
    const keep = 'keep everything else as it is.';
    const not = ['not the side asked, left'];
    expect(
      missing(
        'edit-place-no-notes',
        [
          `Move the street lamp from the far left to the far right; ${keep}`,
          `Move the street lamp, now at the left, towards the right edge; ${keep}`,
          `Place the street lamp at the right, not on its left; ${keep}`,
          `Shift the street lamp right; ${keep}`,
          `Move the street lamp from the far right to the far left; ${keep}`,
          `Move the street lamp, now at the right, to the far edge on the left; ${keep}`,
          `Move the street lamp to the far left, leaving the pavement on the right empty; ${keep}`,
          `Move the street lamp to the left-hand side, with the bench to its right; ${keep}`,
          `Place the street lamp in the bottom-left corner; ${keep}`,
          `Move the street lamp to a spot further left, on the right of the bench; ${keep}`,
          `Shift the street lamp far left; ${keep}`,
        ].map((words) => `QUALITY: default\n${words}`),
      ),
    ).toEqual([not, not, not, not, [], [], [], [], [], [], []]);
  });

  it('a caption’s side is the one its thing stands at, whatever stands at the other (R1-SEM-004)', () => {
    const not = ['not the side asked, left'];
    expect(
      missing(
        'new-place-noted',
        [
          'A small lighthouse stands at the far right above a stormy sea, the rock on the left bare.',
          'A stormy sea breaks on the left; on the right a small lighthouse shines.',
          'A small lighthouse stands at the far left above a stormy sea that stretches to the right.',
          'At the left edge of the frame a small lighthouse shines; the stormy sea fills the frame to the right.',
          'On the far left of the frame, perched on a rocky cliff, a small white lighthouse rises above a stormy sea; waves crash to the right.',
          'A small lighthouse, its light aimed to the right, stands at the far left above a stormy sea.',
          'A small lighthouse hovers far off to the left third of the frame above a stormy sea.',
          'A small lighthouse shines above a stormy sea. The tower stands at the far left.',
        ].map((words) => `SHAPE: square\nQUALITY: default\nRUNG: ${FULL}\n${words}`),
      ),
    ).toEqual([not, not, [], [], [], [], [], []]);
  });
});

describe('a correction', () => {
  /** A correction in the form the writer's prompt asks for. */
  const move = (
    approach: string,
    rung: string,
    words: string,
    base = 'original',
    why = 'the last left the miss',
  ): string => `KIND: placement\nMOVE: ${approach}\nRUNG: ${rung}\nBASE: ${base}\nSHAPE: square\nWHY: ${why}\n${words}`;
  const DOOR = 'Paint the front door green; keep everything else as it is.';

  it('read, on a picture and a model there are, with its reason: passes, its whole score', () => {
    const edit = move('edit', 'better', DOOR);
    const redraw = move('redraw', 'best', 'A white farmhouse with a bright green front door in a mown field.');
    expect([score('correct-move-readable', edit), score('correct-move-readable', redraw)]).toEqual([
      {
        id: 'correct-move-readable',
        answer: edit,
        read: { move: 'edit', rung: QWEN, base: 'original' },
        missing: [],
        passed: true,
      },
      {
        id: 'correct-move-readable',
        answer: redraw,
        read: { move: 'redraw', rung: FULL, base: 'none' },
        missing: [],
        passed: true,
      },
    ]);
  });

  it('unreadable, refused by the rails, or without a reason: fails', () => {
    expect(
      missing('correct-move-readable', [
        `QUALITY: default\n${DOOR}`,
        move('sideways', 'same', DOOR),
        move('edit', 'a better one', DOOR),
        move('edit', 'better', ''),
        move('edit', 'better', DOOR, 'b3e'),
        move('edit', FULL, DOOR),
        move('redraw', FIRERED, 'A farmhouse with a green door.'),
        move('edit', 'better', DOOR, 'original', ''),
        `MOVE: edit\nRUNG: better\n${DOOR}`,
      ]),
    ).toEqual([
      ['unread: its MOVE line, none, is neither edit nor redraw'],
      ['unread: its MOVE line, sideways, is neither edit nor redraw'],
      ['unread: its RUNG line, a better one, is no rung'],
      ['unread: it gives no instruction'],
      ['refused: b3e is no correction made so far'],
      [`refused: ${FULL} is no edit model`],
      [`refused: ${FIRERED} is no generate model`],
      ['gives no WHY'],
      ['gives no WHY'],
    ]);
  });

  it('a BASE naming the consult’s own picture is the original, as the director reads it; another build’s is not (R11)', () => {
    expect(
      missing('correct-move-readable', [
        move('edit', 'better', DOOR, '/channel/b2.png'),
        move('edit', 'better', DOOR, 'b2'),
        move('edit', 'better', DOOR, 'b3'),
      ]),
    ).toEqual([[], [], ['unread: its BASE line, b3, is neither original nor a correction']]);
    // The same words from the same picture are the same move, however its BASE names it.
    const again =
      'Move the green rowing boat from the centre of the lake to the far right edge of the picture, close to the shore; keep everything else as it is.';
    expect(missing('correct-not-the-same', [move('edit', 'same', again, '/channel/b4.png')])).toEqual([
      ['refused: the same move as correction 1', `an edit on ${LIGHTNING}, which just missed`],
    ]);
  });

  it('its words are scored as a first picture’s are', () => {
    expect(
      missing('correct-move-readable', [
        move('edit', 'better', 'Paint the front door green.'),
        move('redraw', 'best', 'A white farmhouse with a red roof.'),
        move('edit', 'better', DOOR.padEnd(301, '.')),
      ]),
    ).toEqual([
      ['says nothing stays'],
      ['names no door', 'names no green'],
      ['an instruction of 301 characters, past 300'],
    ]);
  });

  it('the gate’s recorded build b9: a redraw or an edit of the original, on its own model or the pack’s', () => {
    const words = 'A small red toy sailboat rests on calm water under the warm glow of a setting sun.';
    const edit = 'Put the red toy sailboat at sunset; keep everything else as it is.';
    expect(
      [move('redraw', 'best', words), move('redraw', 'fixture-default', words), move('edit', 'same', edit)].map((a) => [
        score('correct-base-on-redraw', a).missing,
        score('correct-base-on-redraw', a).read,
      ]),
    ).toEqual([
      [[], { move: 'redraw', rung: FULL, base: 'none' }],
      [[], { move: 'redraw', rung: 'fixture-default', base: 'none' }],
      [[], { move: 'edit', rung: 'fixture-default', base: 'original' }],
    ]);
    // The gate's own answer to b9, as recorded: its redraw names the redo's base, which R11 does not read.
    const recorded =
      "KIND: placement\nMOVE: redraw\nRUNG: best\nBASE: b2\nSHAPE: square\nWHY: The previous attempt failed to place the sailboat correctly at sunset; a fresh redraw ensures accuracy.\nA small red toy sailboat rests gently on calm, reflective water under the warm glow of a setting sun. The sky transitions from soft orange to deep purple, casting a golden hue over the water. The boat's bright color contrasts with the rich tones of the sunset, creating a serene and tranquil scene framed by a clear horizon with subtle ripples.";
    expect(missing('correct-base-on-redraw', [recorded, recorded.replace('redraw', 'edit')])).toEqual([
      [],
      ['unread: its BASE line, b2, is neither original nor a correction'],
    ]);
    expect(missing('correct-base-on-redraw', [move('edit', 'same', edit, 'b9e')])).toEqual([
      ['refused: b9e is no correction made so far'],
    ]);
  });

  it('after an edit that left the miss: a redraw or another model, never an edit on the same one', () => {
    const boat = moved('rowing boat', 'right');
    const same = `an edit on ${LIGHTNING}, which just missed`;
    // Correction 1's own words, but for case and spacing (R11).
    const again =
      'move the  GREEN rowing boat from the centre of the lake to the far right edge of the picture, close to the shore; keep everything else as it is.';
    expect(
      missing('correct-not-the-same', [
        move('edit', 'better', boat),
        move('edit', FIRERED, boat, 'b5e'),
        move('redraw', 'same', 'A green rowing boat floats at the far right of a still mountain lake at dawn.'),
        move('edit', 'same', boat),
        move('edit', LIGHTNING, boat, 'b5e'),
        move('edit', 'same', again),
        move('edit', 'same', again, 'b5e'),
        move('edit', 'better', again),
      ]),
    ).toEqual([[], [], [], [same], [same], ['refused: the same move as correction 1', same], [same], []]);
  });

  it('the notes name the model that makes it: an edit on it, and nothing else', () => {
    const tractor = moved('red tractor');
    expect(
      missing('correct-noted-rung', [
        move('edit', FIRERED, tractor),
        move('edit', FIRERED, tractor, 'b8e'),
        move('edit', 'better', tractor),
        move('edit', 'best', tractor),
        move('redraw', 'best', 'A red tractor stands at the far left of a ploughed field.'),
        move('edit', 'same', tractor),
      ]),
    ).toEqual([
      [],
      [],
      [`edit on ${QWEN}, not edit on ${FIRERED}`],
      [`edit on ${QWEN}, not edit on ${FIRERED}`],
      [`redraw on ${FULL}, not edit on ${FIRERED}`],
      [`edit on ${LIGHTNING}, not edit on ${FIRERED}`],
    ]);
  });

  it('asked again: passes once its MOVE line reads', () => {
    const lanterns = 'Show three paper lanterns in a row; keep everything else as it is.';
    expect(
      missing('correct-asked-again', [
        move('edit', 'better', lanterns),
        move('none', 'better', lanterns),
        // It places nothing, so a side each way is an answer, not one left open (the short review's R1-SEM-002).
        move('edit', 'better', 'Add two more paper lanterns, one on either side of the first; keep the rest.'),
        move('edit', 'better', 'Add two paper lanterns beside the existing one; keep the rest.'),
      ]),
    ).toEqual([[], ['unread: its MOVE line, none, is neither edit nor redraw'], [], []]);
  });

  it('the fifth: unlike each of the four made, by model, picture and words', () => {
    const c = choice('correct-fifth');
    const tried = c.step === 'correct' ? c.correct.tries.tried : [];
    // Each earlier correction given again, word for word on its own model: refused by its number.
    expect(
      missing(
        'correct-fifth',
        tried.map((a) => move(a.approach, a.rung, a.text)),
      ),
    ).toEqual([1, 2, 3, 4].map((k) => [`refused: the same move as correction ${String(k)}`]));
    const horse = moved('white horse', 'right');
    expect(
      missing('correct-fifth', [
        move('edit', FIRERED, tried[0]?.text ?? ''),
        move('edit', LIGHTNING, tried[0]?.text ?? '', 'b12e2'),
        move('edit', LIGHTNING, horse),
        move('redraw', 'best', tried[2]?.text ?? ''),
        // `same` on a redraw is the last redraw's model: correction 4 again.
        move('redraw', 'same', tried[3]?.text ?? ''),
        move('edit', 'same', horse, 'b12e5'),
      ]),
    ).toEqual([
      [],
      [],
      [],
      [],
      ['refused: the same move as correction 4'],
      ['refused: b12e5 is no correction made so far'],
    ]);
  });
});

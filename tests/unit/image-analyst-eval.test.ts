// The analyst's eval, its cases and its scoring (evals/image-analyst/score.ts; docs/plans/archive/image-generation.md A26):
// the committed cases file read whole — A26's 30 cases, six of each kind, ten ambiguous with a reason, and R32's eight
// of "another model", six of them ambiguous or near misses (A29) — each history its
// builds' records rendered by the director's own recordLine, each IMAGE or BASE one its channel holds — each refusal of
// the reader by its exact message, and the scoring of answers as the user gets them: the director's reader, then a
// redo corrected from the case's records and an edit from its image and the history's builds as the director corrects
// them (R28 as amended after the A26 runs of 2026-11-05), the third run's five misses among them;
// CASE exactly, IMAGE as the director's /channel path, BASE as its build's name, CHANGE by whether it is none, a redo's
// MODEL by whether it is other, a REASON line ignored (R33), a parameter scored only where the case is right, and the
// bar — every case and every parameter (R33: the owner's 100 %, A26's nine in ten withdrawn) — on the totals. The real
// analyst runs on the studio (tests/studio/image-analyst.studio.test.ts).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { analysisLines, analystAsk, recordLine } from '../../images/image-generation-director/src/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import {
  itemsScore,
  casesOf,
  consultOf,
  scoreOf,
  totalsOf,
  type AnalystCase,
  type CaseBuild,
  type Score,
} from '../../evals/image-analyst/score.js';

const FILE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'evals', 'image-analyst', 'cases.json'), 'utf8'),
) as { cases: Record<string, unknown>[] };

/** A26's counts, written out: the cases, each kind's, the ambiguous. */
const ALL = 30;
const EACH = 6;
const AMBIGUOUS_N = 10;
/** R32's family, written out: its cases and its ambiguous ones; with A26's, the file's whole, the bar (R33). */
const ANOTHER_N = 8;
const ANOTHER_AMBIGUOUS_N = 6;
/** R28's placement family (as amended 2026-12-07), written out: three requests of several parts, each scored by items. */
const PLACEMENT_N = 3;
const FILE_N = ALL + ANOTHER_N + PLACEMENT_N;
const SECOND = 1;

/** A scoring case's channel: b1 drawn, b2 the user's edit of it, b2e the critic's correction of b2. */
const MUG: CaseBuild = { build: 'b1', command: 'generate', line: 'b1: drawn from scratch — caption: A mug.' };
const RED: CaseBuild = { build: 'b2', command: 'edit', line: 'b2: made by editing b1 — instruction: Make it red.' };
const GLOSS: CaseBuild = { build: 'b2e', command: 'edit', line: 'b2e: the critic’s correction of b2' };
const UPLOAD = '/channel/upload-0123456789abcdef/mug.png';

/** A case of the file, with its fields replaced. */
const withCase = (at: number, over: Record<string, unknown>): unknown => ({
  cases: FILE.cases.map((c, i) => (i === at ? { ...c, ...over } : c)),
});
/** The file with one case's expected reading replaced, by its id. */
const withExpect = (id: string, expect: unknown): unknown =>
  withCase(
    FILE.cases.findIndex((c) => c['id'] === id),
    { expect },
  );

describe('the cases file (A26)', () => {
  it('holds A26’s 30 cases, six of each kind, ten ambiguous, and R32’s eight, six ambiguous; each consult the director’s own from its records', () => {
    const cases = casesOf(FILE);
    const a26 = cases.filter((c) => c.family === undefined);
    const another = cases.filter((c) => c.family === 'another-model');
    expect([
      a26.length,
      ['new', 'edit-build', 'edit-upload', 'redo-generate', 'redo-edit'].map(
        (k) => a26.filter((c) => c.expect.case === k).length,
      ),
      a26.filter((c) => c.ambiguous !== undefined).length,
      another.length,
      another.filter((c) => c.ambiguous !== undefined).length,
      // Five of R32's eight are redos on another model, and three near misses: a named model, a new picture, an edit.
      another.map((c) => [c.expect.case, 'model' in c.expect ? c.expect.model : '-']),
    ]).toEqual([
      ALL,
      [EACH, EACH, EACH, EACH, EACH],
      AMBIGUOUS_N,
      ANOTHER_N,
      ANOTHER_AMBIGUOUS_N,
      [
        ['redo-generate', 'other'],
        ['redo-edit', 'other'],
        ['redo-generate', 'other'],
        ['redo-generate', '-'],
        ['new', '-'],
        ['edit-build', '-'],
        ['redo-generate', 'other'],
        ['redo-generate', 'other'],
      ],
    ]);
    const records = FILE.cases.map((c) => c['history'] as Record<string, unknown>[]);
    expect(cases.map(consultOf)).toEqual(
      cases.map((c, i) =>
        analystAsk({
          attached: c.attached,
          history: (records[i] ?? []).map((r) => {
            const read = recordLine(`${String(r['build'])}.json`, JSON.stringify(r));
            return read.ok ? read.line : read.reason;
          }),
          uploads: c.uploads,
          message: c.message,
        }),
      ),
    );
  });

  // Written out once in full: the consult of edit-build-3 (the critic's b1e the picture the user was shown) and of
  // edit-upload-5 (an image attached, b1 in the history), the two patterns the A26 run of 2026-11-05 missed.
  it('gives edit-build-3’s and edit-upload-5’s consults exactly', () => {
    const cases = casesOf(FILE);
    const consult = (id: string): string => consultOf(cases.find((c) => c.id === id) as AnalystCase);
    expect([consult('edit-build-3'), consult('edit-upload-5')]).toEqual([
      [
        'classify',
        "History, the channel's builds, newest first:",
        "b1e: the critic's correction of b1, made by editing b1 — instruction: Make the fox larger in the frame. — this is the picture the user was shown for b1",
        'b1: drawn from scratch — caption: A red fox stands in fresh snow at dusk, small in a wide frame, soft blue light. — the user asked: draw a red fox in the snow',
        'The first build, the oldest listed: b1',
        'Uploaded images in this channel: none',
        'Attached to this message: none',
        'Classify this request: make the fox look at the camera',
      ].join('\n'),
      [
        'classify',
        "History, the channel's builds, newest first:",
        'b1: drawn from scratch — caption: A ceramic coffee mug with a deep blue glaze stands on a pale oak table, softly lit, on a plain grey background. — the user asked: draw a blue ceramic mug on a wooden table',
        'Uploaded images in this channel:',
        UPLOAD,
        `Attached to this message: ${UPLOAD} — the user sent this image with the request below`,
        'Classify this request: make the glaze red',
      ].join('\n'),
    ]);
  });

  it('refuses each malformed file, naming the case and what is wrong', () => {
    const refusals: readonly (readonly [unknown, string])[] = [
      [{}, 'the cases file has no cases list'],
      [{ cases: [3] }, 'case 1 is not an object'],
      [withCase(0, { id: '' }), 'case 1 has no id'],
      [withCase(0, { message: '' }), 'new-1 has no message'],
      [withCase(0, { expect: null }), 'new-1 has no expected reading'],
      [
        withCase(0, { expect: { case: 'paint' } }),
        "new-1: its expected reading is not one the director accepts: the analyst's CASE line, paint, is none of new, edit-build, edit-upload, redo-generate, redo-edit",
      ],
      [withCase(0, { ambiguous: '' }), 'new-1: its ambiguous reading names no reason'],
      [withCase(0, { history: 'b1' }), "new-1's history is not a list"],
      [withCase(0, { history: [1] }), "new-1's history entry 1 is not an object"],
      [withCase(0, { history: [{ build: 'b1.json' }] }), "new-1's history entry 1 names no build (b<n> or b<n>e)"],
      [
        withCase(0, { history: [{ build: 'b1', command: 'generate', pipeline: 'z-image' }] }),
        "new-1's history entry 1, b1, is no record the director reads: it has no prompt",
      ],
      [withCase(0, { attached: 'x' }), "new-1's attached is not a list of strings"],
      [withCase(0, { uploads: null }), "new-1's uploads is not a list of strings"],
      [
        withExpect('edit-build-1', { case: 'edit-build', image: '/channel/b9.png', change: 'red' }),
        'edit-build-1: its IMAGE /channel/b9.png is no build in its history',
      ],
      [
        withExpect('edit-upload-1', { case: 'edit-upload', image: UPLOAD, change: 'blue' }),
        `edit-upload-1: its IMAGE ${UPLOAD} is none of its uploads`,
      ],
      [
        withExpect('redo-generate-1', { case: 'redo-generate', base: 'b2', change: 'x' }),
        'redo-generate-1: its BASE b2 is no generate in its history',
      ],
      [
        withExpect('redo-edit-1', { case: 'redo-edit', base: 'b1', change: 'x' }),
        'redo-edit-1: its BASE b1 is no edit in its history',
      ],
      [withCase(SECOND, { id: 'new-1' }), 'the case id new-1 is given twice'],
      [{ cases: FILE.cases.slice(SECOND) }, 'the file does not hold 6 cases of new'],
      [withCase(0, { ambiguous: 'why' }), 'the file holds 11 ambiguous cases, not 10'],
      [withCase(0, { family: 'other' }), 'new-1: its family is none of another-model, placement'],
      [withCase(0, { family: 'placement' }), 'new-1: a placement case names no items'],
      [withCase(0, { items: [] }), 'new-1: its items are not a list of word groups'],
      [withCase(0, { items: [[]] }), 'new-1: an item group of no words'],
      [withCase(0, { items: [['fox']] }), 'new-1: its expected items do not hold its word groups'],
      [
        { cases: FILE.cases.filter((c) => c['id'] !== 'placement-2') },
        'the file holds 2 placement cases, fewer than 3',
      ],
      [
        {
          cases: FILE.cases.filter(
            (c) => c['id'] !== 'another-model-1' && c['id'] !== 'another-model-2' && c['id'] !== 'another-model-4',
          ),
        },
        'the file holds 5 cases of another model, fewer than 6',
      ],
      [
        {
          cases: FILE.cases.map((c) =>
            ['another-model-3', 'another-model-4', 'another-model-5'].includes(String(c['id']))
              ? { ...c, ambiguous: undefined }
              : c,
          ),
        },
        'the file holds 3 ambiguous cases of another model, fewer than 4',
      ],
    ];
    expect(
      refusals.map(([json]) => {
        try {
          casesOf(json);
          return 'read';
        } catch (error) {
          return (error as Error).message;
        }
      }),
    ).toEqual(refusals.map(([, why]) => why));
  });
});

describe('the scoring (A26), as the user gets it', () => {
  const edit: AnalystCase = {
    id: 'e',
    attached: [],
    history: [GLOSS, RED, MUG],
    uploads: [],
    message: 'make it red',
    expect: { case: 'edit-build', image: '/channel/b2.png', change: 'red' },
  };
  const redo: AnalystCase = { ...edit, id: 'r', expect: { case: 'redo-edit', base: 'b2', change: 'none' } };
  const fresh: AnalystCase = { ...edit, id: 'n', expect: { case: 'new' } };
  /** The answers, each scored against its case. */
  const answers: readonly (readonly [AnalystCase, string])[] = [
    [edit, 'CASE: edit-build\nIMAGE:  /channel/b2.png \nCHANGE: the glaze red'],
    // IMAGE by the build's name, as the prompt asks, is the same /channel path.
    [edit, 'CASE: edit-build\nIMAGE: b2\nCHANGE: none'],
    [edit, 'CASE: edit-build\nIMAGE: b2e.png\nCHANGE: red'],
    // A critic's correction the history does not hold, where it holds the build, is the build: b1, not the b2 expected.
    [edit, 'CASE: edit-build\nIMAGE: b1e\nCHANGE: red'],
    // Neither b5e nor b5: not corrected; the director would refuse it.
    [edit, 'CASE: edit-build\nIMAGE: b5e\nCHANGE: red'],
    // The image's kind is the case's: a build's image is an edit-build.
    [edit, 'CASE: edit-upload\nIMAGE: b2\nCHANGE: red'],
    [redo, '**CASE:** Redo-Edit\nBASE: b2\nCHANGE: NONE'],
    // An IMAGE line on a redo is left unread: BASE decides it.
    [redo, 'CASE: redo-edit\nIMAGE: b9\nBASE: b2\nCHANGE: none'],
    // The record's kind: b2 is an edit, so a redo-generate of it is a redo-edit.
    [redo, 'CASE: redo-generate\nBASE: /channel/b2.json\nCHANGE: none'],
    // The user's own edit: b2e, which the message does not name, is b2 ...
    [redo, 'CASE: redo-edit\nBASE: b2e\nCHANGE: green'],
    // ... unless the message names it.
    [{ ...redo, message: 'redo b2e, but green' }, 'CASE: redo-edit\nBASE: b2e\nCHANGE: none'],
    // b1 is a generate: a redo-edit of it is a redo-generate, which is not the case expected.
    [redo, 'CASE: redo-edit\nBASE: b1\nCHANGE: none'],
    // A build the history does not hold is not corrected; the director would refuse it.
    [redo, 'CASE: redo-edit\nBASE: b9\nCHANGE: none'],
    [fresh, 'CASE: new'],
    [fresh, 'CASE: edit-build\nIMAGE: /channel/b2.png\nCHANGE: red'],
    [fresh, 'It is a new picture.'],
  ];

  it('scores CASE exactly, IMAGE by its path, BASE by its build after the director’s corrections, CHANGE by none', () => {
    const kind = 'director.redo_kind_from_record';
    const own = 'director.redo_base_user_edit';
    const shown = 'director.image_build_shown';
    const imageKind = 'director.edit_kind_from_image';
    expect(answers.map(([c, answer]) => scoreOf(c, answer))).toEqual(
      [
        { id: 'e', parsed: true, case: true, image: true, change: true },
        { id: 'e', parsed: true, case: true, image: true, change: false },
        { id: 'e', parsed: true, case: true, image: false, change: true },
        { id: 'e', parsed: true, corrected: [shown], case: true, image: false, change: true },
        { id: 'e', parsed: true, case: true, image: false, change: true },
        { id: 'e', parsed: true, corrected: [imageKind], case: true, image: true, change: true },
        { id: 'r', parsed: true, case: true, base: true, change: true, model: true },
        { id: 'r', parsed: true, case: true, base: true, change: true, model: true },
        { id: 'r', parsed: true, corrected: [kind], case: true, base: true, change: true, model: true },
        { id: 'r', parsed: true, corrected: [own], case: true, base: true, change: false, model: true },
        { id: 'r', parsed: true, case: true, base: false, change: true, model: true },
        { id: 'r', parsed: true, corrected: [kind], case: false },
        { id: 'r', parsed: true, case: true, base: false, change: true, model: true },
        { id: 'n', parsed: true, case: true },
        { id: 'n', parsed: true, case: false },
        {
          id: 'n',
          parsed: false,
          why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: It is a new picture.",
          case: false,
        },
      ].map((s, i) => ({ ...s, answer: answers[i]?.[1] })),
    );
  });

  // The studio's third A26 run, 2026-11-05 (dd6bd96d, the analyst thinking): CASE 28 of 30, its five misses these
  // exact answers — each now right as the director takes it.
  it('scores the third A26 run’s five misses right, each as the director takes it, with the events it logs', () => {
    const cases = casesOf(FILE);
    const of = (id: string): AnalystCase => cases.find((c) => c.id === id) as AnalystCase;
    const misses: readonly (readonly [string, string])[] = [
      ['edit-build-1', 'CASE: edit-build\nIMAGE: b1e\nCHANGE: red glaze'],
      ['edit-build-5', 'CASE: edit-build\nIMAGE: b3e\nCHANGE: brighter'],
      ['edit-build-6', 'CASE: edit-build\nIMAGE: b2e\nCHANGE: steam rising from the mug'],
      [
        'edit-upload-4',
        'CASE: edit-build\nIMAGE: /channel/upload-0123456789abcdef/mug.png\nCHANGE: turn into a watercolour painting',
      ],
      ['redo-edit-2', 'CASE: redo-edit\nIMAGE: b3\nBASE: b3\nCHANGE: dimmer instead of warm glow'],
    ];
    const shown = ['director.image_build_shown'];
    expect(misses.map(([id, answer]) => scoreOf(of(id), answer))).toEqual(
      [
        { id: 'edit-build-1', corrected: shown, image: true },
        { id: 'edit-build-5', corrected: shown, image: true },
        { id: 'edit-build-6', corrected: shown, image: true },
        { id: 'edit-upload-4', corrected: ['director.edit_kind_from_image'], image: true },
        { id: 'redo-edit-2', base: true, model: true },
      ].map((s, i) => ({ ...s, answer: misses[i]?.[1], parsed: true, case: true, change: true })),
    );
  });

  // Release 0.2.11's gate at c437a922f: the fixture suite's analyst wrote a build's picture into an upload's folder.
  it('scores an upload named as a history build’s picture no upload holds as that build, logging director.upload_named_build', () => {
    const c = casesOf(FILE).find((k) => k.id === 'edit-build-6') as AnalystCase;
    const answers = [
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/b2.png\nCHANGE: steam rising from the mug',
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/b3.png\nCHANGE: steam rising from the mug',
    ];
    expect(answers.map((answer) => scoreOf(c, answer))).toEqual([
      {
        id: 'edit-build-6',
        answer: answers[0],
        parsed: true,
        corrected: ['director.upload_named_build'],
        case: true,
        image: true,
        change: true,
      },
      { id: 'edit-build-6', answer: answers[1], parsed: true, case: false },
    ]);
  });

  // The studio's six misses at ea2023b8 (evals/image-analyst/results/ea2023b8…/results.json, CASE 35 of 38), each
  // answer byte for byte as the studio wrote it, FACT and REASON lines included (A32): the director settles four — an
  // attached image taken over a named build, a MODEL: other with no word on a model dropped — and two stay wrong as
  // the director takes them, settled instead by the consult (R35's oldest line) and the analyst's prompt.
  it("scores the misses at ea2023b8, as the studio wrote them, through the director's corrections, with the events it logs (R35; A32)", () => {
    const cases = casesOf(FILE);
    const of = (id: string): AnalystCase => cases.find((c) => c.id === id) as AnalystCase;
    const answers: readonly (readonly [string, string])[] = [
      [
        'edit-upload-2',
        [
          'FACT_NEWEST_PICTURE: b2: a mug with red glaze',
          'FACT_ATTACHED: /channel/upload-0123456789abcdef/mug.png',
          'FACT_POINTING_WORDS: it',
          'FACT_REQUEST_DOES: changes a picture as it stands',
          'FACT_MODEL_WORDS: no model mentioned',
          'REASON: It refers to the mug in b2, and adding steam changes its current state without altering its subject.',
          'CASE: edit-build',
          'IMAGE: b2',
          'CHANGE: steam rising from it',
        ].join('\n'),
      ],
      [
        'edit-upload-5',
        [
          'FACT_NEWEST_PICTURE: b1: A ceramic coffee mug with a deep blue glaze',
          'FACT_ATTACHED: /channel/upload-0123456789abcdef/mug.png',
          'FACT_POINTING_WORDS: the glaze',
          'FACT_REQUEST_DOES: changes a picture as it stands',
          'FACT_MODEL_WORDS: no model mentioned',
          "REASON: The request asks to change the glaze's color from blue to red in the existing picture b1, which is what 'make the glaze red' implies.",
          'CASE: edit-build',
          'IMAGE: b1',
          'CHANGE: the glaze red',
        ].join('\n'),
      ],
      [
        'redo-generate-3',
        [
          'FACT_NEWEST_PICTURE: b2: a mug with red glaze',
          'FACT_ATTACHED: none',
          'FACT_POINTING_WORDS: the same mug as b1',
          'FACT_REQUEST_DOES: changes a picture as it stands',
          'FACT_MODEL_WORDS: no model mentioned',
          'REASON: The request refers to the mug from b1, which is the base for b2, and asks to change its glaze to green, altering the existing picture.',
          'CASE: edit-build',
          'IMAGE: b1',
          'CHANGE: green glaze',
        ].join('\n'),
      ],
      [
        'redo-edit-3',
        [
          'FACT_NEWEST_PICTURE: b3: a mug with a spoon',
          'FACT_ATTACHED: none',
          'FACT_POINTING_WORDS: the spoon edit',
          'FACT_REQUEST_DOES: makes an earlier picture or edit over',
          'FACT_MODEL_WORDS: another model, none named',
          "REASON: The spoon edit is the user's own b3, not the critic's b3e, and its line says made by editing; a fork replaces the spoon, which is a change.",
          'CASE: redo-edit',
          'BASE: b3',
          'CHANGE: a fork instead of a spoon',
          'MODEL: other',
        ].join('\n'),
      ],
      [
        'redo-edit-5',
        [
          'FACT_NEWEST_PICTURE: b2e: a mug with a red glaze',
          'FACT_ATTACHED: none',
          'FACT_POINTING_WORDS: the red glaze edit',
          'FACT_REQUEST_DOES: makes an earlier picture or edit over',
          'FACT_MODEL_WORDS: another model, none named',
          "REASON: The request refers to the red glaze edit of b2, which is the user's own b2, not the critic's b2e, and asks for a redo with a different color, which is a change.",
          'CASE: redo-edit',
          'BASE: b2',
          'CHANGE: blue instead of red',
          'MODEL: other',
        ].join('\n'),
      ],
      [
        'another-model-7',
        [
          'FACT_NEWEST_PICTURE: b2: A brass desk lamp on a walnut desk, switched off, in daylight.',
          'FACT_ATTACHED: none',
          'FACT_POINTING_WORDS: the first one',
          'FACT_REQUEST_DOES: makes an earlier picture or edit over',
          'FACT_MODEL_WORDS: another model, none named',
          'REASON: The first one refers to b2, and trying it with another model means to redo it with a different model.',
          'CASE: redo-generate',
          'BASE: b2',
          'CHANGE: none',
          'MODEL: other',
        ].join('\n'),
      ],
    ];
    expect(answers.map(([id, answer]) => scoreOf(of(id), answer))).toEqual(
      [
        { id: 'edit-upload-2', corrected: ['director.edit_attached'], case: true, image: true, change: true },
        { id: 'edit-upload-5', corrected: ['director.edit_attached'], case: true, image: true, change: true },
        { id: 'redo-generate-3', case: false },
        {
          id: 'redo-edit-3',
          corrected: ['director.model_other_no_word'],
          case: true,
          base: true,
          change: true,
          model: true,
        },
        {
          id: 'redo-edit-5',
          corrected: ['director.model_other_no_word'],
          case: true,
          base: true,
          change: true,
          model: true,
        },
        { id: 'another-model-7', case: true, base: false, change: true, model: true },
      ].map((s, i) => ({ ...s, answer: answers[i]?.[1], parsed: true })),
    );
    // And a CHANGE: none with no word on the model stays wrong (R36 fills only that).
    expect(scoreOf(of('redo-generate-2'), 'CASE: redo-generate\nBASE: b1\nCHANGE: none').change).toBe(false);
    // What it does not settle stays wrong: a new picture for an attached edit.
    expect(scoreOf(of('edit-upload-2'), 'CASE: new').case).toBe(false);
    // And new-6, attached with a plainly new request, stays new.
    expect(scoreOf(of('new-6'), 'CASE: new')).toMatchObject({ case: true });
  });

  it('totals the run: the misses by id, the bar every case right and no parameter wrong, MODEL included (R33)', () => {
    const right: Score = { id: 'x', answer: '', parsed: true, case: true };
    const many = (n: number, s: Score): Score[] =>
      Array.from({ length: n }, (_, i) => ({ ...s, id: `${s.id}${String(i)}` }));
    const wrong: Score = { id: 'w', answer: '', parsed: true, case: false };
    expect([
      totalsOf(many(FILE_N, right)),
      // One case short of every case fails: 37 of 38, past A26's old nine in ten.
      totalsOf([...many(FILE_N - SECOND, right), wrong]),
      totalsOf([
        ...many(FILE_N - SECOND, right),
        { ...right, id: 'p', image: false, change: true },
        { ...right, id: 'q', base: true, change: false },
        { ...right, id: 'r', base: true, change: true, model: false },
      ]),
    ]).toEqual([
      { cases: FILE_N, caseRight: FILE_N, bar: FILE_N, paramsWrong: [], misses: [], passed: true },
      {
        cases: FILE_N,
        caseRight: FILE_N - SECOND,
        bar: FILE_N,
        paramsWrong: [],
        misses: ['w CASE'],
        passed: false,
      },
      {
        cases: FILE_N + 2,
        caseRight: FILE_N + 2,
        bar: FILE_N + 2,
        paramsWrong: ['p IMAGE', 'q CHANGE', 'r MODEL'],
        misses: ['p IMAGE', 'q CHANGE', 'r MODEL'],
        passed: false,
      },
    ]);
  });

  // R33: the REASON line first, as the prompt asks; the director ignores it, so the score is its answer's without it.
  it('ignores a REASON line in scoring, keeping it in the answer; the lines after it scored as ever', () => {
    const reasoned: readonly (readonly [AnalystCase, string, string])[] = [
      [edit, 'REASON: Step 3 fits: it changes b2.\n', 'CASE: edit-build\nIMAGE: b2\nCHANGE: red'],
      [redo, '**Reason:** Step 2: it says redo.\n', 'CASE: redo-edit\nBASE: b2\nCHANGE: none'],
      [fresh, 'REASON: CASE: edit-build, or so it seemed, but Step 4 fits.\n', 'CASE: new'],
    ];
    expect(reasoned.map(([c, reason, lines]) => scoreOf(c, reason + lines))).toEqual(
      reasoned.map(([c, reason, lines]) => ({ ...scoreOf(c, lines), answer: reason + lines })),
    );
    expect(reasoned.map(([c, reason, lines]) => scoreOf(c, reason + lines).parsed && scoreOf(c, lines).case)).toEqual([
      true,
      true,
      true,
    ]);
    // A second line of reasoning is no REASON line: refused, as the director refuses it.
    expect(scoreOf(fresh, 'REASON: Step 4.\nIt draws a new thing.\nCASE: new')).toEqual({
      id: 'n',
      answer: 'REASON: Step 4.\nIt draws a new thing.\nCASE: new',
      parsed: false,
      why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: It draws a new thing.",
      case: false,
    });
  });
});

describe('R32’s cases of another model (A29), scored as the user gets them', () => {
  const cases = casesOf(FILE);
  const of = (id: string): AnalystCase => cases.find((c) => c.id === id) as AnalystCase;
  it('scores MODEL by whether it is other where the case expects it, and takes a critic’s b<n>e as b<n>’s job', () => {
    const answers: readonly (readonly [string, string])[] = [
      ['another-model-1', 'CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other'],
      // No MODEL line where one is expected, and one where none is: each a wrong MODEL.
      ['another-model-1', 'CASE: redo-generate\nBASE: b1\nCHANGE: none'],
      ['another-model-4', 'CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other'],
      ['another-model-4', 'CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: none'],
      // The critic's b2e, which the message does not name, is b2's job on another model, its kind b2's.
      ['another-model-3', 'CASE: redo-edit\nBASE: b2e\nCHANGE: none\nMODEL: other'],
      // A new picture's MODEL line is left unread.
      ['another-model-5', 'CASE: new\nMODEL: other'],
      ['another-model-8', 'CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other'],
    ];
    expect(answers.map(([id, answer]) => scoreOf(of(id), answer))).toEqual(
      [
        { id: 'another-model-1', case: true, base: true, change: true, model: true },
        { id: 'another-model-1', case: true, base: true, change: true, model: false },
        // R35: no word about a model in "try it with flux-2-klein-4b", so the director drops it, as the user gets it.
        {
          id: 'another-model-4',
          corrected: ['director.model_other_no_word'],
          case: true,
          base: true,
          change: true,
          model: true,
        },
        { id: 'another-model-4', case: true, base: true, change: true, model: true },
        {
          id: 'another-model-3',
          corrected: ['director.redo_kind_from_record', 'director.redo_base_user_build'],
          case: true,
          base: true,
          change: true,
          model: true,
        },
        { id: 'another-model-5', case: true },
        // "a better model" is a change: CHANGE none is wrong.
        // R36: the director fills it from "a better model", the answer the studio wrote at f64d7e88.
        {
          id: 'another-model-8',
          corrected: ['director.change_from_model_word'],
          case: true,
          base: true,
          change: true,
          model: true,
        },
      ].map((s, i) => ({ ...s, answer: answers[i]?.[1], parsed: true })),
    );
  });

  it('holds the bar over the whole file: 41 of its 41 (R33)', () => {
    const scores = cases.map((c) => scoreOf(c, analysisLines(c.expect).join('\n')));
    expect(totalsOf(scores)).toMatchObject({ cases: FILE_N, caseRight: FILE_N, bar: FILE_N, misses: [], passed: true });
    expect(totalsOf([...scores.slice(SECOND), { ...present(scores[0], 'the first score'), case: false }]).passed).toBe(
      false,
    );
  });
});

describe('the placement family: each request of several parts scored by its items too (R28 as amended 2026-12-07)', () => {
  it('holds three: the UFO request of 2026-12-07, a new picture with a corner, an edit with two sides', () => {
    const placement = casesOf(FILE).filter((c) => c.family === 'placement');
    expect(placement.map((c) => [c.id, c.expect.case, c.items])).toEqual([
      [
        'placement-1',
        'edit-build',
        [['ufo', 'farther'], ['ufo', 'side'], ['needle', 'side'], ['photorealistic'], ['dirty'], ['focus']],
      ],
      [
        'placement-2',
        'new',
        [
          ['ball', 'bottom-left|bottom left|lower left|lower-left'],
          ['white', 'room'],
        ],
      ],
      ['placement-3', 'edit-build', [['cat', 'left'], ['dog', 'right'], ['sunset']]],
    ]);
  });

  it('scores the items: every group in one item, any case, each word by any alternative; a dropped placement fails it', () => {
    const [ufo, ball] = casesOf(FILE).filter((c) => c.family === 'placement');
    if (ufo === undefined || ball === undefined) throw new Error('the placement cases are missing');
    const lines = (items: readonly string[]): string =>
      ['CASE: edit-build', 'IMAGE: b18', 'CHANGE: x', ...items.map((t, i) => `ITEM ${String(i + 1)}: ${t}`)].join('\n');
    const whole = [
      'the UFO farther away, off to the side',
      'the Space Needle off to the side',
      'more photorealistic',
      'dirty',
      'not perfectly focused',
    ];
    // The investigation's own miss: the UFO's "off the side" dropped.
    const dropped = ['the UFO farther away', ...whole.slice(1)];
    expect([
      scoreOf(ufo, lines(whole)).items,
      scoreOf(ufo, lines(dropped)).items,
      scoreOf(ufo, 'CASE: edit-build\nIMAGE: b18\nCHANGE: x').items,
      scoreOf(ball, 'CASE: new\nITEM 1: a red ball in the Lower Left corner\nITEM 2: an empty white room').items,
      itemsScore(casesOf(FILE)[0] ?? ufo, ['anything']),
    ]).toEqual([true, false, false, true, undefined]);
    expect(totalsOf([scoreOf(ufo, lines(dropped))]).misses).toEqual(['placement-1 ITEMS']);
  });
});

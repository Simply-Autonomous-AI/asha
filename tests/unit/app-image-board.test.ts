// The Image Generation page's board and words, from the reducer's model alone (docs/plans/archive/applications.md,
// Version 1, "The page", R71 and R72; A50's board half), over the fixture generation of the team since image-generation
// R37, whose artist draws (tests/fixtures/apps/generation-artist.ts).

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import { contrast } from '../../src/app-kit/colours.js';
import type { RunEvent } from '../../src/app-kit/contract.js';
import {
  boardOf,
  madeSteps,
  newestResult,
  pastImages,
  progressLabel,
  progressOf,
  stepLinks,
  STAGES,
  verdictOf,
  type Column,
} from '../../modules/app_image_generation/src/board.js';
import { B1E_JSON, B1E_PNG, B1_JSON, B1_PNG, USER, asHistory } from '../fixtures/apps/generation.js';
import {
  ARTIST_CORRECTED as CORRECTED,
  ARTIST_GENERATION as GENERATION,
  ARTIST_RUN_UP as RUN_UP,
  ARTIST_UNTIL_MID_GENERATE as UNTIL_MID_GENERATE,
} from '../fixtures/apps/generation-artist.js';

const modelOf = (events: readonly RunEvent[]): ActivityModel => reduceAll(initialModel(RUN_UP, USER), events);
/** Each column as [stage, done, each card's state, member, colour, step, total, verdict]. */
const shape = (columns: readonly Column[]): unknown =>
  columns.map((c) => [
    c.stage.id,
    c.done,
    c.cards.map((k) => [k.state, k.member, k.colour, k.step, k.total, k.verdict]),
  ]);

/** The Draw card of the newest request as [state, step, total], and the progress bar's name. */
const drawOf = (events: readonly RunEvent[]): unknown => {
  const columns = boardOf(modelOf(events));
  const card = columns.find((c) => c.stage.id === 'draw')?.cards[0];
  return [card?.state, card?.step, card?.total, progressLabel(progressOf(columns))];
};

describe('boardOf (R71)', () => {
  it('mid-generate: Read and Write done, Draw in work at step 2 of 16, Look and Reply waiting', () => {
    expect(shape(boardOf(modelOf(UNTIL_MID_GENERATE)))).toEqual([
      ['read', 1, [['done', 'analyst', '#a678ff', 0, 0, null]]],
      ['write', 1, [['done', 'writer', '#ff5fa2', 0, 0, null]]],
      ['draw', 0, [['working', 'artist', '#22d3ee', 2, 16, null]]],
      ['look', 0, [['waiting', 'critic', '#3ddc97', 0, 0, null]]],
      ['reply', 0, [['waiting', 'director', '#4c8dff', 0, 0, null]]],
    ]);
    expect(boardOf(modelOf(UNTIL_MID_GENERATE)).map((c) => c.cards[0]?.title)).toEqual(Array(5).fill('a blue mug'));
  });

  it('after the reply: every step done, Look accepted', () => {
    expect(shape(boardOf(modelOf(GENERATION)))).toEqual([
      ['read', 1, [['done', 'analyst', '#a678ff', 0, 0, null]]],
      ['write', 1, [['done', 'writer', '#ff5fa2', 0, 0, null]]],
      ['draw', 1, [['done', 'artist', '#22d3ee', 0, 0, null]]],
      ['look', 1, [['done', 'critic', '#3ddc97', 0, 0, 'accept']]],
      ['reply', 1, [['done', 'director', '#4c8dff', 0, 0, null]]],
    ]);
  });

  it('draws the same board from the history alone (R72)', () => {
    expect(shape(boardOf(modelOf(asHistory(GENERATION))))).toEqual(shape(boardOf(modelOf(GENERATION))));
  });

  it('marks Look revise when the critic asks for a change', () => {
    const revised = GENERATION.map((e) =>
      e.type === 'message' && e.id === 'm-0009' ? { ...e, text: 'SEEN: a mug.\nREVISE: add steam' } : e,
    );
    // Until the director's next consult, the critic's words.
    const upToLook = revised.slice(
      0,
      revised.findIndex((e) => e.type === 'message' && e.id === 'm-0010'),
    );
    expect(boardOf(modelOf(upToLook))[3]?.cards[0]?.verdict).toBe('revise');
    const finished = revised.map((e) =>
      e.type === 'message' && e.id === 'm-0010'
        ? { ...e, text: e.text.replace('Verdict: accept', 'Verdict: revise') }
        : e,
    );
    expect(boardOf(modelOf(finished))[3]?.cards[0]?.verdict).toBe('revise');
  });

  // R48 (j): the director marks each placement from the critic's box, so its verdict can differ from the critic's words;
  // its next consult says it — the writer's `correct b<n>` only after a REVISE or REDRAW, the artist's `finish b<n>`
  // with its `Verdict:` line.
  it.each([
    ['Verdict: accept', 'accept'],
    ['Verdict: revise', 'revise'],
    ['Verdict: redraw', 'revise'],
    ['Verdict: none', null],
    // An unreadable verdict line ("ACCEPT" in capitals) is no director's verdict: the critic's words stand.
    ['Verdict: ACCEPT', 'revise'],
  ] as const)('the director’s finish "%s" is the Review verdict, whatever the critic wrote', (line, verdict) => {
    const finished = GENERATION.map((e) => {
      if (e.type !== 'message') return e;
      if (e.id === 'm-0009') return { ...e, text: 'SEEN: a mug.\nREVISE: add steam' };
      return e.id === 'm-0010' ? { ...e, text: e.text.replace('Verdict: accept', line) } : e;
    });
    expect(boardOf(modelOf(finished))[3]?.cards[0]?.verdict).toBe(verdict);
  });

  it('a critic’s ACCEPT the director turned into a correction shows revise once the writer is asked to correct', () => {
    const look = GENERATION.findIndex((e) => e.type === 'message' && e.id === 'm-0010');
    const corrected: readonly RunEvent[] = [
      ...GENERATION.slice(0, look),
      ...GENERATION.filter((e) => e.type === 'message' && e.id === 'm-0010').map((e) => ({
        ...e,
        id: 'm-0010c',
        to: 'writer-1',
        text: 'correct b1 edit=x s=1 quality=default\nCorrect the picture for this request: a blue mug',
      })),
    ];
    expect(boardOf(modelOf(corrected.slice(0, look)))[3]?.cards[0]?.verdict).toBe('accept');
    expect(boardOf(modelOf(corrected))[3]?.cards[0]?.verdict).toBe('revise');
  });

  it('stops the card in work and those not reached when the director leaves', () => {
    const left: RunEvent = { type: 'agent_left', agent: 'director-1', detail: 'exited 1' };
    expect(boardOf(modelOf([...UNTIL_MID_GENERATE, left])).map((c) => c.cards[0]?.state)).toEqual([
      'done',
      'done',
      'failed',
      'failed',
      'failed',
    ]);
  });

  it('keeps Draw in work through a gap, at the step it had, until the call is heard of again or ends (review CR-M1)', () => {
    const gap: RunEvent = { type: 'gap' };
    const at = '2026-12-03T15:01:00.000Z';
    const progress: RunEvent = {
      type: 'tool_progress',
      handle: 'artist-1',
      call: 't-generate',
      step: 5,
      total: 16,
      at,
    };
    const done: RunEvent = { type: 'tool_done', handle: 'artist-1', call: 't-generate', at, outcome: 'ok' };
    expect([
      drawOf(UNTIL_MID_GENERATE),
      drawOf([...UNTIL_MID_GENERATE, gap]),
      drawOf([...UNTIL_MID_GENERATE, gap, progress]),
      drawOf([...UNTIL_MID_GENERATE, gap, progress, done]),
      drawOf([...UNTIL_MID_GENERATE, gap, done]),
    ]).toEqual([
      ['working', 2, 16, '2 of 5 steps done, now Draw'],
      ['working', 2, 16, '2 of 5 steps done, now Draw'],
      ['working', 5, 16, '2 of 5 steps done, now Draw'],
      ['done', 0, 0, '3 of 5 steps done, now Review'],
      ['done', 0, 0, '3 of 5 steps done, now Review'],
    ]);
  });

  it('fails Draw when the artist left with the call open (review CR-M1)', () => {
    const left: RunEvent = { type: 'agent_left', agent: 'artist-1', detail: 'stopped' };
    const card = boardOf(modelOf([...UNTIL_MID_GENERATE, left])).find((c) => c.stage.id === 'draw')?.cards[0];
    expect([card?.state, card?.step, card?.total]).toEqual(['failed', 0, 0]);
  });

  it('ends Draw done when the critic is asked or the request is over, though the call was lost at a gap or the artist left (review UT-M1)', () => {
    const byId = (id: string): RunEvent => {
      const found = GENERATION.find((e) => e.type === 'message' && e.id === id);
      if (found === undefined) throw new Error(`no message ${id}`);
      return found;
    };
    // The director asks the critic to look (m-0008); the director's reply to the person ends the request (m-0012). The
    // call's tool_done is among the events lost, so the call is never heard of again.
    const [consult, reply] = [byId('m-0008'), byId('m-0012')];
    const gap: RunEvent = { type: 'gap' };
    const left: RunEvent = { type: 'agent_left', agent: 'artist-1', detail: 'stopped' };
    expect([
      drawOf([...UNTIL_MID_GENERATE, gap, consult]),
      drawOf([...UNTIL_MID_GENERATE, gap, reply]),
      drawOf([...UNTIL_MID_GENERATE, left, consult]),
      drawOf([...UNTIL_MID_GENERATE, left, reply]),
    ]).toEqual([
      ['done', 0, 0, '3 of 5 steps done, now Review'],
      // The critic's consult was among the events lost, so Review is skipped, not done (review L5): four of five.
      ['done', 0, 0, '4 of 5 steps done'],
      ['done', 0, 0, '3 of 5 steps done, now Review'],
      ['done', 0, 0, '4 of 5 steps done'],
    ]);
  });

  // Short review 2026-12-06 L5 (the owner, 2026-12-06: "The front-end should not fake any interactions without
  // server-side telemetry driving it."): a step is done only when its own message was seen. A request the director
  // answered with no consult and no draw shows those four steps skipped, never done, and the progress says so.
  it('shows a step no message asked for as skipped, not done, once its request is done (review L5)', () => {
    const reply = GENERATION.find((e) => e.type === 'message' && e.id === 'm-0012');
    if (reply === undefined) throw new Error('no reply m-0012');
    const events = [...UNTIL_MID_GENERATE.slice(0, 1), reply];
    const columns = boardOf(modelOf(events));
    expect(columns.map((c) => [c.stage.id, c.done, c.cards.map((k) => k.state)])).toEqual([
      ['read', 0, ['skipped']],
      ['write', 0, ['skipped']],
      ['draw', 0, ['skipped']],
      ['look', 0, ['skipped']],
      ['reply', 1, ['done']],
    ]);
    const progress = progressOf(columns);
    expect([
      progress.state,
      progress.done,
      progress.at,
      progress.segments.map((g) => `${g.state}:${String(g.part)}`),
    ]).toEqual(['done', 1, '', ['skipped:0', 'skipped:0', 'skipped:0', 'skipped:0', 'done:1']]);
    expect(progressLabel(progress)).toBe('1 of 5 steps done');
  });

  it('follows each correction honestly: the newest ask of a step, its newest answer, and Draw again after a look (image-generation R37 (c) as amended 2026-12-07)', () => {
    /** The events up to and including the message or tool event `id`. */
    const until = (id: string): readonly RunEvent[] =>
      CORRECTED.slice(
        0,
        CORRECTED.findIndex(
          (e) => ('id' in e && e.id === id) || ('call' in e && e.call === id && e.type === 'tool_progress'),
        ) + 1,
      );
    /** Write, Draw and Review of the newest request as [state, step, total, verdict], and the progress bar's name. */
    const steps = (events: readonly RunEvent[]): unknown => {
      const columns = boardOf(modelOf(events));
      return [
        ...['write', 'draw', 'look'].map((id) => {
          const card = columns.find((c) => c.stage.id === id)?.cards[0];
          return [card?.state, card?.step, card?.total, card?.verdict];
        }),
        progressLabel(progressOf(columns)),
      ];
    };
    expect([
      steps(until('m-0109')),
      steps(until('m-0110')),
      steps(until('t-edit')),
      steps(until('m-0114')),
      steps(CORRECTED),
    ]).toEqual([
      // The first look: REVISE.
      [['done', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'revise'], '4 of 5 steps done, now Reply'],
      // The writer consulted again: Write in work.
      [['working', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'revise'], '3 of 5 steps done, now Write'],
      // The correction drawn: Draw in work at its edit's step.
      [['done', 0, 0, null], ['working', 1, 4, null], ['done', 0, 0, 'revise'], '3 of 5 steps done, now Draw'],
      // The critic's second look: Review in work, no verdict yet.
      [['done', 0, 0, null], ['done', 0, 0, null], ['working', 0, 0, null], '3 of 5 steps done, now Review'],
      // Its ACCEPT is the verdict shown, never the first look's REVISE.
      [['done', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'accept'], '5 of 5 steps done'],
    ]);
    // A page that rejoins draws the same steps from the history alone, which holds no tool calls: Draw is done once the
    // critic is asked to look (R72; the short review's R1-SEM-007).
    expect([
      steps(asHistory(until('m-0109'))),
      steps(asHistory(until('m-0110'))),
      steps(asHistory(until('m-0114'))),
      steps(asHistory(CORRECTED)),
    ]).toEqual([
      [['done', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'revise'], '4 of 5 steps done, now Reply'],
      [['working', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'revise'], '3 of 5 steps done, now Write'],
      [['done', 0, 0, null], ['done', 0, 0, null], ['working', 0, 0, null], '3 of 5 steps done, now Review'],
      [['done', 0, 0, null], ['done', 0, 0, null], ['done', 0, 0, 'accept'], '5 of 5 steps done'],
    ]);
  });

  it('a writer asked again is the same step in work again: Write alone, done at its second answer (docs/plans/archive/image-team-decides.md R10)', () => {
    const answer = UNTIL_MID_GENERATE.findIndex((e) => e.type === 'message' && e.id === 'm-0005');
    const asked = UNTIL_MID_GENERATE.find((e) => e.type === 'message' && e.id === 'm-0004');
    const answered = UNTIL_MID_GENERATE[answer];
    if (asked?.type !== 'message' || answered?.type !== 'message') throw new Error('the fixture has no writer consult');
    const unusable = { ...answered, text: 'A blue ceramic mug on a table.' };
    const again = {
      ...asked,
      id: 'm-0005a',
      text: 'caption\nAsked again: it gives no shape line\nThe message: a blue mug',
    };
    const upTo = [...UNTIL_MID_GENERATE.slice(0, answer), unusable];
    const write = (events: readonly RunEvent[]): unknown => {
      const columns = boardOf(modelOf(events));
      const own = columns.find((c) => c.stage.id === 'write');
      return [own?.done, own?.cards.map((k) => [k.state, k.member]), progressLabel(progressOf(columns))];
    };
    expect([write(upTo), write([...upTo, again]), write([...upTo, again, { ...answered, id: 'm-0005b' }])]).toEqual([
      [1, [['done', 'writer']], '2 of 5 steps done, now Draw'],
      [0, [['working', 'writer']], '1 of 5 steps done, now Write'],
      [1, [['done', 'writer']], '2 of 5 steps done, now Draw'],
    ]);
  });

  it('puts the newest request first', () => {
    const second = UNTIL_MID_GENERATE.slice(0, 1).map((e) =>
      e.type === 'message' ? { ...e, id: 'm-0100', conversation: 'm-0100', text: 'a red kite' } : e,
    );
    expect(boardOf(modelOf([...GENERATION, ...second]))[0]?.cards.map((k) => [k.title, k.state])).toEqual([
      ['a red kite', 'waiting'],
      ['a blue mug', 'done'],
    ]);
  });
});

describe('stepLinks: what the drawer shows', () => {
  it('gives a consult step its two messages and Reply the request and the reply', () => {
    const done = modelOf(GENERATION);
    expect(stepLinks(done, 'm-0001', 'read').map((l) => [l.id, l.from, l.to])).toEqual([
      ['m-0002', 'director', 'analyst'],
      ['m-0003', 'analyst', 'director'],
    ]);
    expect(stepLinks(done, 'm-0001', 'reply').map((l) => l.id)).toEqual(['m-0001', 'm-0012']);
  });

  it("gives Draw the director's two exchanges with the artist: draw, then finish (R37)", () => {
    expect(stepLinks(modelOf(GENERATION), 'm-0001', 'draw').map((l) => [l.id, l.from, l.to])).toEqual([
      ['m-0006', 'director', 'artist'],
      ['m-0007', 'artist', 'director'],
      ['m-0010', 'director', 'artist'],
      ['m-0011', 'artist', 'director'],
    ]);
  });
});

describe('verdictOf', () => {
  it('reads REVISE: over ACCEPT and neither from words that only contain them', () => {
    expect([
      verdictOf('ACCEPT'),
      verdictOf('REVISE: steam\nACCEPT'),
      verdictOf('ACCEPTED'),
      verdictOf('REVISED'),
    ]).toEqual(['accept', 'revise', null, null]);
  });

  it('reads REDRAW: as a rejection, and an ACCEPT beside an item marked not met as a revise, as the director does (R37 (c) as amended 2026-12-07; R1-DESIGN-003)', () => {
    expect([
      verdictOf('SEEN: a centred ball.\nREDRAW: put the ball in the bottom-left corner'),
      verdictOf('REDRAW: again\nACCEPT'),
      verdictOf('SEEN: a ball.\nITEM 1: met\nITEM 2: not met — centred\nACCEPT'),
      verdictOf('SEEN: a ball.\n- **Item 2:** NOT MET\nACCEPT'),
      verdictOf('SEEN: a ball.\nITEM 1: met\nITEM 2: met\nACCEPT'),
      verdictOf('ITEM 1: mostly met\nACCEPT'),
      verdictOf('REDRAWN'),
      verdictOf('SEEN: a ball, centred. ITEM 1: met. ITEM 2: not met — centred. ACCEPT'),
    ]).toEqual(['revise', 'revise', 'revise', 'revise', 'accept', 'accept', null, 'revise']);
  });
});

/** The writer asked, then gone before its answer: the request stops at Write. */
const WRITER_LEFT: readonly RunEvent[] = [
  ...UNTIL_MID_GENERATE.slice(
    0,
    UNTIL_MID_GENERATE.findIndex((e) => e.type === 'message' && e.id === 'm-0005'),
  ),
  { type: 'agent_left', agent: 'writer-1', detail: 'stopped' },
];

describe('the words', () => {
  it('draws where the newest request is: a segment a step, at none, part and all done (R43 (g))', () => {
    const shape = (events: readonly RunEvent[]): readonly unknown[] => {
      const p = progressOf(boardOf(modelOf(events)));
      return [p.state, p.done, p.total, p.at, p.segments.map((s) => `${s.stage.id}:${s.state}:${String(s.part)}`)];
    };
    expect(shape([])).toEqual([
      'none',
      0,
      5,
      '',
      ['read:waiting:0', 'write:waiting:0', 'draw:waiting:0', 'look:waiting:0', 'reply:waiting:0'],
    ]);
    // Asked, nothing begun: none done.
    expect(shape(UNTIL_MID_GENERATE.slice(0, 1))).toEqual([
      'running',
      0,
      5,
      'Read',
      ['read:waiting:0', 'write:waiting:0', 'draw:waiting:0', 'look:waiting:0', 'reply:waiting:0'],
    ]);
    // Draw at its step 2 of 16: an eighth of its segment.
    expect(shape(UNTIL_MID_GENERATE)).toEqual([
      'running',
      2,
      5,
      'Draw',
      ['read:done:1', 'write:done:1', 'draw:working:0.125', 'look:waiting:0', 'reply:waiting:0'],
    ]);
    expect(shape(GENERATION)).toEqual([
      'done',
      5,
      5,
      '',
      ['read:done:1', 'write:done:1', 'draw:done:1', 'look:done:1', 'reply:done:1'],
    ]);
    // The writer left before it answered: stopped there.
    expect(shape(WRITER_LEFT)).toEqual([
      'stopped',
      1,
      5,
      'Write',
      ['read:done:1', 'write:failed:0', 'draw:failed:0', 'look:failed:0', 'reply:failed:0'],
    ]);
  });

  it('names the progress for a screen reader alone: the count, and the step it is at', () => {
    const label = (events: readonly RunEvent[]): string => progressLabel(progressOf(boardOf(modelOf(events))));
    expect(label([])).toBe('0 of 5 steps done');
    expect(label(UNTIL_MID_GENERATE)).toBe('2 of 5 steps done, now Draw');
    expect(label(GENERATION)).toBe('5 of 5 steps done');
    expect(label(WRITER_LEFT)).toBe('1 of 5 steps done, stopped at Write');
  });

  it('names the five steps: the fourth is Review, "Review the image", by the critic (R38 (a), 2026-12-06)', () => {
    expect(STAGES.map((s) => [s.id, s.title, s.member, s.step])).toEqual([
      ['read', 'Read', 'analyst', 'Read the message'],
      ['write', 'Write', 'writer', 'Write the caption'],
      ['draw', 'Draw', 'artist', 'Draw the image'],
      ['look', 'Review', 'critic', 'Review the image'],
      ['reply', 'Reply', 'entry', 'Reply with the image'],
    ]);
    // The critic asked, its answer not yet in: the progress names the step by its new title.
    const asked = GENERATION.slice(
      0,
      GENERATION.findIndex((e) => e.type === 'message' && e.id === 'm-0009'),
    );
    expect(progressOf(boardOf(modelOf(asked))).at).toBe('Review');
  });

  it('lists the steps that occurred, in order, each with what its member was sent and answered (R43 (h))', () => {
    const steps = (events: readonly RunEvent[]): readonly unknown[] => {
      const model = modelOf(events);
      const request = model.requests[0];
      if (request === undefined) throw new Error('no request');
      return madeSteps(model, request).map((s) => [s.member, s.title, s.input, s.output, s.models]);
    };
    const RUNGS = 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=89 quality=default';
    const CHAT = 'qwen3-vl-8b-instruct-q4_k_m';
    const made = steps(GENERATION);
    expect(made.map((s) => (s as readonly unknown[]).slice(0, 2))).toEqual([
      ['analyst', 'Read'],
      ['writer', 'Write'],
      ['artist', 'Draw'],
      ['critic', 'Review'],
      ['artist', 'Draw'],
      ['director', 'Reply'],
    ]);
    expect(made[0]).toEqual(['analyst', 'Read', 'classify\nThe message: a blue mug', 'CASE: new', [CHAT]]);
    expect(made[1]).toEqual([
      'writer',
      'Write',
      'caption\nThe message: a blue mug',
      'SHAPE: square\nQUALITY: default\nA blue ceramic mug on a table.',
      [CHAT],
    ]);
    // The artist's step ran the pack's generate, whose rung is its model.
    expect(made[2]).toEqual([
      'artist',
      'Draw',
      'generate quality=default\nShape: square\nCaption: "A blue ceramic mug on a table."\nMessage: "a blue mug"\nThe analyst read the request as:\nCASE: new',
      `drew b1 ${RUNGS}`,
      ['hidream-i1-fast'],
    ]);
    expect(made[3]).toEqual([
      'critic',
      'Review',
      `look b1 ${RUNGS}\n/channel/b1-preview.png`,
      'SEEN: a blue ceramic mug on a plain table, one handle.\nACCEPT',
      [CHAT],
    ]);
    // Its second consult ran no model call: none is named, as none is guessed (image-generation R45).
    expect((made[4] as readonly unknown[]).slice(0, 3)).toEqual([
      'artist',
      'Draw',
      `finish b1 ${RUNGS}\nVerdict: accept`,
    ]);
    expect((made[4] as readonly unknown[])[4]).toEqual([]);
    // The director runs a script: no model is named for it.
    expect((made[5] as readonly unknown[]).slice(0, 3)).toEqual(['director', 'Reply', 'a blue mug']);
    expect((made[5] as readonly unknown[])[4]).toEqual([]);
    // A host that sends no piece of a member's call (the website's relay) gives the same steps, word for word.
    expect(steps(GENERATION.filter((e) => e.type !== 'model_delta'))).toEqual(made);
    // A history holds messages alone: the same words, and no step names a model, as no event names one (R45).
    const replayed = steps(asHistory(GENERATION));
    expect(replayed.map((s) => (s as readonly unknown[]).slice(0, 4))).toEqual(
      made.map((s) => (s as readonly unknown[]).slice(0, 4)),
    );
    expect(replayed.map((step) => (step as readonly unknown[])[4])).toEqual([[], [], [], [], [], []]);
    // Mid-run: the artist is asked and has not answered.
    expect(steps(UNTIL_MID_GENERATE).map((s) => [(s as readonly unknown[])[0], (s as readonly unknown[])[3]])).toEqual([
      ['analyst', 'CASE: new'],
      ['writer', 'SHAPE: square\nQUALITY: default\nA blue ceramic mug on a table.'],
      ['artist', null],
      ['director', null],
    ]);
  });

  it("takes a reply's last picture as its final and those before it as drawn along the way, in order (R109, R110)", () => {
    const edited = asHistory(GENERATION).map((e) =>
      e.type === 'message' && e.files.includes(B1_PNG) ? { ...e, files: [B1_PNG, B1_JSON, B1E_PNG, B1E_JSON] } : e,
    );
    const again = edited.map((e) =>
      e.type === 'message' ? { ...e, id: `${e.id}-2`, conversation: `${e.conversation}-2` } : e,
    );
    const once = newestResult(modelOf(edited));
    expect([once?.image?.file, once?.along.map((a) => a.file)]).toEqual([B1E_PNG, [B1_PNG]]);
    expect(pastImages(modelOf([...edited, ...again])).map((a) => [a.key, a.file.name])).toEqual([
      ['m-0012-2/2', 'b1e.png'],
      ['m-0012/2', 'b1e.png'],
    ]);
    expect(newestResult(modelOf(GENERATION))?.along).toEqual([]);
  });

  it('finds the newest result and the past images', () => {
    const done = modelOf(GENERATION);
    expect(newestResult(done)?.image?.file).toEqual(B1_PNG);
    expect(pastImages(done).map((a) => a.file.name)).toEqual(['b1.png']);
    expect(newestResult(modelOf(UNTIL_MID_GENERATE))).toBeNull();
  });
});

describe('the stylesheet at narrow widths (the lead, 2026-12-04)', () => {
  const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
  /** The declarations of the rule whose selector is exactly `selector`. */
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    if (at === -1) throw new Error(`no rule ${selector}`);
    return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at)).trim();
  };

  it('draws a request’s prompt as preformatted text of the body’s weight, wrapping, never scrolling sideways (image-generation R46)', () => {
    expect(rule('.asha-app .headline pre.req-text')).toBe(
      'flex: 1 1 100%; min-width: 0; max-width: 100%; margin: 0; font: inherit; font-size: 14.5px; font-weight: 400; color: var(--soft); white-space: pre-wrap; overflow-wrap: break-word; overflow-x: hidden;',
    );
    // The heading-like italic it had is gone.
    expect(css.includes('.headline .req-text { flex: 1 1 100%; font-style: italic; }')).toBe(false);
  });

  it('breaks no word mid-word: word-break normal on the page, no break-all and no overflow-wrap anywhere', () => {
    expect(rule('.asha-app')).toContain('word-break: normal; overflow-wrap: break-word;');
    expect([css.includes('break-all'), css.includes('overflow-wrap: anywhere')]).toEqual([false, false]);
  });

  it('lists the plan’s steps one under another, as "How it was made" does: no columns to wrap or clip', () => {
    // The plan's board of five columns went on 2026-12-07 (the owner: its steps numbered and coloured like the steps
    // of How it was made): its steps are that list's, a row each.
    expect(rule('.asha-app .made')).toBe('list-style: none; display: grid; gap: 8px; margin: 6px 0 0; padding: 0;');
    expect(rule('.asha-app .plan > .plan-steps')).toBe('margin: 0; padding-bottom: 12px;');
    expect(['.board', '.col-head', '.unit', '.u-top'].filter((name) => css.includes(name))).toEqual([]);
  });

  it('stacks the composer box under 480 px of its own column: the prompt on top, Start on one line', () => {
    expect(rule('.asha-app .cmp')).toContain('container-type: inline-size;');
    expect(rule('.asha-app .cmp-box .btn.go')).toBe('flex: none; white-space: nowrap;');
    const narrow = css.slice(css.indexOf('@container (max-width: 479px) {'));
    expect(narrow.slice(0, narrow.indexOf('\n}'))).toBe(
      [
        '@container (max-width: 479px) {',
        '  .asha-app .cmp-box { flex-wrap: wrap; justify-content: space-between; }',
        '  .asha-app .cmp-box textarea { order: -1; flex: 1 1 100%; }',
      ].join('\n'),
    );
  });

  it('on a narrow page fits the timeline’s lanes; the Running view’s board and its rules are gone (low-text-round R1)', () => {
    const narrow = css.slice(css.indexOf('@container asha (max-width: 860px) {'));
    expect(narrow.slice(0, narrow.indexOf('\n}'))).toBe(
      [
        '@container asha (max-width: 860px) {',
        '  .asha-app .lane { grid-template-columns: 84px minmax(0, 1fr); }',
      ].join('\n'),
    );
    expect(css.split('@container asha (max-width: 860px) {')).toHaveLength(2);
    expect([css.includes('78vw'), css.includes('.board:not(.plan)'), css.includes('.asha-app .board .col {')]).toEqual([
      false,
      false,
      false,
    ]);
    // The plan's board on the New view went too (2026-12-07); a separator keeps its 16 px.
    expect(css.includes('.asha-app .board')).toBe(false);
    expect(rule('.asha-app .asha-split')).toContain('flex: none; align-self: stretch; width: 16px;');
  });

  it('draws the pill by its state and Stop at the bar’s right (R38); the hint’s rules are gone (R43 (b))', () => {
    expect(rule('.asha-app .pill')).toContain('border-radius: 999px;');
    expect(rule('.asha-app .pill[data-state="online"]')).toBe('background: var(--ok-wash); color: var(--ok);');
    expect(rule('.asha-app .pill[data-state="working"]')).toBe(
      'background: var(--amber-wash); color: var(--amber-ink);',
    );
    expect(css.includes('.hint')).toBe(false);
    expect(rule('.asha-app .bar-stop')).toBe('margin-left: auto;');
    expect(css.includes('.asha-app .server')).toBe(false);
  });

  it('animates what runs and nothing else, and not at all under reduced motion, where the state still shows (R43)', () => {
    // The three marks that move: the Running tab's, a running pill's, the segment in work.
    expect(rule('.asha-app .tab-spin')).toContain('animation: asha-turn 0.9s linear infinite;');
    expect(rule('.asha-app .job[data-state="running"]::before')).toBe(
      'border-right-color: transparent; animation: asha-turn 0.9s linear infinite;',
    );
    expect(rule('.asha-app .seg-step[data-state="working"]')).toBe(
      'box-shadow: 0 0 0 2px color-mix(in srgb, var(--media) 30%, transparent); animation: asha-pulse 1.4s ease-in-out infinite;',
    );
    // Counted before the low-text round's regions, whose own motion each package's test holds (the working bar's edge
    // is tests/unit/app-image-run.dom.test.ts's).
    const before = css.slice(0, css.indexOf('/* region: running '));
    expect(before.split('animation: asha-')).toHaveLength(4);
    expect(before.split('@keyframes ')).toHaveLength(3);
    // Done is a green check and stopped a red square, with no animation: the state is its colour, mark and word.
    expect(rule('.asha-app .job[data-state="done"]')).toBe('background: var(--done-wash); color: var(--done);');
    // Green under both themes, each on its ground at 4.5 to 1 or better: the dark theme's --ok is the console's blue.
    // The theme's done tokens: accepts "--done: #0f7a55; --done-ink: #0a6646; --done-wash: #e3f6ee;"; rejects the same
    // without --done-ink (the quick edits' green text since review CR-M2).
    // Tester: https://regex101.com/?regex=--done%3A%20(%23%5B0-9a-f%5D%7B6%7D)%3B%20--done-ink%3A%20%23%5B0-9a-f%5D%7B6%7D%3B%20--done-wash%3A%20(%23%5B0-9a-f%5D%7B6%7D)%3B&testString=--done%3A%20%230f7a55%3B%20--done-ink%3A%20%230a6646%3B%20--done-wash%3A%20%23e3f6ee%3B
    const done = [
      ...css.matchAll(/--done: (#[0-9a-f]{6}); --done-ink: #[0-9a-f]{6}; --done-wash: (#[0-9a-f]{6});/g),
    ].map((m) => [m[1], m[2]]);
    expect(done).toEqual([
      ['#0f7a55', '#e3f6ee'],
      ['#3ddc97', '#172a55'],
    ]);
    expect(done.map(([text = '', ground = '']) => contrast(text, ground).toFixed(2))).toEqual(['4.75', '7.93']);
    expect(rule('.asha-app .job[data-state="done"]::before')).not.toContain('animation');
    expect(rule('.asha-app .job[data-state="stopped"]')).toBe('background: var(--bad-wash); color: var(--bad);');
    expect(rule('.asha-app .seg-step[data-state="done"]')).toBe('background: var(--done);');
    expect(rule('.asha-app .seg-step[data-state="failed"]')).toBe('background: var(--bad);');
    // Reduced motion: the last block of the sheet stops every animation and transition, so no rule after it runs one.
    const reduced = css.indexOf('@media (prefers-reduced-motion: reduce) {');
    expect(css.slice(reduced).trim()).toBe(
      [
        '@media (prefers-reduced-motion: reduce) {',
        '  .asha-app.asha-app *, .asha-app *::before, .asha-app *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }',
        '}',
      ].join('\n'),
    );
  });

  it('gives the viewer the whole window and its icon buttons, and a pressed picture, 44 px targets (R43 (e))', () => {
    expect(rule('.asha-app .viewer')).toContain(
      'position: fixed; inset: 0; width: 100vw; height: 100vh; height: 100dvh;',
    );
    expect(rule('.asha-app .icon-btn')).toContain('width: 44px; height: 44px;');
    expect(rule('.asha-app .icon-btn:focus-visible')).toBe(
      'outline: 3px solid var(--amber); outline-offset: 2px; border-radius: 50%;',
    );
    expect(rule('.asha-app .pic-zoom')).toContain('min-height: 44px;');
    expect(rule('.asha-app .made-step summary')).toContain('min-height: 44px;');
    for (const icon of ['save', 'edit', 'share', 'close'])
      expect(css.includes(`.asha-app .ico-${icon}::before`)).toBe(true);
  });
});

// The Running view's timeline (docs/plans/archive/low-text-round.md R1 (a) to (f), A2): a lane a roster member in the order
// of the stages, a bar a consult that began, placed by the page's own count of events (`seq`) and by nothing else.
// Over the studio's run of 2026-12-06 (tests/fixtures/apps/studio-run.ts), cut at the points A2 names; every place is
// the exact two-decimal percent, worked out beside its case.

import { describe, expect, it } from 'vitest';

import { initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent } from '../../src/app-kit/contract.js';
import { stepLanes, type StepLane } from '../../modules/app_image_generation/src/lanes.js';
import { asHistory } from '../fixtures/apps/generation.js';
import { STUDIO_CHAT, STUDIO_LOCAL, STUDIO_RUN, STUDIO_RUNG, STUDIO_USER } from '../fixtures/apps/studio-run.js';

const modelOf = (events: readonly RunEvent[]): ActivityModel =>
  reduceAll(initialModel(STUDIO_RUN, STUDIO_USER), events);

/** The run's events up to and including the first that `last` picks. */
function until(last: (event: RunEvent) => boolean): readonly RunEvent[] {
  const at = STUDIO_LOCAL.findIndex(last);
  if (at === -1) throw new Error('no such event in the studio run');
  return STUDIO_LOCAL.slice(0, at + 1);
}
const message =
  (id: string) =>
  (event: RunEvent): boolean =>
    event.type === 'message' && event.id === id;

/** The messages' ids, as the fixture gives them. */
const REQUEST = '299ea1a8a7f88710';
const ASK_ANALYST = 'dd8be1c70e5e143e';
const ASK_WRITER = '2528b666a9539e2c';
const ASK_ARTIST = 'f30d9875fd60029c';
const ASK_CRITIC = '4857a54b2a653763';
const ASK_FINISH = '6771bd09423b55e3';
const ANSWER_WRITER = 'f9b48fd64361f9e4';
const ANSWER_CRITIC = '697947f41554e9d5';
/** A roster member no stage names. */
const ARCHIVIST = { member: 'archivist', entry: false, model: STUDIO_CHAT } as const;

/** Each lane as its member and its bars: key, stage, state, `--l`, `--w`, `--p`. */
const shape = (lanes: readonly StepLane[]): unknown =>
  lanes.map((lane) => [
    lane.member,
    lane.bars.map((bar) => [bar.key, bar.stage, bar.state, bar.left, bar.width, bar.progress]),
  ]);
const places = (lanes: readonly StepLane[]): unknown =>
  lanes.flatMap((lane) => lane.bars.map((bar) => [bar.key, bar.left, bar.width]));
const names = (lanes: readonly StepLane[]): readonly string[] =>
  lanes.flatMap((lane) => lane.bars.map((bar) => bar.name));
const percent = (words: string): number => Number(words.slice(0, -1));
/** The track's whole length, a percent. */
const WHOLE_TRACK = 100;
/** The fixture's rung's steps, and the steps a late command is given. */
const STEPS = 8;
const [FIRST, SECOND] = [1, 2];
/** How many events the case after the reply folds, and how many quiet ones the rounding case needs. */
const LATER_EVENTS = 10;
const QUIET_EVENTS = 30;

/**
 * The whole run on the server's own page, by this page's own `seq`: the request 1, the analyst asked 2 and answering
 * 5, the writer 6 and 9, the artist 10 and 14, the critic 15 and 20, the artist's finish 21 and 22, the reply 23. So
 * `from` 1, `to` 23, a span of 22.
 */
const WHOLE = [
  ['analyst', [[ASK_ANALYST, 'read', 'done', '4.55%', '13.64%', null]]],
  ['writer', [[ASK_WRITER, 'write', 'done', '22.73%', '13.64%', null]]],
  [
    'artist',
    [
      [ASK_ARTIST, 'draw', 'done', '40.91%', '18.18%', null],
      [ASK_FINISH, 'draw', 'done', '90.91%', '4.55%', null],
    ],
  ],
  ['critic', [[ASK_CRITIC, 'look', 'done', '63.64%', '22.73%', null]]],
  ['director', [['reply', 'reply', 'done', '95.45%', '4.55%', null]]],
];

describe('stepLanes: a lane a member, a bar a consult that began (low-text-round R1, A2)', () => {
  it('draws no lane with nothing asked, and no bar before the analyst is consulted', () => {
    expect(stepLanes(modelOf([]))).toEqual([]);
    const asked = stepLanes(modelOf(until(message(REQUEST))));
    expect(shape(asked)).toEqual([
      ['analyst', []],
      ['writer', []],
      ['artist', []],
      ['critic', []],
      ['director', []],
    ]);
    // A lane is its member in the member's own colour, the entry's marked.
    expect(asked.map((lane) => [lane.member, lane.colour, lane.entry])).toEqual([
      ['analyst', '#a678ff', false],
      ['writer', '#ff5fa2', false],
      ['artist', '#22d3ee', false],
      ['critic', '#3ddc97', false],
      ['director', '#4c8dff', true],
    ]);
  });

  it('the analyst consulted: one bar, Read, working, from its consult to the newest event', () => {
    // The consult itself is the newest event: a 2, m 2, from 1; (2 − 1) / (2 − 1) and (2 − 2) / (2 − 1).
    const consulted = stepLanes(modelOf(until(message(ASK_ANALYST))));
    expect(shape(consulted)).toEqual([
      ['analyst', [[ASK_ANALYST, 'read', 'working', '100.00%', '0.00%', null]]],
      ['writer', []],
      ['artist', []],
      ['critic', []],
      ['director', []],
    ]);
    // Its model call begun: a 2, m 3; (2 − 1) / (3 − 1) and (3 − 2) / (3 − 1). The server has named its model.
    const calling = stepLanes(modelOf(until((e) => e.type === 'model_start' && e.call === 'span-analyst')));
    expect(places(calling)).toEqual([[ASK_ANALYST, '50.00%', '50.00%']]);
    expect(names(calling)).toEqual([`Read, running, ${STUDIO_CHAT}`]);
    // And ended, its answer not yet in: a 2, m 4; 1 / 3 and 2 / 3.
    const called = stepLanes(modelOf(until((e) => e.type === 'model_done' && e.call === 'span-analyst')));
    expect(places(called)).toEqual([[ASK_ANALYST, '33.33%', '66.67%']]);
  });

  it('mid-draw: the artist’s bar working, its fill the open call’s step of its total', () => {
    // seq 12: the artist asked at 10, its generate at step 1 of 8. From 1, a span of 11: 9 / 11 and 2 / 11; 100 × 1 / 8
    // is 12.5, a whole 13.
    const lanes = stepLanes(modelOf(until((e) => e.type === 'tool_progress')));
    expect(shape(lanes)).toEqual([
      ['analyst', [[ASK_ANALYST, 'read', 'done', '9.09%', '27.27%', null]]],
      ['writer', [[ASK_WRITER, 'write', 'done', '45.45%', '27.27%', null]]],
      ['artist', [[ASK_ARTIST, 'draw', 'working', '81.82%', '18.18%', '13%']]],
      ['critic', []],
      ['director', []],
    ]);
    expect(names(lanes)).toEqual([
      `Read, done, ${STUDIO_CHAT}`,
      `Write, done, ${STUDIO_CHAT}`,
      `Draw, running, ${STUDIO_RUNG}`,
    ]);
    // Asked, its command not yet begun: working, with nothing filled.
    const asked = stepLanes(modelOf(until(message(ASK_ARTIST))));
    expect(asked[2]?.bars.map((bar) => [bar.state, bar.progress, bar.name])).toEqual([
      ['working', '0%', 'Draw, running'],
    ]);
  });

  it('at the end: five lanes holding one, one, two, one and one bars, all done, the reply’s ending at exactly 100 %', () => {
    const lanes = stepLanes(modelOf(STUDIO_LOCAL));
    expect(shape(lanes)).toEqual(WHOLE);
    expect(names(lanes)).toEqual([
      `Read, done, ${STUDIO_CHAT}`,
      `Write, done, ${STUDIO_CHAT}`,
      `Draw, done, ${STUDIO_RUNG}`,
      // The artist's finish ran no call: no model is named, as none is guessed.
      'Draw, done',
      `Review, done, ${STUDIO_CHAT}`,
      'Reply, done',
    ]);
    const ends = lanes.flatMap((lane) => lane.bars.map((bar) => percent(bar.left) + percent(bar.width)));
    expect(ends.every((end) => end <= WHOLE_TRACK)).toBe(true);
    expect(ends.at(-1)).toBe(WHOLE_TRACK);
  });

  it('ten further events after the reply, a member joining among them, move no bar', () => {
    const later: readonly RunEvent[] = [
      { type: 'agent_joined', agent: 'critic-2' },
      { type: 'model_start', handle: 'critic-2', call: 'late-1', model: STUDIO_CHAT },
      { type: 'model_done', handle: 'critic-2', call: 'late-1', outcome: 'ok', model: STUDIO_CHAT },
      {
        type: 'tool_start',
        handle: 'artist-1',
        call: 'late-2',
        module: 'image_generation',
        tool: 'generate',
        summary: 'generate name=b6',
        at: '2026-12-06T23:52:00.000Z',
        rung: STUDIO_RUNG,
      },
      {
        type: 'tool_progress',
        handle: 'artist-1',
        call: 'late-2',
        step: FIRST,
        total: STEPS,
        at: '2026-12-06T23:52:01.000Z',
      },
      {
        type: 'tool_progress',
        handle: 'artist-1',
        call: 'late-2',
        step: SECOND,
        total: STEPS,
        at: '2026-12-06T23:52:02.000Z',
      },
      { type: 'tool_done', handle: 'artist-1', call: 'late-2', at: '2026-12-06T23:52:03.000Z', outcome: 'ok' },
      { type: 'gap' },
      { type: 'agent_joined', agent: 'writer-2' },
      { type: 'error', reason: 'refused', detail: 'late' },
    ];
    const before = modelOf(STUDIO_LOCAL);
    const after = reduceAll(before, later);
    expect(after.seq - before.seq).toBe(LATER_EVENTS);
    expect(shape(stepLanes(after))).toEqual(WHOLE);
  });

  it('a request stopped with the writer unanswered: that bar failed, ending at 100 %, and later events move nothing', () => {
    // seq: the request 1, the analyst 2 to 5, the writer asked 6, its call begun 7, the writer gone 8, which ends its
    // call there. `to` is the largest of the request's messages and its calls' starts and ends, 8: a span of 7.
    const stopped: readonly RunEvent[] = [
      ...until((e) => e.type === 'model_start' && e.call === 'span-writer'),
      { type: 'agent_left', agent: 'writer-1', detail: 'stopped' },
    ];
    const expected = [
      ['analyst', [[ASK_ANALYST, 'read', 'done', '14.29%', '42.86%', null]]],
      ['writer', [[ASK_WRITER, 'write', 'failed', '71.43%', '28.57%', null]]],
      ['artist', []],
      ['critic', []],
      ['director', []],
    ];
    const lanes = stepLanes(modelOf(stopped));
    expect(shape(lanes)).toEqual(expected);
    expect(names(lanes)).toEqual([`Read, done, ${STUDIO_CHAT}`, `Write, stopped, ${STUDIO_CHAT}`]);
    const later: readonly RunEvent[] = [
      { type: 'agent_joined', agent: 'writer-2' },
      { type: 'gap' },
      { type: 'error', reason: 'refused', detail: 'late' },
    ];
    expect(shape(stepLanes(modelOf([...stopped, ...later])))).toEqual(expected);
  });

  it('rejoined from the history: the same bars by key, lane, stage and state, placed by its own count of events', () => {
    // A history holds messages alone, twelve of them: the request 1, the analyst 2 and 3, the writer 4 and 5, the
    // artist 6 and 7, the critic 8 and 9, the finish 10 and 11, the reply 12. From 1, a span of 11.
    const lanes = stepLanes(modelOf(asHistory(STUDIO_LOCAL)));
    expect(shape(lanes)).toEqual([
      ['analyst', [[ASK_ANALYST, 'read', 'done', '9.09%', '9.09%', null]]],
      ['writer', [[ASK_WRITER, 'write', 'done', '27.27%', '9.09%', null]]],
      [
        'artist',
        [
          [ASK_ARTIST, 'draw', 'done', '45.45%', '9.09%', null],
          [ASK_FINISH, 'draw', 'done', '81.82%', '9.09%', null],
        ],
      ],
      ['critic', [[ASK_CRITIC, 'look', 'done', '63.64%', '9.09%', null]]],
      ['director', [['reply', 'reply', 'done', '90.91%', '9.09%', null]]],
    ]);
    // No event of a history names a model, so no bar names one.
    expect(names(lanes)).toEqual([
      'Read, done',
      'Write, done',
      'Draw, done',
      'Draw, done',
      'Review, done',
      'Reply, done',
    ]);
  });

  it('shows the newest request’s steps alone', () => {
    const second: RunEvent = {
      type: 'message',
      id: 'second',
      from: STUDIO_USER,
      to: 'director-1',
      kind: 'input',
      text: 'a red kite',
      at: '2026-12-06T23:53:00.000Z',
      conversation: 'second',
      user: STUDIO_USER,
      asks: false,
      files: [],
      history: false,
    };
    expect(places(stepLanes(modelOf([...STUDIO_LOCAL, second])))).toEqual([]);
  });

  it('fills a Draw bar from its own member’s open command for this request alone, and 0 % from one with no total yet', () => {
    // seq 11: the artist's generate begun and no step yet sent, its total 0. From 1, a span of 10: 9 / 10 and 1 / 10.
    const begun = stepLanes(modelOf(until((e) => e.type === 'tool_start')));
    expect(shape(begun.slice(2, 3))).toEqual([['artist', [[ASK_ARTIST, 'draw', 'working', '90.00%', '10.00%', '0%']]]]);
    // seq 12, the generate at step 1 of 8 (13 %), and after it four calls the fill must not read: another member's
    // open command (4 of 8), the artist's open command for another request (6 of 8), the artist's open model call,
    // and the artist's finished command (8 of 8).
    const mid = modelOf(until((e) => e.type === 'tool_progress'));
    const real = mid.calls.find((c) => c.call === 'tool-generate');
    if (real === undefined) throw new Error('the studio run has no generate');
    const decoys = [
      { ...real, call: 'other-member', agent: 'critic', step: 4, total: STEPS },
      { ...real, call: 'other-request', conversation: 'earlier', step: 6, total: STEPS },
      { ...real, call: 'a-model-call', kind: 'model', model: '', tool: '', step: 0, total: 0 },
      { ...real, call: 'finished', end: mid.seq, step: STEPS, total: STEPS },
    ] as const;
    const lanes = stepLanes({ ...mid, calls: [...mid.calls, ...decoys] });
    expect(shape(lanes.slice(2, 3))).toEqual([
      ['artist', [[ASK_ARTIST, 'draw', 'working', '81.82%', '18.18%', '13%']]],
    ]);
  });

  it('a consult with no answer is done once the reply is in (R1 (e)), its bar to the reply', () => {
    // The critic's answer left out: the request 1, the critic asked at 15, the reply at 22. 14 / 21 and 7 / 21.
    const lanes = stepLanes(modelOf(STUDIO_LOCAL.filter((e) => !(e.type === 'message' && e.id === ANSWER_CRITIC))));
    expect(shape(lanes.slice(3, 4))).toEqual([['critic', [[ASK_CRITIC, 'look', 'done', '66.67%', '33.33%', null]]]]);
  });

  it('gives a member with no stage a lane, after the stages’ members and the entry (R1 (b))', () => {
    // The entry first, then the member with no stage, then the rest: the lanes put it last all the same.
    const [entry, ...rest] = STUDIO_RUN.roster;
    if (entry === undefined) throw new Error('the studio run has no roster');
    const run = { ...STUDIO_RUN, roster: [entry, ARCHIVIST, ...rest] };
    const lanes = stepLanes(reduceAll(initialModel(run, STUDIO_USER), until(message(REQUEST))));
    expect(shape(lanes)).toEqual([
      ['analyst', []],
      ['writer', []],
      ['artist', []],
      ['critic', []],
      ['director', []],
      ['archivist', []],
    ]);
  });

  it('a request stopped just after a message: its span ends at that message, the last of its events', () => {
    // seq: the request 1, the analyst 2 to 5, the writer asked 6, its call 7 and 8, its answer 9, then the writer gone
    // (10, no event of the request). From 1 to 9, a span of 8: 1 / 8 and 3 / 8, then 5 / 8 and 3 / 8.
    const lanes = stepLanes(
      modelOf([...until(message(ANSWER_WRITER)), { type: 'agent_left', agent: 'writer-1', detail: 'stopped' }]),
    );
    expect(shape(lanes.slice(0, 2))).toEqual([
      ['analyst', [[ASK_ANALYST, 'read', 'done', '12.50%', '37.50%', null]]],
      ['writer', [[ASK_WRITER, 'write', 'done', '62.50%', '37.50%', null]]],
    ]);
  });

  it('a stopped request’s span reads none of another request’s messages or calls, though they come later', () => {
    // An earlier request still waiting when this one stops, then worked on: its message at 10 and its call at 11 are
    // not this one's. seq: the earlier request 1, this one 2, the analyst 3 to 6, the writer asked 7, its call begun 8,
    // the writer gone 9, which ends the call. From 2 to 9, a span of 7: 1 / 7 and 3 / 7, then 5 / 7 and 2 / 7.
    const [request] = STUDIO_LOCAL;
    if (request?.type !== 'message') throw new Error('the studio run begins with no request');
    const earlier = { ...request, id: 'earlier', conversation: 'earlier', text: 'a red kite' };
    const lanes = stepLanes(
      modelOf([
        earlier,
        ...until((e) => e.type === 'model_start' && e.call === 'span-writer'),
        { type: 'agent_left', agent: 'writer-1', detail: 'stopped' },
        { ...earlier, id: 'earlier-ask', from: 'director-1', to: 'analyst-1', kind: 'internal', text: 'classify' },
        { type: 'model_start', handle: 'analyst-1', call: 'earlier-call', model: STUDIO_CHAT },
      ]),
    );
    expect(shape(lanes.slice(0, 2))).toEqual([
      ['analyst', [[ASK_ANALYST, 'read', 'done', '14.29%', '42.86%', null]]],
      ['writer', [[ASK_WRITER, 'write', 'failed', '71.43%', '28.57%', null]]],
    ]);
  });

  it('starts the Reply bar at the last message of this request to the entry, not one between members or of another', () => {
    // Before the reply, a message between two members of this request (23) and one to the entry of another (24). The
    // reply at 25; the last message of this request to the entry is the artist's at 22. From 1, a span of 24: 21 / 24
    // and 3 / 24.
    const reply = STUDIO_LOCAL.at(-1);
    if (reply?.type !== 'message') throw new Error('the studio run ends with no reply');
    const between = { ...reply, id: 'between', from: 'analyst-1', to: 'writer-1', kind: 'internal', text: 'aside' };
    const other = { ...between, id: 'other', to: 'director-1', conversation: 'earlier' };
    const lanes = stepLanes(modelOf([...STUDIO_LOCAL.slice(0, -1), between, other, reply]));
    expect(shape(lanes.slice(4, 5))).toEqual([['director', [['reply', 'reply', 'done', '87.50%', '12.50%', null]]]]);
  });

  it('never lets two rounded percents pass 100: a bar ending at the newest event ends at 100 % exactly', () => {
    // A span of 32 with a bar from 31: 96.875 % and 3.125 % each round up, to 96.88 and 3.13, which is 100.01.
    const quiet = Array.from({ length: QUIET_EVENTS }, (_, n): RunEvent => ({
      type: 'agent_joined',
      agent: `critic-${String(n)}`,
    }));
    const last: RunEvent = { type: 'agent_joined', agent: 'critic-99' };
    // seq: the request 1, thirty quiet events to 31, the analyst asked at 32, one more event, 33. From 1, a span of 32.
    const [request, consult] = STUDIO_LOCAL;
    if (request === undefined || consult === undefined) throw new Error('the studio run has no request and consult');
    expect(places(stepLanes(modelOf([request, ...quiet, consult, last])))).toEqual([[ASK_ANALYST, '96.88%', '3.12%']]);
  });
});

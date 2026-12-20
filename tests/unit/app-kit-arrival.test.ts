// The kit's reducer against the order events arrive in (docs/plans/archive/applications.md, Version 1, R65 as amended
// 2026-12-11). The website's relay sends a channel's history at about four messages a second and every live event ahead
// of what still waits of it (src/daemon/cloud/channel-relay.ts, `pumpQueue`), so a page opened on a channel with
// history hears a live message before older ones; and after a gap the history comes again beside the live stream. Each
// host keeps the order within the history and within the live events, and no more. So every case here folds every
// interleaving of the two, and each must give the model the events give in the order they happened.

import { describe, expect, it } from 'vitest';

import { initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { MessageEvent, RunEvent } from '../../src/app-kit/contract.js';
import { B1E_PNG, B1_PNG, RUN_UP, USER } from '../fixtures/apps/generation.js';

/** A message at second `at` of one minute: the server's own stamp, from its one clock. */
function said(
  id: string,
  conversation: string,
  from: string,
  to: string,
  at: number,
  more: Partial<MessageEvent> = {},
): MessageEvent {
  return {
    type: 'message',
    id,
    from,
    to,
    kind: from === USER ? 'input' : 'internal',
    text: `${id} said`,
    at: new Date(Date.UTC(2026, 11, 11, 9, 0, at)).toISOString(),
    conversation,
    user: USER,
    asks: false,
    files: [],
    history: false,
    ...more,
  };
}
const replayed = (events: readonly MessageEvent[]): readonly MessageEvent[] =>
  events.map((event) => ({ ...event, history: true }));

/** Every interleaving of `a` and `b`, each keeping its own order. */
function interleavings<T>(a: readonly T[], b: readonly T[]): readonly (readonly T[])[] {
  const [x, ...restA] = a;
  const [y, ...restB] = b;
  if (x === undefined) return [b];
  if (y === undefined) return [a];
  return [
    ...interleavings(restA, b).map((rest) => [x, ...rest]),
    ...interleavings(a, restB).map((rest) => [y, ...rest]),
  ];
}

const start = (): ActivityModel => initialModel(RUN_UP, USER);

/** What the page draws from, whichever way each message came. */
const drawn = (model: ActivityModel): unknown => ({
  seq: model.seq,
  links: model.links.map((l) => [l.id, l.seq]),
  artifacts: model.artifacts.map((a) => [a.key, a.file.name, a.final, a.seq]),
  requests: model.requests.map((r) => [r.conversation, r.text, r.at, r.state, r.reply?.id ?? null, r.seq]),
  calls: model.calls.map((c) => [c.call, c.conversation, c.start, c.end]),
  agents: model.agents.map((a) => [a.member, a.state]),
});

// An older request, answered; and one at work when the page opened.
const OLDER: readonly MessageEvent[] = [
  said('old', 'old', USER, 'director-1', 1),
  said('old-ask', 'old', 'director-1', 'writer-1', 2),
  said('old-answer', 'old', 'writer-1', 'director-1', 3),
  said('old-reply', 'old', 'director-1', USER, 4, { kind: 'output', files: [B1_PNG] }),
];
const RUNNING: readonly MessageEvent[] = [
  said('run', 'run', USER, 'director-1', 5),
  said('run-ask', 'run', 'director-1', 'writer-1', 6),
];
const DRAW: readonly RunEvent[] = [
  {
    type: 'tool_start',
    handle: 'director-1',
    call: 't-run',
    module: 'image_generation',
    tool: 'generate',
    summary: 'generate name=b2',
    at: '2026-12-11T09:00:08.000Z',
  },
  { type: 'tool_done', handle: 'director-1', call: 't-run', at: '2026-12-11T09:00:09.000Z', outcome: 'ok' },
];

describe('the history arriving beside live events (R65 as amended 2026-12-11)', () => {
  it('a request sent while the history still comes is the newest, whatever arrives after it', () => {
    const sent = [
      said('new', 'new', USER, 'director-1', 10),
      said('new-reply', 'new', 'director-1', USER, 20, { kind: 'output', files: [B1E_PNG] }),
    ];
    const orders = interleavings<RunEvent>(replayed(OLDER), sent);
    expect(orders).toHaveLength(15);
    for (const order of orders) {
      const model = reduceAll(start(), order);
      expect(model.requests.map((r) => [r.conversation, r.state, r.reply?.id, r.seq])).toEqual([
        ['old', 'done', 'old-reply', 1],
        ['new', 'done', 'new-reply', 5],
      ]);
      expect(model.artifacts.map((a) => [a.key, a.seq])).toEqual([
        ['old-reply/0', 4],
        ['new-reply/0', 6],
      ]);
      expect(model.links.map((l) => [l.id, l.seq, l.live])).toEqual([
        ['old', 1, false],
        ['old-ask', 2, false],
        ['old-answer', 3, false],
        ['old-reply', 4, false],
        ['new', 5, true],
        ['new-reply', 6, true],
      ]);
    }
  });

  it('a page opened while a job runs: its command, its answer and a second request, in every order of arrival', () => {
    const live: readonly RunEvent[] = [
      said('run-answer', 'run', 'writer-1', 'director-1', 7),
      ...DRAW,
      said('run-reply', 'run', 'director-1', USER, 10, { kind: 'output', files: [B1E_PNG] }),
      said('next', 'next', USER, 'director-1', 11),
      { type: 'model_start', handle: 'critic-1', call: 'c-next', model: 'chat' },
    ];
    const history = replayed([...OLDER, ...RUNNING]);
    const inOrder = drawn(reduceAll(start(), [...history, ...live]));
    expect(inOrder).toEqual({
      seq: 12,
      links: [
        ['old', 1],
        ['old-ask', 2],
        ['old-answer', 3],
        ['old-reply', 4],
        ['run', 5],
        ['run-ask', 6],
        ['run-answer', 7],
        ['run-reply', 10],
        ['next', 11],
      ],
      artifacts: [
        ['old-reply/0', 'b1.png', true, 4],
        ['run-reply/0', 'b1e.png', true, 10],
      ],
      requests: [
        ['old', 'old said', '2026-12-11T09:00:01.000Z', 'done', 'old-reply', 1],
        ['run', 'run said', '2026-12-11T09:00:05.000Z', 'done', 'run-reply', 5],
        ['next', 'next said', '2026-12-11T09:00:11.000Z', 'working', null, 11],
      ],
      calls: [
        ['t-run', 'run', 8, 9],
        ['c-next', 'next', 12, null],
      ],
      agents: [
        ['director', 'idle'],
        ['analyst', 'idle'],
        ['writer', 'idle'],
        ['critic', 'thinking'],
      ],
    });
    const orders = interleavings<RunEvent>(history, live);
    expect(orders).toHaveLength(924);
    orders.forEach((order) => {
      expect(drawn(reduceAll(start(), order))).toEqual(inOrder);
    });
  });

  it('a member that left while the history still comes: the job it was on is stopped, in every order of arrival', () => {
    const live: readonly RunEvent[] = [
      ...DRAW.slice(0, 1),
      { type: 'agent_left', agent: 'director-1', detail: 'stopped' },
    ];
    for (const order of interleavings<RunEvent>(replayed([...OLDER, ...RUNNING]), live)) {
      const model = reduceAll(start(), order);
      expect(model.requests.map((r) => [r.conversation, r.state])).toEqual([
        ['old', 'done'],
        ['run', 'failed'],
      ]);
      expect(model.calls.map((c) => [c.call, c.conversation, c.outcome])).toEqual([['t-run', 'run', ':left']]);
    }
  });

  it('a person’s answer to a question heard before their request: the request keeps its own words and time', () => {
    const history = replayed([
      said('q', 'q', USER, 'director-1', 1),
      said('q-asks', 'q', 'director-1', USER, 2, { kind: 'output', asks: true }),
    ]);
    const answer = [said('q-answer', 'q', USER, 'director-1', 3)];
    for (const order of interleavings<RunEvent>(history, answer)) {
      const model = reduceAll(start(), order);
      expect(model.requests.map((r) => [r.text, r.at, r.state, r.seq])).toEqual([
        ['q said', '2026-12-11T09:00:01.000Z', 'working', 1],
      ]);
    }
  });
});

describe('the history and the server’s clock', () => {
  it('a message of the history goes before a live one of the same millisecond, or of an earlier time (a clock set back)', () => {
    for (const at of [4, 2]) {
      const live = said('new', 'new', USER, 'director-1', at);
      const model = reduceAll(start(), [live, ...replayed(OLDER)]);
      expect(model.requests.map((r) => [r.conversation, r.state, r.seq])).toEqual([
        ['old', 'done', 1],
        ['new', 'waiting', 5],
      ]);
      expect(model.links.map((l) => [l.id, l.seq])).toEqual([
        ['old', 1],
        ['old-ask', 2],
        ['old-answer', 3],
        ['old-reply', 4],
        ['new', 5],
      ]);
    }
  });
});

describe('the history in its own order, whatever the server’s clock says', () => {
  it('two requests with the clock set back an hour between them: the one sent last is the newest', () => {
    const model = reduceAll(
      start(),
      replayed([
        said('a', 'a', USER, 'director-1', 3601),
        said('a-reply', 'a', 'director-1', USER, 3602, { kind: 'output' }),
        said('b', 'b', USER, 'director-1', 3),
        said('b-reply', 'b', 'director-1', USER, 4, { kind: 'output' }),
      ]),
    );
    expect(model.links.map((l) => [l.id, l.seq])).toEqual([
      ['a', 1],
      ['a-reply', 2],
      ['b', 3],
      ['b-reply', 4],
    ]);
    expect(model.requests.map((r) => [r.conversation, r.state, r.seq])).toEqual([
      ['a', 'done', 1],
      ['b', 'done', 3],
    ]);
  });

  it('a step of a job stamped before its request, a live request beside it: the job’s messages keep their order', () => {
    const job = replayed([
      said('a', 'a', USER, 'director-1', 5),
      said('a-ask', 'a', 'director-1', 'writer-1', 4),
      said('a-answer', 'a', 'writer-1', 'director-1', 6),
    ]);
    for (const order of interleavings<RunEvent>(job, [said('new', 'new', USER, 'director-1', 7)]))
      expect(reduceAll(start(), order).links.map((l) => [l.id, l.seq])).toEqual([
        ['a', 1],
        ['a-ask', 2],
        ['a-answer', 3],
        ['new', 4],
      ]);
  });
});

describe('the history replayed after a gap (R65 as amended 2026-12-11)', () => {
  it('what the gap hid takes its place between what was heard before and what came after, in every order of arrival', () => {
    const before = [...OLDER, ...RUNNING];
    const hidden = [
      said('run-answer', 'run', 'writer-1', 'director-1', 9),
      said('run-reply', 'run', 'director-1', USER, 10, { kind: 'output', files: [B1E_PNG] }),
    ];
    const after: readonly RunEvent[] = [
      said('next', 'next', USER, 'director-1', 11),
      { ...DRAW[0], call: 't-next' } as RunEvent,
    ];
    const gapped = reduceAll(start(), [...replayed(OLDER), ...RUNNING, ...DRAW.slice(0, 1), { type: 'gap' }]);
    // The replay holds what the page has, in part and whole, and what it missed.
    for (const order of interleavings<RunEvent>(replayed([...before.slice(3), ...hidden]), after)) {
      expect(drawn(reduceAll(gapped, order))).toEqual({
        seq: 12,
        links: [
          ['old', 1],
          ['old-ask', 2],
          ['old-answer', 3],
          ['old-reply', 4],
          ['run', 5],
          ['run-ask', 6],
          ['run-answer', 9],
          ['run-reply', 10],
          ['next', 11],
        ],
        artifacts: [
          ['old-reply/0', 'b1.png', true, 4],
          ['run-reply/0', 'b1e.png', true, 10],
        ],
        requests: [
          ['old', 'old said', '2026-12-11T09:00:01.000Z', 'done', 'old-reply', 1],
          ['run', 'run said', '2026-12-11T09:00:05.000Z', 'done', 'run-reply', 5],
          ['next', 'next said', '2026-12-11T09:00:11.000Z', 'working', null, 11],
        ],
        calls: [
          ['t-run', 'run', 7, 8],
          ['t-next', 'next', 12, null],
        ],
        agents: [
          ['director', 'tool'],
          ['analyst', 'idle'],
          ['writer', 'idle'],
          ['critic', 'idle'],
        ],
      });
    }
  });

  it('an older message still waiting when the gap came goes before the live one heard ahead of it', () => {
    const live = said('new', 'new', USER, 'director-1', 10);
    const gapped = reduceAll(start(), [live, { type: 'gap' }]);
    const model = reduceAll(gapped, replayed([...OLDER, live]));
    expect(model.requests.map((r) => [r.conversation, r.state, r.seq])).toEqual([
      ['old', 'done', 1],
      ['new', 'waiting', 5],
    ]);
    expect(model.seq).toBe(6);
  });

  it('a gap, or two, before the job’s own request came: the command heard running is still its request’s', () => {
    const history = replayed([...OLDER, ...RUNNING]);
    const progress = (step: number): RunEvent => ({
      type: 'tool_progress',
      handle: 'director-1',
      call: 't-run',
      step,
      total: 4,
      at: '2026-12-11T09:00:09.000Z',
    });
    for (const gaps of [1, 2])
      for (let told = 0; told < history.length - 1; told += 1) {
        const cut: readonly RunEvent[] = [...history.slice(0, told), { type: 'gap' }];
        const model = reduceAll(start(), [
          ...DRAW.slice(0, 1),
          ...Array.from({ length: gaps }, () => cut).flat(),
          ...DRAW.slice(0, 1),
          ...history,
          progress(3),
        ]);
        expect(model.calls.map((c) => [c.call, c.conversation, c.start, c.end, c.step])).toEqual([
          ['t-run', 'run', 7, null, 3],
        ]);
        expect(model.requests.map((r) => [r.conversation, r.state, r.seq])).toEqual([
          ['old', 'done', 1],
          ['run', 'working', 5],
        ]);
        expect([model.gapAt, model.toldAt, model.seq]).toEqual([7 + gaps, 6, 9 + gaps]);
      }
  });

  it('a command heard while only an answered request is known is no request’s once the answer is told', () => {
    const model = reduceAll(start(), [...replayed(OLDER.slice(0, 3)), ...DRAW.slice(0, 1)]);
    expect(model.calls.map((c) => c.conversation)).toEqual(['old']);
    const told = reduceAll(model, replayed(OLDER.slice(3)));
    expect(told.calls.map((c) => [c.conversation, c.start])).toEqual([['', 5]]);
  });

  it('the first of a request’s two replies is its answer, whichever is heard first', () => {
    const history = replayed(OLDER);
    const second = [said('old-more', 'old', 'director-1', USER, 5, { kind: 'output' })];
    for (const order of interleavings<RunEvent>(history, second))
      expect(reduceAll(start(), order).requests.map((r) => [r.state, r.reply?.id])).toEqual([['done', 'old-reply']]);
  });

  it('a step of the replay does not put a stopped request back to work; its reply still makes it done', () => {
    const stopped = reduceAll(start(), [
      ...RUNNING,
      { type: 'agent_left', agent: 'director-1', detail: 'stopped' },
      { type: 'gap' },
    ]);
    const step = reduceAll(stopped, replayed([said('run-answer', 'run', 'writer-1', 'director-1', 7)]));
    expect(step.requests.map((r) => r.state)).toEqual(['failed']);
    const answered = reduceAll(
      step,
      replayed([said('run-reply', 'run', 'director-1', USER, 8, { kind: 'output', files: [B1E_PNG] })]),
    );
    expect(answered.requests.map((r) => [r.state, r.reply?.id])).toEqual([['done', 'run-reply']]);
  });

  it('keeps the newest 200 links by their time: an older one that comes late is the one dropped', () => {
    const live = Array.from({ length: 200 }, (_, n) =>
      said(`l-${String(n)}`, 'live', n === 0 ? USER : 'writer-1', 'director-1', 100 + n),
    );
    const model = reduceAll(start(), [...live, ...replayed(OLDER)]);
    expect([model.links.length, model.links[0]?.id, model.links.at(-1)?.id]).toEqual([200, 'l-0', 'l-199']);
    expect(model.requests.map((r) => [r.conversation, r.state, r.reply?.id ?? null])).toEqual([
      ['old', 'done', 'old-reply'],
      ['live', 'working', null],
    ]);
  });
});

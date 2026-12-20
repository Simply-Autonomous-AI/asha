// The kit's reducer (docs/plans/archive/applications.md, Version 1, R65, A47), over the recorded fixture stream of one
// generation (tests/fixtures/apps/generation.ts): the exact model it folds to, the call in flight between a model
// call's first delta and its end, the model a pack command runs on (the rung its summary names, else one named for the
// command), the same stream twice equal, the stream as history equal in links and artifacts with no activity, a repeated
// message id changing nothing, and an unknown event type counted and skipped.

import { describe, expect, it } from 'vitest';

import {
  CALL_LIMIT,
  EVERYONE,
  LINK_LIMIT,
  PERSON,
  initialModel,
  kindOf,
  memberOf,
  reduce,
  reduceAll,
  withRun,
  type ActivityModel,
  type Link,
} from '../../src/app-kit/activity.js';
import type { RunEvent } from '../../src/app-kit/contract.js';
import {
  AFTER_MID_GENERATE,
  B1_JSON,
  B1_PNG,
  CHAT,
  CONVERSATION,
  GENERATION,
  REPLY_TEXT,
  RUN_DOWN,
  RUN_UP,
  UNTIL_MID_GENERATE,
  USER,
  asHistory,
} from '../fixtures/apps/generation.js';

const start = (): ActivityModel => initialModel(RUN_UP, USER);
const linkShape = (l: Link): readonly [string, string, string, string, string, readonly unknown[]] => [
  l.id,
  l.from,
  l.to,
  l.kind,
  l.text,
  l.files,
];

describe('reduce over one generation (A47)', () => {
  const done = reduceAll(start(), GENERATION);

  it('ends with the four agents idle, in roster order with the entry first, each in its colour', () => {
    expect(done.agents).toEqual([
      {
        member: 'director',
        handle: 'director-1',
        colour: '#4c8dff',
        model: CHAT,
        entry: true,
        state: 'idle',
        detail: '',
        tool: null,
      },
      {
        member: 'analyst',
        handle: 'analyst-1',
        colour: '#22d3ee',
        model: CHAT,
        entry: false,
        state: 'idle',
        detail: '',
        tool: null,
      },
      {
        member: 'writer',
        handle: 'writer-1',
        colour: '#a678ff',
        model: CHAT,
        entry: false,
        state: 'idle',
        detail: '',
        tool: null,
      },
      {
        member: 'critic',
        handle: 'critic-1',
        colour: '#ff5fa2',
        model: CHAT,
        entry: false,
        state: 'idle',
        detail: '',
        tool: null,
      },
    ]);
  });

  it('gives the Image Generation team’s five members a colour each, the artist among them (the owner, 2026-12-05)', () => {
    const names = ['director', 'artist', 'analyst', 'writer', 'critic'];
    const five = {
      ...RUN_UP,
      roster: names.map((member, n) => ({ member, entry: n === 0, model: CHAT })),
      agents: names.map((member) => ({ handle: `${member}-1`, member })),
    };
    // With four member colours the fifth member, the critic, took the entry's own blue and read as a second director.
    expect(initialModel(five, USER).agents.map((a) => [a.member, a.colour, a.entry])).toEqual([
      ['director', '#4c8dff', true],
      ['artist', '#22d3ee', false],
      ['analyst', '#a678ff', false],
      ['writer', '#ff5fa2', false],
      ['critic', '#3ddc97', false],
    ]);
  });

  it('holds the eight links in order, each with its whole text and its parties', () => {
    expect(done.links.map(linkShape)).toEqual([
      ['m-0001', PERSON, 'director', 'input', 'a blue mug', []],
      ['m-0002', 'director', 'analyst', 'internal', 'classify\nThe message: a blue mug', []],
      ['m-0003', 'analyst', 'director', 'internal', 'CASE: new', []],
      ['m-0004', 'director', 'writer', 'internal', 'caption\nThe message: a blue mug', []],
      [
        'm-0005',
        'writer',
        'director',
        'internal',
        'SHAPE: square\nQUALITY: default\nA blue ceramic mug on a table.',
        [],
      ],
      ['m-0006', 'director', 'critic', 'internal', 'look\n/channel/b1-preview.png', []],
      [
        'm-0007',
        'critic',
        'director',
        'internal',
        'SEEN: a blue ceramic mug on a plain table, one handle.\nACCEPT',
        [],
      ],
      ['m-0008', 'director', PERSON, 'output', REPLY_TEXT, [B1_PNG, B1_JSON]],
    ]);
    expect(done.links.every((l) => l.live && l.conversation === CONVERSATION)).toBe(true);
  });

  it('holds the reply’s two files as final artifacts by the director', () => {
    expect(done.artifacts.map((a) => [a.key, a.file, a.kind, a.by, a.final])).toEqual([
      ['m-0008/0', B1_PNG, 'image', 'director', true],
      ['m-0008/1', B1_JSON, 'text', 'director', true],
    ]);
  });

  it('lists the chat model, called by the analyst, writer and critic, then the generate rung, called by the director', () => {
    expect(done.models).toEqual([
      { id: CHAT, label: CHAT, colour: '#22d3ee', agents: ['analyst', 'writer', 'critic'], inFlight: [] },
      { id: 'hidream-i1-fast', label: 'hidream-i1-fast', colour: '#38bdf8', agents: ['director'], inFlight: [] },
    ]);
  });

  it('holds one request, done, with the reply', () => {
    expect(done.requests.map((r) => [r.conversation, r.text, r.state, r.reply?.id])).toEqual([
      [CONVERSATION, 'a blue mug', 'done', 'm-0008'],
    ]);
  });

  it('holds the four calls with their spans, the generate with its last step', () => {
    expect(
      done.calls.map((c) => [
        c.call,
        c.kind,
        c.agent,
        c.model,
        c.step,
        c.total,
        c.start,
        c.end,
        c.outcome,
        c.conversation,
      ]),
    ).toEqual([
      ['c-analyst', 'model', 'analyst', CHAT, 0, 0, 3, 4, 'ok', CONVERSATION],
      ['c-writer', 'model', 'writer', CHAT, 0, 0, 7, 8, 'ok', CONVERSATION],
      ['t-generate', 'tool', 'director', 'hidream-i1-fast', 16, 16, 10, 14, 'ok', CONVERSATION],
      ['c-critic', 'model', 'critic', CHAT, 0, 0, 16, 17, 'ok', CONVERSATION],
    ]);
    expect([done.seq, done.skipped, done.error]).toEqual([19, 0, null]);
  });

  it('has one call in flight from a call’s model_start to its model_done, on the model the events name', () => {
    const before = reduceAll(start(), GENERATION.slice(0, 2));
    expect(before.models).toEqual([]);
    const first = reduce(before, GENERATION[2] as RunEvent);
    expect(first.models.map((m) => [m.id, m.inFlight])).toEqual([[CHAT, [{ agent: 'analyst', call: 'c-analyst' }]]]);
    expect(first.agents[1]?.state).toBe('thinking');
    const pieces = reduceAll(first, GENERATION.slice(3, 5));
    expect(pieces.models[0]?.inFlight).toEqual([{ agent: 'analyst', call: 'c-analyst' }]);
    expect(pieces).toBe(first);
    const ended = reduce(pieces, GENERATION[5] as RunEvent);
    expect([ended.models[0]?.inFlight, ended.agents[1]?.state]).toEqual([[], 'idle']);
  });

  it('holds a model call whose pieces never arrived, from its model_start, on the same model and lines (A81)', () => {
    // The website's relay sends no piece of a consequential tool's arguments, which is all the analyst, the writer and
    // the critic write: their calls reach a bundle there as a model_start and a model_done with no piece between.
    const quiet = reduceAll(
      start(),
      GENERATION.filter((e) => e.type !== 'model_delta'),
    );
    expect(quiet.calls.map((c) => [c.call, c.kind, c.agent, c.model, c.outcome])).toEqual(
      done.calls.map((c) => [c.call, c.kind, c.agent, c.model, c.outcome]),
    );
    expect(quiet.models).toEqual(done.models);
    expect(quiet.agents.map((a) => a.state)).toEqual(['idle', 'idle', 'idle', 'idle']);
  });

  it('holds a call first heard of at its model_done on the model it names, nothing in flight (A81)', () => {
    const ends = reduceAll(
      start(),
      GENERATION.filter((e) => e.type !== 'model_delta' && e.type !== 'model_start'),
    );
    expect(
      ends.calls.map((c) => [c.call, c.kind, c.agent, c.model, c.start, c.end, c.outcome, c.conversation]),
    ).toEqual([
      ['c-analyst', 'model', 'analyst', CHAT, 3, 3, 'ok', CONVERSATION],
      ['c-writer', 'model', 'writer', CHAT, 6, 6, 'ok', CONVERSATION],
      ['t-generate', 'tool', 'director', 'hidream-i1-fast', 8, 12, 'ok', CONVERSATION],
      ['c-critic', 'model', 'critic', CHAT, 14, 14, 'ok', CONVERSATION],
    ]);
    expect(ends.models).toEqual(done.models);
    expect([ends.seq, ends.skipped]).toEqual([16, 0]);
    // It changes no member's state: a member running a command when the end arrives is still running it.
    const mid = reduceAll(start(), UNTIL_MID_GENERATE);
    const late = reduce(mid, { type: 'model_done', handle: 'director-1', call: 'c-late', outcome: 'ok', model: CHAT });
    expect(late.agents).toEqual(mid.agents);
    expect(late.requests).toEqual(mid.requests);
    expect(late.calls.at(-1)).toEqual({
      call: 'c-late',
      kind: 'model',
      agent: 'director',
      model: CHAT,
      module: '',
      tool: '',
      summary: '',
      step: 0,
      total: 0,
      at: '',
      start: mid.seq + 1,
      end: mid.seq + 1,
      outcome: 'ok',
      conversation: CONVERSATION,
    });
    // An end that names no model (a server before contract 1.3) holds the call on none (image-generation R45).
    const unnamed = reduce(mid, { type: 'model_done', handle: 'director-1', call: 'c-late', outcome: 'ok' });
    expect([unnamed.calls.at(-1)?.model, unnamed.models]).toEqual(['', mid.models]);
    // A model_done repeated, or one after its call's pieces, adds no second call.
    const again = reduce(ends, {
      type: 'model_done',
      handle: 'critic-1',
      call: 'c-critic',
      outcome: 'ok',
      model: CHAT,
    });
    expect(again.calls.map((c) => c.call)).toEqual(['c-analyst', 'c-writer', 't-generate', 'c-critic']);
  });

  it('mid-generate: the director running generate at step 2 of 16, one call in flight on the rung', () => {
    const mid = reduceAll(start(), UNTIL_MID_GENERATE);
    expect(mid.agents[0]).toEqual({
      member: 'director',
      handle: 'director-1',
      colour: '#4c8dff',
      model: CHAT,
      entry: true,
      state: 'tool',
      detail: '',
      tool: {
        module: 'image_generation',
        tool: 'generate',
        summary: 'generate name=b1 pipeline=hidream-i1-fast aspect=square seed=1',
        step: 2,
        total: 16,
      },
    });
    expect(mid.models[1]?.inFlight).toEqual([{ agent: 'director', call: 't-generate' }]);
    expect(mid.requests[0]?.state).toBe('working');
  });

  it('holds a command whose tool_start names no rung on no model, though its summary and the reply name one (R45)', () => {
    const events = GENERATION.map((e) => (e.type === 'tool_start' ? { ...e, rung: undefined } : e));
    const model = reduceAll(start(), events);
    expect(model.models.map((m) => [m.id, m.agents])).toEqual([[CHAT, ['analyst', 'writer', 'critic']]]);
    expect(model.calls.filter((c) => c.kind === 'tool').map((c) => [c.call, c.model])).toEqual([['t-generate', '']]);
  });

  it('gives the same model for the same stream twice', () => {
    expect(reduceAll(start(), GENERATION)).toEqual(done);
  });

  it('gives, from the history, the same links and artifacts and every agent idle', () => {
    const replayed = reduceAll(start(), asHistory(GENERATION));
    expect(replayed.links.map(linkShape)).toEqual(done.links.map(linkShape));
    expect(replayed.links.every((l) => !l.live)).toBe(true);
    const artifactShape = (a: (typeof done.artifacts)[number]): readonly unknown[] => [
      a.key,
      a.file,
      a.kind,
      a.by,
      a.conversation,
      a.at,
      a.final,
    ];
    expect(replayed.artifacts.map(artifactShape)).toEqual(done.artifacts.map(artifactShape));
    expect(replayed.agents.map((a) => a.state)).toEqual(['idle', 'idle', 'idle', 'idle']);
    expect(replayed.requests.map((r) => [r.state, r.reply?.id])).toEqual([['done', 'm-0008']]);
    // A history holds messages alone: no event names a model, so none is listed, the reply's `Made with` line
    // included (image-generation R45).
    expect(replayed.models).toEqual([]);
  });

  it('changes nothing for a message id it holds', () => {
    const again = reduce(done, GENERATION[0] as RunEvent);
    expect(again).toBe(done);
  });

  it('counts an unknown event type and changes nothing else', () => {
    const odd = reduce(done, { type: 'new_thing' } as unknown as RunEvent);
    expect(odd).toEqual({ ...done, skipped: 1 });
  });
});

describe('the reducer’s other events', () => {
  it('starts each member expected when the run is down, idle once withRun gives the online run', () => {
    const down = initialModel(RUN_DOWN, USER);
    expect(down.agents.map((a) => [a.member, a.state, a.handle])).toEqual([
      ['director', 'expected', ''],
      ['analyst', 'expected', ''],
      ['writer', 'expected', ''],
      ['critic', 'expected', ''],
    ]);
    expect(withRun(down, RUN_UP).agents.map((a) => [a.state, a.handle])).toEqual([
      ['idle', 'director-1'],
      ['idle', 'analyst-1'],
      ['idle', 'writer-1'],
      ['idle', 'critic-1'],
    ]);
  });

  it('marks a member joined with its handle, and left with why, failing the request being worked on', () => {
    const down = initialModel(RUN_DOWN, USER);
    const joined = reduce(down, { type: 'agent_joined', agent: 'writer-7' });
    expect(joined.agents[2]).toMatchObject({ member: 'writer', handle: 'writer-7', state: 'idle' });
    const asked = reduceAll(start(), UNTIL_MID_GENERATE);
    const left = reduce(asked, { type: 'agent_left', agent: 'director-1', detail: 'stopped' });
    expect([left.agents[0]?.state, left.agents[0]?.detail, left.requests[0]?.state]).toEqual([
      'left',
      'stopped',
      'failed',
    ]);
  });

  it('keeps the error a host reports', () => {
    const model = reduce(start(), { type: 'error', reason: 'failed', detail: 'the stream ended' });
    expect([model.error, model.seq]).toEqual([{ reason: 'failed', detail: 'the stream ended' }, 1]);
  });

  it('folds a gap as an event, keeps its place and changes nothing else', () => {
    const model = reduce(start(), { type: 'gap' });
    expect(model).toEqual({ ...start(), seq: 1, gapAt: 1 });
  });

  it('marks an agent asking the person, and a message to everyone', () => {
    const asking = reduce(start(), {
      type: 'message',
      id: 'm-9',
      from: 'director-1',
      to: USER,
      kind: 'output',
      text: 'Which one?',
      at: '2026-12-03T15:00:00.000Z',
      conversation: 'm-9',
      user: USER,
      asks: true,
      files: [],
      history: false,
    });
    expect(asking.agents[0]?.state).toBe('asking');
    const all = reduce(start(), {
      ...asking.links[0],
      type: 'message',
      id: 'm-10',
      from: 'director-1',
      to: 'everyone',
      user: USER,
      asks: false,
      files: [],
      history: false,
    } as RunEvent);
    expect(all.links[0]?.to).toBe(EVERYONE);
  });

  it('keeps a request working on an ask and a status, and done on the reply', () => {
    const base = reduceAll(start(), GENERATION.slice(0, 1));
    const status = reduce(base, {
      ...(AFTER_MID_GENERATE.at(-1) as RunEvent & { type: 'message' }),
      id: 'm-s',
      kind: 'status',
      files: [],
    });
    expect(status.requests[0]?.state).toBe('working');
  });

  it('maps a handle to its member: the run’s agents, a joined handle, else the handle less a trailing number', () => {
    const model = start();
    expect([memberOf(model, 'critic-1'), memberOf(model, 'director-12'), memberOf(model, 'critic')]).toEqual([
      'critic',
      'director',
      'critic',
    ]);
  });

  it('kinds a file by its extension', () => {
    expect(['b1.png', 'B1.JPG', 'x.webp', 'b1.json', 'notes.md', 'clip.mp4'].map(kindOf)).toEqual([
      'image',
      'image',
      'image',
      'text',
      'text',
      'other',
    ]);
  });

  it('keeps the newest 200 links and 400 calls', () => {
    const many: RunEvent[] = Array.from({ length: LINK_LIMIT + 5 }, (_, n) => ({
      type: 'message',
      id: `x-${String(n)}`,
      from: 'analyst-1',
      to: 'director-1',
      kind: 'internal',
      text: String(n),
      at: '2026-12-03T15:00:00.000Z',
      conversation: 'c',
      user: USER,
      asks: false,
      files: [],
      history: false,
    }));
    const model = reduceAll(start(), many);
    expect([model.links.length, model.links[0]?.id, model.seen.size]).toEqual([LINK_LIMIT, 'x-5', LINK_LIMIT + 5]);
    const calls: RunEvent[] = Array.from({ length: CALL_LIMIT + 1 }, (_, n) => ({
      type: 'model_delta',
      handle: 'writer-1',
      call: `k-${String(n)}`,
      part: '.',
    }));
    const called = reduceAll(start(), calls);
    expect([called.calls.length, called.calls[0]?.call]).toEqual([CALL_LIMIT, 'k-1']);
  });
});

describe('every call ends, on every path its end can take (the owner, 2026-12-06)', () => {
  const mid = (): ActivityModel => reduceAll(start(), UNTIL_MID_GENERATE);
  const rung = (model: ActivityModel): readonly unknown[] =>
    model.models.filter((m) => m.id === 'hidream-i1-fast').map((m) => m.inFlight);
  const generateCall = (model: ActivityModel): readonly unknown[] => {
    const c = model.calls.find((each) => each.call === 't-generate');
    return [c?.start, c?.end, c?.outcome, c?.step, c?.total];
  };

  it('done: a tool_done ends the call ok, off the rung, its agent idle', () => {
    const model = reduce(mid(), {
      type: 'tool_done',
      handle: 'director-1',
      call: 't-generate',
      at: 'x',
      outcome: 'ok',
    });
    expect([generateCall(model), rung(model), model.agents[0]?.state, model.agents[0]?.tool]).toEqual([
      [10, 13, 'ok', 2, 16],
      [[]],
      'idle',
      null,
    ]);
  });

  it('error and timed out: a failed tool_done and a timed-out model_done end their calls with the reason', () => {
    const failed = reduce(mid(), {
      type: 'tool_done',
      handle: 'director-1',
      call: 't-generate',
      at: 'x',
      outcome: 'failed',
    });
    expect([generateCall(failed), rung(failed), failed.agents[0]?.state]).toEqual([
      [10, 13, 'failed', 2, 16],
      [[]],
      'idle',
    ]);
    const thinking = reduce(start(), { type: 'model_start', handle: 'critic-1', call: 'c-9', model: CHAT });
    const timedOut = reduce(thinking, { type: 'model_done', handle: 'critic-1', call: 'c-9', outcome: 'timeout' });
    expect(timedOut.calls.map((c) => [c.call, c.start, c.end, c.outcome])).toEqual([['c-9', 1, 2, 'timeout']]);
    expect([timedOut.models[0]?.inFlight, timedOut.agents[3]?.state]).toEqual([[], 'idle']);
  });

  it('a gap: every open call ends as `:gap`, off its model, its agent idle; the request still worked on', () => {
    const thinking = reduce(mid(), { type: 'model_delta', handle: 'critic-1', call: 'c-9', part: 'text' });
    const gapped = reduce(thinking, { type: 'gap' });
    expect(gapped.calls.filter((c) => c.end === null)).toEqual([]);
    expect(gapped.calls.slice(-2).map((c) => [c.call, c.end, c.outcome])).toEqual([
      ['t-generate', 14, ':gap'],
      ['c-9', 14, ':gap'],
    ]);
    expect(gapped.models.map((m) => m.inFlight)).toEqual([[], []]);
    expect(gapped.agents.map((a) => [a.state, a.tool])).toEqual([
      ['idle', null],
      ['idle', null],
      ['idle', null],
      ['idle', null],
    ]);
    expect([gapped.requests[0]?.state, gapped.seq]).toEqual(['working', 14]);
  });

  it('a gap, then the call heard of again: its progress opens it once more, and its tool_done ends it', () => {
    const gapped = reduce(mid(), { type: 'gap' });
    const again = reduce(gapped, {
      type: 'tool_progress',
      handle: 'director-1',
      call: 't-generate',
      step: 9,
      total: 16,
      at: 'x',
    });
    expect([generateCall(again), rung(again), again.agents[0]?.state, again.agents[0]?.tool]).toEqual([
      [10, null, '', 9, 16],
      [[{ agent: 'director', call: 't-generate' }]],
      'tool',
      {
        module: 'image_generation',
        tool: 'generate',
        summary: 'generate name=b1 pipeline=hidream-i1-fast aspect=square seed=1',
        step: 9,
        total: 16,
      },
    ]);
    const ended = reduce(again, {
      type: 'tool_done',
      handle: 'director-1',
      call: 't-generate',
      at: 'y',
      outcome: 'ok',
    });
    expect([generateCall(ended), rung(ended), ended.agents[0]?.state]).toEqual([[10, 15, 'ok', 9, 16], [[]], 'idle']);
  });

  it('a gap, then the call’s start again (a page come back while it runs, live-reconnect R7): the one call opens once more, at its step, never a second', () => {
    const startEvent = GENERATION.find((e) => e.type === 'tool_start');
    if (startEvent === undefined) throw new Error('the generation has no tool_start');
    const gapped = reduce(mid(), { type: 'gap' });
    const again = reduceAll(gapped, [
      startEvent,
      { type: 'tool_progress', handle: 'director-1', call: 't-generate', step: 5, total: 16, at: 'x' },
    ]);
    expect(again.calls.filter((c) => c.call === 't-generate')).toHaveLength(1);
    expect([generateCall(again), rung(again), again.agents[0]?.state, again.agents[0]?.tool?.step]).toEqual([
      [10, null, '', 5, 16],
      [[{ agent: 'director', call: 't-generate' }]],
      'tool',
      5,
    ]);
    // A start heard again for a call still open, or one that truly ended, changes nothing.
    expect(reduce(mid(), startEvent).calls).toEqual(mid().calls);
    const ended = reduce(mid(), {
      type: 'tool_done',
      handle: 'director-1',
      call: 't-generate',
      at: 'y',
      outcome: 'ok',
    });
    expect(reduce(ended, startEvent).calls).toEqual(ended.calls);
    // A start heard again for a call its member's leaving ended changes nothing: the member stays gone.
    const left = reduce(mid(), { type: 'agent_left', agent: 'director-1', detail: 'stopped' });
    const leftAgain = reduce(left, startEvent);
    expect(leftAgain.calls).toEqual(left.calls);
    expect(leftAgain.agents).toEqual(left.agents);
    expect(leftAgain.agents[0]?.state).toBe('left');
  });

  it('a gap, then the call’s own end: its outcome recorded, and no member’s state changed', () => {
    const gapped = reduce(mid(), { type: 'gap' });
    const busy = reduce(gapped, { type: 'model_delta', handle: 'director-1', call: 'c-next', part: 'text' });
    const ended = reduce(busy, { type: 'tool_done', handle: 'director-1', call: 't-generate', at: 'y', outcome: 'ok' });
    expect([generateCall(ended), rung(ended), ended.agents[0]?.state]).toEqual([
      [10, 15, 'ok', 2, 16],
      [[]],
      'thinking',
    ]);
    // A model call opened again by its next piece after a gap.
    const thinking = reduce(start(), { type: 'model_start', handle: 'critic-1', call: 'c-9', model: CHAT });
    const back = reduceAll(thinking, [
      { type: 'gap' },
      { type: 'model_delta', handle: 'critic-1', call: 'c-9', part: 'text' },
    ]);
    expect(back.calls.map((c) => [c.call, c.start, c.end, c.outcome])).toEqual([['c-9', 1, null, '']]);
    expect([back.models[0]?.inFlight, back.agents[3]?.state, back.seq]).toEqual([
      [{ agent: 'critic', call: 'c-9' }],
      'thinking',
      3,
    ]);
  });

  it('stopped: a member that leaves ends its own open calls as `:left`, and its late tool_done records the outcome', () => {
    const thinking = reduce(mid(), { type: 'model_start', handle: 'critic-1', call: 'c-9', model: CHAT });
    const left = reduce(thinking, { type: 'agent_left', agent: 'director-1', detail: 'stopped' });
    expect(left.calls.slice(-2).map((c) => [c.call, c.end, c.outcome])).toEqual([
      ['t-generate', 14, ':left'],
      ['c-9', null, ''],
    ]);
    expect([rung(left), left.models[0]?.inFlight, left.agents[0]?.state, left.agents[3]?.state]).toEqual([
      [[]],
      [{ agent: 'critic', call: 'c-9' }],
      'left',
      'thinking',
    ]);
    const late = reduce(left, {
      type: 'tool_done',
      handle: 'director-1',
      call: 't-generate',
      at: 'y',
      outcome: 'internal',
    });
    expect([generateCall(late), late.agents[0]?.state]).toEqual([[10, 15, 'internal', 2, 16], 'left']);
  });

  it('a finished run replayed from the history holds no call and nothing in flight', () => {
    const replayed = reduceAll(start(), asHistory(GENERATION));
    expect([replayed.calls, replayed.models]).toEqual([[], []]);
  });

  it('model_start: a call begun with no piece is in flight and its agent thinking; a piece after it adds nothing', () => {
    const begun = reduce(start(), { type: 'model_start', handle: 'writer-1', call: 'c-w', model: CHAT });
    expect(begun.calls.map((c) => [c.call, c.kind, c.agent, c.model, c.start, c.end])).toEqual([
      ['c-w', 'model', 'writer', CHAT, 1, null],
    ]);
    expect([begun.models[0]?.inFlight, begun.agents[2]?.state]).toEqual([
      [{ agent: 'writer', call: 'c-w' }],
      'thinking',
    ]);
    const piece = reduce(begun, { type: 'model_delta', handle: 'writer-1', call: 'c-w', part: 'text' });
    expect(piece).toBe(begun);
    const repeated = reduce(begun, { type: 'model_start', handle: 'writer-1', call: 'c-w', model: CHAT });
    expect(repeated).toBe(begun);
    const ended = reduce(begun, { type: 'model_done', handle: 'writer-1', call: 'c-w', outcome: 'ok' });
    expect([ended.calls.map((c) => [c.end, c.outcome]), ended.models[0]?.inFlight, ended.agents[2]?.state]).toEqual([
      [[2, 'ok']],
      [],
      'idle',
    ]);
  });
});

describe('the model a pack command runs on, named by its tool_start (the owner, 2026-12-06: an edit said "edit model")', () => {
  // The studio's edit of 2026-12-06 20:55Z: the director asked the artist to edit b1.png "Make it blue"; the artist's
  // `edit` call's arguments (image, instruction, …, pipeline last) summarise past 200 characters, so the summary ends
  // in `…` before its pipeline, and the page named the dot for the command, "edit model".
  const summary =
    'image /channel/b1.png, instruction "Change the entire image to a solid blue color, maintaining its original composition and li…", seed 1, out /channel/, name b2, …';
  const edit = (rung?: string): RunEvent => ({
    type: 'tool_start',
    handle: 'director-1',
    call: 't-edit',
    module: 'image_generation',
    tool: 'edit',
    summary,
    at: '2026-12-06T20:55:24.400Z',
    ...(rung === undefined ? {} : { rung }),
  });

  it('names the dot for the rung the event carries, though the summary names none', () => {
    const model = reduce(start(), edit('qwen-image-edit-2511-lightning'));
    expect(model.models.map((m) => [m.id, m.label, m.agents, m.inFlight])).toEqual([
      [
        'qwen-image-edit-2511-lightning',
        'qwen-image-edit-2511-lightning',
        ['director'],
        [{ agent: 'director', call: 't-edit' }],
      ],
    ]);
    expect(model.calls.map((c) => [c.call, c.model])).toEqual([['t-edit', 'qwen-image-edit-2511-lightning']]);
  });

  it('takes the event’s rung over a rung the summary names', () => {
    const named = reduce(start(), { ...edit('firered-image-edit-1-1'), summary: 'pipeline omnigen-v1' } as RunEvent);
    expect(named.calls.map((c) => c.model)).toEqual(['firered-image-edit-1-1']);
  });
});

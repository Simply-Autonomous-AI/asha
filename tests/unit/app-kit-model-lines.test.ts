// Every model interaction drawn from the server's events alone (docs/plans/archive/image-generation.md R45, A64 and A65; the
// owner, 2026-12-06: "It should show every model interaction, based on streamed information from the server-side. The
// front-end should not fake any interactions without server-side telemetry driving it."). Over a stream shaped like the
// studio's log of the owner's run: each member's call draws exactly its stream to the model the server named, from the
// call's start to its end, on the daemon's page and the website's alike; and nothing is drawn that no event drove — no
// model's dot before a call, none for a call whose event names no model, none from a reply's words.

import { describe, expect, it } from 'vitest';

import { PERSON, initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent } from '../../src/app-kit/contract.js';
import { layoutStage } from '../../src/app-kit/layout.js';
import { modelNode, sceneOf, type Scene } from '../../src/app-kit/scene.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  STUDIO_CALLS,
  STUDIO_CHAT,
  STUDIO_LOCAL,
  STUDIO_RUN,
  STUDIO_RUNG,
  STUDIO_USER,
  STUDIO_WEBSITE,
} from '../fixtures/apps/studio-run.js';

const MEMBERS = ['artist', 'analyst', 'writer', 'critic'];
/** The scene test's stage: its size and its labels' widths. */
const STAGE = { width: 1280, height: 470, agentLabel: 132, entryLabel: 96, personLabel: 60, modelLabel: 180 } as const;
/** The critic's two calls: look_at, then reply. */
const CRITIC_CALLS = 2;

const sceneOfModel = (model: ActivityModel): Scene =>
  sceneOf(
    model,
    layoutStage({
      ...STAGE,
      person: PERSON,
      entry: 'director',
      members: MEMBERS,
      models: model.models.map((m) => modelNode(m.id)),
      key: true,
    }),
  );
const after = (events: readonly RunEvent[]): ActivityModel => reduceAll(initialModel(STUDIO_RUN, STUDIO_USER), events);
const sceneAfter = (events: readonly RunEvent[]): Scene => sceneOfModel(after(events));
/** The scene's lines that join a member to a model, as `member>model`. */
const modelLines = (scene: Scene): string[] =>
  scene.lines
    .filter((l) => l.b.startsWith('model:') || l.a.startsWith('model:'))
    .map((l) => (l.a.startsWith('model:') ? `${l.b}>${l.a}` : `${l.a}>${l.b}`))
    .sort(byCodeUnit);
const modelDots = (scene: Scene): string[] => scene.nodes.filter((n) => n.kind === 'model').map((n) => n.id);

/** The index of the event that starts `call` and of the one that ends it. */
function spanOf(events: readonly RunEvent[], call: string): readonly [number, number] {
  const first = events.findIndex((e) => 'call' in e && e.call === call);
  const last = events.findLastIndex((e) => 'call' in e && e.call === call);
  return [first, last];
}

describe.each([
  ['the daemon’s own page', STUDIO_LOCAL],
  ['the website', STUDIO_WEBSITE],
])('every member’s model call on %s, from the studio’s stream (A64)', (_page, events) => {
  it.each(STUDIO_CALLS.map((c) => [c.member, c.call, c.model] as const))(
    '%s’s call %s: one stream to %s from its start to its end, none before or after',
    (member, call, model) => {
      const [first, last] = spanOf(events, call);
      expect(sceneAfter(events.slice(0, first)).streams.filter((s) => s.call === call)).toEqual([]);
      const during = Array.from({ length: last - first }, (_, n) => sceneAfter(events.slice(0, first + 1 + n)).streams);
      expect(during).toEqual(during.map(() => [{ call, from: member, to: modelNode(model) }]));
      expect(sceneAfter(events.slice(0, last + 1)).streams).toEqual([]);
    },
  );

  it('ends with a line from each of the analyst, writer and critic to the chat model, the artist’s to its rung', () => {
    const scene = sceneAfter(events);
    expect(modelLines(scene)).toEqual([
      `analyst>${modelNode(STUDIO_CHAT)}`,
      `artist>${modelNode(STUDIO_RUNG)}`,
      `critic>${modelNode(STUDIO_CHAT)}`,
      `writer>${modelNode(STUDIO_CHAT)}`,
    ]);
    expect(scene.lines.find((l) => l.a === 'critic' && l.b === modelNode(STUDIO_CHAT))?.traffic).toBe(CRITIC_CALLS);
    expect(modelDots(scene)).toEqual([modelNode(STUDIO_CHAT), modelNode(STUDIO_RUNG)]);
    expect(scene.streams).toEqual([]);
  });

  it('names each model’s dot by the id the server sent, listed at its first call', () => {
    const model = after(events);
    expect(model.models.map((m) => [m.id, m.label, m.agents])).toEqual([
      [STUDIO_CHAT, STUDIO_CHAT, ['analyst', 'writer', 'critic']],
      [STUDIO_RUNG, STUDIO_RUNG, ['artist']],
    ]);
  });
});

describe('no line, stream or model dot without an event that drives it (A65)', () => {
  const OPEN_CALL = 'span-1';

  it('before any event: no model’s dot, no line to one, no stream, though the roster names a chat model', () => {
    const scene = sceneOfModel(initialModel(STUDIO_RUN, STUDIO_USER));
    expect([modelDots(scene), modelLines(scene), scene.streams]).toEqual([[], [], []]);
  });

  it('a model call whose events name no model: its member thinks, and no model is drawn', () => {
    const events: RunEvent[] = [
      { type: 'model_start', handle: 'writer-1', call: OPEN_CALL },
      { type: 'model_delta', handle: 'writer-1', call: OPEN_CALL, part: 'text' },
    ];
    const model = after(events);
    expect(model.agents.find((a) => a.member === 'writer')?.state).toBe('thinking');
    const scene = sceneOfModel(model);
    expect([modelDots(scene), modelLines(scene), scene.streams]).toEqual([[], [], []]);
    const ended = sceneOfModel(
      reduceAll(model, [{ type: 'model_done', handle: 'writer-1', call: OPEN_CALL, outcome: 'ok' }]),
    );
    expect([modelDots(ended), modelLines(ended), ended.streams]).toEqual([[], [], []]);
  });

  it('a piece of a call never begun names no model: nothing is drawn for it', () => {
    const scene = sceneAfter([{ type: 'model_delta', handle: 'analyst-1', call: OPEN_CALL, part: 'tool_args' }]);
    expect([modelDots(scene), modelLines(scene), scene.streams]).toEqual([[], [], []]);
  });

  it('a pack command whose tool_start names no rung: no model, though its summary and a reply name one', () => {
    const events: RunEvent[] = [
      {
        type: 'tool_start',
        handle: 'artist-1',
        call: 'tool-1',
        module: 'image_generation',
        tool: 'generate',
        summary: `generate pipeline=${STUDIO_RUNG}`,
        at: '2026-12-06T23:49:40.160Z',
      },
      { type: 'tool_done', handle: 'artist-1', call: 'tool-1', at: '2026-12-06T23:51:30.319Z', outcome: 'ok' },
      {
        type: 'message',
        id: 'reply',
        from: 'director-1',
        to: STUDIO_USER,
        kind: 'output',
        text: `Made with ${STUDIO_RUNG} (8 steps) in 110 s.`,
        at: '2026-12-06T23:51:32.247Z',
        conversation: 'c-1',
        user: STUDIO_USER,
        asks: false,
        files: [],
        history: false,
      },
    ];
    const model = after(events.slice(0, 1));
    expect(model.agents.find((a) => a.member === 'artist')?.state).toBe('tool');
    const scenes = [sceneOfModel(model), sceneAfter(events)];
    expect(scenes.map((scene) => [modelDots(scene), modelLines(scene), scene.streams])).toEqual([
      [[], [], []],
      [[], [], []],
    ]);
  });

  it('a call first heard of at its end draws its line to the model that end names, and no stream', () => {
    const scene = sceneAfter([
      { type: 'model_done', handle: 'critic-1', call: OPEN_CALL, outcome: 'ok', model: STUDIO_CHAT },
    ]);
    expect([modelDots(scene), modelLines(scene), scene.streams]).toEqual([
      [modelNode(STUDIO_CHAT)],
      [`critic>${modelNode(STUDIO_CHAT)}`],
      [],
    ]);
  });

  // Short review 2026-12-06 M2: `namedAtEnd`, a call held on no model whose end names one.
  it.each([
    ['a piece', { type: 'model_delta', handle: 'critic-1', call: OPEN_CALL, part: 'text' }],
    ['a model_start naming none', { type: 'model_start', handle: 'critic-1', call: OPEN_CALL }],
  ] as const)(
    'a call first heard of by %s, ended by a model_done naming a model: on that model, nothing in flight',
    (_first, first) => {
      const model = after([
        first,
        { type: 'model_done', handle: 'critic-1', call: OPEN_CALL, outcome: 'ok', model: STUDIO_CHAT },
      ]);
      expect(model.models.map((m) => [m.id, m.agents, m.inFlight])).toEqual([[STUDIO_CHAT, ['critic'], []]]);
      expect(model.calls.map((c) => [c.call, c.model, c.end === null])).toEqual([[OPEN_CALL, STUDIO_CHAT, false]]);
      const scene = sceneOfModel(model);
      expect([modelDots(scene), modelLines(scene), scene.streams]).toEqual([
        [modelNode(STUDIO_CHAT)],
        [`critic>${modelNode(STUDIO_CHAT)}`],
        [],
      ]);
    },
  );
});

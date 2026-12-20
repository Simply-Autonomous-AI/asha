// The stage's scene, with no canvas (docs/plans/archive/applications.md, Version 1, R66, A48): the A47 model mid-`generate`
// gives one stream from the director's place to the `hidream-i1-fast` dot, that dot lit; after `tool_done`, none; the
// line between the person and the director has weight 1 after the first message and no more than the bound after 50;
// a burst a live message and none for one from the history; and every node at the layout's place. The cases over the
// Image Generation team's own roster are in its internal twin, tests/unit/app-kit-scene-tree.test.ts.

import { describe, expect, it } from 'vitest';

import { PERSON, initialModel, reduce, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent } from '../../src/app-kit/contract.js';
import { layoutStage, type StageLayout } from '../../src/app-kit/layout.js';
import { BURST_WINDOW, LINE_WEIGHT_BOUND, modelNode, sceneOf } from '../../src/app-kit/scene.js';
import {
  AFTER_MID_GENERATE,
  CHAT,
  GENERATION,
  RUN_UP,
  UNTIL_MID_GENERATE,
  USER,
  asHistory,
} from '../fixtures/apps/generation.js';

const layoutFor = (model: ActivityModel): StageLayout =>
  layoutStage({
    width: 1280,
    height: 470,
    person: PERSON,
    entry: 'director',
    members: ['analyst', 'writer', 'critic'],
    models: model.models.map((m) => modelNode(m.id)),
    agentLabel: 132,
    entryLabel: 96,
    personLabel: 60,
    modelLabel: 180,
    key: true,
  });
const sceneAt = (events: readonly RunEvent[]): ReturnType<typeof sceneOf> => {
  const model = reduceAll(initialModel(RUN_UP, USER), events);
  return sceneOf(model, layoutFor(model));
};

describe('sceneOf (A48)', () => {
  it('mid-generate: one stream from the director to the hidream-i1-fast dot, which is lit; the chat model’s is not', () => {
    const scene = sceneAt(UNTIL_MID_GENERATE);
    expect(scene.streams).toEqual([{ call: 't-generate', from: 'director', to: 'model:hidream-i1-fast' }]);
    const director = scene.nodes.find((n) => n.id === 'director');
    const rung = scene.nodes.find((n) => n.id === 'model:hidream-i1-fast');
    const chat = scene.nodes.find((n) => n.id === modelNode(CHAT));
    expect([director?.x, director?.y, director?.on, director?.colour]).toEqual([640, 60, true, '#4c8dff']);
    expect([rung?.x, rung?.y, rung?.on, rung?.lit, rung?.label, rung?.colour]).toEqual([
      740,
      402,
      true,
      1,
      'hidream-i1-fast',
      '#38bdf8',
    ]);
    expect([chat?.x, chat?.on, chat?.lit]).toEqual([540, false, 0.62]);
  });

  it('after tool_done: no stream, and the dot at rest', () => {
    const scene = sceneAt([...UNTIL_MID_GENERATE, ...AFTER_MID_GENERATE.slice(0, 2)]);
    expect(scene.streams).toEqual([]);
    expect(scene.nodes.find((n) => n.id === 'model:hidream-i1-fast')?.on).toBe(false);
  });

  it('one line between the person and the director, of weight 1 after the first message', () => {
    const scene = sceneAt(GENERATION.slice(0, 1));
    expect(scene.lines).toEqual([{ a: ':person', b: 'director', traffic: 1, weight: 1, fresh: true }]);
  });

  it('a line’s weight is at most the bound after 50 messages', () => {
    const first = GENERATION[0] as RunEvent & { type: 'message' };
    const fifty = Array.from({ length: 50 }, (_, n): RunEvent => ({ ...first, id: `p-${String(n)}` }));
    const line = sceneAt(fifty).lines.find((l) => l.a === PERSON && l.b === 'director');
    expect([line?.traffic, line?.weight]).toEqual([50, LINE_WEIGHT_BOUND]);
  });

  it('the whole generation: one line a pair that talked or called, with its traffic', () => {
    const scene = sceneAt(GENERATION);
    expect(scene.lines.map((l) => [l.a, l.b, l.traffic, l.weight])).toEqual([
      [':person', 'director', 2, 2],
      ['analyst', 'director', 2, 2],
      ['director', 'writer', 2, 2],
      ['critic', 'director', 2, 2],
      ['analyst', `model:${CHAT}`, 1, 1],
      ['model:qwen3-vl-8b-instruct-q4_k_m', 'writer', 1, 1],
      ['director', 'model:hidream-i1-fast', 1, 1],
      ['critic', `model:${CHAT}`, 1, 1],
    ]);
  });

  it('a burst for each live message among the newest, from sender to reader; none from the history', () => {
    const live = sceneAt(GENERATION);
    expect(live.bursts.map((b) => [b.id, b.from, b.to, b.revise])).toEqual([
      ['m-0001', ':person', 'director', false],
      ['m-0002', 'director', 'analyst', false],
      ['m-0003', 'analyst', 'director', false],
      ['m-0004', 'director', 'writer', false],
      ['m-0005', 'writer', 'director', false],
      ['m-0006', 'director', 'critic', false],
      ['m-0007', 'critic', 'director', false],
      ['m-0008', 'director', ':person', false],
    ]);
    expect(live.bursts.length).toBeLessThanOrEqual(BURST_WINDOW);
    expect(sceneAt(asHistory(GENERATION)).bursts).toEqual([]);
  });

  it('marks a critic’s REVISE as a red burst', () => {
    const model = reduceAll(initialModel(RUN_UP, USER), GENERATION.slice(0, 1));
    const revise = reduce(model, {
      ...(GENERATION[0] as RunEvent & { type: 'message' }),
      id: 'r-1',
      from: 'critic-1',
      to: 'director-1',
      text: 'SEEN: two handles. REVISE: give it one handle.',
    });
    expect(sceneOf(revise, layoutFor(revise)).bursts.at(-1)).toEqual({
      id: 'r-1',
      from: 'critic',
      to: 'director',
      revise: true,
    });
  });

  it('every node at its layout place, with its kind and label, and nothing of what it made (R38 (c))', () => {
    const scene = sceneAt(GENERATION);
    expect(scene.nodes.map((n) => [n.id, n.kind, n.x, n.y, n.label, n.entry, 'made' in n])).toEqual([
      [':person', 'person', 48, 60, 'You', false, false],
      ['director', 'agent', 640, 60, 'director', true, false],
      ['analyst', 'agent', 440, 231, 'analyst', false, false],
      ['writer', 'agent', 640, 231, 'writer', false, false],
      ['critic', 'agent', 840, 231, 'critic', false, false],
      [`model:${CHAT}`, 'model', 540, 402, CHAT, false, false],
      ['model:hidream-i1-fast', 'model', 740, 402, 'hidream-i1-fast', false, false],
    ]);
    expect(scene.nodes.filter((n) => n.kind === 'agent').map((n) => n.lit)).toEqual([1, 0.55, 0.55, 0.55]);
  });

  it('throws naming a node the layout has no place for', () => {
    const model = initialModel(RUN_UP, USER);
    const layout = layoutFor(model);
    const places = Object.fromEntries(Object.entries(layout.places).filter(([id]) => id !== 'director'));
    expect(() => sceneOf(model, { ...layout, places })).toThrow(new Error('the layout has no place for director'));
  });
});

// The stage's scene over the Image Generation team's own roster, read from modules/image_generation/team.json
// (docs/plans/archive/applications.md, Version 1, R66; R37 (i), A36): the half of tests/unit/app-kit-scene.test.ts that only
// this tree holds. Shipped with the image_generation pack from 0.2.11 (docs/plans/archive/oss-release.md R2, R12; until then
// an internal twin, its subject the pack the export left out).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PERSON, initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent, RunState } from '../../src/app-kit/contract.js';
import { layoutStage } from '../../src/app-kit/layout.js';
import { modelNode, sceneOf } from '../../src/app-kit/scene.js';
import { CHAT, CONVERSATION, RUN_UP, USER } from '../fixtures/apps/generation.js';

/** The repository's root, for the team's own `team.json`. */
const ROOT = join(import.meta.dirname, '..', '..');

describe('sceneOf over the Image Generation team (A48)', () => {
  it('characterisation, the real five-member roster: no artist line before the director consults it, then artist-director of traffic 2, the artist lit (R37 (i), A36)', () => {
    // A characterisation of the kit, not a regression guard: it holds the kit's half of R37 (i) — what the stage draws
    // for the Image Generation team's own roster, read from modules/image_generation/team.json in its order, once the
    // director's consult of the artist and the artist's answer are in the model. It passed before e71510665's fifth
    // colour too (the artist is second and was always #22d3ee; the critic, fifth, was the member that took the entry's
    // blue). The regression guard for the website's half is web tests/unit/auth-page-app-artist-line.test.ts.
    const team = JSON.parse(readFileSync(join(ROOT, 'modules', 'image_generation', 'team.json'), 'utf8')) as {
      readonly entry: string;
      readonly members: readonly { readonly name: string }[];
    };
    const members = team.members.map((m) => m.name);
    const five: RunState = {
      ...RUN_UP,
      roster: members.map((member) => ({ member, entry: member === team.entry, model: CHAT })),
      agents: members.map((member) => ({ handle: `${member}-1`, member })),
    };
    const say = (id: string, from: string, to: string, text: string): RunEvent => ({
      type: 'message',
      id,
      from,
      to,
      kind: 'internal',
      text,
      at: '2026-12-05T15:00:00.000Z',
      conversation: CONVERSATION,
      user: USER,
      asks: false,
      files: [],
      history: false,
    });
    const sceneOfFive = (events: readonly RunEvent[]): ReturnType<typeof sceneOf> => {
      const model = reduceAll(initialModel(five, USER), events);
      return sceneOf(
        model,
        layoutStage({
          width: 1280,
          height: 470,
          person: PERSON,
          entry: team.entry,
          members: model.agents.filter((a) => !a.entry).map((a) => a.member),
          models: model.models.map((m) => modelNode(m.id)),
          agentLabel: 132,
          entryLabel: 96,
          personLabel: 60,
          modelLabel: 180,
          key: true,
        }),
      );
    };
    const artistLines = (scene: ReturnType<typeof sceneOf>): (readonly [string, string, number])[] =>
      scene.lines.filter((l) => l.a === 'artist' || l.b === 'artist').map((l) => [l.a, l.b, l.traffic] as const);
    expect(members).toEqual(['director', 'artist', 'analyst', 'writer', 'critic']);
    expect(artistLines(sceneOfFive([]))).toEqual([]);
    const scene = sceneOfFive([
      say('a-0001', 'director-1', 'artist-1', 'generate name=b1 pipeline=hidream-i1-fast'),
      say('a-0002', 'artist-1', 'director-1', 'drew b1'),
    ]);
    const artist = scene.nodes.find((n) => n.id === 'artist');
    expect(artistLines(scene)).toEqual([['artist', 'director', 2]]);
    // Lit as an idle member online (0.55), never the dim of one not joined (0.3).
    expect([artist?.colour, artist?.lit]).toEqual(['#22d3ee', 0.55]);
  });
});

describe('a call whose end the page never heard (the owner, 2026-12-06: the artist’s line to hidream-i1-full never went away)', () => {
  // The studio's run of 2026-12-06 19:45Z on app-image-generation, as the website's page of it was given it: the
  // person asked for "hidream-i1-full"; the director consulted the analyst and the writer (their calls reach the
  // website as a model_done alone, A81), then the artist, which ran `generate` on hidream-i1-full for 446 s (tool_start
  // 19:45:40, tool_done 19:53:07). Meanwhile the page's relay session went quiet (19:47:15), was replaced (19:47:43),
  // went quiet again (19:49:29) and closed (19:51:13); the tool_done and the critic's calls were sent to no session.
  // Each new subscription told the bundle `gap` and replayed the channel's history, which holds messages only.
  const team = JSON.parse(readFileSync(join(ROOT, 'modules', 'image_generation', 'team.json'), 'utf8')) as {
    readonly entry: string;
    readonly members: readonly { readonly name: string }[];
  };
  const members = team.members.map((m) => m.name);
  const five: RunState = {
    ...RUN_UP,
    roster: members.map((member) => ({ member, entry: member === team.entry, model: CHAT })),
    agents: members.map((member) => ({ handle: `${member}-1`, member })),
  };
  const conversation = 'd0abafe24d43320f';
  const kindOf = (from: string, to: string): string => {
    if (to === USER) return 'output';
    return from === USER ? 'input' : 'internal';
  };
  const say = (id: string, from: string, to: string, text: string, history = false): RunEvent => ({
    type: 'message',
    id,
    from,
    to,
    kind: kindOf(from, to),
    text,
    at: '2026-12-06T19:45:33.741Z',
    conversation,
    user: USER,
    asks: false,
    files: [],
    history,
  });
  const done = (handle: string, call: string): RunEvent => ({
    type: 'model_done',
    handle,
    call,
    outcome: 'ok',
    model: CHAT,
  });
  /** The messages up to the director's consult of the artist, in the channel's order. */
  const before: readonly RunEvent[] = [
    say(conversation, USER, 'director-1', 'hidream-i1-full'),
    say('3836c7a22f6f5dbd', 'director-1', 'analyst-1', 'classify\nThe message: hidream-i1-full'),
    done('analyst-1', 'c-analyst'),
    say('f61d7a193e7513a7', 'analyst-1', 'director-1', 'CASE: new'),
    say('b7e4326b837f2589', 'asha', 'director-1', 'gathered 3836c7a22f6f5dbd: 1 answered'),
    say('70ad9a2af7705715', 'director-1', 'writer-1', 'caption\nThe message: hidream-i1-full'),
    done('writer-1', 'c-writer'),
    say('2d5ae698b6731dee', 'writer-1', 'director-1', 'SHAPE: square\nQUALITY: best\nA sleek smartphone.'),
    say('2825f43d7cf3988d', 'asha', 'director-1', 'gathered 70ad9a2af7705715: 1 answered'),
    say('d7d0275394ddd291', 'director-1', 'artist-1', 'generate name=b2 pipeline=hidream-i1-full'),
  ];
  const generate: readonly RunEvent[] = [
    {
      type: 'tool_start',
      handle: 'artist-1',
      call: '501b16258658b19a',
      module: 'image_generation',
      tool: 'generate',
      // argumentSummary of the call's real arguments (src/daemon/modules/tool-summary.ts).
      summary:
        'prompt "A sleek, futuristic smartphone with a glossy black finish and glowing blue acce…", aspect square, seed 2, out /channel/, name b2, request hidream-i1-full, case new, pipeline hidream-i1-full',
      at: '2026-12-06T19:45:40.891Z',
      // image-generation R39: the rung the daemon names on the call's start, which the stage draws it to (R45).
      rung: 'hidream-i1-full',
    },
    {
      type: 'tool_progress',
      handle: 'artist-1',
      call: '501b16258658b19a',
      step: 3,
      total: 50,
      at: '2026-12-06T19:46:10Z',
    },
  ];
  /** The messages after the artist's call, which the page had only from the history. */
  const after: readonly RunEvent[] = [
    say('764603dc372ea141', 'artist-1', 'director-1', 'drew b2'),
    say('7108c0c7e7bc8a06', 'asha', 'director-1', 'gathered d7d0275394ddd291: 1 answered'),
    say('a8097a627b9f47f8', 'director-1', 'critic-1', 'look b2'),
    say('41035c4bcd0cbcad', 'critic-1', 'director-1', 'SEEN: a smartphone with a glowing blue edge. ACCEPT'),
    say('ba0450061f5672e2', 'asha', 'director-1', 'gathered a8097a627b9f47f8: 1 answered'),
    say('c3bc8e3cd2376b8c', 'director-1', 'artist-1', 'finish b2'),
    say('08b17d73fae0c38a', 'artist-1', 'director-1', 'kept b2'),
    say('f086f4c95c955083', 'asha', 'director-1', 'gathered c3bc8e3cd2376b8c: 1 answered'),
    say(
      'e15a7c69de198d85',
      'director-1',
      USER,
      'Read as: a new picture.\nSEEN: A smartphone. ACCEPT\nMade with hidream-i1-full (50 steps) in 446 s; it holds about 78.9 GiB of memory.',
    ),
  ];
  const history = (events: readonly RunEvent[]): readonly RunEvent[] =>
    events.flatMap((e) => (e.type === 'message' ? [{ ...e, history: true }] : []));
  const sceneOfFive = (events: readonly RunEvent[]): { scene: ReturnType<typeof sceneOf>; model: ActivityModel } => {
    const model = reduceAll(initialModel(five, USER), events);
    const scene = sceneOf(
      model,
      layoutStage({
        width: 1280,
        height: 470,
        person: PERSON,
        entry: team.entry,
        members: model.agents.filter((a) => !a.entry).map((a) => a.member),
        models: model.models.map((m) => modelNode(m.id)),
        agentLabel: 132,
        entryLabel: 96,
        personLabel: 60,
        modelLabel: 180,
        key: true,
      }),
    );
    return { scene, model };
  };
  const tokens = (scene: ReturnType<typeof sceneOf>): readonly string[] =>
    scene.lines.map((l) => `${l.a}|${l.b}:${String(l.traffic)}`).toSorted((x, y) => (x < y ? -1 : Number(x > y)));
  const FULL = 'model:hidream-i1-full';

  it('while the artist draws, one stream from the artist to the hidream-i1-full dot', () => {
    const { scene } = sceneOfFive([...before, ...generate]);
    expect(scene.streams).toEqual([{ call: '501b16258658b19a', from: 'artist', to: FULL }]);
  });

  it('after the gaps and the history, the run over: no stream, the dot and the artist at rest, the call ended by the gap', () => {
    const events = [
      ...before,
      ...generate,
      { type: 'gap' } as const,
      ...history([...before]),
      { type: 'gap' } as const,
      ...history([...before, ...after]),
    ];
    const { scene, model } = sceneOfFive(events);
    expect(scene.streams).toEqual([]);
    expect(scene.nodes.filter((n) => n.id === FULL || n.id === 'artist').map((n) => [n.id, n.on, n.lit])).toEqual([
      ['artist', false, 0.55],
      [FULL, false, 0.62],
    ]);
    expect(model.agents.find((a) => a.member === 'artist')).toMatchObject({ state: 'idle', tool: null });
    expect(model.calls.map((c) => [c.call, c.kind, c.agent, c.model, c.end === null, c.outcome])).toEqual([
      ['c-analyst', 'model', 'analyst', CHAT, false, 'ok'],
      ['c-writer', 'model', 'writer', CHAT, false, 'ok'],
      ['501b16258658b19a', 'tool', 'artist', 'hidream-i1-full', false, ':gap'],
    ]);
    // The lines: each pair that talked or called, the artist's call to hidream-i1-full among them as a trace (R66).
    expect(tokens(scene)).toEqual([
      ':person|director:2',
      'analyst|director:2',
      `analyst|model:${CHAT}:1`,
      'artist|director:4',
      'artist|model:hidream-i1-full:1',
      'critic|director:2',
      'director|writer:2',
      `model:${CHAT}|writer:1`,
    ]);
  });
});

// What the stage shows, with no canvas (docs/plans/archive/applications.md, Version 1, R66; the umbrella's R39 to R41): each
// node at its place with its colour and whether it is busy, a line between two parties from their first message or
// call (its weight rising one a message, to a bound), a burst a live message from sender to reader, and a stream a call
// in flight from its agent to its model's dot. The stage (stage.ts) animates this; this file only decides it.

import { EVERYONE, PERSON, type ActivityModel, type AgentState } from './activity.js';
import { PERSON_COLOUR } from './colours.js';
import type { StageLayout } from './layout.js';

/** A model's node id: models and members are named apart. */
export const modelNode = (id: string): string => `model:${id}`;

/**
 * The most a line's weight rises: one a message or call, to 13, where the mock's width (`0.8 + min(3.2, log2(1 + n) *
 * 0.85)`) stops growing.
 */
export const LINE_WEIGHT_BOUND = 13;
/** A line used within this many events is drawn bright with its sparks; an older one stays, faint (the mock's 24 s). */
const FRESH_EVENTS = 24;
/** Bursts come from the newest links only (the mock animates at most twelve fresh events at once). */
export const BURST_WINDOW = 12;

type NodeKind = 'person' | 'agent' | 'model';

export interface SceneNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly x: number;
  readonly y: number;
  readonly row: number;
  readonly colour: string;
  readonly label: string;
  readonly entry: boolean;
  /** Busy: an agent thinking, writing or running a command; a model with a call in flight. */
  readonly on: boolean;
  /** How bright its halo is, 0 to 1. */
  readonly lit: number;
}

interface SceneLine {
  /** The two node ids, in code-unit order. */
  readonly a: string;
  readonly b: string;
  readonly traffic: number;
  /** Traffic up to LINE_WEIGHT_BOUND. */
  readonly weight: number;
  readonly fresh: boolean;
}

interface SceneBurst {
  /** The message's id: the stage starts one burst an id. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** A critic's REVISE: drawn red, as the mock draws work sent back. */
  readonly revise: boolean;
}

interface SceneStream {
  readonly call: string;
  readonly from: string;
  readonly to: string;
}

export interface Scene {
  readonly nodes: readonly SceneNode[];
  readonly lines: readonly SceneLine[];
  readonly bursts: readonly SceneBurst[];
  readonly streams: readonly SceneStream[];
  readonly layout: StageLayout;
}

const BUSY: readonly AgentState[] = ['thinking', 'writing', 'tool'];
/** The mock's brightness: the entry and the person full, an idle agent 0.55, a model at rest 0.62; one not joined dim. */
const LIT = { full: 1, idle: 0.55, model: 0.62, expected: 0.3 } as const;
/** The critic's verdict asking for a change: accepts "REVISE: add steam"; rejects "REVISED". */
// Tester: https://regex101.com/?regex=%5CbREVISE%3A&testString=REVISE%3A%20add%20steam%0AREVISED
const REVISE = /\bREVISE:/;

/** The scene of a model at a layout (R66). */
export function sceneOf(model: ActivityModel, layout: StageLayout): Scene {
  const at = (id: string): { readonly x: number; readonly y: number; readonly row: number } => {
    const place = layout.places[id];
    if (place === undefined) throw new Error(`the layout has no place for ${id}`);
    return place;
  };
  const person: SceneNode = {
    id: PERSON,
    kind: 'person',
    ...at(PERSON),
    colour: PERSON_COLOUR,
    label: 'You',
    entry: false,
    on: false,
    lit: LIT.full,
  };
  const agents = model.agents.map((a): SceneNode => ({
    id: a.member,
    kind: 'agent',
    ...at(a.member),
    colour: a.colour,
    label: a.member,
    entry: a.entry,
    on: BUSY.includes(a.state),
    lit: litOf(a.entry, a.state),
  }));
  const models = model.models.map((m): SceneNode => ({
    id: modelNode(m.id),
    kind: 'model',
    ...at(modelNode(m.id)),
    colour: m.colour,
    label: m.label,
    entry: false,
    on: m.inFlight.length > 0,
    lit: m.inFlight.length > 0 ? LIT.full : LIT.model,
  }));
  const nodes = [person, ...agents, ...models];
  const known = new Set(nodes.map((n) => n.id));
  return {
    nodes,
    lines: linesOf(model, known),
    bursts: model.links
      .slice(-BURST_WINDOW)
      .filter((l) => l.live && l.from !== l.to && known.has(l.from) && known.has(l.to))
      .map((l) => ({ id: l.id, from: l.from, to: l.to, revise: REVISE.test(l.text) })),
    streams: model.models.flatMap((m) =>
      m.inFlight.filter((f) => known.has(f.agent)).map((f) => ({ call: f.call, from: f.agent, to: modelNode(m.id) })),
    ),
    layout,
  };
}

function litOf(entry: boolean, state: AgentState): number {
  if (entry) return LIT.full;
  if (state === 'expected' || state === 'left') return LIT.expected;
  return state === 'idle' ? LIT.idle : LIT.full;
}

/** One line a pair of parties that has talked or called, with its traffic and when it was last used. */
function linesOf(model: ActivityModel, known: ReadonlySet<string>): readonly SceneLine[] {
  const uses = [
    ...model.links.filter((l) => l.to !== EVERYONE).map((l) => ({ a: l.from, b: l.to, seq: l.seq })),
    ...model.calls
      .filter((c) => c.model !== '')
      .map((c) => ({ a: c.agent, b: modelNode(c.model), seq: c.end ?? model.seq })),
  ].filter((u) => u.a !== u.b && known.has(u.a) && known.has(u.b));
  const pairs = new Map<string, { a: string; b: string; traffic: number; last: number }>();
  for (const use of uses) {
    const [a, b] = use.a < use.b ? [use.a, use.b] : [use.b, use.a];
    const key = `${a}|${b}`;
    const pair = pairs.get(key) ?? { a, b, traffic: 0, last: 0 };
    pairs.set(key, { a, b, traffic: pair.traffic + 1, last: Math.max(pair.last, use.seq) });
  }
  return [...pairs.values()].map((p) => ({
    a: p.a,
    b: p.b,
    traffic: p.traffic,
    weight: Math.min(p.traffic, LINE_WEIGHT_BOUND),
    fresh: model.seq - p.last < FRESH_EVENTS,
  }));
}

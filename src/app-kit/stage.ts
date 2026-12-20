// The stage: the scene (scene.ts) drawn on a canvas, a port of Mock B v4's `scene()` — its `draw`, `place`, `tick` and
// `loop` (web/mockups/applications/b-production-board-v4.html at web 51d6285, lines 1152 to 1755) — in its black form
// only (docs/plans/archive/applications.md, Version 1, "The stage", R67): drifting dust, a band of particles along each row,
// a line between two parties that have talked with sparks riding it, a burst from sender to reader a message, a steady
// stream from an agent to its model's dot while a call is in flight, a halo and ring on each node, and a label pill
// under each node as an element of its own. Nothing is drawn for the files an agent has returned: the tiles and their
// count beside a node were withdrawn (image-generation R38 (c); the owner, 2026-12-06).
//
// It draws on `#03050b` and has no light variant; it draws nothing while off screen or while the page is hidden; it
// caps the pixel ratio at 2; and under `prefers-reduced-motion: reduce` it draws one still frame a model change with no
// particle (R67). What a frame holds is decided by `framePlan`, a pure function, so that is tested without a canvas.

import { PERSON, type ActivityModel } from './activity.js';
import { GROUND, channels } from './colours.js';
import { layoutStage, type StageLayout } from './layout.js';
import { modelNode, sceneOf, type Scene, type SceneNode } from './scene.js';

/** What the stage needs of the page, injected (PRINCIPLES §10) so a test runs it with no browser. */
export interface StageEnv {
  readonly requestFrame: (callback: (now: number) => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly now: () => number;
  /** `prefers-reduced-motion: reduce`, read once. */
  readonly reducedMotion: boolean;
  readonly pixelRatio: () => number;
  /** The page is hidden (`document.hidden`). */
  readonly hidden: () => boolean;
  /** Watches the host's size, whether it is on screen, and the page's visibility; returns the function that stops. */
  readonly observe: (host: HTMLElement, on: StageObservers) => () => void;
}

interface StageObservers {
  readonly resize: () => void;
  readonly visible: (visible: boolean) => void;
  readonly visibility: () => void;
}

export interface Stage {
  /** Draws a newer model: its layout again, a burst for each new live message. */
  readonly update: (model: ActivityModel) => void;
  /** Stops every frame and observer and empties the host. */
  readonly destroy: () => void;
}

/** The pixel ratio's cap (R67). */
const MAX_PIXEL_RATIO = 2;
/** A burst's travel, in ms (the mock's `ms: 1500`). */
export const BURST_MS = 1500;

/** The browser's stage environment, from a window. */
export function browserEnv(win: Window & typeof globalThis): StageEnv {
  return {
    requestFrame: (callback) => win.requestAnimationFrame(callback),
    cancelFrame: (id) => {
      win.cancelAnimationFrame(id);
    },
    now: () => win.performance.now(),
    reducedMotion: win.matchMedia('(prefers-reduced-motion: reduce)').matches,
    pixelRatio: () => win.devicePixelRatio,
    hidden: () => win.document.hidden,
    observe: (host, on) => {
      const sizes = new win.ResizeObserver(() => {
        on.resize();
      });
      sizes.observe(host);
      const seen = new win.IntersectionObserver((entries) => {
        on.visible(entries.at(-1)?.isIntersecting ?? true);
      });
      seen.observe(host);
      win.document.addEventListener('visibilitychange', on.visibility);
      return () => {
        sizes.disconnect();
        seen.disconnect();
        win.document.removeEventListener('visibilitychange', on.visibility);
      };
    },
  };
}

/** One thing a frame draws. `particle` marks what travels or drifts: none is drawn under reduced motion. */
export type Prim =
  | {
      readonly kind: 'dot';
      readonly x: number;
      readonly y: number;
      readonly r: number;
      readonly fill: string;
      readonly glow: boolean;
      readonly particle: boolean;
    }
  | {
      readonly kind: 'grain';
      readonly x: number;
      readonly y: number;
      readonly size: number;
      readonly fill: string;
      readonly particle: true;
    }
  | {
      readonly kind: 'curve';
      readonly points: readonly [number, number, number, number, number, number];
      readonly from: string;
      readonly to: string;
      readonly width: number;
      readonly particle: false;
    }
  | {
      readonly kind: 'halo';
      readonly x: number;
      readonly y: number;
      readonly r: number;
      readonly inner: string;
      readonly outer: string;
      readonly particle: false;
    }
  | {
      readonly kind: 'ring';
      readonly x: number;
      readonly y: number;
      readonly r: number;
      readonly stroke: string;
      readonly width: number;
      readonly particle: false;
    };

/** A burst under way: the message, and when the stage first saw it. */
export interface Pulse {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly revise: boolean;
  readonly at: number;
}

type Rgb = readonly [number, number, number];

const TAU = Math.PI * 2;
/** The mock's seeded generator (`rng(11)`): the same dust, grain and rings every load. */
const SEED = 11;
const PARK_MILLER = { multiplier: 16807, modulus: 2147483647 } as const;
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * PARK_MILLER.multiplier) % PARK_MILLER.modulus;
    return s / PARK_MILLER.modulus;
  };
}
const COUNTS = { dust: 60, grain: 220, ring: 46 } as const;
const rnd = rng(SEED);
const DUST = Array.from({ length: COUNTS.dust }, () => [rnd(), rnd(), 0.3 + rnd() * 0.5, rnd() * TAU] as const);
const GRAIN = Array.from({ length: COUNTS.grain }, () => ({
  u: rnd(),
  dy: (rnd() - 0.5) * 7,
  b: 0.35 + rnd() * 0.55,
  sp: (rnd() - 0.5) * 0.012,
}));
const RING = Array.from({ length: COUNTS.ring }, () => ({
  a: rnd() * TAU,
  r: rnd(),
  b: 0.5 + rnd() * 0.5,
  sp: 0.5 + rnd() * 0.9,
}));
const DUST_RGB: Rgb = [157, 185, 255];
const REVISE_RGB: Rgb = [255, 107, 107];
const WHITE: Rgb = [255, 255, 255];
const ORB_BODY = 'rgba(7,11,24,.92)';

const rgbOf = (hex: string): Rgb => channels(hex);
const mix = (a: Rgb, b: Rgb, u: number): Rgb => [
  a[0] + (b[0] - a[0]) * u,
  a[1] + (b[1] - a[1]) * u,
  a[2] + (b[2] - a[2]) * u,
];
const rgba = (c: Rgb, a: number): string =>
  `rgba(${String(Math.round(c[0]))},${String(Math.round(c[1]))},${String(Math.round(c[2]))},${Math.max(0, Math.min(1, a)).toFixed(3)})`;

interface Node {
  readonly x: number;
  readonly y: number;
  readonly row: number;
}

/** The control point of the line between two places: an arc on one row, a slight lean between rows (`ctrl`). */
function control(a: Node, b: Node): readonly [number, number] {
  if (a.row === b.row) {
    const d = Math.abs(a.x - b.x);
    return [(a.x + b.x) / 2, a.y - Math.min(46, 16 + d * 0.16) * (a.row >= 99 ? -1 : 1)];
  }
  return [(a.x + b.x) / 2 + (b.y - a.y) * 0.06, (a.y + b.y) / 2 - (b.x - a.x) * 0.06];
}

/** The point at `u` along the quadratic curve from a through c to b. */
function along(a: Node, c: readonly [number, number], b: Node, u: number): readonly [number, number] {
  const v = 1 - u;
  return [v * v * a.x + 2 * v * u * c[0] + u * u * b.x, v * v * a.y + 2 * v * u * c[1] + u * u * b.y];
}

/** What every part of a frame reads: the scene's nodes by id, the times, and whether anything may move. */
interface Frame {
  readonly scene: Scene;
  readonly nodes: ReadonlyMap<string, SceneNode>;
  readonly t: number;
  readonly now: number;
  readonly motion: boolean;
  readonly plan: Prim[];
}

const colourOf = (frame: Frame, id: string): Rgb => rgbOf(frame.nodes.get(id)?.colour ?? GROUND);

/** A travelling or drifting dot: drawn only with motion. */
function particle(frame: Frame, x: number, y: number, r: number, fill: string): void {
  frame.plan.push({ kind: 'dot', x, y, r: Math.max(0.4, r), fill, glow: true, particle: true });
}

/** The line between two nodes (the mock's `line`), returning its control point for what rides it. */
function curve(
  frame: Frame,
  a: SceneNode,
  b: SceneNode,
  alpha: number,
  width: number,
  tint: Rgb | null,
): readonly [number, number] {
  const c = control(a, b);
  frame.plan.push({
    kind: 'curve',
    points: [a.x, a.y, c[0], c[1], b.x, b.y],
    from: rgba(tint ?? colourOf(frame, a.id), alpha),
    to: rgba(tint ?? colourOf(frame, b.id), alpha),
    width,
    particle: false,
  });
  return c;
}

/** The two nodes of a line, stream or burst, when both are on the stage. */
function endsOf(frame: Frame, from: string, to: string): readonly [SceneNode, SceneNode] | null {
  const a = frame.nodes.get(from);
  const b = frame.nodes.get(to);
  return a === undefined || b === undefined ? null : [a, b];
}

/** The dust, drifting over the whole stage. */
function dustOf(frame: Frame, width: number, height: number): void {
  for (const p of DUST)
    particle(
      frame,
      p[0] * width,
      p[1] * height,
      1,
      rgba(DUST_RGB, p[2] * (0.55 + 0.45 * Math.sin(frame.t * 0.8 + p[3]))),
    );
}

/** One line a pair that has talked, heavier with traffic, a slow spark or two riding a fresh one. */
function linesOf(frame: Frame): void {
  for (const line of frame.scene.lines) {
    const ends = endsOf(frame, line.a, line.b);
    if (ends === null) continue;
    const [a, b] = ends;
    const w = 0.8 + Math.min(3.2, Math.log2(1 + line.weight) * 0.85);
    const c = curve(frame, a, b, Math.min(0.62, 0.16 + 0.07 * line.traffic) * (line.fresh ? 1 : 0.3), w, null);
    if (!frame.motion || !line.fresh) continue;
    const key = `${line.a}|${line.b}`;
    for (let s = 0; s < Math.min(3, line.traffic); s++) {
      const u = (s / 3 + frame.t * 0.11 + (key.length % 7) * 0.13) % 1;
      const q = along(a, c, b, u);
      particle(
        frame,
        q[0],
        q[1],
        1.9,
        rgba(mix(colourOf(frame, a.id), colourOf(frame, b.id), u), Math.sin(u * Math.PI) * 0.8),
      );
    }
  }
}

/** A call in flight: a steady stream from the agent down to its model. */
function streamsOf(frame: Frame): void {
  for (const stream of frame.scene.streams) {
    const ends = endsOf(frame, stream.from, stream.to);
    if (ends === null) continue;
    const [a, b] = ends;
    const c = curve(frame, a, b, 0.8, 2.6, null);
    if (!frame.motion) continue;
    for (let s = 0; s < 7; s++) {
      const u = (s / 7 + frame.t * 0.45) % 1;
      const q = along(a, c, b, u);
      particle(frame, q[0], q[1], 3, rgba(mix(colourOf(frame, a.id), colourOf(frame, b.id), u), Math.sin(u * Math.PI)));
    }
  }
}

/** A message: a burst from its sender to its reader, red when it sends work back. */
function burstsOf(frame: Frame, pulses: readonly Pulse[]): void {
  for (const pulse of pulses) {
    const ends = endsOf(frame, pulse.from, pulse.to);
    if (ends === null) continue;
    const [a, b] = ends;
    const u0 = frame.motion ? (frame.now - pulse.at) / BURST_MS : 0.5;
    const red = pulse.revise ? REVISE_RGB : null;
    const c = curve(frame, a, b, 0.9 * Math.sin(Math.min(1, u0 * 1.1) * Math.PI) + 0.1, 2.8, red);
    if (!frame.motion) continue;
    for (let s = 0; s < 9; s++) {
      const u = u0 - s * 0.035;
      if (u < 0 || u > 1) continue;
      const q = along(a, c, b, u);
      particle(
        frame,
        q[0],
        q[1],
        4.4 - s * 0.34,
        rgba(red ?? mix(colourOf(frame, a.id), colourOf(frame, b.id), u), 1 - s * 0.09),
      );
    }
  }
}

/** Everything one frame draws, in order (the mock's `draw`), at scene time `t` and wall time `now`. */
export function framePlan(
  scene: Scene,
  t: number,
  now: number,
  pulses: readonly Pulse[],
  motion: boolean,
): readonly Prim[] {
  const { layout } = scene;
  const frame: Frame = { scene, nodes: new Map(scene.nodes.map((n) => [n.id, n])), t, now, motion, plan: [] };
  const width = Math.max(...layout.rows.map((r) => r.x1), 0) * 2;
  const height = Math.max(...layout.rows.map((r) => r.y), 0);
  if (motion) {
    dustOf(frame, width, height);
    grainOf(scene, layout, t, frame.plan);
  }
  linesOf(frame);
  streamsOf(frame);
  burstsOf(frame, pulses);
  const talking = new Set(pulses.flatMap((p) => [p.from, p.to]));
  for (const node of scene.nodes)
    orbOf(node, node.kind === 'person' ? talking.has(PERSON) : node.on, layout, t, motion, frame.plan);
  return frame.plan;
}

/** Each row's band of particles, brighter beside a busy node (the front page's rings, unrolled). */
function grainOf(scene: Scene, layout: StageLayout, t: number, plan: Prim[]): void {
  const nodes = new Map(scene.nodes.map((n) => [n.id, n]));
  for (const row of layout.rows) {
    const x0 = row.x0 - 34;
    const span = row.x1 - row.x0 + 68;
    const n = Math.min(GRAIN.length, Math.round(span / 5));
    for (let k = 0; k < n; k++) {
      const p = GRAIN[(k * 7 + row.ids.length * 13) % GRAIN.length];
      if (p === undefined) continue;
      const u = (((p.u + t * p.sp) % 1) + 1) % 1;
      const x = x0 + u * span;
      const near = row.ids
        .map((id) => nodes.get(id))
        .filter((node) => node !== undefined)
        .reduce<SceneNode | undefined>(
          (best, node) => (best === undefined || Math.abs(node.x - x) < Math.abs(best.x - x) ? node : best),
          undefined,
        );
      if (near === undefined) continue;
      const lit = near.kind !== 'person' && near.on ? 1 : 0.42;
      const size = 1.8 * layout.scale;
      plan.push({
        kind: 'grain',
        x: x - size / 2,
        y: row.y + p.dy * layout.scale - size / 2,
        size,
        fill: rgba(rgbOf(near.colour), p.b * lit * 0.85),
        particle: true,
      });
    }
  }
}

/** An orb's size: the entry's larger, a model's and the person's smaller (the mock's `s`). */
function sizeOf(node: SceneNode): number {
  if (node.entry) return 1.2;
  return node.kind === 'agent' ? 1 : 0.82;
}

/** A node's orb: its body, halo, the turning ring of the entry and of anyone busy, its centre and its outline. */
function orbOf(node: SceneNode, on: boolean, layout: StageLayout, t: number, motion: boolean, plan: Prim[]): void {
  const c = rgbOf(node.colour);
  const s = layout.scale * sizeOf(node);
  plan.push({ kind: 'dot', x: node.x, y: node.y, r: 15 * s, fill: ORB_BODY, glow: false, particle: false });
  plan.push({
    kind: 'halo',
    x: node.x,
    y: node.y,
    r: (on ? 34 : 24) * s,
    inner: rgba(c, 0.6 * node.lit),
    outer: rgba(c, 0),
    particle: false,
  });
  if (motion && (node.entry || on))
    for (const p of RING.slice(0, node.entry ? RING.length : 18)) {
      const a = p.a + t * p.sp;
      const rr = (15 + p.r * 5) * s;
      plan.push({
        kind: 'dot',
        x: node.x + Math.cos(a) * rr,
        y: node.y + Math.sin(a) * rr * 0.92,
        r: 1.15,
        fill: rgba(c, p.b * 0.9),
        glow: true,
        particle: true,
      });
    }
  plan.push({
    kind: 'dot',
    x: node.x,
    y: node.y,
    r: (on ? 5.6 : 4.4) * s,
    fill: rgba(WHITE, node.lit),
    glow: true,
    particle: false,
  });
  plan.push({
    kind: 'ring',
    x: node.x,
    y: node.y,
    r: (on ? 11 : 9) * s,
    stroke: rgba(c, node.lit),
    width: 1.8,
    particle: false,
  });
  if (on && motion)
    plan.push({
      kind: 'ring',
      x: node.x,
      y: node.y,
      r: (17 + 2.5 * Math.sin(t * 3)) * s,
      stroke: rgba(c, 0.5),
      width: 1.2,
      particle: false,
    });
}

/** Draws a plan on a context already scaled to CSS pixels. */
export function paint(ctx: CanvasRenderingContext2D, plan: readonly Prim[], w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  for (const p of plan) {
    ctx.globalCompositeOperation = p.kind === 'dot' && !p.glow ? 'source-over' : 'lighter';
    if (p.kind === 'dot') {
      ctx.fillStyle = p.fill;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, TAU);
      ctx.fill();
    } else if (p.kind === 'grain') {
      ctx.fillStyle = p.fill;
      ctx.fillRect(p.x, p.y, p.size, p.size);
    } else if (p.kind === 'curve') {
      const [ax, ay, cx, cy, bx, by] = p.points;
      const g = ctx.createLinearGradient(ax, ay, bx, by);
      g.addColorStop(0, p.from);
      g.addColorStop(1, p.to);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.quadraticCurveTo(cx, cy, bx, by);
      ctx.strokeStyle = g;
      ctx.lineWidth = p.width;
      ctx.stroke();
    } else if (p.kind === 'halo') {
      if (p.r <= 0) continue;
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
      g.addColorStop(0, p.inner);
      g.addColorStop(1, p.outer);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, TAU);
      ctx.fill();
    } else {
      ctx.strokeStyle = p.stroke;
      ctx.lineWidth = p.width;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, TAU);
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'source-over';
}

/**
 * The scene's lines as the canvas's `data-lines` attribute (R37 (i), 2026-12-06), so a test can see what the
 * aria-hidden canvas draws: one token a line, `<a>|<b>:<traffic>`, `a` and `b` the line's two node ids in code-unit
 * order (a model's node is `model:<id>`, so a token splits at its last colon), `traffic` its count of messages and
 * calls, the tokens sorted in code-unit order and joined by one space; the empty string when there is no line. For
 * example `:person|director:2 artist|director:2 director|model:hidream-i1-fast:1`.
 */
export function linesAttribute(scene: Scene): string {
  return scene.lines
    .map((line) => `${line.a}|${line.b}:${String(line.traffic)}`)
    .toSorted((x, y) => (x < y ? -1 : Number(x > y)))
    .join(' ');
}

/** A label on a row: its left edge, width and top. */
interface Label<T> {
  readonly el: T;
  readonly x: number;
  readonly w: number;
  readonly y: number;
}

/** The labels of one row, left to right, never overlapping: pushed right, then pulled back inside the stage (`place`). */
function spreadLabels<T>(row: readonly Label<T>[], width: number): readonly Label<T>[] {
  const pushed: Label<T>[] = [];
  for (const label of row.toSorted((a, b) => a.x - b.x)) {
    const before = pushed.at(-1);
    pushed.push({ ...label, x: Math.max(before === undefined ? 4 : before.x + before.w + 4, label.x) });
  }
  const pulled: Label<T>[] = [];
  for (const label of pushed.toReversed()) {
    const after = pulled.at(0);
    pulled.unshift({
      ...label,
      x: Math.min(after === undefined ? width - label.w - 4 : after.x - label.w - 4, label.x),
    });
  }
  return pulled;
}

/**
 * The stage in `host`: a canvas and its label pills, drawn from each model `update` is given. It draws no other words:
 * the mock's key line and the models' row name were withdrawn by the owner, 2026-12-05 ("I don't want that text at
 * all."; "You could just remove those labels altogether."). The top keeps the key's room, so no place moves.
 */
export function createStage(host: HTMLElement, env: StageEnv): Stage {
  const doc = host.ownerDocument;
  host.classList.add('sc');
  const canvas = doc.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  // What the canvas draws, for tests (linesAttribute); written again only when it changes, never a frame.
  let linesText = '';
  canvas.setAttribute('data-lines', linesText);
  const labels = doc.createElement('div');
  labels.className = 'sc-labels';
  labels.setAttribute('aria-hidden', 'true');
  host.append(canvas, labels);
  const ctx = canvas.getContext('2d');

  let model: ActivityModel | null = null;
  let scene: Scene | null = null;
  let pills = new Map<string, HTMLElement>();
  let pillKey = '';
  let pulses: Pulse[] = [];
  const seenBursts = new Set<string>();
  let width = 1;
  let height = 1;
  let t = 0;
  let last = 0;
  let frame = 0;
  /** The frame a min-height waits for (grow), 0 when none does. */
  let growFrame = 0;
  /** True while the size observer's report is handled. */
  let reporting = false;
  let visible = true;
  let alive = true;

  // Something not yet drawn: a model, or a canvas cleared by a real resize. Under reduced motion a frame is drawn only
  // for one (R67), so an observer's first callback, which reports what is already drawn, asks for none.
  let dirty = false;
  /** The host's size and ratio the canvas was last sized to; empty until the host first measures more than 0 × 0. */
  let sized = '';
  const wanted = (): boolean => alive && visible && !env.hidden() && ctx !== null && scene !== null && sized !== '';
  const request = (): void => {
    if (frame !== 0 || !wanted() || (env.reducedMotion && !dirty)) return;
    frame = env.requestFrame(tickFrame);
  };
  function tickFrame(now: number): void {
    frame = 0;
    if (!wanted() || scene === null || ctx === null) return;
    t += Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    const at = env.now();
    pulses = pulses.filter((p) => at - p.at < BURST_MS);
    paint(ctx, framePlan(scene, t, at, pulses, !env.reducedMotion), width, height);
    dirty = false;
    place(scene);
    if (!env.reducedMotion) request();
  }

  /** The label pills, made again when the nodes or their names change. */
  function syncPills(next: ActivityModel): void {
    const ids = [
      { id: PERSON, label: 'You', colour: '#ffc53d', kind: 'sc-you' },
      ...next.agents.map((a) => ({ id: a.member, label: a.member, colour: a.colour, kind: '' })),
      ...next.models.map((m) => ({ id: modelNode(m.id), label: m.label, colour: m.colour, kind: 'sc-model' })),
    ];
    const signature = ids.map((p) => `${p.id}=${p.label}`).join('\n');
    if (signature === pillKey) return;
    pillKey = signature;
    pills = new Map(
      ids.map((p) => {
        const pill = doc.createElement('span');
        pill.className = p.kind === '' ? 'sc-pill' : `sc-pill ${p.kind}`;
        pill.style.setProperty('--c', p.colour);
        const swatch = doc.createElement('i');
        const name = doc.createElement('b');
        name.textContent = p.label;
        pill.append(swatch, name);
        return [p.id, pill];
      }),
    );
    labels.replaceChildren(...pills.values());
  }

  const widthOf = (id: string): number => pills.get(id)?.offsetWidth ?? 0;

  function relayout(): void {
    // Not laid out until the host has a real size (size()).
    if (model === null || sized === '') return;
    for (const pill of pills.values()) {
      pill.hidden = false;
      // An empty value removes the property, as removeProperty does.
      pill.style.setProperty('max-width', '');
    }
    const entry = model.agents.find((a) => a.entry)?.member ?? '';
    const layout = layoutStage({
      width,
      height,
      person: PERSON,
      entry,
      members: model.agents.filter((a) => !a.entry).map((a) => a.member),
      models: model.models.map((m) => modelNode(m.id)),
      agentLabel: Math.max(0, ...model.agents.map((a) => widthOf(a.member))),
      entryLabel: widthOf(entry),
      personLabel: widthOf(PERSON),
      modelLabel: Math.max(0, ...model.models.map((m) => widthOf(modelNode(m.id)))),
      key: true,
    });
    scene = sceneOf(model, layout);
    const lines = linesAttribute(scene);
    if (lines !== linesText) {
      linesText = lines;
      canvas.setAttribute('data-lines', lines);
    }
    fitLabels(model, layout);
  }

  /**
   * A narrow stage's model labels cut to their slots, each keeping its full name as its title, and the stage made as
   * tall as its places need (the lead, 2026-12-04): it only grows, until a wider stage has no such need.
   */
  function fitLabels(drawn: ActivityModel, layout: StageLayout): void {
    for (const m of drawn.models) {
      const pill = pills.get(modelNode(m.id));
      pill?.setAttribute('title', m.label);
      if (Number.isFinite(layout.labelMax)) pill?.style.setProperty('max-width', `${String(layout.labelMax)}px`);
    }
    if (layout.minHeight === 0) grow('');
    else if (layout.minHeight > height) grow(`${String(layout.minHeight)}px`);
  }

  /**
   * Sets the host's min-height. Inside the size observer's report it waits for the next frame: a host that changes its
   * own size while its size is being reported leaves that change unreported in the frame, which WebKit says as a page
   * error, "ResizeObserver loop completed with undelivered notifications" (seen in the VM, 2026-12-07, a phone's
   * width changed under a narrow stage). Outside a report it is set at once, and a waiting one is dropped.
   */
  function grow(minHeight: string): void {
    if (growFrame !== 0) env.cancelFrame(growFrame);
    growFrame = 0;
    if (host.style.getPropertyValue('min-height') === minHeight) return;
    if (!reporting) {
      host.style.setProperty('min-height', minHeight);
      return;
    }
    growFrame = env.requestFrame(() => {
      growFrame = 0;
      host.style.setProperty('min-height', minHeight);
    });
  }

  /** Names under each place; in the compact form only the entry, the busy and those in a burst (`place`). */
  function place(drawn: Scene): void {
    const recent = new Set(pulses.flatMap((p) => [p.from, p.to]));
    const byRow = new Map<number, Label<HTMLElement>[]>();
    for (const node of drawn.nodes) {
      const pill = pills.get(node.id);
      if (pill === undefined) continue;
      const show = !drawn.layout.compact || node.entry || node.on || recent.has(node.id);
      pill.hidden = !show;
      pill.classList.toggle('on', node.on);
      if (!show) continue;
      const w = pill.offsetWidth || 80;
      const row = byRow.get(node.row) ?? [];
      row.push({ el: pill, x: node.x - w / 2, w, y: node.y + 15 * drawn.layout.scale + 3 });
      byRow.set(node.row, row);
    }
    for (const row of byRow.values()) {
      const xs = spreadLabels(row, width);
      for (const b of xs) b.el.style.setProperty('transform', `translate(${b.x.toFixed(1)}px,${b.y.toFixed(1)}px)`);
    }
  }

  /**
   * Sizes the canvas to its host, and redraws, only when the width, height or pixel ratio changed. A host not yet laid
   * out (0 × 0) is not sized: nothing is drawn until its first real size, so the first frame is drawn at that size and
   * the observer's first report of it finds nothing changed (WebKit, the lead, 2026-12-04).
   */
  function size(): void {
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ratio = Math.min(MAX_PIXEL_RATIO, env.pixelRatio() || 1);
    const key = `${String(rect.width)}x${String(rect.height)}@${String(ratio)}`;
    if (key === sized) return;
    sized = key;
    width = rect.width;
    height = rect.height;
    dirty = true;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
    relayout();
    request();
  }

  const stop = env.observe(host, {
    resize: () => {
      reporting = true;
      try {
        size();
      } finally {
        reporting = false;
      }
    },
    // Only a change from off screen to on screen asks for a frame; the observer's first report changes nothing.
    visible: (now) => {
      const was = visible;
      visible = now;
      if (now && !was) request();
    },
    visibility: () => {
      if (!env.hidden()) request();
    },
  });
  size();

  return {
    update(next: ActivityModel): void {
      if (!alive) return;
      model = next;
      // Measured before it draws: the host may have been laid out since the stage was made.
      size();
      dirty = true;
      syncPills(next);
      relayout();
      const at = env.now();
      for (const burst of scene?.bursts ?? []) {
        if (seenBursts.has(burst.id)) continue;
        seenBursts.add(burst.id);
        pulses.push({ ...burst, at });
      }
      request();
    },
    destroy(): void {
      alive = false;
      if (frame !== 0) env.cancelFrame(frame);
      frame = 0;
      if (growFrame !== 0) env.cancelFrame(growFrame);
      growFrame = 0;
      stop();
      host.replaceChildren();
    },
  };
}

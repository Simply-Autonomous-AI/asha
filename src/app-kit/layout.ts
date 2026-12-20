// Where everything stands on the stage (docs/plans/archive/applications.md, Version 1, "The stage", R66): a port of the chosen
// mock's own placement, the function `centred()` of web/mockups/applications/b-production-board-v4.html at web
// 51d6285 (its lines 1294 to 1388), with what that function reads from the page — the stage's width and height, the
// widest agent label, the entry's label, the person's label, the widest model label and whether the key line shows —
// passed in as numbers, so it has no DOM and no clock and the same input gives the same places.
//
// The person stands top left, the entry at the horizontal centre of the top row, the other members on centred rows
// below it, and each model is a dot on the bottom row, centred; the compact form, where the full one does not fit,
// shows the same places at three quarters scale. The mock's branch for other leads is not ported: contract 1.0 has no
// lead, so every member's parent is the entry and the branch would never run (its `parent` loop gives the entry to
// every member of a team with no other lead).
//
// One deliberate departure, on a narrow stage only (640 px wide or less; the lead, 2026-12-04, from a render at 390 px
// where two wrapped model lines 46 px apart overlapped their labels): the models never wrap there but take one centred
// line, each label cut to its slot (`labelMax`, the full name kept in the pill's title); and the stage asks for the
// height (`minHeight`) at which the models' line clears the last member row's labels by a dot's radius, which the page
// grows its band to. Wider stages keep the mock's numbers there: `labelMax` is Infinity and `minHeight` 0.
//
// A second, at every width (the owner, 2026-12-04; R88): the rows share the stage's height evenly, where the mock capped
// a row's height and so left a tall stage empty between the members and the models (see `placeAt`).

/** What `centred()` read from the page, as numbers. A label measured as 0 (not laid out) takes the mock's default. */
export interface LayoutInput {
  readonly width: number;
  readonly height: number;
  /** The person's node id. */
  readonly person: string;
  /** The entry's node id. */
  readonly entry: string;
  /** Every other member's node id, in roster order. */
  readonly members: readonly string[];
  /** Each model's node id, in the order models are listed. */
  readonly models: readonly string[];
  /** The widest agent label, the entry's included, in px. */
  readonly agentLabel: number;
  /** The entry's own label, in px. */
  readonly entryLabel: number;
  /** The person's label, in px. */
  readonly personLabel: number;
  /** The widest model label, in px. */
  readonly modelLabel: number;
  /** Whether the stage's key line is shown. */
  readonly key: boolean;
}

/** One node's place: its centre, and its row (0 the top; 99 and on the models' lines). */
export interface Place {
  readonly x: number;
  readonly y: number;
  readonly row: number;
}

/** One row of places, left to right: the person's and the members' rows, or a line of the models' dots. */
interface Row {
  readonly y: number;
  readonly ids: readonly string[];
  readonly kind: 'members' | 'models';
  readonly x0: number;
  readonly x1: number;
}

export interface StageLayout {
  readonly places: Readonly<Record<string, Place>>;
  readonly rows: readonly Row[];
  readonly compact: boolean;
  /** 0.74 in the compact form, else 1. */
  readonly scale: number;
  /** The widest a model's label may be drawn, in px: its slot on a narrow stage, else Infinity (the lead, 2026-12-04). */
  readonly labelMax: number;
  /** The least height, the stage's own or more, at which nothing overlaps on a narrow stage; else 0 (the lead, 2026-12-04). */
  readonly minHeight: number;
}

/** The mock's figures, named. Each is the literal of `centred()` it replaces. */
const MOCK = {
  /** The stage's margin on each side: `avail = W - 24`. */
  margin: 24,
  /** A label's padding beyond its width: `+ 12`. */
  pad: 12,
  /** An unmeasured person's, entry's or model label's width. */
  personDefault: 60,
  entryDefault: 80,
  modelDefault: 60,
  /** The stage width above which the key and the roomier top apply. */
  wide: 640,
  /** The top's height with the key, without it on a wide stage, and on a narrow one. */
  topKey: 40,
  topWide: 22,
  topNarrow: 12,
  bottom: 30,
  /** The compact form's slot for a label. */
  compactSlot: 48,
  /** The vertical room the fit test asks beyond the rows: `top + bottom + 38 + nrows * 52 + 14`. */
  fitBase: 38,
  fitRow: 52,
  fitTail: 14,
  /** The room between the person's label and the entry's: `24 + you`. */
  entryGap: 24,
  compactScale: 0.74,
  /** The models' row's distance from the bottom, compact and full. */
  modelsLiftCompact: 20,
  modelsLiftFull: 38,
  /** The gap between two lines of models, compact and full. */
  modelGapCompact: 34,
  modelGapFull: 46,
  /** A row's height: at least 24; the mock's most, 52 compact and 66 full, now only places the first row (R88). */
  rowMin: 24,
  rowMaxCompact: 52,
  rowMaxFull: 66,
  /** The step between two places on a row: at most 110 compact, at least 200 full. */
  stepCompact: 110,
  stepFull: 200,
  /** The first row's offset below the top: `min(rowH * 0.36, 20)`. */
  firstRowShare: 0.36,
  firstRowMax: 20,
  /** The person's x beyond the margin: 20 compact, else half its label and 6. */
  personCompact: 20,
  personPad: 6,
  /** The first of the models' rows. */
  modelsRow: 99,
} as const;

/**
 * The narrow stage's own figures (the lead, 2026-12-04). A label stands `dotLabel * scale + labelGap` below its dot's
 * centre (the stage's `place`) and is `pill` px tall (app.css's `.sc-pill`); a dot's radius is `dotLabel * scale`. The
 * models' line must stand a label's offset and height and a dot's radius and `clear` below the last member row.
 */
const NARROW = { dotLabel: 15, labelGap: 3, pill: 22, clear: 4, slotGap: 8, tallest: 2000 } as const;

/** The places for one input: `centred()`'s, number for number, but on a narrow stage (see the head of this file). */
export function layoutStage(input: LayoutInput): StageLayout {
  const placed = placeAt(input);
  if (input.width > MOCK.wide) return { ...placed, labelMax: Infinity, minHeight: 0 };
  return { ...placed, minHeight: leastHeight(input) };
}

/** The room between the models' line and the last member row, less what a label and a dot need there. */
function spare(layout: Pick<StageLayout, 'rows' | 'scale'>): number {
  // The rows run the members' first, top down, then the models' lines.
  const at = layout.rows.findIndex((r) => r.kind === 'models');
  const firstModels = layout.rows[at];
  const last = at > 0 ? layout.rows[at - 1] : undefined;
  if (firstModels === undefined || last === undefined) return 0;
  const need = 2 * NARROW.dotLabel * layout.scale + NARROW.labelGap + NARROW.pill + NARROW.clear;
  return firstModels.y - last.y - need;
}

/**
 * The least whole height, from the stage's own up, at which a narrow stage has no overlap: its own when it has none.
 * Not from 1 px: the compact form a shorter stage takes may fit where the full form at the stage's height does not, and
 * the band only ever grows.
 */
function leastHeight(input: LayoutInput): number {
  const heights = Array.from({ length: NARROW.tallest }, (_, n) => input.height + n);
  return heights.find((height) => spare(placeAt({ ...input, height })) >= 0) ?? input.height;
}

/** `centred()`'s places for one input, and the models' label bound. */
function placeAt(input: LayoutInput): Omit<StageLayout, 'minHeight'> {
  const { width: W, height: H } = input;
  const youWidth = input.personLabel || MOCK.personDefault;
  const wide = Math.max(input.agentLabel, youWidth) + MOCK.pad;
  const mwide = Math.max(input.modelLabel, MOCK.modelDefault) + MOCK.pad;
  const avail = W - MOCK.margin;
  const top = topOf(input);
  const modelCount = input.models.length;
  const narrow = W <= MOCK.wide;
  // On a narrow stage the models take one line (the lead, 2026-12-04); else as many as their labels need.
  const mlines = (slot: number): number => (narrow ? 1 : Math.ceil(modelCount / Math.max(1, Math.floor(avail / slot))));

  let spread = spreadMembers(input.members, avail, wide);
  const fitNeed =
    top +
    MOCK.bottom +
    MOCK.fitBase +
    spread.nrows * MOCK.fitRow +
    MOCK.fitTail +
    (mlines(mwide) - 1) * MOCK.modelGapFull;
  const compact =
    avail / spread.across < wide ||
    W / 2 - (input.entryLabel || MOCK.entryDefault) / 2 < MOCK.entryGap + youWidth ||
    fitNeed > H;
  if (compact) spread = spreadMembers(input.members, avail, MOCK.compactSlot);
  const scale = compact ? MOCK.compactScale : 1;
  const yModels = H - MOCK.bottom - (compact ? MOCK.modelsLiftCompact : MOCK.modelsLiftFull);
  const ml = mlines(compact ? MOCK.compactSlot : mwide);
  const mgap = compact ? MOCK.modelGapCompact : MOCK.modelGapFull;
  // The mock's row height, capped at 52 or 66 px, left the members' rows packed under the top and the models alone at
  // the bottom of a tall stage (the owner, 2026-12-04: "the agents way higher vertically than the models they use.
  // There's a gap between those elements that makes no sense."). The rows now share the stage's height evenly (R88):
  // the first row keeps the mock's place, and each row after it, and then the models' first line, stands one equal
  // step below the one before, so the members stand just above the models they use at every height.
  const mockRowH = Math.max(
    MOCK.rowMin,
    Math.min(
      compact ? MOCK.rowMaxCompact : MOCK.rowMaxFull,
      (yModels - (ml - 1) * mgap - top - MOCK.fitTail) / spread.nrows,
    ),
  );
  const step = Math.min(avail / spread.across, compact ? MOCK.stepCompact : Math.max(wide, MOCK.stepFull));
  const y0 = top + Math.min(mockRowH * MOCK.firstRowShare, MOCK.firstRowMax);
  const rowH = Math.max(MOCK.rowMin, (yModels - (ml - 1) * mgap - y0) / spread.nrows);

  const places: Record<string, Place> = {};
  // Sparse, as the mock's `rows[r]`: a row index with no place stays a hole until the filter below.
  const rowsAt: ({ y: number; ids: string[]; kind: 'members'; x0: number; x1: number } | undefined)[] = [];
  const put = (id: string, x: number, r: number): void => {
    places[id] = { x, y: y0 + r * rowH, row: r };
    const row = (rowsAt[r] ??= { y: y0 + r * rowH, ids: [], kind: 'members', x0: Infinity, x1: -Infinity });
    row.ids.push(id);
    row.x0 = Math.min(row.x0, x);
    row.x1 = Math.max(row.x1, x);
  };
  put(input.person, MOCK.pad + (compact ? MOCK.personCompact : youWidth / 2 + MOCK.personPad), 0);
  put(input.entry, W / 2, 0);
  for (const [id, at] of spread.at) put(id, W / 2 + at.off * step, at.r);
  const rows: Row[] = rowsAt
    .filter((row) => row !== undefined)
    .map((row) => ({ ...row, ids: [...row.ids].sort((a, b) => xOf(places, a) - xOf(places, b)) }));

  const each = Math.ceil(modelCount / ml);
  const mstep = Math.min(avail / each, compact ? MOCK.stepCompact : Math.max(mwide, MOCK.stepFull));
  for (let l = 0; l < ml; l++) {
    const line = input.models.slice(l * each, l * each + each);
    const y = yModels - (ml - 1 - l) * mgap;
    const mx = (n: number): number => W / 2 + (n - (line.length - 1) / 2) * mstep;
    line.forEach((id, n) => {
      places[id] = { x: mx(n), y, row: MOCK.modelsRow + l };
    });
    rows.push({ y, ids: [...line], kind: 'models', x0: mx(0), x1: mx(line.length - 1) });
  }
  return { places, rows, compact, scale, labelMax: narrow ? mstep - NARROW.slotGap : Infinity };
}

/** The top's height: room for the key on a wide stage that shows it. */
function topOf(input: LayoutInput): number {
  if (input.width <= MOCK.wide) return MOCK.topNarrow;
  return input.key ? MOCK.topKey : MOCK.topWide;
}

/** `fill(slot)` of the mock with no other lead: the members on as many centred rows as they need, as even as can be. */
function spreadMembers(
  members: readonly string[],
  avail: number,
  slot: number,
): {
  readonly at: ReadonlyMap<string, { readonly off: number; readonly r: number }>;
  readonly across: number;
  readonly nrows: number;
} {
  const at = new Map<string, { readonly off: number; readonly r: number }>();
  const per = Math.max(1, Math.floor(avail / slot));
  const lines = Math.ceil(members.length / per);
  const each = Math.ceil(members.length / lines);
  let across = 1;
  let r = 1;
  for (let l = 0; l < lines; l++) {
    const line = members.slice(l * each, l * each + each);
    line.forEach((id, n) => at.set(id, { off: n - (line.length - 1) / 2, r }));
    across = Math.max(across, line.length);
    r++;
  }
  return { at, across, nrows: r };
}

function xOf(places: Readonly<Record<string, Place>>, id: string): number {
  const place = places[id];
  if (place === undefined) throw new Error(`no place for ${id}`);
  return place.x;
}

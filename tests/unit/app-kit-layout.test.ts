// The stage's placement (docs/plans/archive/applications.md, Version 1, "The stage", R66, A48): layoutStage against the plan's
// explicit places for the image roster, and against a reference copy of the chosen mock's own `centred()` — taken
// verbatim from web/mockups/applications/b-production-board-v4.html at web 51d6285 (its lines 1294 to 1388), with what
// it read from the page (the pills' offsetWidth, the host's width and height, the key line) passed in — over every
// width the band takes, two and three models, and the key shown and hidden.

import { describe, expect, it } from 'vitest';

import { layoutStage, type LayoutInput, type Place } from '../../src/app-kit/layout.js';

const PERSON = ':person';
const MEMBERS = ['analyst', 'writer', 'critic'] as const;

function input(width: number, height: number, models: number, key = true): LayoutInput {
  return {
    width,
    height,
    person: PERSON,
    entry: 'director',
    members: MEMBERS,
    models: Array.from({ length: models }, (_, n) => `model:${String(n)}`),
    agentLabel: 132,
    entryLabel: 96,
    personLabel: 60,
    modelLabel: 180,
    key,
  };
}

const xy = (p: Place | undefined): readonly [number, number] | undefined => (p === undefined ? undefined : [p.x, p.y]);

/*
 * The mock's `centred()`, verbatim in its maths but for its reads of the page: `pills[id].offsetWidth` is `widths[id]`,
 * `W` and `H` are given, `host.querySelector('.sc-key')` is `key`, and `opts.labels` is never `'compact'`. It is cut into
 * the four functions below only so each stays inside the lint's complexity bound; each line is the mock's. Its team is the
 * image roster as the mock's `K` holds it (the entry `director`, no other lead), and its events are the mock's script's
 * messages between the entry and each member, which is all its `parent` loop reads.
 */
interface MockTeam {
  readonly entry: string;
  readonly agents: readonly { readonly id: string; readonly lead: boolean }[];
  readonly models: readonly { readonly id: string; readonly tool: boolean }[];
  readonly events: readonly { readonly type: string; readonly from: string; readonly to: string }[];
}
interface MockPlace {
  x: number;
  y: number;
  row: number;
  tier: number;
}
interface MockRow {
  y: number;
  ids: string[];
  name: string;
  x0: number;
  x1: number;
}

/** The mock's `parent` loop and its `leads` and `members`. */
function mockParents(K: MockTeam) {
  const entry = K.entry;
  const isAgent = (id: string): boolean => K.agents.some((a) => a.id === id);
  const leads = K.agents.filter((a) => a.lead && a.id !== entry).map((a) => a.id);
  const members = K.agents.filter((a) => !a.lead && a.id !== entry).map((a) => a.id);
  const parent: Record<string, string> = {};
  for (const e of K.events) {
    if (e.type !== 'msg') continue;
    if (isAgent(e.from) && members.includes(e.to) && !parent[e.to]) parent[e.to] = e.from;
    if (isAgent(e.to) && members.includes(e.from) && !parent[e.from]) parent[e.from] = e.to;
  }
  for (const id of members)
    if (!parent[id] || (parent[id] !== entry && !leads.includes(parent[id]))) parent[id] = entry;
  return { leads, members, parent };
}

/** The mock's `fill(slot)`. */
function mockFill(
  slot: number,
  avail: number,
  own: string[],
  leads: string[],
  members: string[],
  parent: Record<string, string>,
) {
  const at: Record<string, { off: number; r: number }> = {};
  let across = 1;
  const per = Math.max(1, Math.floor(avail / slot));
  let r = 1;
  const spread = (ids: string[]): void => {
    const lines = Math.ceil(ids.length / per);
    const each = Math.ceil(ids.length / lines);
    for (let l = 0; l < lines; l++) {
      const line = ids.slice(l * each, l * each + each);
      line.forEach((id, n) => (at[id] = { off: n - (line.length - 1) / 2, r }));
      across = Math.max(across, line.length);
      r++;
    }
  };
  spread(own);
  if (leads.length) {
    const lr = r;
    leads.forEach((l, c) => {
      const off = c - (leads.length - 1) / 2;
      at[l] = { off, r: lr };
      members
        .filter((id) => parent[id] === l)
        .forEach((id, n) => {
          at[id] = { off, r: lr + 1 + n };
          r = Math.max(r, lr + 2 + n);
        });
      r = Math.max(r, lr + 1);
    });
    across = Math.max(across, leads.length);
  }
  return { at, across, nrows: r };
}

/** The mock's `top`: `host.querySelector('.sc-key') && W > 640 ? 40 : W > 640 ? 22 : 12`. */
function mockTop(key: boolean, W: number): number {
  if (key && W > 640) return 40;
  return W > 640 ? 22 : 12;
}

/** The mock's models' rows, from `const each` to the end of `centred()`. */
function mockModels(
  K: MockTeam,
  W: number,
  ml: number,
  compact: boolean,
  avail: number,
  mwide: number,
  yModels: number,
  mgap: number,
) {
  const N: Record<string, MockPlace> = {};
  const rows: MockRow[] = [];
  const each = Math.ceil(K.models.length / ml);
  const mstep = Math.min(avail / each, compact ? 110 : Math.max(mwide, 200));
  const label = 'models in use, one dot each';
  for (let l = 0; l < ml; l++) {
    const line = K.models.slice(l * each, l * each + each);
    const y = yModels - (ml - 1 - l) * mgap;
    const mx = (n: number): number => W / 2 + (n - (line.length - 1) / 2) * mstep;
    const mrow: MockRow = { y, ids: [], name: l === 0 ? label : '', x0: mx(0), x1: mx(line.length - 1) };
    line.forEach((m, n) => {
      N[m.id] = { x: mx(n), y, row: 99 + l, tier: 2 };
      mrow.ids.push(m.id);
    });
    rows.push(mrow);
  }
  return { N, rows };
}

function mockCentred(W: number, H: number, nModels: number, key: boolean, widths: Readonly<Record<string, number>>) {
  const K: MockTeam = {
    entry: 'director',
    agents: [{ id: 'director', lead: true }, ...MEMBERS.map((id) => ({ id, lead: false }))],
    models: Array.from({ length: nModels }, (_, n) => ({ id: `model:${String(n)}`, tool: false })),
    events: MEMBERS.flatMap((m) => [
      { type: 'msg', from: 'director', to: m },
      { type: 'msg', from: m, to: 'director' },
    ]),
  };
  const width = (id: string): number => widths[id] ?? 0;
  const entry = K.entry;
  const { leads, members, parent } = mockParents(K);
  const wide = K.agents.reduce((m, a) => Math.max(m, width(a.id) || 0), width('you') || 60) + 12;
  const mwide = K.models.reduce((m, x) => Math.max(m, width(x.id) || 0), 60) + 12;
  const avail = W - 24;
  const top = mockTop(key, W);
  const bottom = 30;
  const own = members.filter((id) => parent[id] === entry);
  const mlines = (slot: number): number => Math.ceil(K.models.length / Math.max(1, Math.floor(avail / slot)));
  let filled = mockFill(wide, avail, own, leads, members, parent);
  const compact =
    avail / filled.across < wide ||
    W / 2 - (width(entry) || 80) / 2 < 24 + (width('you') || 60) ||
    top + bottom + 38 + filled.nrows * 52 + 14 + (mlines(mwide) - 1) * 46 > H;
  if (compact) filled = mockFill(48, avail, own, leads, members, parent);
  const scale = compact ? 0.74 : 1;
  const yModels = H - bottom - (compact ? 20 : 38);
  const ml = mlines(compact ? 48 : mwide);
  const mgap = compact ? 34 : 46;
  const rowH = Math.max(24, Math.min(compact ? 52 : 66, (yModels - (ml - 1) * mgap - top - 14) / filled.nrows));
  const step = Math.min(avail / filled.across, compact ? 110 : Math.max(wide, 200));
  const y0 = top + Math.min(rowH * 0.36, 20);
  const N: Record<string, MockPlace> = {};
  let rows: MockRow[] = [];
  const put = (id: string, x: number, r: number): void => {
    N[id] = { x, y: y0 + r * rowH, row: r, tier: r === 0 ? 0 : 1 };
    const row = (rows[r] = rows[r] ?? { y: y0 + r * rowH, ids: [], name: '', x0: 1e9, x1: -1e9 });
    row.ids.push(id);
    row.x0 = Math.min(row.x0, x);
    row.x1 = Math.max(row.x1, x);
  };
  put('you', 12 + (compact ? 20 : (width('you') || 60) / 2 + 6), 0);
  put(entry, W / 2, 0);
  for (const [id, at] of Object.entries(filled.at)) put(id, W / 2 + at.off * step, at.r);
  rows = rows.filter(Boolean);
  for (const row of rows) row.ids.sort((a, b) => (N[a]?.x ?? 0) - (N[b]?.x ?? 0));
  const models = mockModels(K, W, ml, compact, avail, mwide, yModels, mgap);
  return { N: { ...N, ...models.N }, rows: [...rows, ...models.rows], compact, scale };
}

describe('layoutStage: the plan’s places for the image roster (A48)', () => {
  it('at 1280 by 470, the key shown and two models: the rows 171 px apart, the members half way between the entry and the models (R88), not compact, scale 1', () => {
    const layout = layoutStage(input(1280, 470, 2));
    expect([
      xy(layout.places[PERSON]),
      xy(layout.places.director),
      xy(layout.places.analyst),
      xy(layout.places.writer),
      xy(layout.places.critic),
      xy(layout.places['model:0']),
      xy(layout.places['model:1']),
      layout.compact,
      layout.scale,
    ]).toEqual([[48, 60], [640, 60], [440, 231], [640, 231], [840, 231], [540, 402], [740, 402], false, 1]);
    expect(layout.rows).toEqual([
      { y: 60, ids: [PERSON, 'director'], kind: 'members', x0: 48, x1: 640 },
      { y: 231, ids: ['analyst', 'writer', 'critic'], kind: 'members', x0: 440, x1: 840 },
      { y: 402, ids: ['model:0', 'model:1'], kind: 'models', x0: 540, x1: 740 },
    ]);
  });

  it('with three models, the dots at (440, 402), (640, 402) and (840, 402)', () => {
    const layout = layoutStage(input(1280, 470, 3));
    expect(['model:0', 'model:1', 'model:2'].map((id) => xy(layout.places[id]))).toEqual([
      [440, 402],
      [640, 402],
      [840, 402],
    ]);
  });

  it('at 390 by 270, 2 or 3 models: one models line at y 202, labels cut to their slot, the stage asking for 277 px (the lead, 2026-12-04; R88)', () => {
    const two = layoutStage(input(390, 270, 2));
    const three = layoutStage(input(390, 270, 3));
    expect([two.compact, two.scale, two.labelMax, two.minHeight]).toEqual([false, 1, 175, 277]);
    expect([three.compact, three.scale, three.labelMax, three.minHeight]).toEqual([false, 1, 114, 277]);
    expect(two.rows.map((r) => [r.y, r.ids, r.x0, r.x1])).toEqual([
      [32, [PERSON, 'director'], 48, 195],
      [88.66666666666666, ['analyst', 'writer'], 103.5, 286.5],
      [145.33333333333331, ['critic'], 195, 195],
      [202, ['model:0', 'model:1'], 103.5, 286.5],
    ]);
    expect(three.rows.at(-1)).toEqual({
      y: 202,
      ids: ['model:0', 'model:1', 'model:2'],
      kind: 'models',
      x0: 73,
      x1: 317,
    });
  });

  it('at 390 by 277, the height asked for: each row 59 px below the one before, a label and a dot apart', () => {
    const two = layoutStage(input(390, 277, 2));
    expect(two.rows.map((r) => [r.y, r.ids])).toEqual([
      [32, [PERSON, 'director']],
      [91, ['analyst', 'writer']],
      [150, ['critic']],
      [209, ['model:0', 'model:1']],
    ]);
    expect([two.minHeight, layoutStage(input(390, 277, 3)).rows.at(-1)?.y]).toEqual([277, 209]);
    // 276 px is one short: the models' line would stand 58.67 px below the critic, under the 59 it needs.
    expect(layoutStage(input(390, 276, 2)).minHeight).toBe(277);
  });

  it('shares the height evenly at every size: each row, and then the models, one equal step below the one before (R88)', () => {
    const sizes = [
      [1920, 470],
      [1440, 470],
      [1280, 470],
      [900, 470],
      [700, 470],
      [860, 270],
      [640, 270],
      [480, 270],
      [390, 277],
    ] as const;
    const steps = sizes.map(([w, h]) => {
      const ys = layoutStage(input(w, h, 3)).rows.map((r) => r.y);
      return ys.slice(1).map((y, n) => Number((y - (ys[n] ?? 0)).toFixed(6)));
    });
    expect(steps).toEqual([
      [171, 171],
      [171, 171],
      [171, 171],
      [171, 171],
      [171, 171],
      [71, 71],
      [85, 85],
      [85, 85],
      [59, 59, 59],
    ]);
  });

  it('gives the same places for the same input twice', () => {
    expect(layoutStage(input(960, 470, 3))).toEqual(layoutStage(input(960, 470, 3)));
  });

  it('takes the mock’s defaults for labels not laid out (measured 0)', () => {
    const unmeasured = { ...input(1280, 470, 2), agentLabel: 0, entryLabel: 0, personLabel: 0, modelLabel: 0 };
    const mock = mockCentred(1280, 470, 2, true, {});
    const layout = layoutStage(unmeasured);
    expect(xy(layout.places[PERSON])).toEqual([mock.N.you?.x, mock.N.you?.y]);
    // The mock's x; the y is the even row's (R88), half way from the entry's 60 to the models' 402.
    expect(xy(layout.places.critic)).toEqual([mock.N.critic?.x, 231]);
  });
});

describe('layoutStage against the mock’s own centred() (web 51d6285)', () => {
  // Wider than 640 px the mock's numbers hold exactly but for the member rows' heights, which share the stage's height
  // evenly (the owner, 2026-12-04; R88): every x, the first row's y, the models' y, the rows' order, compact and scale
  // are the mock's. 640 px and under is the lead's departure (2026-12-04), tested in the next block.
  /** The y of row `r` when the rows from the first to the models' first line stand one equal step apart. */
  const evenly = (mock: ReturnType<typeof mockCentred>, r: number): number => {
    const first = mock.rows[0]?.y ?? 0;
    const members = mock.rows.filter((row) => row.name === '' && row.ids.every((id) => !id.startsWith('model:')));
    const models = mock.rows[members.length]?.y ?? 0;
    return r >= members.length ? Number.NaN : first + (r * (models - first)) / members.length;
  };
  const widths = [860, 960, 1280, 1440, 1920] as const;
  const cases = widths.flatMap((w) => [2, 3].flatMap((models) => [true, false].map((key) => ({ w, models, key }))));

  it.each(cases)(
    'width $w, $models models, key $key: every x, the first row, the models, compact and scale equal; the rows even',
    ({ w, models, key }) => {
      // The band is 470 px high, 270 px at 860 px and under (Mock B v4's `.band`).
      const h = w <= 860 ? 270 : 470;
      const mock = mockCentred(w, h, models, key, {
        you: 60,
        director: 96,
        analyst: 98,
        writer: 84,
        critic: 132,
        ...Object.fromEntries(Array.from({ length: models }, (_, n) => [`model:${String(n)}`, n === 0 ? 180 : 150])),
      });
      const layout = layoutStage(input(w, h, models, key));
      const rename = (id: string): string => (id === 'you' ? PERSON : id);
      const y = (row: number, mockY: number): number => (row >= 99 ? mockY : evenly(mock, row));
      expect(layout.places).toEqual(
        Object.fromEntries(
          Object.entries(mock.N).map(([id, p]) => [rename(id), { x: p.x, y: y(p.row, p.y), row: p.row }]),
        ),
      );
      expect(layout.rows).toEqual(
        // The mock names its first models' line; the layout marks each row's kind instead (the owner, 2026-12-05).
        mock.rows.map((r, n) => ({
          y: r.name === '' && n < 2 ? evenly(mock, n) : r.y,
          ids: r.ids.map(rename),
          kind: r.ids.some((id) => id.startsWith('model:')) ? 'models' : 'members',
          x0: r.x0,
          x1: r.x1,
        })),
      );
      expect(layout.places[PERSON]?.y).toBe(mock.N.you?.y);
      expect([layout.compact, layout.scale]).toEqual([mock.compact, mock.scale]);
    },
  );

  it('gives a wider stage no label bound and no height of its own', () => {
    expect(
      cases.map(({ w, models, key }) => {
        const l = layoutStage(input(w, w <= 860 ? 270 : 470, models, key));
        return [l.labelMax, l.minHeight];
      }),
    ).toEqual(cases.map(() => [Infinity, 0]));
  });

  it('records the places for three of those inputs', () => {
    const at = (w: number, h: number, models: number, key: boolean): readonly unknown[] => {
      const l = layoutStage(input(w, h, models, key));
      return [l.compact, xy(l.places[PERSON]), xy(l.places.analyst), xy(l.places.critic), xy(l.places['model:0'])];
    };
    expect(at(860, 270, 3, false)).toEqual([false, [48, 42], [230, 122], [630, 122], [230, 202]]);
    expect(at(1440, 470, 3, true)).toEqual([false, [48, 60], [520, 231], [920, 231], [520, 402]]);
    expect(at(1920, 470, 2, false)).toEqual([false, [48, 42], [760, 222], [1160, 222], [860, 402]]);
  });
});

describe('layoutStage on a narrow stage: the lead’s rule (2026-12-04)', () => {
  // The rule: at 640 px and under the models take one centred line, each label at most its slot less 8 px, and the stage
  // asks for the least height, its own or more, at which the models' line stands a label's offset and height (15 * scale
  // + 3 + 22) and a dot's radius (15 * scale) and 4 px below the last member row.
  const narrow = [390, 480, 640].flatMap((w) =>
    [2, 3, 6].flatMap((models) => [true, false].map((key) => ({ w, models, key }))),
  );

  it.each(narrow)(
    'width $w, $models models, key $key: one line, no overlap at the height asked for',
    ({ w, models, key }) => {
      const asked = layoutStage(input(w, 270, models, key)).minHeight;
      const layout = layoutStage(input(w, asked, models, key));
      const lines = layout.rows.filter((r) => r.ids.some((id) => id.startsWith('model:')));
      expect(lines.map((r) => r.ids.length)).toEqual([models]);
      const xs = lines[0]?.ids.map((id) => layout.places[id]?.x ?? 0) ?? [];
      const step = (xs[1] ?? 0) - (xs[0] ?? 0);
      expect(layout.labelMax).toBeCloseTo(step - 8, 9);
      const members = layout.rows.at(-2);
      const s = layout.scale;
      expect((lines[0]?.y ?? 0) - (members?.y ?? 0)).toBeGreaterThanOrEqual(30 * s + 3 + 22 + 4);
      expect(layout.minHeight).toBe(asked);
      expect(asked).toBeGreaterThanOrEqual(270);
    },
  );

  it('records the heights asked for at 270 px: 277 at 390, 270 at 480 and 640', () => {
    expect([390, 480, 640].map((w) => layoutStage(input(w, 270, 3)).minHeight)).toEqual([277, 270, 270]);
  });
});

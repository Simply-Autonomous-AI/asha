// The job specification (docs/plans/archive/model-training-team.md R1, R8; its build notes "The job folder and the
// specification" and "The measures"): `spec.json` at the top of the granted job folder, parsed into one closed, typed
// value or refused naming the field. Every key is closed; a refusal is data, `{ok: false, field, message}`, and the
// director's launch says it.

/** The engine's measures at done (the build notes' "The measures"): 18, `<kind>.<number>`, each with its unit. */
export const MEASURES: ReadonlyMap<string, { readonly kind: string; readonly unit: 'points' | 'probability' }> =
  new Map(
    [
      ...['score', 'looped-pct', 'text-with-call-pct'].map((n) => [`tool-gate.${n}`, 'tool-gate', 'points'] as const),
      ...['stop', 'call', 'v2text'].flatMap((g) => [
        [`loop-gate.${g}.share`, 'loop-gate', 'points'] as const,
        [`loop-gate.${g}.mean-gap`, 'loop-gate', 'probability'] as const,
      ]),
      ...['malformed-pct', 'looped-pct', 'at-cap-pct', 'lost-call-pct'].map(
        (n) => [`defects.${n}`, 'defects', 'points'] as const,
      ),
      ['function-calling.accuracy', 'function-calling', 'points'] as const,
      ...['pass-pct', 'call.pass-pct', 'no-call.pass-pct', 'answer.pass-pct'].map(
        (n) => [`behaviour.${n}`, 'behaviour', 'points'] as const,
      ),
    ].map(([name, kind, unit]) => [name, { kind, unit }]),
  );

/** The methods this engine carries (R8). */
const METHODS: readonly string[] = ['lora-sft'];

export type Compare = 'above' | 'at least' | 'at most' | 'within';
export type SetKind = 'tool-gate' | 'loop-gate' | 'behaviour';
interface Mix {
  readonly call: number;
  readonly 'no-call': number;
  readonly answer: number;
}

/** An objective as the specification gives it: a `value`, or the base's reading with an `offset` or a `tolerance`. */
interface Objective {
  readonly measure: string;
  readonly set: string;
  readonly compare: Compare;
  readonly target:
    | { readonly value: number }
    | { readonly base: true; readonly offset: number }
    | { readonly base: true; readonly tolerance: number };
  readonly noise: number | null;
}

/** A file or folder of the job folder, or the word `"intake"`: the intake's accepted proposal fills it (R36). */
type Slot = { readonly path: string } | 'intake';

interface SuppliedSet {
  readonly id: string;
  readonly kind: SetKind;
  readonly folder: Slot;
}
interface Update {
  readonly set: string;
  readonly instruction: Slot;
  readonly maxChangedPct: number;
}
interface TargetFiles {
  readonly systemPrompt: Slot;
  readonly toolSet: Slot;
  readonly workflow: Slot;
}
interface Write extends TargetFiles {
  readonly id: string;
  readonly items: number;
  readonly minItems: number;
  readonly mix: Mix;
  readonly maxBasePassPct: number | null;
}
/** What a set written during the run is (R32): for an `evals.write` entry's target, or for files of its own. */
interface Gap {
  readonly target: { readonly write: string } | { readonly files: TargetFiles };
  readonly items: number;
  readonly minItems: number;
  readonly mix: Mix;
  readonly basePassPct: readonly [number, number];
}

/** A slot the specification left to the intake, by the class of file that fills it (R36). */
export interface IntakeSlot {
  readonly class:
    | 'training-rows'
    | 'evaluation-set'
    | 'update-instruction'
    | 'target-system-prompt'
    | 'target-tool-set'
    | 'target-workflow'
    | 'notes';
  readonly slot: string;
  /** For `evaluation-set`, the supplied set's kind. */
  readonly kind: SetKind | null;
}

export interface Spec {
  readonly base: string;
  readonly objectives: readonly Objective[];
  readonly methods: readonly string[];
  readonly evals: {
    readonly supplied: readonly SuppliedSet[];
    readonly update: readonly Update[];
    readonly write: readonly Write[];
    readonly public: boolean;
    /** null: no set is written during the run (R32). */
    readonly gap: Gap | null;
    readonly maxNewSets: number;
  };
  readonly data: { readonly train: Slot; readonly licence: string; readonly publicLicences: readonly string[] };
  /** The release's branding: one path of the job folder, a file or a folder, given to `card` whole; or none (Answered 64). */
  readonly release: { readonly name: string; readonly licence: string; readonly branding: string | null };
  readonly budget: {
    readonly iterations: number | null;
    readonly wallClockHours: number | null;
    readonly gpuHours: number | null;
  } | null;
  readonly ceiling: { readonly days: number | null; readonly iterations: number | null } | null;
  readonly stallIterations: number;
  readonly notes: Slot | null;
  /** Every slot that says `"intake"`, in the order the specification gives them. */
  readonly intake: readonly IntakeSlot[];
}

export type SpecResult =
  { readonly ok: true; readonly spec: Spec } | { readonly ok: false; readonly field: string; readonly message: string };

/** A set's id: matches "select" and "gap-1"; rejects "Select", "1st" and 33 characters. Tester:
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C31%7D%24&testString=select%0Agap-1%0ASelect%0A1st */
const SET_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The specification's bounds (the build notes' "The job folder and the specification"). */
const POINTS = 100;
const ITEMS = { least: 20, most: 2000 } as const;
const BASE_PASS = { least: 1, most: 99 } as const;
const MAX_NEW_SETS = { most: 8, absent: 2 } as const;
const STALL = { most: 100, absent: 5 } as const;
const GAP_ITEMS = { items: 50, minItems: 30 } as const;
const WRITE_REQUIRED = 7;
/** R28 (4): the most public datasets the preparation may freeze. */
const MAX_PUBLIC_SETS = 4;
/**
 * The most sets a run may freeze (Answered 49): `leak`, `screen` and `validate-evals` are given every frozen set as one
 * `jobs` argument, of at most 64 jobs (docs/plans/archive/resource-scheduler.md R15a).
 */
const MAX_FROZEN_SETS = 64;

class Refused extends Error {
  constructor(
    readonly field: string,
    readonly reason: string,
  ) {
    super(`${field}: ${reason}`);
  }
}

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown, field: string, keys: readonly string[], required: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Refused(field, 'must be an object');
  const record = value as Json;
  for (const key of Object.keys(record))
    if (!keys.includes(key)) throw new Refused(field === '' ? key : `${field}.${key}`, 'is not a key of it');
  for (const key of required)
    if (!(key in record)) throw new Refused(field === '' ? key : `${field}.${key}`, 'is required');
  return record;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Refused(field, 'must be a non-empty string');
  return value;
}

function whole(value: unknown, field: string, least: number, most: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < least || value > most)
    throw new Refused(field, `must be a whole number from ${String(least)} to ${String(most)}`);
  return value;
}

function finite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Refused(field, 'must be a finite number');
  return value;
}

function positive(value: unknown, field: string): number {
  const n = finite(value, field);
  if (n <= 0) throw new Refused(field, 'must be above 0');
  return n;
}

function list(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Refused(field, 'must be a list');
  return value as readonly unknown[];
}

/** A relative path inside the job folder: no leading `/`, no empty, `.` or `..` segment. */
function path(value: unknown, field: string): string {
  const p = text(value, field);
  if (p.startsWith('/') || p.split('/').some((s) => s === '' || s === '.' || s === '..'))
    throw new Refused(field, 'must be a relative path inside the job folder');
  return p;
}

function slot(value: unknown, field: string): Slot {
  return value === 'intake' ? 'intake' : { path: path(value, field) };
}

function mix(value: unknown, field: string): Mix {
  const m = object(value, field, ['call', 'no-call', 'answer'], ['call', 'no-call', 'answer']);
  const parsed = {
    call: whole(m.call, `${field}.call`, 0, POINTS),
    'no-call': whole(m['no-call'], `${field}.no-call`, 0, POINTS),
    answer: whole(m.answer, `${field}.answer`, 0, POINTS),
  };
  if (parsed.call + parsed['no-call'] + parsed.answer !== POINTS) throw new Refused(field, 'must sum to 100');
  return parsed;
}

function setId(value: unknown, field: string): string {
  const id = text(value, field);
  if (!SET_ID.test(id)) throw new Refused(field, `must match ${String(SET_ID)}`);
  return id;
}

function objectiveTarget(o: Json, field: string, compare: Compare): Objective['target'] {
  if ('value' in o && 'base' in o) throw new Refused(field, 'gives both value and base');
  if (compare === 'within') {
    if (o.base !== true || !('tolerance' in o) || 'offset' in o || 'value' in o)
      throw new Refused(field, 'within takes base: true and a tolerance');
    return { base: true, tolerance: positive(o.tolerance, `${field}.tolerance`) };
  }
  if ('value' in o) {
    if ('offset' in o || 'tolerance' in o) throw new Refused(field, 'a value takes no offset and no tolerance');
    return { value: finite(o.value, `${field}.value`) };
  }
  if (o.base !== true || !('offset' in o) || 'tolerance' in o)
    throw new Refused(field, `${compare} takes a value, or base: true and an offset`);
  return { base: true, offset: finite(o.offset, `${field}.offset`) };
}

const COMPARES: readonly string[] = ['above', 'at least', 'at most', 'within'];

/**
 * Why a measure may not be taken on a set of this kind, or null (the owner, record model-training-objective-set-kind,
 * option a, 2026-11-26): a tool-gate, loop-gate or behaviour measure on a set of its own kind, a defects measure on a
 * tool-gate or behaviour set; a function-calling measure is taken on a staged public dataset, which no job names.
 */
function kindProblem(measure: string, measureKind: string, set: string, setKind: SetKind): string | null {
  const setText = `${set} is a ${setKind} set`;
  if (measureKind === 'defects')
    return setKind === 'loop-gate' ? `${measure} is taken on a tool-gate or behaviour set, and ${setText}` : null;
  if (measureKind === 'function-calling') return `${measure} is taken on a staged public dataset, and ${setText}`;
  return measureKind === setKind ? null : `${measure} is a ${measureKind} measure, and ${setText}`;
}

function objective(value: unknown, field: string, sets: ReadonlyMap<string, SetKind>): Objective {
  const o = object(
    value,
    field,
    ['measure', 'set', 'compare', 'value', 'base', 'offset', 'tolerance', 'noise'],
    ['measure', 'set', 'compare'],
  );
  const measure = text(o.measure, `${field}.measure`);
  const known = MEASURES.get(measure);
  if (known === undefined) throw new Refused(`${field}.measure`, `${measure} is not a measure of this engine`);
  const set = text(o.set, `${field}.set`);
  const setKind = sets.get(set);
  if (setKind === undefined) throw new Refused(`${field}.set`, `${set} is a set evals neither supplies nor writes`);
  const mismatch = kindProblem(measure, known.kind, set, setKind);
  if (mismatch !== null) throw new Refused(`${field}.set`, mismatch);
  if (typeof o.compare !== 'string' || !COMPARES.includes(o.compare))
    throw new Refused(`${field}.compare`, 'must be above, at least, at most or within');
  const compare = o.compare as Compare;
  const target = objectiveTarget(o, field, compare);
  if (known.unit === 'points' && 'value' in target && (target.value < 0 || target.value > POINTS))
    throw new Refused(`${field}.value`, `${measure} is in points: from 0 to ${String(POINTS)}`);
  const noise = 'noise' in o ? positive(o.noise, `${field}.noise`) : null;
  if (known.unit !== 'points' && noise === null)
    throw new Refused(`${field}.noise`, `${measure} is in ${known.unit}, not points, and needs a noise`);
  return { measure, set, compare, target, noise };
}

function targetFiles(t: Json, field: string): TargetFiles {
  return {
    systemPrompt: slot(t.systemPrompt, `${field}.systemPrompt`),
    toolSet: slot(t.toolSet, `${field}.toolSet`),
    workflow: slot(t.workflow, `${field}.workflow`),
  };
}

function items(t: Json, field: string, defaults: { items: number; minItems: number } | null) {
  const n =
    'items' in t || defaults === null ? whole(t.items, `${field}.items`, ITEMS.least, ITEMS.most) : defaults.items;
  const least =
    'minItems' in t || defaults === null
      ? whole(t.minItems, `${field}.minItems`, ITEMS.least, ITEMS.most)
      : defaults.minItems;
  if (least > n) throw new Refused(`${field}.minItems`, `${String(least)} is above items, ${String(n)}`);
  return { items: n, minItems: least };
}

function write(value: unknown, field: string): Write {
  const keys = ['id', 'systemPrompt', 'toolSet', 'workflow', 'items', 'minItems', 'mix', 'maxBasePassPct'];
  const w = object(value, field, keys, keys.slice(0, WRITE_REQUIRED));
  return {
    id: setId(w.id, `${field}.id`),
    ...targetFiles(w, field),
    ...items(w, field, null),
    mix: mix(w.mix, `${field}.mix`),
    maxBasePassPct:
      'maxBasePassPct' in w
        ? whole(w.maxBasePassPct, `${field}.maxBasePassPct`, BASE_PASS.least, BASE_PASS.most)
        : null,
  };
}

const DEFAULT_GAP_BAND: readonly [number, number] = [10, 90];
const OWN_FILES_MIX: Mix = { call: 60, 'no-call': 20, answer: 20 };

function gapTarget(g: Json, field: string, writes: readonly Write[]): { target: Gap['target']; defaultMix: Mix } {
  const ownFiles = 'systemPrompt' in g || 'toolSet' in g || 'workflow' in g;
  if ('target' in g) {
    if (ownFiles) throw new Refused(field, 'gives both a target and files of its own');
    const id = text(g.target, `${field}.target`);
    const entry = writes.find((w) => w.id === id);
    if (entry === undefined) throw new Refused(`${field}.target`, `${id} is no set evals.write names`);
    return { target: { write: id }, defaultMix: entry.mix };
  }
  const missing = ['systemPrompt', 'toolSet', 'workflow'].find((key) => !(key in g));
  if (missing !== undefined) throw new Refused(`${field}.${missing}`, 'is required when the gap names no target');
  return { target: { files: targetFiles(g, field) }, defaultMix: OWN_FILES_MIX };
}

function band(value: unknown, field: string): readonly [number, number] {
  const b = list(value, field);
  if (b.length !== 2) throw new Refused(field, 'must be two whole numbers');
  const least = whole(b[0], `${field}[0]`, BASE_PASS.least, BASE_PASS.most);
  const most = whole(b[1], `${field}[1]`, BASE_PASS.least, BASE_PASS.most);
  if (least >= most) throw new Refused(field, 'its least must be below its most');
  return [least, most];
}

function gap(value: unknown, writes: readonly Write[]): Gap {
  const field = 'evals.gap';
  const g = object(
    value,
    field,
    ['target', 'systemPrompt', 'toolSet', 'workflow', 'items', 'minItems', 'mix', 'basePassPct'],
    [],
  );
  const { target, defaultMix } = gapTarget(g, field, writes);
  return {
    target,
    ...items(g, field, GAP_ITEMS),
    mix: 'mix' in g ? mix(g.mix, `${field}.mix`) : defaultMix,
    basePassPct: 'basePassPct' in g ? band(g.basePassPct, `${field}.basePassPct`) : DEFAULT_GAP_BAND,
  };
}

function methodsOf(value: unknown): readonly string[] {
  const methods = list(value, 'methods').map((m, i) => {
    const name = text(m, `methods[${String(i)}]`);
    if (!METHODS.includes(name))
      throw new Refused(`methods[${String(i)}]`, `method ${name} is not in this engine (${METHODS.join(', ')})`);
    return name;
  });
  if (methods.length === 0) throw new Refused('methods', 'must name at least one method');
  return methods;
}

const KINDS: readonly string[] = ['tool-gate', 'loop-gate', 'behaviour'];

function supplied(s: unknown, i: number): SuppliedSet {
  const field = `evals.supplied[${String(i)}]`;
  const o = object(s, field, ['id', 'kind', 'folder'], ['id', 'kind', 'folder']);
  if (typeof o.kind !== 'string' || !KINDS.includes(o.kind))
    throw new Refused(`${field}.kind`, 'must be tool-gate, loop-gate or behaviour');
  return { id: setId(o.id, `${field}.id`), kind: o.kind as SetKind, folder: slot(o.folder, `${field}.folder`) };
}

function update(u: unknown, i: number, sets: readonly SuppliedSet[]): Update {
  const field = `evals.update[${String(i)}]`;
  const o = object(u, field, ['set', 'instruction', 'maxChangedPct'], ['set', 'instruction', 'maxChangedPct']);
  const set = text(o.set, `${field}.set`);
  const target = sets.find((s) => s.id === set);
  if (target === undefined) throw new Refused(`${field}.set`, `${set} is no set evals.supplied names`);
  if (target.kind === 'loop-gate')
    throw new Refused(`${field}.set`, `${set} is a loop-gate set, which is never updated`);
  return {
    set,
    instruction: slot(o.instruction, `${field}.instruction`),
    maxChangedPct: whole(o.maxChangedPct, `${field}.maxChangedPct`, 1, POINTS),
  };
}

function evalsOf(value: unknown): Spec['evals'] {
  const e = object(
    value,
    'evals',
    ['supplied', 'update', 'write', 'public', 'gap', 'maxNewSets'],
    ['supplied', 'update', 'write'],
  );
  const sets = list(e.supplied, 'evals.supplied').map((s, i) => supplied(s, i));
  const writes = list(e.write, 'evals.write').map((w, i) => write(w, `evals.write[${String(i)}]`));
  const ids = [...sets.map((s) => s.id), ...writes.map((w) => w.id)];
  const twice = ids.findIndex((id, i) => ids.indexOf(id) !== i);
  if (twice !== -1) throw new Refused(`evals (set ${String(twice)})`, `the set id ${String(ids[twice])} is used twice`);
  const updates = list(e.update, 'evals.update').map((u, i) => update(u, i, sets));
  const again = updates.findIndex((u, i) => updates.findIndex((x) => x.set === u.set) !== i);
  if (again !== -1)
    throw new Refused(`evals.update[${String(again)}].set`, `${String(updates[again]?.set)} is updated twice`);
  const isPublic = 'public' in e ? e.public : false;
  if (typeof isPublic !== 'boolean') throw new Refused('evals.public', 'must be true or false');
  const maxNewSets =
    'maxNewSets' in e ? whole(e.maxNewSets, 'evals.maxNewSets', 0, MAX_NEW_SETS.most) : MAX_NEW_SETS.absent;
  const first = writes[0];
  let theGap: Gap | null = null;
  if ('gap' in e) theGap = gap(e.gap, writes);
  else if (first !== undefined)
    theGap = { target: { write: first.id }, ...GAP_ITEMS, mix: first.mix, basePassPct: DEFAULT_GAP_BAND };
  frozenSetsFit(sets.length, updates.length, writes.length, isPublic ? MAX_PUBLIC_SETS : 0, maxNewSets);
  return { supplied: sets, update: updates, write: writes, public: isPublic, gap: theGap, maxNewSets };
}

/** Refuses `evals` when the sets a run may freeze — each part at its most — pass MAX_FROZEN_SETS (Answered 49). */
function frozenSetsFit(supplied: number, updated: number, written: number, open: number, grown: number): void {
  const most = supplied + updated + written + open + grown;
  if (most > MAX_FROZEN_SETS)
    throw new Refused(
      'evals',
      `may freeze ${String(most)} sets (${String(supplied)} supplied, ${String(updated)} updated, ${String(written)} written, ${String(open)} public, ${String(grown)} new during the run), over the ${String(MAX_FROZEN_SETS)} a block is given (R1)`,
    );
}

function dataOf(value: unknown): Spec['data'] {
  const d = object(value, 'data', ['train', 'licence', 'publicLicences'], ['licence', 'publicLicences']);
  return {
    train: 'train' in d ? slot(d.train, 'data.train') : { path: 'train' },
    licence: text(d.licence, 'data.licence'),
    publicLicences: list(d.publicLicences, 'data.publicLicences').map((l, i) =>
      text(l, `data.publicLicences[${String(i)}]`),
    ),
  };
}

function releaseOf(value: unknown): Spec['release'] {
  const r = object(value, 'release', ['name', 'licence', 'branding'], ['name', 'licence', 'branding']);
  return {
    name: text(r.name, 'release.name'),
    licence: text(r.licence, 'release.licence'),
    branding: r.branding === null ? null : path(r.branding, 'release.branding'),
  };
}

/** A `budget` or a `ceiling`: each of its keys a whole number from 1, at least one of them given. */
function limits(value: unknown, field: string, keys: readonly string[]): Readonly<Record<string, number | null>> {
  const l = object(value, field, keys, []);
  if (Object.keys(l).length === 0) throw new Refused(field, `must name at least one of ${keys.join(', ')}`);
  return Object.fromEntries(
    keys.map((key) => [key, key in l ? whole(l[key], `${field}.${key}`, 1, Number.MAX_SAFE_INTEGER) : null]),
  );
}

/** Every slot that says "intake", in the order the specification gives them (R36). */
function intakeOf(spec: Omit<Spec, 'intake'>): readonly IntakeSlot[] {
  const intake: IntakeSlot[] = [];
  const left = (s: Slot | null, c: IntakeSlot['class'], name: string, kind: SetKind | null = null) => {
    if (s === 'intake') intake.push({ class: c, slot: name, kind });
  };
  const filesOf = (t: TargetFiles, name: string) => {
    left(t.systemPrompt, 'target-system-prompt', name);
    left(t.toolSet, 'target-tool-set', name);
    left(t.workflow, 'target-workflow', name);
  };
  left(spec.data.train, 'training-rows', 'train');
  for (const s of spec.evals.supplied) left(s.folder, 'evaluation-set', s.id, s.kind);
  for (const u of spec.evals.update) left(u.instruction, 'update-instruction', u.set);
  for (const w of spec.evals.write) filesOf(w, w.id);
  const { gap: theGap } = spec.evals;
  if (theGap !== null && 'files' in theGap.target) filesOf(theGap.target.files, 'gap');
  left(spec.notes, 'notes', 'notes');
  return intake;
}

function parse(value: unknown): Spec {
  const top = object(
    value,
    '',
    ['base', 'objectives', 'methods', 'evals', 'data', 'release', 'budget', 'ceiling', 'stallIterations', 'notes'],
    ['base', 'objectives', 'methods', 'evals', 'data', 'release'],
  );
  const base = text(top.base, 'base');
  const methods = methodsOf(top.methods);
  const evals = evalsOf(top.evals);
  /** A written set is of kind behaviour (R30, R31). */
  const ids = new Map<string, SetKind>([
    ...evals.supplied.map((s) => [s.id, s.kind] as const),
    ...evals.write.map((w) => [w.id, 'behaviour'] as const),
  ]);
  const objectives = list(top.objectives, 'objectives').map((o, i) => objective(o, `objectives[${String(i)}]`, ids));
  if (objectives.length === 0) throw new Refused('objectives', 'must name at least one objective');
  const b = 'budget' in top ? limits(top.budget, 'budget', ['iterations', 'wallClockHours', 'gpuHours']) : null;
  const c = 'ceiling' in top ? limits(top.ceiling, 'ceiling', ['days', 'iterations']) : null;
  const spec = {
    base,
    objectives,
    methods,
    evals,
    data: dataOf(top.data),
    release: releaseOf(top.release),
    budget:
      b === null
        ? null
        : { iterations: b.iterations ?? null, wallClockHours: b.wallClockHours ?? null, gpuHours: b.gpuHours ?? null },
    ceiling: c === null ? null : { days: c.days ?? null, iterations: c.iterations ?? null },
    stallIterations:
      'stallIterations' in top ? whole(top.stallIterations, 'stallIterations', 1, STALL.most) : STALL.absent,
    notes: 'notes' in top ? slot(top.notes, 'notes') : null,
  };
  return { ...spec, intake: intakeOf(spec) };
}

/** The specification, parsed, or the first refusal, naming the field (R1). */
export function parseSpec(value: unknown): SpecResult {
  try {
    return { ok: true, spec: parse(value) };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, field: error.field, message: error.reason };
    throw error;
  }
}

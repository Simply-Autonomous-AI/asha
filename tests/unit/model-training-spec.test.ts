// The model training team's job specification (docs/plans/archive/model-training-team.md R1, R8; A1's specification half and
// A11): the build notes' specification parses; each refusal names its field. The director's half of A1 — a changed
// sha256 or frozen set at an iteration's start — is the director's test.

import { describe, expect, it } from 'vitest';

import { parseSpec, type Spec, type SpecResult } from '../../images/model-training-director/src/spec.js';

/** The build notes' specification, "The job folder and the specification". */
function notesSpec(): Record<string, unknown> {
  return {
    base: 'ministral-3-8b-instruct-2512-bf16',
    objectives: [
      { measure: 'tool-gate.score', set: 'select', compare: 'above', base: true, offset: 0 },
      { measure: 'tool-gate.looped-pct', set: 'select', compare: 'at most', value: 0.68 },
      { measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 },
      {
        measure: 'loop-gate.stop.mean-gap',
        set: 'positions',
        compare: 'within',
        base: true,
        tolerance: 0.02,
        noise: 0.005,
      },
      { measure: 'behaviour.pass-pct', set: 'checkout', compare: 'at least', value: 95 },
    ],
    methods: ['lora-sft'],
    evals: {
      supplied: [
        { id: 'select', kind: 'tool-gate', folder: 'heldout/select' },
        { id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' },
        { id: 'support', kind: 'behaviour', folder: 'heldout/support' },
      ],
      update: [{ set: 'support', instruction: 'evals/support-update.md', maxChangedPct: 20 }],
      write: [
        {
          id: 'checkout',
          systemPrompt: 'evals/checkout-system.md',
          toolSet: 'evals/checkout-tools.json',
          workflow: 'evals/checkout-workflow.md',
          items: 200,
          minItems: 150,
          mix: { call: 60, 'no-call': 20, answer: 20 },
          maxBasePassPct: 90,
        },
      ],
      public: false,
      gap: {
        target: 'checkout',
        items: 50,
        minItems: 30,
        mix: { call: 60, 'no-call': 20, answer: 20 },
        basePassPct: [10, 90],
      },
      maxNewSets: 2,
    },
    data: { train: 'train', licence: 'owned', publicLicences: ['apache-2.0', 'mit', 'cc-by-4.0'] },
    release: { name: 'pico-v3', licence: 'apache-2.0', branding: 'branding' },
    budget: { iterations: 40, wallClockHours: 480, gpuHours: 240 },
    ceiling: { days: 30 },
    stallIterations: 5,
    notes: 'notes.md',
  };
}

type Json = Record<string, unknown>;
const evalsOf = (s: Json): Json => s.evals as Json;
const listOf = (value: unknown): Json[] => value as Json[];

function accepted(result: SpecResult): Spec {
  if (!result.ok) throw new Error(`refused: ${result.field}: ${result.message}`);
  return result.spec;
}

function refusal(change: (s: Json) => void): { field: string; message: string } {
  const s = notesSpec();
  change(s);
  const result = parseSpec(s);
  if (result.ok) throw new Error('expected a refusal');
  return { field: result.field, message: result.message };
}

describe('model training: the specification (A1)', () => {
  it("parses the build notes' specification", () => {
    const spec = accepted(parseSpec(notesSpec()));
    expect(spec.base).toBe('ministral-3-8b-instruct-2512-bf16');
    expect(spec.objectives).toEqual([
      { measure: 'tool-gate.score', set: 'select', compare: 'above', target: { base: true, offset: 0 }, noise: null },
      { measure: 'tool-gate.looped-pct', set: 'select', compare: 'at most', target: { value: 0.68 }, noise: null },
      { measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', target: { value: 90 }, noise: null },
      {
        measure: 'loop-gate.stop.mean-gap',
        set: 'positions',
        compare: 'within',
        target: { base: true, tolerance: 0.02 },
        noise: 0.005,
      },
      { measure: 'behaviour.pass-pct', set: 'checkout', compare: 'at least', target: { value: 95 }, noise: null },
    ]);
    expect(spec.evals.gap).toEqual({
      target: { write: 'checkout' },
      items: 50,
      minItems: 30,
      mix: { call: 60, 'no-call': 20, answer: 20 },
      basePassPct: [10, 90],
    });
    expect(spec.budget).toEqual({ iterations: 40, wallClockHours: 480, gpuHours: 240 });
    expect(spec.ceiling).toEqual({ days: 30, iterations: null });
    expect(spec.data.train).toEqual({ path: 'train' });
    expect(spec.notes).toEqual({ path: 'notes.md' });
    expect(spec.intake).toEqual([]);
  });

  it.each(['base', 'objectives', 'methods', 'evals', 'data', 'release'])(
    'refuses a specification missing %s',
    (key) => {
      expect(
        refusal((s) => {
          Reflect.deleteProperty(s, key);
        }),
      ).toEqual({ field: key, message: 'is required' });
    },
  );

  it('accepts one with no budget, ceiling or stall count: its stall count is 5 and its maxNewSets 2', () => {
    const s = notesSpec();
    for (const key of ['budget', 'ceiling', 'stallIterations']) Reflect.deleteProperty(s, key);
    Reflect.deleteProperty(evalsOf(s), 'maxNewSets');
    const spec = accepted(parseSpec(s));
    expect([spec.budget, spec.ceiling, spec.stallIterations, spec.evals.maxNewSets]).toEqual([null, null, 5, 2]);
  });

  it('refuses the key newVersionsMayJoinObjectives as an unknown key', () => {
    expect(
      refusal((s) => {
        evalsOf(s).newVersionsMayJoinObjectives = true;
      }),
    ).toEqual({ field: 'evals.newVersionsMayJoinObjectives', message: 'is not a key of it' });
  });

  it('accepts "intake" for the training rows, a supplied set\'s folder and a target\'s three files, and lists each slot', () => {
    const s = notesSpec();
    (s.data as Json).train = 'intake';
    const supplied = listOf(evalsOf(s).supplied);
    (supplied[0] as Json).folder = 'intake';
    const target = listOf(evalsOf(s).write)[0] as Json;
    for (const key of ['systemPrompt', 'toolSet', 'workflow']) target[key] = 'intake';
    const spec = accepted(parseSpec(s));
    expect(spec.data.train).toBe('intake');
    expect(spec.intake).toEqual([
      { class: 'training-rows', slot: 'train', kind: null },
      { class: 'evaluation-set', slot: 'select', kind: 'tool-gate' },
      { class: 'target-system-prompt', slot: 'checkout', kind: null },
      { class: 'target-tool-set', slot: 'checkout', kind: null },
      { class: 'target-workflow', slot: 'checkout', kind: null },
    ]);
  });

  it('refuses "intake" in an objective and in the budget', () => {
    expect(
      refusal((s) => {
        (listOf(s.objectives)[1] as Json).value = 'intake';
      }),
    ).toEqual({ field: 'objectives[1].value', message: 'must be a finite number' });
    expect(
      refusal((s) => {
        (s.budget as Json).iterations = 'intake';
      }),
    ).toEqual({
      field: 'budget.iterations',
      message: `must be a whole number from 1 to ${String(Number.MAX_SAFE_INTEGER)}`,
    });
  });

  it('refuses stallIterations 0 and 101, and maxNewSets 9', () => {
    for (const n of [0, 101])
      expect(
        refusal((s) => {
          s.stallIterations = n;
        }),
      ).toEqual({ field: 'stallIterations', message: 'must be a whole number from 1 to 100' });
    expect(
      refusal((s) => {
        evalsOf(s).maxNewSets = 9;
      }),
    ).toEqual({ field: 'evals.maxNewSets', message: 'must be a whole number from 0 to 8' });
  });

  it('refuses an evals.gap whose target is no written set, whose band is [90, 10] or [0, 100], or that gives a target and a system prompt', () => {
    const gapOf = (s: Json): Json => evalsOf(s).gap as Json;
    expect(
      refusal((s) => {
        gapOf(s).target = 'select';
      }),
    ).toEqual({ field: 'evals.gap.target', message: 'select is no set evals.write names' });
    expect(
      refusal((s) => {
        gapOf(s).basePassPct = [90, 10];
      }),
    ).toEqual({ field: 'evals.gap.basePassPct', message: 'its least must be below its most' });
    expect(
      refusal((s) => {
        gapOf(s).basePassPct = [0, 100];
      }),
    ).toEqual({ field: 'evals.gap.basePassPct[0]', message: 'must be a whole number from 1 to 99' });
    expect(
      refusal((s) => {
        gapOf(s).systemPrompt = 'evals/gap-system.md';
      }),
    ).toEqual({ field: 'evals.gap', message: 'gives both a target and files of its own' });
  });

  it("with no evals.gap and one set to write, the gap's target is that set's: 50 items, 30 at least, a band of 10 to 90", () => {
    const s = notesSpec();
    Reflect.deleteProperty(evalsOf(s), 'gap');
    const target = listOf(evalsOf(s).write)[0] as Json;
    target.mix = { call: 50, 'no-call': 30, answer: 20 };
    expect(accepted(parseSpec(s)).evals.gap).toEqual({
      target: { write: 'checkout' },
      items: 50,
      minItems: 30,
      mix: { call: 50, 'no-call': 30, answer: 20 },
      basePassPct: [10, 90],
    });
  });

  it('with no evals.gap and no set to write, no set is written during the run', () => {
    const s = notesSpec();
    Reflect.deleteProperty(evalsOf(s), 'gap');
    evalsOf(s).write = [];
    s.objectives = listOf(s.objectives).slice(0, 4);
    expect(accepted(parseSpec(s)).evals.gap).toBeNull();
  });

  it('refuses an objective with no set, on a set evals neither supplies nor writes, on loop-gate.stop.mean-gap with no noise, or with both value and base', () => {
    expect(
      refusal((s) => {
        Reflect.deleteProperty(listOf(s.objectives)[0] as Json, 'set');
      }),
    ).toEqual({ field: 'objectives[0].set', message: 'is required' });
    expect(
      refusal((s) => {
        (listOf(s.objectives)[0] as Json).set = 'elsewhere';
      }),
    ).toEqual({ field: 'objectives[0].set', message: 'elsewhere is a set evals neither supplies nor writes' });
    expect(
      refusal((s) => {
        Reflect.deleteProperty(listOf(s.objectives)[3] as Json, 'noise');
      }),
    ).toEqual({
      field: 'objectives[3].noise',
      message: 'loop-gate.stop.mean-gap is in probability, not points, and needs a noise',
    });
    expect(
      refusal((s) => {
        (listOf(s.objectives)[1] as Json).base = true;
      }),
    ).toEqual({ field: 'objectives[1]', message: 'gives both value and base' });
  });

  it('refuses a measure on a set of another kind, as the owner chose (record model-training-objective-set-kind, option a)', () => {
    const on = (measure: string, set: string) =>
      refusal((s) => {
        Object.assign(listOf(s.objectives)[0] as Json, { measure, set });
      });
    expect(on('tool-gate.score', 'checkout')).toEqual({
      field: 'objectives[0].set',
      message: 'tool-gate.score is a tool-gate measure, and checkout is a behaviour set',
    });
    expect(on('behaviour.pass-pct', 'positions')).toEqual({
      field: 'objectives[0].set',
      message: 'behaviour.pass-pct is a behaviour measure, and positions is a loop-gate set',
    });
    expect(on('defects.looped-pct', 'positions')).toEqual({
      field: 'objectives[0].set',
      message: 'defects.looped-pct is taken on a tool-gate or behaviour set, and positions is a loop-gate set',
    });
    expect(on('function-calling.accuracy', 'select')).toEqual({
      field: 'objectives[0].set',
      message: 'function-calling.accuracy is taken on a staged public dataset, and select is a tool-gate set',
    });
    const spec = notesSpec();
    Object.assign(listOf(spec.objectives)[0] as Json, { measure: 'defects.looped-pct', set: 'checkout' });
    Object.assign(listOf(spec.objectives)[1] as Json, { measure: 'behaviour.pass-pct', set: 'support' });
    expect(
      accepted(parseSpec(spec))
        .objectives.slice(0, 2)
        .map((o) => `${o.measure}@${o.set}`),
    ).toEqual(['defects.looped-pct@checkout', 'behaviour.pass-pct@support']);
  });

  it('refuses an evals.write entry with items 19, minItems above items, a mix not summing to 100, or an unknown key', () => {
    const entry = (s: Json): Json => listOf(evalsOf(s).write)[0] as Json;
    expect(
      refusal((s) => {
        entry(s).items = 19;
      }),
    ).toEqual({ field: 'evals.write[0].items', message: 'must be a whole number from 20 to 2000' });
    expect(
      refusal((s) => {
        entry(s).minItems = 201;
      }),
    ).toEqual({ field: 'evals.write[0].minItems', message: '201 is above items, 200' });
    expect(
      refusal((s) => {
        entry(s).mix = { call: 60, 'no-call': 20, answer: 21 };
      }),
    ).toEqual({ field: 'evals.write[0].mix', message: 'must sum to 100' });
    expect(
      refusal((s) => {
        entry(s).judge = 'model';
      }),
    ).toEqual({ field: 'evals.write[0].judge', message: 'is not a key of it' });
  });

  it('refuses an evals.update of a loop-gate set', () => {
    expect(
      refusal((s) => {
        (listOf(evalsOf(s).update)[0] as Json).set = 'positions';
      }),
    ).toEqual({ field: 'evals.update[0].set', message: 'positions is a loop-gate set, which is never updated' });
  });
});

describe('model training: the method (A11)', () => {
  it('refuses grpo, method grpo is not in this engine (lora-sft)', () => {
    expect(
      refusal((s) => {
        s.methods = ['grpo'];
      }),
    ).toEqual({ field: 'methods[0]', message: 'method grpo is not in this engine (lora-sft)' });
  });
});

describe('model training: the specification, each refusal naming its field (A1, R1)', () => {
  const objectives = (s: Json): Json[] => listOf(s.objectives);
  const supplied = (s: Json): Json[] => listOf(evalsOf(s).supplied);

  it.each([
    ['a leading /', '/etc/notes.md'],
    ['a .. segment', 'evals/../../notes.md'],
    ['a . segment', 'evals/./notes.md'],
    ['an empty segment', 'evals//notes.md'],
    ['a trailing /', 'evals/'],
  ])('refuses a path with %s', (_why, notes) => {
    expect(refusal((s) => Object.assign(s, { notes }))).toEqual({
      field: 'notes',
      message: 'must be a relative path inside the job folder',
    });
  });

  it('refuses a path outside the job folder in a supplied folder and in the branding too', () => {
    expect(refusal((s) => Object.assign(supplied(s)[0] as Json, { folder: '../heldout' }))).toEqual({
      field: 'evals.supplied[0].folder',
      message: 'must be a relative path inside the job folder',
    });
    expect(refusal((s) => Object.assign(s.release as Json, { branding: '/tmp/logo.png' }))).toEqual({
      field: 'release.branding',
      message: 'must be a relative path inside the job folder',
    });
    // One path or null (Answered 64): a list, as R1 once read, is refused naming the field.
    expect(refusal((s) => Object.assign(s.release as Json, { branding: ['logo.png'] }))).toEqual({
      field: 'release.branding',
      message: 'must be a non-empty string',
    });
    const none = notesSpec();
    Object.assign(none.release as Json, { branding: null });
    expect(accepted(parseSpec(none)).release).toEqual({ name: 'pico-v3', licence: 'apache-2.0', branding: null });
    expect(accepted(parseSpec(notesSpec())).release.branding).toBe('branding');
  });

  it('refuses a set id used twice across supplied and write, naming its place', () => {
    expect(refusal((s) => Object.assign(listOf(evalsOf(s).write)[0] as Json, { id: 'select' }))).toEqual({
      field: 'evals (set 3)',
      message: 'the set id select is used twice',
    });
  });

  // Answered 49: every frozen set is given to leak, screen and validate-evals as one jobs argument of at most 64.
  it('accepts a specification that may freeze 64 sets, and refuses one that may freeze 65, naming each part', () => {
    const sets =
      (n: number) =>
      (s: Json): void => {
        Object.assign(evalsOf(s), { public: true, maxNewSets: 8 });
        for (let i = 0; i < n; i += 1)
          listOf(evalsOf(s).supplied).push({
            id: `extra-${String(i)}`,
            kind: 'tool-gate',
            folder: `heldout/x${String(i)}`,
          });
      };
    // 3 + 47 supplied, 1 updated, 1 written, 4 public and 8 new: 64.
    const s = notesSpec();
    sets(47)(s);
    expect(accepted(parseSpec(s)).evals.supplied).toHaveLength(50);
    expect(refusal(sets(48))).toEqual({
      field: 'evals',
      message:
        'may freeze 65 sets (51 supplied, 1 updated, 1 written, 4 public, 8 new during the run), over the 64 a block is given (R1)',
    });
    // Without public datasets, the four are not counted.
    const p = notesSpec();
    sets(51)(p);
    evalsOf(p).public = false;
    expect(accepted(parseSpec(p)).evals.supplied).toHaveLength(54);
  });

  it('refuses two updates of one set', () => {
    expect(
      refusal((s) => {
        listOf(evalsOf(s).update).push({ set: 'support', instruction: 'evals/again.md', maxChangedPct: 10 });
      }),
    ).toEqual({ field: 'evals.update[1].set', message: 'support is updated twice' });
  });

  it.each([
    ['within with an offset', 3, { offset: 0 }, 'objectives[3]', 'within takes base: true and a tolerance'],
    ['within with base false', 3, { base: false }, 'objectives[3]', 'within takes base: true and a tolerance'],
    [
      'within with no tolerance',
      3,
      { tolerance: undefined },
      'objectives[3]',
      'within takes base: true and a tolerance',
    ],
    ['a tolerance of 0', 3, { tolerance: 0 }, 'objectives[3].tolerance', 'must be above 0'],
    ['a value with an offset', 1, { offset: 1 }, 'objectives[1]', 'a value takes no offset and no tolerance'],
    ['a value with a tolerance', 1, { tolerance: 1 }, 'objectives[1]', 'a value takes no offset and no tolerance'],
    [
      'base: true with no offset',
      0,
      { offset: undefined },
      'objectives[0]',
      'above takes a value, or base: true and an offset',
    ],
    [
      'base: true with a tolerance',
      0,
      { tolerance: 1 },
      'objectives[0]',
      'above takes a value, or base: true and an offset',
    ],
    ['a measure of no engine', 0, { measure: 'bleu' }, 'objectives[0].measure', 'bleu is not a measure of this engine'],
    [
      'a comparison outside the four',
      0,
      { compare: 'below' },
      'objectives[0].compare',
      'must be above, at least, at most or within',
    ],
    ['a value as text', 2, { value: '90' }, 'objectives[2].value', 'must be a finite number'],
    [
      'a points value above 100',
      2,
      { value: 150 },
      'objectives[2].value',
      'loop-gate.stop.share is in points: from 0 to 100',
    ],
    [
      'a points value below 0',
      1,
      { value: -1 },
      'objectives[1].value',
      'tool-gate.looped-pct is in points: from 0 to 100',
    ],
  ])('refuses an objective with %s', (_why, index, change, field, message) => {
    expect(
      refusal((s) => {
        const o = objectives(s)[index] as Json;
        for (const [key, value] of Object.entries(change))
          if (value === undefined) Reflect.deleteProperty(o, key);
          else o[key] = value;
      }),
    ).toEqual({ field, message });
  });

  it.each([
    ['evals that is a list', (s: Json) => Object.assign(s, { evals: [] }), 'evals', 'must be an object'],
    ['an empty base', (s: Json) => Object.assign(s, { base: '' }), 'base', 'must be a non-empty string'],
    ['methods that is no list', (s: Json) => Object.assign(s, { methods: 'lora-sft' }), 'methods', 'must be a list'],
    ['no method', (s: Json) => Object.assign(s, { methods: [] }), 'methods', 'must name at least one method'],
    [
      'no objective',
      (s: Json) => Object.assign(s, { objectives: [] }),
      'objectives',
      'must name at least one objective',
    ],
    [
      'an empty budget',
      (s: Json) => Object.assign(s, { budget: {} }),
      'budget',
      'must name at least one of iterations, wallClockHours, gpuHours',
    ],
    [
      'a public that is no boolean',
      (s: Json) => Object.assign(evalsOf(s), { public: 'yes' }),
      'evals.public',
      'must be true or false',
    ],
    [
      'a supplied kind outside the three',
      (s: Json) => Object.assign(supplied(s)[0] as Json, { kind: 'judge' }),
      'evals.supplied[0].kind',
      'must be tool-gate, loop-gate or behaviour',
    ],
    [
      'an update of no supplied set',
      (s: Json) => Object.assign(listOf(evalsOf(s).update)[0] as Json, { set: 'nope' }),
      'evals.update[0].set',
      'nope is no set evals.supplied names',
    ],
    [
      'a band of one number',
      (s: Json) => Object.assign(evalsOf(s).gap as Json, { basePassPct: [10] }),
      'evals.gap.basePassPct',
      'must be two whole numbers',
    ],
  ])('refuses %s', (_why, change, field, message) => {
    expect(refusal(change)).toEqual({ field, message });
  });

  it('refuses a set id outside its pattern', () => {
    expect(refusal((s) => Object.assign(supplied(s)[0] as Json, { id: 'Select!' }))).toEqual({
      field: 'evals.supplied[0].id',
      message: 'must match /^[a-z][a-z0-9-]{0,31}$/',
    });
  });

  it('takes a gap with files of its own, each of which may be the intake, and refuses one missing a file', () => {
    const own = { systemPrompt: 'gap/system.md', toolSet: 'intake', workflow: 'gap/workflow.md' };
    const s = notesSpec();
    Object.assign(evalsOf(s), { gap: own });
    const spec = accepted(parseSpec(s));
    expect(spec.evals.gap).toEqual({
      target: {
        files: { systemPrompt: { path: 'gap/system.md' }, toolSet: 'intake', workflow: { path: 'gap/workflow.md' } },
      },
      items: 50,
      minItems: 30,
      mix: { call: 60, 'no-call': 20, answer: 20 },
      basePassPct: [10, 90],
    });
    expect(spec.intake).toEqual([{ class: 'target-tool-set', slot: 'gap', kind: null }]);
    expect(
      refusal((x) => Object.assign(evalsOf(x), { gap: { systemPrompt: 'gap/system.md', toolSet: 'gap/tools.json' } })),
    ).toEqual({ field: 'evals.gap.workflow', message: 'is required when the gap names no target' });
  });

  it('lets an error that is no refusal through, unchanged', () => {
    const broken = new Proxy(notesSpec(), {
      get(target, key) {
        if (key === 'release') throw new TypeError('the file could not be read');
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(() => parseSpec(broken)).toThrow(new TypeError('the file could not be read'));
  });
});

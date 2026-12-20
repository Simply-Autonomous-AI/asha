// The model-training director's release (docs/plans/archive/model-training-team.md R16, R18; its build notes "The director",
// unit 6; A41's release half, Answered 55): the release check — the specification's `inspect` again, the two shipped
// files' chat templates, one reading of each reported set and the fused file's `mlx` measures in force — then the
// release-engineer's prose, checked and filled, the `card` job, and its files posted. Through the turns, over the
// scripted scheduler and the ports of tests/helpers/model-training-turns.ts. No container, no daemon, no model.

import { describe, expect, it } from 'vitest';

import type { JobEvent, LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import {
  candidateOf,
  parseEngineer,
  RELEASE_READING,
  releaseSets,
  releaseStep,
} from '../../images/model-training-director/src/release.js';
import { NEXT, tagOf, Turns, type TurnInput } from '../../images/model-training-director/src/turns.js';
import {
  AT,
  BASE,
  common,
  scorePositions,
  FACTS,
  id,
  NOW,
  portsOf,
  ScriptedJobs,
  setCopy,
  sha,
  succeeded,
  type Scripted,
  type Served,
} from '../helpers/model-training-turns.js';

const COPY = setCopy('i', 2);
const SPEC_JOB = id(0xe0);
const SELECT = id(0xa1);
const SUPPORT_0 = id(0xa2);
const SUPPORT_1 = id(0xa3);
const CHECKOUT = id(0xa4);
const POSITIONS = id(0xa5);
const ROWS = id(0xa6);
const TRAIN = id(0xb1);
const FUSE = id(0xb2);
const QUANT = id(0xb3);
const GGUF = { path: 'model-q8_0.gguf', size: 9_000_000_000, sha256: sha('8') };

const frozen = (set: string, version: number, kind: string, job: string): LedgerEvent => ({
  event: 'frozen',
  at: AT,
  set,
  version,
  kind,
  items: 2,
  sha256: COPY.sha256,
  job,
  written: version === 1,
});

const objective = (measure: string, set: string, version: number, value: number): LedgerEvent => ({
  event: 'objective',
  at: AT,
  measure,
  set,
  version,
  compare: 'at least',
  value,
  tolerance: null,
  threshold: 0.5,
  from: 'job',
});

const it1 = (block: string, job: string): LedgerEvent => ({
  event: 'job',
  at: AT,
  iteration: 1,
  block,
  job,
  state: 'succeeded',
});

/**
 * A41's ledger at the release: objectives on select.0 and checkout.1, support.0 and support.1 frozen and named by none
 * (and, with `mlx`, positions.0 a loop-gate set in force); iteration 1 met every objective.
 */
function candidate(mlx: boolean): readonly LedgerEvent[] {
  const sets = [
    frozen('select', 0, 'tool-gate', SELECT),
    frozen('support', 0, 'behaviour', SUPPORT_0),
    frozen('support', 1, 'behaviour', SUPPORT_1),
    frozen('checkout', 1, 'behaviour', CHECKOUT),
    ...(mlx ? [frozen('positions', 0, 'loop-gate', POSITIONS)] : []),
  ];
  const numbers = {
    'tool-gate.score@select.0': 85,
    'behaviour.pass-pct@checkout.1': 96,
    ...(mlx ? { 'loop-gate.stop.share@positions.0': 0.95 } : {}),
  };
  return [
    {
      event: 'launch',
      at: AT,
      spec: { sha256: sha('e') },
      stallIterations: 5,
      ceiling: null,
      budget: null,
    },
    { event: 'job', at: AT, iteration: 0, block: 'inspect', job: SPEC_JOB, state: 'succeeded', of: 'spec' },
    ...sets,
    objective('tool-gate.score', 'select', 0, 80),
    objective('behaviour.pass-pct', 'checkout', 1, 95),
    ...(mlx ? [objective('loop-gate.stop.share', 'positions', 0, 0.9)] : []),
    { event: 'thresholds', at: AT, values: {} },
    { event: 'job', at: AT, iteration: 0, block: 'import-rows', job: ROWS, state: 'succeeded' },
    {
      event: 'preregistration',
      at: AT,
      iteration: 1,
      parent: 0,
      kind: 'recipe',
      target: 'rank',
      value: 32,
      actsOn: null,
      predictions: {},
      sweep: null,
      text: 'Wider.',
      trained: { ...FACTS.defaults, recipe: { ...FACTS.defaults.recipe, rank: 32 } },
    },
    it1('inspect', id(0xb0)),
    it1('train', TRAIN),
    it1('fuse', FUSE),
    it1('quantise', QUANT),
    // The iteration's own collection, reading 1: its hour is the verdict's, never the release check's.
    {
      event: 'collected',
      at: AT,
      iteration: 1,
      set: 'select.0',
      chunk: 1,
      of: 1,
      from: 1,
      to: 2,
      retried: 0,
      seconds: 3600,
      reading: 1,
    },
    {
      event: 'verdict',
      at: AT,
      iteration: 1,
      numbers,
      met: Object.keys(numbers),
      missed: [],
      better: true,
      finding: null,
      cause: 'the wider adapter',
      wallClockHours: 6,
      gpuHours: 5,
    },
  ];
}

const SPEC = {
  base: BASE,
  objectives: [
    { measure: 'tool-gate.score', set: 'select', compare: 'at least', value: 80 },
    { measure: 'behaviour.pass-pct', set: 'checkout', compare: 'at least', value: 95 },
  ],
  methods: ['lora-sft'],
  evals: {
    supplied: [
      { id: 'select', kind: 'tool-gate', folder: 'heldout/select' },
      { id: 'support', kind: 'behaviour', folder: 'heldout/support' },
      { id: 'checkout', kind: 'behaviour', folder: 'heldout/checkout' },
    ],
    update: [],
    write: [],
    public: false,
    maxNewSets: 0,
  },
  data: { train: 'train', licence: 'mit', publicLicences: [] },
  release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
};

/** The jobs of earlier deliveries: the specification's inspect, the frozen sets, the candidate's fuse and quantise. */
function known(templates: { readonly fuse: string; readonly quantise: string }) {
  return [
    succeeded(SPEC_JOB, 'inspect', { outputs: [{ path: 'spec.json', size: 10, sha256: sha('e') }] }),
    ...[SELECT, SUPPORT_0, SUPPORT_1, CHECKOUT, POSITIONS].map((j) =>
      succeeded(j, 'validate_evals', { outputs: [{ path: 'set.jsonl', size: 10, sha256: COPY.sha256 }] }),
    ),
    succeeded(FUSE, 'fuse', {
      result: { ...common('fuse', { adapter: TRAIN }), tensors: 531, chatTemplateSha256: templates.fuse },
    }),
    succeeded(QUANT, 'quantise', {
      result: { ...common('quantise', { fused: FUSE }), chatTemplateSha256: templates.quantise },
      outputs: [GGUF],
    }),
  ];
}

const SAME = { fuse: sha('9'), quantise: sha('9') };

const INSPECTED = (specSha: string): Scripted => ({
  result: { ...common('inspect', {}), bytes: 10, count: 1 },
  outputs: [{ path: 'spec.json', size: 10, sha256: specSha }],
});

const scored = (set: string, version: number, job: string, x: number): Scripted => ({
  result: {
    ...common('score', { set: job }),
    set: { id: set, version, sha256: COPY.sha256, items: 2 },
    numbers: { 'behaviour.pass-pct': x },
    positions: scorePositions(2),
  },
  outputs: [{ path: 'transcripts.jsonl', size: 100, sha256: sha('7') }],
});

const measured = (x: number): Scripted => ({
  result: {
    ...common('measure', { set: POSITIONS, fused: FUSE }),
    set: { id: 'positions', version: 0, sha256: COPY.sha256, items: 2 },
    numbers: { 'loop-gate.stop.share': x },
    positions: scorePositions(2),
  },
});

const CARD: Scripted = { result: { ...common('card', { fused: FUSE, quantised: QUANT }) } };

const SERVED_AT: Served = {
  servers: [3],
  removed: { ok: true },
  space: [
    ['support.0/set.jsonl', COPY.text],
    ['support.1/set.jsonl', COPY.text],
  ],
};

/** Delivers `next` until a delivery hands nothing on (a consult, or the end), then each of `then`. */
async function release(props: {
  readonly ledger: readonly LedgerEvent[];
  readonly script: readonly Scripted[];
  readonly templates?: { readonly fuse: string; readonly quantise: string };
  readonly then?: readonly TurnInput[];
  readonly channel?: readonly (readonly [string, string])[];
  readonly spec?: unknown;
  readonly collected?: boolean;
}) {
  const jobs = new ScriptedJobs(props.script, known(props.templates ?? SAME));
  // The daemon's collect answers the write path it copied, a folder (resource-scheduler R29, `collectJob`).
  if (props.collected !== false) jobs.collected.set('c000000000000004', ['/channel/card/release']);
  const held = portsOf({
    jobs,
    ledger: props.ledger,
    spec: props.spec ?? SPEC,
    served: { ...SERVED_AT, channel: props.channel ?? [] },
  });
  const turns = new Turns(held.ports, FACTS);
  for (let n = 0; n < 40; n += 1) {
    const before = held.calls.length;
    await turns.turn({ kind: 'next' });
    if (held.calls.at(-1) !== `continueWith ${NEXT}` || held.calls.length === before) break;
  }
  for (const input of props.then ?? []) await turns.turn(input);
  return { ...held, jobs };
}

const engineer = (text: string, attempt: 1 | 2 = 1): TurnInput => ({
  kind: 'gather',
  tag: tagOf(1, 'release-engineer', attempt),
  tried: { kind: 'answer', text },
});

/** The card's small files, as its job wrote them in its write path and the collect copied them (R18, Answered 87). */
const CARD_FILES: readonly (readonly [string, string])[] = [
  ['card/release/README.md', '# pico-v3\n'],
  ['card/release/LICENSE', '# Licences of pico-v3\n'],
  ['card/release/NOTICE', 'pico-v3\n'],
];

const PROSE =
  'pico-v3 passes {{behaviour.pass-pct@checkout.1}} of checkout; reported: {{behaviour.pass-pct@support.0}}.';

describe('model training director: the release check (R16, R18, unit 6, A41 sets in force)', () => {
  it('names the candidate, the step and the sets the release check reads from the ledger alone (R4)', () => {
    const ledger = candidate(true);
    expect(candidateOf(ledger)).toBe(1);
    expect(candidateOf(ledger.map((e) => (e.event === 'verdict' ? { ...e, missed: ['x'] } : e)))).toBeNull();
    expect(candidateOf(ledger.filter((e) => e.event !== 'verdict'))).toBeNull();
    expect(releaseSets(ledger).map((s) => [s.set, s.runtime, s.readings, s.defects])).toEqual([
      ['support.0', 'served', 1, false],
      ['support.1', 'served', 1, false],
      ['positions.0', 'mlx', 1, false],
    ]);
    expect(releaseStep(ledger, 1, FACTS.chatTimeoutMs)).toEqual({ step: 'inspect' });
    const inspected: LedgerEvent = { ...it1('inspect', id(0xc0)), of: 'release' } as JobEvent;
    expect(releaseStep([...ledger, inspected], 1, FACTS.chatTimeoutMs)).toMatchObject({
      step: 'reading',
      set: { set: 'support.0' },
      reading: RELEASE_READING,
      at: { step: 'serve' },
    });
    const card: LedgerEvent = { ...it1('card', id(0xc9)) };
    const judged: LedgerEvent = { event: 'reading', at: AT, iteration: 1, numbers: {}, wallClockHours: 0, gpuHours: 0 };
    expect(releaseStep([...ledger, inspected, judged], 1, FACTS.chatTimeoutMs)).toEqual({ step: 'engineer' });
    expect(releaseStep([...ledger, inspected, judged, card], 1, FACTS.chatTimeoutMs)).toEqual({
      step: 'publish',
      card: id(0xc9),
    });
  });

  it('reads support.0 and support.1 once each on the candidate with no defects, and asks the release-engineer with them marked reported', async () => {
    const { jobs, calls, events } = await release({
      ledger: candidate(false),
      script: [INSPECTED(sha('e')), scored('support', 0, SUPPORT_0, 70), scored('support', 1, SUPPORT_1, 72)],
    });
    expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
      'start inspect {"spec":"/roots/job","copy":"space:measure/spec"}',
      `start score {"base":"${BASE}","set":"${SUPPORT_0}","transcripts":"space:measure/transcripts/1-support.0-2.jsonl"}`,
      `start score {"base":"${BASE}","set":"${SUPPORT_1}","transcripts":"space:measure/transcripts/1-support.1-2.jsonl"}`,
    ]);
    expect(calls.filter((c) => c.startsWith('size') || c.startsWith('serve') || c.startsWith('remove'))).toEqual([
      'size {"reading":8}',
      `serve ${QUANT}`,
      `serve ${QUANT}`,
      `remove job ${QUANT}/model-q8_0.gguf`,
      `serve ${QUANT}`,
      `serve ${QUANT}`,
      `remove job ${QUANT}/model-q8_0.gguf`,
    ]);
    expect(events.filter((e) => e.event === 'served').map((e) => [e.iteration, e.set, e.reading])).toEqual([
      [1, 'support.0', 2],
      [1, 'support.1', 2],
    ]);
    expect(events.find((e) => e.event === 'reading')).toEqual({
      event: 'reading',
      at: NOW,
      iteration: 1,
      numbers: { 'behaviour.pass-pct@support.0': 70, 'behaviour.pass-pct@support.1': 72 },
      wallClockHours: 2,
      gpuHours: 0,
    });
    const ask = calls.find((c) => c.startsWith('consult '));
    expect(ask).toBe(
      [
        'consult release-engineer',
        tagOf(1, 'release-engineer', 1),
        `Write the model card's prose for the release pico-v3 of ${BASE}, under apache-2.0, from iteration 1.`,
        'Write every figure as {{<number key>}}, one of the keys below; a figure of your own refuses the prose.',
        'objective tool-gate.score@select.0 at least 80: 85',
        'objective behaviour.pass-pct@checkout.1 at least 95: 96',
        'reported behaviour.pass-pct@support.0 70 (a reported set: it decided nothing)',
        'reported behaviour.pass-pct@support.1 72 (a reported set: it decided nothing)',
        'Answer CARD <file of the channel space>, the file your prose.',
      ].join('\n'),
    );
    const verdict = events.find((e) => e.event === 'verdict');
    expect(verdict?.met.some((k) => k.includes('support'))).toBe(false);
  });

  it('fills the prose from the ledger, reported numbers among them, starts card with it and its NOTICE, then posts the card and ends release candidate', async () => {
    const { jobs, calls, events } = await release({
      ledger: candidate(false),
      script: [INSPECTED(sha('e')), scored('support', 0, SUPPORT_0, 70), scored('support', 1, SUPPORT_1, 72), CARD],
      channel: [['card/draft.md', PROSE], ...CARD_FILES],
      then: [engineer('Here it is.\nCARD card/draft.md'), { kind: 'next' }],
    });
    expect(calls.filter((c) => c.startsWith('writeText card/'))).toEqual([
      'writeText card/prose.md pico-v3 passes 96 of checkout; reported: 70.',
      'writeText card/NOTICE ',
    ]);
    expect(jobs.calls.filter((c) => c.startsWith('start card'))).toEqual([
      `start card {"ledger":"/channel/ledger.jsonl","prose":"/channel/card/prose.md","notice":"/channel/card/NOTICE","fused":"${FUSE}","quantised":"${QUANT}","base":"${BASE}","spec":"/roots/job/spec.json","out":"/channel/card/release"}`,
    ]);
    expect(events.filter((e) => e.event === 'job' && e.block === 'card')).toEqual([
      { event: 'job', at: NOW, iteration: 1, block: 'card', job: 'c000000000000004', state: 'succeeded' },
    ]);
    // A returned file is `/channel/<name>` or an upload's (files R12): the collected folder's small files are copied
    // to the channel's top level and those posted, never the folder (the gate's `file_refused` of 2026-11-30).
    expect(calls.slice(-9)).toEqual([
      'readText card/release/README.md',
      'writeText release-README.md # pico-v3\n',
      'readText card/release/LICENSE',
      'writeText release-LICENSE # Licences of pico-v3\n',
      'readText card/release/NOTICE',
      'writeText release-NOTICE pico-v3\n',
      'post the release folder is the output of card job c000000000000004 ["/channel/release-README.md","/channel/release-LICENSE","/channel/release-NOTICE"]',
      'say release candidate',
      'resume false',
    ]);
    expect(jobs.calls.at(-1)).toBe('collect c000000000000004');
    expect(events.at(-1)).toEqual({ event: 'result', at: NOW, result: 'release candidate', best: 1 });
  });

  it('ends stopped: release check (chat template) when a shipped file’s template is not the profile’s, with no card job', async () => {
    for (const templates of [
      { fuse: sha('1'), quantise: sha('9') },
      { fuse: sha('9'), quantise: sha('2') },
    ]) {
      const { jobs, events, calls } = await release({ ledger: candidate(false), script: [], templates });
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'stopped: release check (chat template)' });
      expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([]);
      expect(calls.some((c) => c.startsWith('consult '))).toBe(false);
    }
  });

  it('takes the mlx measure in force again from the fused file alone, and ends stopped: release check (<measure>) on a miss', async () => {
    const script = (x: number) => [
      INSPECTED(sha('e')),
      scored('support', 0, SUPPORT_0, 70),
      scored('support', 1, SUPPORT_1, 72),
      measured(x),
    ];
    const missed = await release({ ledger: candidate(true), script: script(0.85) });
    expect(missed.jobs.calls.filter((c) => c.startsWith('start measure'))).toEqual([
      `start measure {"base":"${BASE}","set":"${POSITIONS}","fused":"${FUSE}"}`,
    ]);
    expect(missed.events.at(-2)).toMatchObject({
      event: 'reading',
      iteration: 1,
      numbers: { 'loop-gate.stop.share@positions.0': 0.85 },
    });
    expect(missed.events.at(-1)).toMatchObject({ result: 'stopped: release check (loop-gate.stop.share)' });
    expect(missed.calls.some((c) => c.startsWith('consult '))).toBe(false);
    const met = await release({ ledger: candidate(true), script: script(0.9) });
    expect(met.calls.filter((c) => c.startsWith('consult ')).map((c) => c.split('\n')[0])).toEqual([
      'consult release-engineer',
    ]);
  });

  it('ends stopped: specification changed when the specification reads another sha256 before the release check', async () => {
    const { events, jobs } = await release({ ledger: candidate(false), script: [INSPECTED(sha('f'))] });
    expect(events.at(-1)).toMatchObject({ result: 'stopped: specification changed' });
    expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
      'start inspect {"spec":"/roots/job","copy":"space:measure/spec"}',
    ]);
  });

  it('asks once more on an answer out of its form, and ends stopped: block card failed on a figure of the prose’s own', async () => {
    const asked = await release({
      ledger: candidate(false),
      script: [INSPECTED(sha('e')), scored('support', 0, SUPPORT_0, 70), scored('support', 1, SUPPORT_1, 72)],
      channel: [['card/draft.md', 'pico-v3 passes 96 of checkout.']],
      then: [engineer('no form'), engineer('CARD card/draft.md', 2)],
    });
    const asks = asked.calls.filter((c) => c.startsWith('consult '));
    expect(asks.map((c) => c.split('\n')[1])).toEqual([
      tagOf(1, 'release-engineer', 1),
      tagOf(1, 'release-engineer', 2),
    ]);
    expect(asks[1]?.split('\n').at(-1)).toBe(
      'Your last answer was refused: the answer does not end CARD <file of the channel space>. Answer again in your forms.',
    );
    expect(asked.events.at(-1)).toMatchObject({
      result: 'stopped: block card failed (the prose holds 96, a figure of its own)',
    });
    expect(asked.jobs.calls.filter((c) => c.startsWith('start card'))).toEqual([]);
  });

  it("changes nothing on a gather of another member's, iteration's or step's consult", async () => {
    const tried = { kind: 'answer' as const, text: 'CARD card/draft.md' };
    const held = await release({
      ledger: candidate(false),
      script: [INSPECTED(sha('e')), scored('support', 0, SUPPORT_0, 70), scored('support', 1, SUPPORT_1, 72)],
      channel: [['card/draft.md', PROSE]],
      then: [
        { kind: 'gather', tag: tagOf(1, 'analyst', 1), tried },
        { kind: 'gather', tag: tagOf(2, 'release-engineer', 1), tried },
        { kind: 'gather', tag: 'release-engineer', tried },
      ],
    });
    expect(held.jobs.calls.filter((c) => c.startsWith('start card'))).toEqual([]);
    expect(held.events.at(-1)).toMatchObject({ event: 'reading', iteration: 1 });
    const before = portsOf({ jobs: new ScriptedJobs([], known(SAME)), ledger: candidate(false), spec: SPEC });
    await new Turns(before.ports, FACTS).turn(engineer('CARD card/draft.md'));
    expect(before.calls).toEqual([]);
    expect(before.events).toEqual(candidate(false));
  });

  it('gives card the one branding path the specification names, none when it names none, and ends the run when its files cannot be collected (Answered 64)', async () => {
    const script = [
      INSPECTED(sha('e')),
      scored('support', 0, SUPPORT_0, 70),
      scored('support', 1, SUPPORT_1, 72),
      CARD,
    ];
    const branded = await release({
      ledger: candidate(false),
      script,
      spec: { ...SPEC, release: { ...SPEC.release, branding: 'brand' } },
      channel: [['card/draft.md', PROSE]],
      then: [engineer('CARD card/draft.md')],
    });
    expect(
      branded.jobs.calls
        .filter((c) => c.startsWith('start card'))
        .map((c) => (JSON.parse(c.slice(11)) as { readonly branding?: string }).branding),
    ).toEqual(['/roots/job/brand']);
    const plain = await release({
      ledger: candidate(false),
      script,
      channel: [['card/draft.md', PROSE]],
      then: [engineer('CARD card/draft.md')],
    });
    expect(
      plain.jobs.calls
        .filter((c) => c.startsWith('start card'))
        .map((c) => (JSON.parse(c.slice(11)) as { readonly branding?: string }).branding),
    ).toEqual([undefined]);
    const uncollected = await release({
      ledger: candidate(false),
      script,
      channel: [['card/draft.md', PROSE]],
      then: [engineer('CARD card/draft.md'), { kind: 'next' }],
      collected: false,
    });
    expect(uncollected.events.at(-1)).toMatchObject({
      result: 'stopped: block card failed (job_unknown: no job c000000000000004)',
    });
  });

  it("gives card the intake's branding when the specification names none, by input/ and a place file of each file in path order (Answered 77)", async () => {
    const sha = (c: string): string => c.repeat(64);
    const brand = (path: string, c: string) => ({
      path,
      sha256: sha(c),
      class: 'branding',
      slot: null,
      reason: 'image-or-card-text',
      applied: 'card',
    });
    const withIntake = (files: readonly ReturnType<typeof brand>[]): readonly LedgerEvent[] => {
      const [first, ...rest] = candidate(false);
      // A branding file the director left unused is never the card's.
      const unused = {
        path: 'input/other.png',
        sha256: sha('3'),
        class: 'branding',
        slot: null,
        reason: 'image-or-card-text',
        unused: 'branding-named-by-the-specification',
      };
      return [first as LedgerEvent, { event: 'intake', at: AT, files: [...files, unused], rejected: [] }, ...rest];
    };
    const script = [
      INSPECTED(sha('e')),
      scored('support', 0, SUPPORT_0, 70),
      scored('support', 1, SUPPORT_1, 72),
      CARD,
    ];
    const cardOf = async (files: readonly ReturnType<typeof brand>[], branding: string | null = null) => {
      const held = await release({
        ledger: withIntake(files),
        spec: { ...SPEC, release: { ...SPEC.release, branding } },
        script,
        channel: [['card/draft.md', PROSE]],
        then: [engineer('CARD card/draft.md')],
      });
      const started = held.jobs.calls
        .filter((c) => c.startsWith('start card'))
        .map((c) => JSON.parse(c.slice(11)) as Record<string, unknown>);
      return {
        started: started.map((a) => [a.branding, a.place]),
        spaces: held.calls.filter((c) => c.startsWith('writeSpace ')),
      };
    };
    expect(await cardOf([brand('input/logo.png', '1')])).toEqual({
      started: [['/roots/job/input', 'space:intake/places/branding-card.json']],
      spaces: [
        `writeSpace intake places/branding-card.json {"files":[{"path":"input/logo.png","sha256":"${sha('1')}"}]}\n`,
      ],
    });
    expect(await cardOf([brand('input/logo.png', '1'), brand('input/card-intro.md', '2')])).toEqual({
      started: [['/roots/job/input', 'space:intake/places/branding-card.json']],
      spaces: [
        `writeSpace intake places/branding-card.json {"files":[{"path":"input/card-intro.md","sha256":"${sha('2')}"},{"path":"input/logo.png","sha256":"${sha('1')}"}]}\n`,
      ],
    });
    expect(await cardOf([])).toEqual({ started: [[undefined, undefined]], spaces: [] });
    // The specification's own branding is the card's, whatever the intake applied.
    expect(await cardOf([brand('input/logo.png', '1')], 'brand')).toEqual({
      started: [['/roots/job/brand', undefined]],
      spaces: [],
    });
  });

  it('reads the release-engineer’s last line CARD <file> alone, refusing a path out of the channel space', () => {
    expect(parseEngineer('Prose above.\nCARD card/prose.md\n')).toEqual({ ok: true, value: 'card/prose.md' });
    for (const text of ['CARD /etc/passwd', 'CARD ../x.md', 'CARD a//b', 'CARD ', 'CARD card/prose.md\nmore'])
      expect(parseEngineer(text)).toEqual({
        ok: false,
        fault: 'the answer does not end CARD <file of the channel space>',
      });
  });
});

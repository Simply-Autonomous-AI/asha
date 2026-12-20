// The preparation's public datasets as the director reads them from its ledger (docs/plans/archive/model-training-team.md R20,
// R20a, R28 (4), A18's director half and A31's datasets; the plan's Answered 68): where the public part stands, the
// eval-builder's and the analyst's forms within R28 (4)'s three searches and four datasets, R20a's decision from the
// two recorded readings, the asks each member is given, and the `prepared` event's datasets and those left out.

import { describe, expect, it } from 'vitest';

import type {
  DatasetEvent,
  FrozenEvent,
  JobEvent,
  LedgerEvent,
} from '../../images/model-training-director/src/ledger.js';
import { ledgerLine, parseLedger } from '../../images/model-training-director/src/ledger.js';
import { SPEC_TARGET, Turns } from '../../images/model-training-director/src/turns.js';
import {
  BASE,
  common,
  FACTS,
  NOW,
  portsOf,
  ScriptedJobs,
  sha,
  type Scripted,
} from '../helpers/model-training-turns.js';
import { checkCardProse } from '../../images/model-training-director/src/card-prose.js';
import { engineerAsk } from '../../images/model-training-director/src/release.js';
import {
  decide,
  datasetsUsed,
  licenceAsk,
  licenceFileOf,
  parseCheck,
  parseReading,
  parseSelection,
  preparedDatasets,
  publicStep,
  refusalText,
  selectionAsk,
} from '../../images/model-training-director/src/public.js';

const AT = '2026-11-27T10:00:00.000Z';
const REV = '0123456789abcdef0123456789abcdef01234567';
const ENTRY = 'acme--calls@0123456789ab';
const OTHER = 'beta--tools@fedcba987654';
const CLAUSE = 'Permission is hereby granted, free of charge, to any person obtaining a copy';
const TEXT = `MIT License\n\n${CLAUSE} of this software.\n`;

/** A dataset event's own fields, step by step. */
type DatasetStep = DatasetEvent extends infer E ? (E extends DatasetEvent ? Omit<E, 'event' | 'at'> : never) : never;
const ev = (e: DatasetStep): DatasetEvent => ({ event: 'dataset', at: AT, ...e });
const searched = ev({
  step: 'search',
  results: [{ id: 'acme/calls', licences: ['mit'], size: 4096, downloads: 12 }],
  refused: null,
});
const staged = (repo: string, entry: string, licenceFile: string | null = 'LICENSE'): DatasetEvent =>
  ev({ step: 'stage', repo, measure: 'function-calling', entry, revision: REV, licenceFile, refused: null });
const done = ev({ step: 'done' });
const job = (block: string, of: string, id: string): JobEvent => ({
  event: 'job',
  at: AT,
  iteration: 0,
  block,
  job: id,
  state: 'succeeded',
  of,
});
const builderRead = (entry: string, licence: string | null, clause: string | null = CLAUSE): DatasetEvent =>
  ev({ step: 'reading', entry, member: 'eval-builder', licence, clause: licence === null ? null : clause });
const analystRead = (entry: string, confirmed: string | null): DatasetEvent =>
  ev({ step: 'reading', entry, member: 'analyst', confirmed });
const decided = (entry: string, licence: string | null, reason: string | null): DatasetEvent =>
  ev({ step: 'decided', entry, licence, reason });
const frozen = (set: string, jobId: string): FrozenEvent => ({
  event: 'frozen',
  at: AT,
  set,
  version: 0,
  kind: 'function-calling',
  items: 2000,
  sha256: 'c'.repeat(64),
  job: jobId,
  written: false,
});

describe('model training director: where the public datasets stand (R28 (4), Answered 68)', () => {
  it('asks the eval-builder until it answers DONE, then takes each dataset staged with a licence file in order', () => {
    const steps: (readonly LedgerEvent[])[] = [
      [],
      [searched, staged('acme/calls', ENTRY)],
      [searched, staged('acme/calls', ENTRY), staged('beta/tools', OTHER), done],
      [staged('acme/calls', ENTRY), done, job('inspect', `licence:${ENTRY}`, 'a1')],
      [staged('acme/calls', ENTRY), done, job('inspect', `licence:${ENTRY}`, 'a1'), builderRead(ENTRY, 'mit')],
      [
        staged('acme/calls', ENTRY),
        done,
        job('inspect', `licence:${ENTRY}`, 'a1'),
        builderRead(ENTRY, 'mit'),
        analystRead(ENTRY, 'mit'),
        decided(ENTRY, 'mit', null),
      ],
      [
        staged('acme/calls', ENTRY),
        done,
        job('inspect', `licence:${ENTRY}`, 'a1'),
        decided(ENTRY, 'mit', null),
        job('adapt-dataset', `adapt:${ENTRY}`, 'a2'),
      ],
      [
        staged('acme/calls', ENTRY),
        done,
        job('inspect', `licence:${ENTRY}`, 'a1'),
        decided(ENTRY, 'mit', null),
        job('adapt-dataset', `adapt:${ENTRY}`, 'a2'),
        frozen('public-1', 'a3'),
      ],
    ];
    expect(steps.map((events) => publicStep(events))).toEqual([
      { step: 'select' },
      { step: 'select' },
      { step: 'licence-text', entry: ENTRY, file: 'LICENSE' },
      { step: 'read', entry: ENTRY, member: 'eval-builder' },
      { step: 'read', entry: ENTRY, member: 'analyst' },
      { step: 'adapt', entry: ENTRY, measure: 'function-calling' },
      { step: 'validate', entry: ENTRY, set: 'public-1', kind: 'function-calling', adapted: 'a2' },
      null,
    ]);
  });

  it('passes over a refused stage, one with no licence file and one left out, and numbers the used sets in order', () => {
    const refusedStage = ev({
      step: 'stage',
      repo: 'bad/x',
      measure: 'function-calling',
      entry: null,
      revision: null,
      licenceFile: null,
      refused: 'upstream_error: the host answered 404',
    });
    const events: LedgerEvent[] = [
      refusedStage,
      staged('none/licence', 'none--licence@111111111111', null),
      staged('acme/calls', ENTRY),
      staged('beta/tools', OTHER),
      done,
      job('inspect', `licence:${ENTRY}`, 'a1'),
      decided(ENTRY, null, 'the analyst rejected the reading'),
      job('inspect', `licence:${OTHER}`, 'b1'),
      decided(OTHER, 'mit', null),
    ];
    expect(publicStep(events)).toEqual({ step: 'adapt', entry: OTHER, measure: 'function-calling' });
    events.push(job('adapt-dataset', `adapt:${OTHER}`, 'b2'));
    expect(publicStep(events)).toEqual({
      step: 'validate',
      entry: OTHER,
      set: 'public-1',
      kind: 'function-calling',
      adapted: 'b2',
    });
    events.push(frozen('public-1', 'b3'));
    expect(publicStep(events)).toBeNull();
    expect(preparedDatasets(events)).toEqual({
      datasets: [
        { set: 'public-1', repo: 'beta/tools', revision: REV, entry: OTHER, licence: 'mit', use: 'evaluation-only' },
      ],
      leftOut: [
        { repo: 'bad/x', reason: 'its stage was refused (upstream_error: the host answered 404)' },
        { repo: 'none/licence', reason: 'it has no licence file' },
        { repo: 'acme/calls', reason: 'the analyst rejected the reading' },
      ],
    });
  });
});

describe("model training director: the eval-builder's choice (R28 (4), A31: a fourth search and a fifth dataset refused)", () => {
  it('reads SEARCH, DATASET … FOR … and DONE from the last line, after any prose', () => {
    expect(parseSelection('I will look.\nSEARCH function calling benchmark', [])).toEqual({
      ok: true,
      value: { form: 'search', query: 'function calling benchmark' },
    });
    expect(parseSelection('DATASET acme/calls FOR function-calling\n', [])).toEqual({
      ok: true,
      value: { form: 'dataset', repo: 'acme/calls', measure: 'function-calling' },
    });
    expect(parseSelection('enough\nDONE', [])).toEqual({ ok: true, value: { form: 'done' } });
  });

  it('refuses a fourth search, a fifth dataset, a kind the engine does not adapt, a long query and any other line', () => {
    const three = [searched, searched, searched];
    const four = [staged('a/a', 'a--a@1'), staged('b/b', 'b--b@1'), staged('c/c', 'c--c@1'), staged('d/d', 'd--d@1')];
    expect([
      parseSelection('SEARCH more', three),
      parseSelection('DATASET e/e FOR function-calling', four),
      parseSelection('DATASET e/e FOR defects', []),
      parseSelection(`SEARCH ${'q'.repeat(257)}`, []),
      parseSelection('SEARCH', []),
      parseSelection('DATASET e/e', []),
      parseSelection('done', []),
    ]).toEqual([
      { ok: false, fault: 'at most 3 searches are made, and 3 were' },
      { ok: false, fault: 'at most 4 datasets are named, and 4 were' },
      { ok: false, fault: 'defects is not a measure kind the engine adapts (function-calling)' },
      { ok: false, fault: 'a query is at most 256 characters' },
      ...Array.from({ length: 3 }, () => ({
        ok: false,
        fault: 'the answer does not end SEARCH <query>, DATASET <repository> FOR <measure kind> or DONE',
      })),
    ]);
    expect(parseSelection(`SEARCH ${'q'.repeat(256)}`, [searched, searched]).ok).toBe(true);
    expect(parseSelection('DATASET e/e FOR function-calling', four.slice(1)).ok).toBe(true);
  });

  it("asks with the kinds, the bounds, every search's results and every dataset named, and the last fault", () => {
    const failed = ev({ step: 'search', results: [], refused: 'timeout: the search passed 30000 ms' });
    const noSize = ev({
      step: 'search',
      results: [{ id: 'beta/tools', licences: [], size: null, downloads: 0 }],
      refused: null,
    });
    const refused = ev({
      step: 'stage',
      repo: 'bad/x',
      measure: 'function-calling',
      entry: null,
      revision: null,
      licenceFile: null,
      refused: 'invalid_arguments: repo breaks the rule',
    });
    const events = [searched, failed, noSize, staged('acme/calls', ENTRY), staged('n/l', 'n--l@1', null), refused];
    expect(
      selectionAsk(events, 'training iteration 0 eval-builder try 2', 'at most 3 searches are made, and 3 were'),
    ).toBe(
      [
        'training iteration 0 eval-builder try 2',
        'Choose public evaluation datasets for this run, of a measure kind the engine adapts: function-calling.',
        'Search at most 3 times and name at most 4 datasets; each is used only for evaluation, and only when its licence permits it.',
        'search 1 found 1:',
        '  acme/calls licences mit size 4096 downloads 12',
        'search 2 failed (timeout: the search passed 30000 ms)',
        'search 3 found 1:',
        '  beta/tools licences none size unknown downloads 0',
        'dataset acme/calls for function-calling: staged as acme--calls@0123456789ab',
        'dataset n/l for function-calling: staged, with no licence file, so left out',
        'dataset bad/x for function-calling: refused (invalid_arguments: repo breaks the rule)',
        'Answer SEARCH <query>, DATASET <repository> FOR <measure kind>, or DONE.',
        'Your last answer was refused: at most 3 searches are made, and 3 were. Answer again in your forms.',
      ].join('\n'),
    );
  });
});

describe("model training director: a dataset's licence, read twice and decided (R20a, A18's director half)", () => {
  it("reads the eval-builder's LICENCE and the analyst's CONFIRM or REJECT, keeping no rejection's line", () => {
    expect([
      parseReading(`It is MIT.\nLICENCE mit PERMITS evaluation "${CLAUSE}"`),
      parseReading('LICENCE unclear'),
      parseReading('LICENCE mit PERMITS use "x"'),
      parseCheck('CONFIRM mit'),
      parseCheck('No.\nREJECT the clause speaks of copies, not use'),
      parseCheck('REJECT '),
      parseCheck('CONFIRM a b'),
    ]).toEqual([
      { ok: true, value: { licence: 'mit', clause: CLAUSE } },
      { ok: true, value: { licence: null, clause: null } },
      {
        ok: false,
        fault: 'the answer does not end LICENCE <id> PERMITS evaluation "<clause>" or LICENCE unclear',
      },
      { ok: true, value: { confirmed: 'mit' } },
      { ok: true, value: { confirmed: null } },
      { ok: false, fault: 'the answer does not end CONFIRM <licence id> or REJECT <one line>' },
      { ok: false, fault: 'the answer does not end CONFIRM <licence id> or REJECT <one line>' },
    ]);
  });

  it('uses a dataset only when both agree, the clause is in the text and the identifier is listed; else says why', () => {
    const base = [staged('acme/calls', ENTRY), done];
    const accepted = ['apache-2.0', 'mit'];
    const cases: readonly (readonly [readonly LedgerEvent[], string, readonly string[]])[] = [
      [[...base, builderRead(ENTRY, 'mit'), analystRead(ENTRY, 'mit')], TEXT, accepted],
      [[...base, builderRead(ENTRY, 'mit'), analystRead(ENTRY, null)], TEXT, accepted],
      [[...base, builderRead(ENTRY, null)], TEXT, accepted],
      [[...base, builderRead(ENTRY, 'mit'), analystRead(ENTRY, 'apache-2.0')], TEXT, accepted],
      [[...base, builderRead(ENTRY, 'mit', 'a clause it does not hold'), analystRead(ENTRY, 'mit')], TEXT, accepted],
      [[...base, builderRead(ENTRY, 'mit'), analystRead(ENTRY, 'mit')], TEXT, ['apache-2.0']],
    ];
    expect(cases.map(([events, text, listed]) => decide(events, ENTRY, text, listed))).toEqual([
      { licence: 'mit', reason: null },
      { licence: null, reason: 'the analyst rejected the reading' },
      { licence: null, reason: 'the eval-builder found the licence unclear' },
      { licence: null, reason: 'the analyst read apache-2.0, the eval-builder mit' },
      { licence: null, reason: 'the quoted clause is not in the licence text' },
      { licence: null, reason: 'mit is not in data.publicLicences' },
    ]);
  });

  it('throws when a reading the decision needs is not recorded', () => {
    expect(() => decide([staged('acme/calls', ENTRY)], ENTRY, TEXT, ['mit'])).toThrow(
      'the dataset acme--calls@0123456789ab has no reading of the eval-builder',
    );
    expect(() => decide([builderRead(ENTRY, 'mit')], ENTRY, TEXT, ['mit'])).toThrow(
      'the dataset acme--calls@0123456789ab has no check of the analyst',
    );
    const bare = ev({ step: 'reading', entry: ENTRY, member: 'eval-builder', licence: 'mit' });
    expect(() => decide([bare], ENTRY, TEXT, ['mit'])).toThrow(
      "the dataset acme--calls@0123456789ab's reading of the eval-builder holds no licence and clause",
    );
  });

  it("gives each reader the dataset, its licence file's text and, to the analyst, the eval-builder's reading", () => {
    const events = [staged('acme/calls', ENTRY), done, builderRead(ENTRY, 'mit')];
    expect(
      licenceAsk({
        events,
        entry: ENTRY,
        member: 'eval-builder',
        text: TEXT,
        tag: 'training iteration 0 eval-builder try 1',
        why: null,
      }),
    ).toBe(
      [
        'training iteration 0 eval-builder try 1',
        `Read the licence of the public dataset acme/calls at revision ${REV}, its file LICENSE, below: does it permit using the dataset to evaluate a model?`,
        'Answer LICENCE <licence id> PERMITS evaluation "<the clause you relied on, quoted exactly>", or LICENCE unclear.',
        '--- LICENSE ---',
        TEXT,
      ].join('\n'),
    );
    expect(
      licenceAsk({
        events,
        entry: ENTRY,
        member: 'analyst',
        text: TEXT,
        tag: 'training iteration 0 analyst try 2',
        why: 'the consult passed its bound',
      }),
    ).toBe(
      [
        'training iteration 0 analyst try 2',
        `The eval-builder read the licence of the public dataset acme/calls at revision ${REV}, its file LICENSE, below, as mit, permitting evaluation by the clause "${CLAUSE}".`,
        'Answer CONFIRM <licence id> if the licence is that one and permits evaluation, or REJECT <one line>.',
        'Your last answer was refused: the consult passed its bound. Answer again in your forms.',
        '--- LICENSE ---',
        TEXT,
      ].join('\n'),
    );
  });

  it("finds the stage's licence file as the daemon takes one, and keeps a refusal to 200 characters", () => {
    expect([
      licenceFileOf([{ path: 'data/test.jsonl' }, { path: 'COPYING' }]),
      licenceFileOf([{ path: 'LICENSE.md' }, { path: 'docs/LICENSE' }]),
      licenceFileOf([{ path: 'licence' }]),
    ]).toEqual(['COPYING', null, 'licence']);
    expect(refusalText('upstream_error', 'x'.repeat(300))).toBe(`upstream_error: ${'x'.repeat(184)}`);
  });

  it('names the datasets the prepared event holds as used, for the card, and none before it', () => {
    const used = {
      set: 'public-1',
      repo: 'acme/calls',
      revision: REV,
      entry: ENTRY,
      licence: 'mit',
      use: 'evaluation-only',
    };
    expect(datasetsUsed([])).toEqual([]);
    expect(datasetsUsed([{ event: 'prepared', at: AT, sets: ['public-1.0'], datasets: [used], leftOut: [] }])).toEqual([
      used,
    ]);
  });
});

describe('model training director: the card names every public dataset used and its licence (R20a, R18)', () => {
  const used = {
    set: 'public-1',
    repo: 'acme/calls-60k',
    revision: REV,
    entry: 'acme--calls-60k@0123456789ab',
    licence: 'cc-by-4.0',
    use: 'evaluation-only',
  };
  const prepared: LedgerEvent = { event: 'prepared', at: AT, sets: ['public-1.0'], datasets: [used], leftOut: [] };
  const verdict: LedgerEvent = {
    event: 'verdict',
    at: AT,
    iteration: 3,
    numbers: { 'function-calling.accuracy@public-1.0': 71.5 },
    met: [],
    missed: [],
    better: true,
    finding: null,
    cause: 'c',
    wallClockHours: 1,
    gpuHours: 1,
  };
  const card = (events: readonly LedgerEvent[], prose: string) =>
    checkCardProse({
      prose,
      events,
      candidate: 3,
      release: { name: 'pico', licence: 'apache-2.0' },
      base: { id: 'base-8b', licence: 'apache-2.0' },
      dataLicence: 'apache-2.0',
      trainingDatasets: [],
      compatible: { 'apache-2.0': { accepts: ['apache-2.0'], attribution: {} } },
    });

  it("lets the prose name a dataset used, its revision, its set and its licence, figures and all, and no other's", () => {
    const prose = `Evaluated on acme/calls-60k at ${REV} (public-1, cc-by-4.0): {{function-calling.accuracy@public-1.0}}.`;
    expect(card([prepared, verdict], prose)).toEqual({
      ok: true,
      text: `Evaluated on acme/calls-60k at ${REV} (public-1, cc-by-4.0): 71.5.`,
      notice: [],
    });
    expect(card([verdict], prose)).toEqual({ ok: false, refusal: 'the prose holds 60, a figure of its own' });
  });

  it('asks the release-engineer to name each dataset used and its licence on the card', () => {
    const ask = engineerAsk({
      events: [prepared, verdict],
      n: 3,
      tag: 'training iteration 3 release-engineer try 1',
      release: { name: 'pico', licence: 'apache-2.0' },
      base: 'base-8b',
      why: null,
    });
    expect(ask.split('\n').filter((l) => l.startsWith('dataset '))).toEqual([
      `dataset acme/calls-60k at revision ${REV} under cc-by-4.0, used for evaluation only as public-1: name it and its licence on the card`,
    ]);
    expect(
      engineerAsk({
        events: [verdict],
        n: 3,
        tag: 't',
        release: { name: 'pico', licence: 'apache-2.0' },
        base: 'b',
        why: null,
      }).includes('\ndataset '),
    ).toBe(false);
  });
});

describe('model training director: the turns run the public datasets, one step a delivery (R28 (4), Answered 68)', () => {
  const SPEC = {
    base: BASE,
    objectives: [{ measure: 'loop-gate.stop.share', set: 'positions', compare: 'at least', value: 90 }],
    methods: ['lora-sft'],
    evals: {
      supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }],
      update: [],
      write: [],
      public: true,
      maxNewSets: 0,
    },
    data: { train: 'train', licence: 'owned', publicLicences: ['mit'] },
    release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    notes: 'notes.md',
  };
  const jid = (n: number): string => `c0${String(n).padStart(14, '0')}`;
  const ROWS = jid(5);
  const job = (n: number, block: string, extra: Partial<JobEvent> = {}): LedgerEvent => ({
    event: 'job',
    at: NOW,
    iteration: 0,
    block,
    job: jid(n),
    state: 'succeeded',
    ...extra,
  });
  // Units 1 to 3 up to the public part: the specification, the rows, the supplied set frozen.
  const BEFORE: readonly LedgerEvent[] = [
    job(1, 'inspect', { of: 'spec' }),
    { event: 'launch', at: NOW, spec: { sha256: sha('e') }, stallIterations: 5, ceiling: null, budget: null },
    job(2, 'inspect', { of: 'rows' }),
    job(3, 'inspect', { of: 'positions' }),
    job(4, 'inspect', { of: 'input', files: 0 }),
    job(5, 'import-rows', { of: 'rows' }),
    job(6, 'review-data', { of: 'rows' }),
    job(7, 'validate-evals', { of: 'positions.0' }),
    {
      event: 'frozen',
      at: NOW,
      set: 'positions',
      version: 0,
      kind: 'loop-gate',
      items: 400,
      sha256: sha('d'),
      job: jid(7),
      written: false,
    },
  ];
  const ENTRY_FILES = `/roots/job/run/datasets/${ENTRY}/files`;
  const SCRIPT: readonly Scripted[] = [
    { result: { ...common('inspect', {}), bytes: TEXT.length, count: 1 } },
    { result: { ...common('adapt-dataset', {}), items: 1800, leftOut: 3 } },
    {
      result: {
        ...common('validate-evals', { adapted: jid(2), 'frozen.1': jid(7), train: ROWS }),
        set: { id: 'public-1', version: 0, kind: 'function-calling', items: 1800 },
        dropped: {},
        assertions: {},
      },
      outputs: [{ path: 'set.jsonl', size: 9000, sha256: sha('f') }],
    },
  ];

  function deliver(script: readonly Scripted[] = SCRIPT) {
    const jobs = new ScriptedJobs(script);
    const sent: string[] = [];
    const held = portsOf({
      jobs,
      ledger: BEFORE,
      spec: SPEC,
      served: { servers: [3], removed: { ok: true }, space: [[`licences/${ENTRY}/LICENSE`, TEXT]] },
      datasets: {
        search: (query) => {
          sent.push(`search ${query}`);
          return Promise.resolve({
            ok: true,
            results: [{ id: 'acme/calls', licences: ['mit'], size: 4096, downloads: 12 }],
          });
        },
        stage: (request) => {
          sent.push(`stage ${JSON.stringify(request)}`);
          return Promise.resolve(
            request.repo === 'acme/calls'
              ? {
                  ok: true,
                  entry: ENTRY,
                  repo: 'acme/calls',
                  revision: REV,
                  files: [
                    { path: 'LICENSE', size: TEXT.length, sha256: sha('1') },
                    { path: 'data/test.jsonl', size: 4096, sha256: sha('2') },
                  ],
                }
              : { ok: false, reason: 'upstream_error', detail: 'the host answered 404' },
          );
        },
      },
    });
    [1, 3].forEach((n) => jobs.collected.set(jid(n), []));
    const turns = new Turns(held.ports, FACTS);
    const next = () => turns.turn({ kind: 'next' });
    const answer = (member: string, attempt: number, text: string) =>
      turns.turn({
        kind: 'gather',
        tag: `training iteration 0 ${member} try ${String(attempt)}`,
        tried: { kind: 'answer', text },
      });
    return { jobs, held, sent, next, answer };
  }

  it('searches, stages, reads the licence twice, adapts and freezes public-1, then records the prepared datasets', async () => {
    const { jobs, held, sent, next, answer } = deliver();
    await next();
    await answer('eval-builder', 1, 'SEARCH function calling');
    await next();
    await answer('eval-builder', 1, 'DATASET gone/x FOR function-calling');
    await next();
    await answer('eval-builder', 1, 'DATASET acme/calls FOR function-calling');
    await next();
    await answer('eval-builder', 1, 'DONE');
    await next();
    await next();
    await answer('eval-builder', 1, `LICENCE mit PERMITS evaluation "${CLAUSE}"`);
    await next();
    await answer('analyst', 1, 'CONFIRM mit');
    await next();
    await next();
    await next();
    expect(sent).toEqual([
      'search function calling',
      'stage {"repo":"gone/x","measure":"function-calling"}',
      'stage {"repo":"acme/calls","measure":"function-calling"}',
    ]);
    expect(jobs.calls.filter((c) => c.startsWith('start '))).toEqual([
      `start inspect {"target":"${ENTRY_FILES}/LICENSE","intake":"space:measure/licences/${ENTRY}"}`,
      `start adapt_dataset {"dataset":"${ENTRY_FILES}","measure":"function-calling"}`,
      `start validate_evals {"spec":"${SPEC_TARGET}","set":"public-1","version":0,"adapted":"${jid(2)}","frozen":["${jid(7)}"],"train":"${ROWS}","base":"${BASE}","dropped":"space:eval/dropped/public-1.0","measure":"space:measure/public-1.0"}`,
    ]);
    const consults = held.calls.filter((c) => c.startsWith('consult '));
    expect(consults.map((c) => c.split('\n').slice(0, 2).join(' | '))).toEqual([
      ...Array.from({ length: 4 }, () => 'consult eval-builder | training iteration 0 eval-builder try 1'),
      'consult eval-builder | training iteration 0 eval-builder try 1',
      'consult analyst | training iteration 0 analyst try 1',
    ]);
    expect(consults[4]?.endsWith(`--- LICENSE ---\n${TEXT}`)).toBe(true);
    expect(held.calls.filter((c) => c.startsWith('size '))).toEqual(
      Array.from({ length: 6 }, () => 'size {"evalset":1}'),
    );
    const at = held.events
      .slice(BEFORE.length)
      .filter((e) => e.event !== 'started')
      .map((e) => ({ ...e, at: AT }));
    expect(at).toEqual([
      {
        event: 'dataset',
        at: AT,
        step: 'search',
        results: [{ id: 'acme/calls', licences: ['mit'], size: 4096, downloads: 12 }],
        refused: null,
      },
      {
        event: 'dataset',
        at: AT,
        step: 'stage',
        repo: 'gone/x',
        measure: 'function-calling',
        entry: null,
        revision: null,
        licenceFile: null,
        refused: 'upstream_error: the host answered 404',
      },
      {
        event: 'dataset',
        at: AT,
        step: 'stage',
        repo: 'acme/calls',
        measure: 'function-calling',
        entry: ENTRY,
        revision: REV,
        licenceFile: 'LICENSE',
        refused: null,
      },
      { event: 'dataset', at: AT, step: 'done' },
      { event: 'job', at: AT, iteration: 0, block: 'inspect', job: jid(1), state: 'succeeded', of: `licence:${ENTRY}` },
      {
        event: 'dataset',
        at: AT,
        step: 'reading',
        entry: ENTRY,
        member: 'eval-builder',
        licence: 'mit',
        clause: CLAUSE,
      },
      { event: 'dataset', at: AT, step: 'reading', entry: ENTRY, member: 'analyst', confirmed: 'mit' },
      { event: 'dataset', at: AT, step: 'decided', entry: ENTRY, licence: 'mit', reason: null },
      {
        event: 'job',
        at: AT,
        iteration: 0,
        block: 'adapt-dataset',
        job: jid(2),
        state: 'succeeded',
        of: `adapt:${ENTRY}`,
        numbers: { items: 1800, leftOut: 3 },
      },
      {
        event: 'job',
        at: AT,
        iteration: 0,
        block: 'validate-evals',
        job: jid(3),
        state: 'succeeded',
        of: 'public-1.0',
      },
      {
        event: 'frozen',
        at: AT,
        set: 'public-1',
        version: 0,
        kind: 'function-calling',
        items: 1800,
        sha256: sha('f'),
        job: jid(3),
        written: false,
      },
      {
        event: 'prepared',
        at: AT,
        sets: ['positions.0', 'public-1.0'],
        datasets: [
          { set: 'public-1', repo: 'acme/calls', revision: REV, entry: ENTRY, licence: 'mit', use: 'evaluation-only' },
        ],
        leftOut: [{ repo: 'gone/x', reason: 'its stage was refused (upstream_error: the host answered 404)' }],
      },
    ]);
    // The ledger reads back in its closed forms (R4).
    expect(parseLedger(held.events.map((e) => ledgerLine(e)).join(''))).toHaveLength(held.events.length);
  });

  it('asks once more on an answer out of its form, then ends the run stopped: consult eval-builder (malformed)', async () => {
    const { held, sent, next, answer } = deliver();
    await next();
    await answer('eval-builder', 1, 'DATASET acme/calls');
    await answer('eval-builder', 2, 'I would rather not');
    expect(sent).toEqual([]);
    expect(held.calls.filter((c) => c.startsWith('consult ')).map((c) => c.split('\n')[1])).toEqual([
      'training iteration 0 eval-builder try 1',
      'training iteration 0 eval-builder try 2',
    ]);
    expect(held.events.at(-1)).toMatchObject({ event: 'result', result: 'stopped: consult eval-builder (malformed)' });
  });

  it('leaves out a dataset whose licence the eval-builder finds unclear, without asking the analyst', async () => {
    const { held, next, answer } = deliver();
    await next();
    await answer('eval-builder', 1, 'DATASET acme/calls FOR function-calling');
    await next();
    await answer('eval-builder', 1, 'DONE');
    await next();
    await next();
    await answer('eval-builder', 1, 'LICENCE unclear');
    await next();
    expect(held.calls.filter((c) => c.startsWith('consult analyst'))).toEqual([]);
    expect(held.events.slice(-2).map((e) => ({ ...e, at: AT }))).toEqual([
      {
        event: 'dataset',
        at: AT,
        step: 'decided',
        entry: ENTRY,
        licence: null,
        reason: 'the eval-builder found the licence unclear',
      },
      {
        event: 'prepared',
        at: AT,
        sets: ['positions.0'],
        datasets: [],
        leftOut: [{ repo: 'acme/calls', reason: 'the eval-builder found the licence unclear' }],
      },
    ]);
  });

  it('leaves out a dataset whose licence file is over 65,536 bytes, asking no member to read it', async () => {
    const { held, next, answer } = deliver([{ result: { ...common('inspect', {}), bytes: 65_537, count: 1 } }]);
    await next();
    await answer('eval-builder', 1, 'DATASET acme/calls FOR function-calling');
    await next();
    await answer('eval-builder', 1, 'DONE');
    await next();
    await next();
    expect(held.calls.filter((c) => c.startsWith('consult '))).toHaveLength(2);
    expect(held.events.slice(-2).map((e) => ({ ...e, at: AT }))).toEqual([
      {
        event: 'dataset',
        at: AT,
        step: 'decided',
        entry: ENTRY,
        licence: null,
        reason: 'its licence file is 65537 bytes, over the 65536 a member is given',
      },
      {
        event: 'prepared',
        at: AT,
        sets: ['positions.0'],
        datasets: [],
        leftOut: [{ repo: 'acme/calls', reason: 'its licence file is 65537 bytes, over the 65536 a member is given' }],
      },
    ]);
  });
});

describe('model training director: a dataset line of the ledger in its closed form, by its step (Answered 68)', () => {
  const line = (e: unknown): string => `${JSON.stringify(e)}\n`;
  it('reads each step in its form and refuses another step or a field out of its form', () => {
    const good = [searched, staged('acme/calls', ENTRY), done, builderRead(ENTRY, 'mit'), analystRead(ENTRY, null)];
    expect(parseLedger(good.map(line).join(''))).toEqual(good);
    expect(() => parseLedger(line({ event: 'dataset', at: AT, step: 'fetch' }))).toThrow(
      'ledger line 1: "fetch" is no step of a dataset event',
    );
    expect(() => parseLedger(line({ ...done, extra: 1 }))).toThrow('ledger line 1');
    expect(() => parseLedger(line({ ...searched, refused: 3 }))).toThrow('ledger line 1');
    expect(() =>
      parseLedger(line({ event: 'dataset', at: AT, step: 'reading', entry: ENTRY, member: 'strategist' })),
    ).toThrow('ledger line 1');
  });
});

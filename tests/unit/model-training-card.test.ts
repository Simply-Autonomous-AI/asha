// The card's prose, checked and filled by the director before `card` starts (docs/plans/archive/model-training-team.md R18;
// A5; the owner's Answered 25): its `{{<number key>}}` placeholders filled with the release candidate's numbers as the
// ledger holds them, a figure of its own refused, the licence pairs checked against licences/compatible.json and the
// NOTICE lines made.

import { describe, expect, it } from 'vitest';

import {
  checkCardProse,
  parseCompatible,
  type CardInputs,
  type Compatible,
} from '../../images/model-training-director/src/card-prose.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';

const AT = '2026-11-26T00:00:00.000Z';
const BASE = 'ministral-3-8b-instruct-2512-bf16';
const CC_BY = 'This model was trained on data under CC-BY-4.0; see the card for each source.';

/** The fixture ledger: three objectives, and iteration 3, the release candidate, measured on each. */
const LEDGER: readonly LedgerEvent[] = [
  {
    event: 'verdict',
    at: AT,
    iteration: 2,
    numbers: {
      'tool-gate.score@select.0': 85.34,
      'tool-gate.looped-pct@select.0': 1.13,
      'behaviour.pass-pct@checkout.1': 90.5,
    },
    met: [],
    missed: ['tool-gate.score'],
    better: true,
    finding: null,
    cause: '',
    wallClockHours: 7.5,
    gpuHours: 7.5,
  },
  {
    event: 'verdict',
    at: AT,
    iteration: 3,
    numbers: { 'tool-gate.score@select.0': 91.78, 'tool-gate.looped-pct@select.0': 0.38 },
    met: ['tool-gate.score', 'tool-gate.looped-pct'],
    missed: [],
    better: true,
    finding: null,
    cause: '',
    wallClockHours: 7.5,
    gpuHours: 7.5,
  },
  {
    event: 'reading',
    at: AT,
    iteration: 3,
    numbers: { 'behaviour.pass-pct@checkout.1': 96.25 },
    wallClockHours: 0.5,
    gpuHours: 0.5,
  },
];

const COMPATIBLE: Compatible = parseCompatible({
  'apache-2.0': { accepts: ['apache-2.0', 'mit', 'cc-by-4.0'], attribution: { 'cc-by-4.0': CC_BY } },
});

const PROSE =
  'pico-v3 is a fine-tune of ministral-3-8b-instruct-2512-bf16 under apache-2.0. It scores ' +
  '{{tool-gate.score@select.0}} on select, loops on {{tool-gate.looped-pct@select.0}} percent of its items and ' +
  'passes {{behaviour.pass-pct@checkout.1}} percent of checkout.';

function inputs(extra: Partial<CardInputs> = {}): CardInputs {
  return {
    prose: PROSE,
    events: LEDGER,
    candidate: 3,
    release: { name: 'pico-v3', licence: 'apache-2.0' },
    base: { id: BASE, licence: 'apache-2.0' },
    dataLicence: 'mit',
    trainingDatasets: [],
    compatible: COMPATIBLE,
    ...extra,
  };
}

describe('model training: the card prose (A5)', () => {
  it("fills the fixture ledger's three objective figures, the release candidate's, to the digit the ledger gives", () => {
    expect(checkCardProse(inputs())).toEqual({
      ok: true,
      text:
        'pico-v3 is a fine-tune of ministral-3-8b-instruct-2512-bf16 under apache-2.0. It scores 91.78 on select, ' +
        'loops on 0.38 percent of its items and passes 96.25 percent of checkout.',
      notice: [],
    });
  });

  it('refuses a figure passed from outside the ledger: a placeholder of a key it holds no number on', () => {
    expect(checkCardProse(inputs({ prose: 'It scores {{tool-gate.score@select.1}}.' }))).toEqual({
      ok: false,
      refusal: 'tool-gate.score@select.1 is not in the ledger',
    });
    expect(checkCardProse(inputs({ prose: 'It scores {{93.5}}.' }))).toEqual({
      ok: false,
      refusal: '93.5 is not in the ledger',
    });
    expect(checkCardProse(inputs({ candidate: 4 }))).toEqual({
      ok: false,
      refusal: 'tool-gate.score@select.0 is not in the ledger',
    });
  });

  it('refuses prose holding 93.5 outside a placeholder, naming it, and not prose naming the base', () => {
    expect(checkCardProse(inputs({ prose: `${PROSE} It beat the base by 93.5 points.` }))).toEqual({
      ok: false,
      refusal: 'the prose holds 93.5, a figure of its own',
    });
    expect(checkCardProse(inputs({ prose: `Built on ${BASE}, released as pico-v3.` })).ok).toBe(true);
    expect(checkCardProse(inputs({ prose: 'Trained for 3 days.' }))).toEqual({
      ok: false,
      refusal: 'the prose holds 3, a figure of its own',
    });
  });

  it('refuses a training dataset under cc-by-nc-4.0 with a release under apache-2.0, naming the pair', () => {
    expect(checkCardProse(inputs({ trainingDatasets: ['cc-by-nc-4.0'] }))).toEqual({
      ok: false,
      refusal: 'cc-by-nc-4.0 (a training dataset) may not be released under apache-2.0',
    });
    expect(checkCardProse(inputs({ base: { id: BASE, licence: 'llama-4' } }))).toEqual({
      ok: false,
      refusal: 'llama-4 (the base) may not be released under apache-2.0',
    });
    expect(checkCardProse(inputs({ release: { name: 'pico-v3', licence: 'mit' } }))).toEqual({
      ok: false,
      refusal: 'apache-2.0 (the base) may not be released under mit',
    });
  });

  it('adds one NOTICE line for a cc-by-4.0 dataset, once however many parties are under it', () => {
    expect(checkCardProse(inputs({ trainingDatasets: ['cc-by-4.0'] }))).toMatchObject({ ok: true, notice: [CC_BY] });
    expect(
      checkCardProse(inputs({ dataLicence: 'cc-by-4.0', trainingDatasets: ['cc-by-4.0', 'mit', 'cc-by-4.0'] })),
    ).toMatchObject({ ok: true, notice: [CC_BY] });
  });
});

describe('model training: licences/compatible.json (R18)', () => {
  it.each([
    ['a list', [], 'licences/compatible.json is not an object'],
    [
      'an entry with a stray key',
      { mit: { accepts: ['mit'], attribution: {}, notes: '' } },
      'licences/compatible.json mit holds the key notes',
    ],
    [
      'an entry with no accepts',
      { mit: { attribution: {} } },
      'licences/compatible.json mit.accepts is not a list of licence ids',
    ],
    [
      'an empty licence id',
      { mit: { accepts: [''], attribution: {} } },
      'licences/compatible.json mit.accepts is not a list of licence ids',
    ],
    [
      'an attribution that is not a line',
      { mit: { accepts: ['mit'], attribution: { mit: 7 } } },
      'licences/compatible.json mit.attribution.mit is not a NOTICE line',
    ],
    [
      'an attribution of a licence it does not accept',
      { mit: { accepts: ['mit'], attribution: { 'cc-by-4.0': CC_BY } } },
      'licences/compatible.json mit.attribution.cc-by-4.0 is a licence mit does not accept',
    ],
  ])('refuses %s', (_why, value, message) => {
    expect(() => parseCompatible(value)).toThrow(message);
  });
});

// Chat's composer and the shared host cases (R231): every refusal the cases of tests/fixtures/app-shell/host-event-vectors.json
// give with the failure `not_sent` (a say whose read of the run failed) is one Chat's composer reads as a message that was not
// sent, `failed`, and never as a lost answer. Kept apart from tests/unit/local-host-vectors.dom.test.ts, which is the framework's: this one reads Chat's
// page.

import { describe, expect, it } from 'vitest';

import type { Refusal } from '../../src/app-kit/contract.js';
import { failureOf } from '../../modules/app_chat/src/not-sent.js';
import { has, loadVectors, type Obj } from '../helpers/host-vector-file.js';

const vectors = loadVectors();

describe('what a case says of a message that was not sent is what the page reads as one (R231)', () => {
  /** The refusals the cases expect of a call, each with `{"$words": true}` made into words, as the host makes them. */
  const refusals = vectors.cases.flatMap((each) =>
    each.steps.flatMap((step) => {
      const expected = has(step, 'expect') ? (step['expect'] as Obj) : undefined;
      if (expected === undefined || !has(expected, 'result')) return [];
      const refusal = JSON.parse(JSON.stringify(expected['is']), (_key, value: unknown) =>
        has(value, '$words') ? 'some words' : value,
      ) as Obj;
      return refusal['ok'] === false ? [{ id: each.id, refusal: refusal as unknown as Refusal }] : [];
    }),
  );
  const unsent = refusals.filter(({ refusal }) => 'failure' in refusal && refusal.failure?.code === 'not_sent');

  it('has every refusal with the failure `not_sent` read by the composer as `failed`, never as a lost answer (R231; the check is shown to fail)', () => {
    expect(unsent.length).toBeGreaterThanOrEqual(6);
    expect(unsent.flatMap(({ id, refusal }) => (failureOf(refusal).reason === 'failed' ? [] : [id]))).toEqual([]);
    // The same refusal without its failure is a lost answer to the composer: the case would not have said it.
    const without = unsent.map(({ refusal }) => ({ ...refusal, failure: undefined }) as Refusal);
    expect(without.map((refusal) => failureOf(refusal).reason)).toEqual(without.map(() => 'unconfirmed'));
  });
});

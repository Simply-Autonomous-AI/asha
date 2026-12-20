// The vocabulary of a change (docs/plans/archive/model-training-team.md R13, R3c; its build notes' table): 26 targets, what a
// pre-registration may name, what reverses what, and a finding's key.

import { describe, expect, it } from 'vitest';

import {
  TARGETS,
  changeOf,
  findingKey,
  inVocabulary,
  reverses,
  type Change,
  type Trained,
} from '../../images/model-training-director/src/vocabulary.js';

const grandparent: Trained = {
  recipe: {
    learningRate: 0.0001,
    rank: 16,
    alpha: 32,
    dropout: 0,
    epochs: 1,
    stopAfter: 150,
    maxSeqTokens: 20000,
    gradAccum: 4,
  },
  weights: 'attention',
};

const data = (target: string): Change => ({ kind: 'data', target });

describe('model training: the vocabulary', () => {
  it('holds 26 targets: 15 of data, 8 of recipe, 3 of weights', () => {
    expect([...TARGETS.values()].map((t) => t.length)).toEqual([15, 8, 3]);
    expect(TARGETS.get('data')?.slice(0, 6)).toEqual([
      'add-rows:call',
      'add-rows:answer-at-start',
      'add-rows:answer-after-result',
      'add-rows:text-and-call',
      'add-rows:other',
      'remove-rows:call',
    ]);
  });

  it('refuses a target outside it, a recipe change with no value and a data change with one', () => {
    expect(inVocabulary('recipe', 'temperature')).toBe(false);
    expect(changeOf('recipe', 'temperature', 0.5)).toEqual({
      ok: false,
      message: 'recipe temperature is not of the vocabulary',
    });
    expect(changeOf('recipe', 'rank', null)).toEqual({ ok: false, message: 'recipe rank needs a finite value' });
    expect(changeOf('data', 'add-rows:call', 3)).toEqual({ ok: false, message: 'data add-rows:call takes no value' });
    expect(changeOf('weights', 'mlp', null)).toEqual({ ok: true, change: { kind: 'weights', target: 'mlp' } });
    expect(changeOf('recipe', 'rank', 32)).toEqual({ ok: true, change: { kind: 'recipe', target: 'rank', value: 32 } });
  });

  it('reverses add-rows by remove-rows of the same shape, the other way round, and replace-rows by itself', () => {
    expect(reverses(data('add-rows:call'), data('remove-rows:call'), grandparent)).toBe(true);
    expect(reverses(data('remove-rows:call'), data('add-rows:call'), grandparent)).toBe(true);
    expect(reverses(data('replace-rows:other'), data('replace-rows:other'), grandparent)).toBe(true);
    expect(reverses(data('add-rows:call'), data('remove-rows:other'), grandparent)).toBe(false);
    expect(reverses(data('add-rows:call'), data('add-rows:call'), grandparent)).toBe(false);
    expect(reverses(data('replace-rows:call'), data('add-rows:call'), grandparent)).toBe(false);
  });

  it("reverses a recipe or weights change by going back to the parent's parent", () => {
    const rank32: Change = { kind: 'recipe', target: 'rank', value: 32 };
    expect(reverses({ kind: 'recipe', target: 'rank', value: 16 }, rank32, grandparent)).toBe(true);
    expect(reverses({ kind: 'recipe', target: 'rank', value: 8 }, rank32, grandparent)).toBe(false);
    expect(reverses({ kind: 'recipe', target: 'alpha', value: 32 }, rank32, grandparent)).toBe(false);
    expect(reverses({ kind: 'weights', target: 'attention' }, { kind: 'weights', target: 'mlp' }, grandparent)).toBe(
      true,
    );
    expect(
      reverses({ kind: 'weights', target: 'attention+mlp' }, { kind: 'weights', target: 'mlp' }, grandparent),
    ).toBe(false);
    expect(reverses({ kind: 'weights', target: 'attention' }, rank32, grandparent)).toBe(false);
  });

  it('builds a finding key in the one form', () => {
    expect(
      findingKey({
        kind: 'data',
        target: 'remove-rows:answer-at-start',
        measure: 'tool-gate.score',
        set: 'select',
        direction: 'down',
      }),
    ).toBe('data/remove-rows:answer-at-start/tool-gate.score@select/down');
  });
});

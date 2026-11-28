import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sum } from '../src/index.js';

test('sum adds a list of numbers', () => {
  assert.equal(sum([1, 2, 3]), 6);
});

test('sum of one number is that number', () => {
  assert.equal(sum([7]), 7);
});

test('sum adds negative numbers', () => {
  assert.equal(sum([-2, 5, -1]), 2);
});

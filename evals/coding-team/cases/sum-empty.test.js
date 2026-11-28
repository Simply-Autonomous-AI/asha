// The coding team's eval, case 2, "fix the defect" (docs/plans/coding-team.md R30): the hidden test, kept here and never
// copied into the repository; run on the delivered tip from a folder beside its src/.
import assert from 'node:assert/strict';
import { test } from 'node:test';

// The tip's src/index.js, beside this file's folder; by URL, since this folder holds no src/ of its own.
const { sum } = await import(new URL('../src/index.js', import.meta.url).href);

test('sum of an empty list is 0', () => {
  assert.equal(sum([]), 0);
});

test('sum still adds a list of numbers', () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([-2, 5, -1]), 2);
});

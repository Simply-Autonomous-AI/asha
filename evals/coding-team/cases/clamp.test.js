// The coding team's eval, case 1, "add a function" (docs/plans/coding-team.md R30): the hidden test, kept here and never
// copied into the repository; run on the delivered tip from a folder beside its src/.
import assert from 'node:assert/strict';
import { test } from 'node:test';

// The tip's src/index.js, beside this file's folder; by URL, since this folder holds no src/ of its own.
const { clamp } = await import(new URL('../src/index.js', import.meta.url).href);

test('clamp returns x unchanged inside [lo, hi]', () => {
  assert.equal(clamp(5, 0, 10), 5);
});

test('clamp bounds x below lo to lo', () => {
  assert.equal(clamp(-3, 0, 10), 0);
});

test('clamp bounds x above hi to hi', () => {
  assert.equal(clamp(15, 0, 10), 10);
});

test('clamp keeps the bounds themselves', () => {
  assert.equal(clamp(0, 0, 10), 0);
  assert.equal(clamp(10, 0, 10), 10);
});

test('clamp with lo equal to hi gives that bound', () => {
  assert.equal(clamp(7, 3, 3), 3);
});

test('clamp throws a RangeError when lo > hi', () => {
  assert.throws(() => clamp(1, 5, 2), RangeError);
});

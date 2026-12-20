// The test wheel cache's checks (tools/python-wheels/cache.mts; docs/plans/archive/model-training-team.md, Status mt6m): the
// distribution a wheel file is of, whether a set of wheels is exactly a lock's, and where a lock's cache lives. The
// setup command that downloads them (fetch.mts) reaches the network and is run by hand, never here.

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { LockedDistribution } from '../../src/shared/python-lock.js';
import {
  cacheDirOf,
  fetchCommand,
  lockSha256,
  sameWheels,
  wheelDistribution,
  wheelsProblem,
} from '../../tools/python-wheels/cache.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const LOCK: readonly LockedDistribution[] = [
  { name: 'typing_extensions', version: '4.16.0', hashes: [A] },
  { name: 'MarkupSafe', version: '3.0.4', hashes: [B, C] },
];
const GOOD = {
  'typing_extensions-4.16.0-py3-none-any.whl': A,
  'markupsafe-3.0.4-cp313-cp313-macosx_11_0_arm64.whl': C,
};

describe('the distribution of a wheel file', () => {
  it.each([
    ['typing_extensions-4.16.0-py3-none-any.whl', 'typing-extensions'],
    ['hf_xet-1.8.0-cp37-abi3-macosx_11_0_arm64.whl', 'hf-xet'],
    ['MarkupSafe-3.0.4-cp313-cp313-macosx_11_0_arm64.whl', 'markupsafe'],
    ['zope.interface-7.2-1-cp313-cp313-macosx_11_0_arm64.whl', 'zope-interface'],
  ])('%s is of %s', (file, name) => {
    expect(wheelDistribution(file)).toBe(name);
  });

  it.each([['torch-2.11.0.tar.gz'], ['torch-2.11.0-py3-none.whl'], ['-2.11.0-py3-none-any.whl'], ['notes.txt']])(
    '%s is no wheel',
    (file) => {
      expect(wheelDistribution(file)).toBeUndefined();
    },
  );
});

describe('whether a set of wheels is exactly the lock’s', () => {
  it('passes one wheel a distribution, each by a hash the lock pins for it', () => {
    expect(wheelsProblem(LOCK, GOOD)).toBeUndefined();
  });

  it.each([
    [{ ...GOOD, 'notes.txt': A }, 'notes.txt is not a wheel'],
    [
      { ...GOOD, 'six-1.17.0-py2.py3-none-any.whl': A },
      'six-1.17.0-py2.py3-none-any.whl is of six, which the lock does not pin',
    ],
    [
      { ...GOOD, 'typing_extensions-4.16.0-py3-none-any.whl': B },
      `typing_extensions-4.16.0-py3-none-any.whl: its sha256 ${B} is not one the lock pins for typing_extensions`,
    ],
    [
      { ...GOOD, 'MarkupSafe-3.0.4-cp313-cp313-macosx_11_0_arm64.whl': B },
      'markupsafe-3.0.4-cp313-cp313-macosx_11_0_arm64.whl and MarkupSafe-3.0.4-cp313-cp313-macosx_11_0_arm64.whl are both of MarkupSafe',
    ],
    [{ 'typing_extensions-4.16.0-py3-none-any.whl': A }, 'no wheel of MarkupSafe'],
  ])('refuses %o: %s', (wheels, problem) => {
    expect(wheelsProblem(LOCK, wheels)).toBe(problem);
  });
});

describe('the cache’s folder and its record', () => {
  it('names a lock’s folder by the sha256 of its text, under the root', () => {
    const text = 'numpy==2.2.6 --hash=sha256:' + A + '\n';
    const sha = createHash('sha256').update(text).digest('hex');
    expect(lockSha256(text)).toBe(sha);
    expect(cacheDirOf(text, '/cache')).toBe(join('/cache', sha));
  });

  it('compares two sets of wheels in any order, file names and hashes both', () => {
    const reversed = Object.fromEntries(Object.entries(GOOD).reverse());
    expect(sameWheels(GOOD, reversed)).toBe(true);
    expect(sameWheels(GOOD, { ...GOOD, 'typing_extensions-4.16.0-py3-none-any.whl': B })).toBe(false);
    expect(sameWheels(GOOD, { 'typing_extensions-4.16.0-py3-none-any.whl': A })).toBe(false);
  });

  it('names the setup command a missing cache asks for', () => {
    expect(fetchCommand('modules/model_training/python/train', '3.13')).toBe(
      'npm run wheels:fetch -- modules/model_training/python/train --python 3.13',
    );
  });
});

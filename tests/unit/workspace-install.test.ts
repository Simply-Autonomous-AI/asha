// The coding team's install request (docs/plans/archive/coding-team.md R36, A33's route half): the body is exactly
// {manager, inputs, timeoutMs}; the manager one of npm and pip; the inputs 1 to 64 normalized relative paths, none
// twice, each a file the manager reads, npm's with a package-lock.json and pip's with a requirements file; the bound
// the profile's, 1,000 to 1,800,000 ms. The rule is the profile's too (coding-team-profile.test.ts).

import { describe, expect, it } from 'vitest';

import { parseInstallRequest, readInstallInputs } from '../../src/shared/workspace.js';

const GOOD = { manager: 'npm', inputs: ['package.json', 'package-lock.json'], timeoutMs: 600_000 };

describe('the install request (R36)', () => {
  it('reads a good npm and a good pip request', () => {
    expect(parseInstallRequest(GOOD)).toEqual(GOOD);
    expect(
      parseInstallRequest({ manager: 'pip', inputs: ['requirements.txt', 'constraints.txt'], timeoutMs: 1_000 }),
    ).toEqual({ manager: 'pip', inputs: ['requirements.txt', 'constraints.txt'], timeoutMs: 1_000 });
  });

  it('refuses a body that is not exactly its three keys', () => {
    const words = { problem: 'the body must be exactly {manager, inputs, timeoutMs}' };
    expect(parseInstallRequest(null)).toEqual(words);
    expect(parseInstallRequest([])).toEqual(words);
    expect(parseInstallRequest({ manager: 'npm', inputs: GOOD.inputs })).toEqual(words);
    expect(parseInstallRequest({ ...GOOD, argv: ['npm', 'install'] })).toEqual(words);
  });

  it('refuses a manager outside the two', () => {
    expect(parseInstallRequest({ ...GOOD, manager: 'yarn' })).toEqual({ problem: 'manager must be "npm" or "pip"' });
  });

  it('refuses a bound outside 1,000 to 1,800,000 ms', () => {
    const words = { problem: 'timeoutMs must be a whole number from 1,000 to 1,800,000' };
    expect(parseInstallRequest({ ...GOOD, timeoutMs: 999 })).toEqual(words);
    expect(parseInstallRequest({ ...GOOD, timeoutMs: 1_800_001 })).toEqual(words);
    expect(parseInstallRequest({ ...GOOD, timeoutMs: 1.5e3 + 0.5 })).toEqual(words);
    expect(parseInstallRequest({ ...GOOD, timeoutMs: '600000' })).toEqual(words);
  });

  it('refuses the inputs that name no file the manager reads, or leave the tree, naming the path', () => {
    const inputs = (list: unknown) => parseInstallRequest({ ...GOOD, inputs: list });
    expect(inputs(['package-lock.json', 'src/index.js'])).toEqual({
      problem: 'inputs[1] "src/index.js" is not a file npm reads: package.json, package-lock.json, npm-shrinkwrap.json',
    });
    expect(inputs(['package-lock.json', '../director/x'])).toEqual({
      problem: 'inputs[1] must be a normalized relative path',
    });
    expect(inputs(['/etc/passwd'])).toEqual({ problem: 'inputs[0] must be a normalized relative path' });
    expect(inputs(['./package-lock.json'])).toEqual({ problem: 'inputs[0] must be a normalized relative path' });
    expect(inputs(['package-lock.json', 'package-lock.json'])).toEqual({ problem: 'inputs names a file twice' });
    expect(inputs(['package.json'])).toEqual({ problem: 'inputs must include a package-lock.json for npm' });
    expect(inputs([])).toEqual({ problem: 'inputs must be a list of 1 to 64 paths' });
    expect(inputs(Array.from({ length: 65 }, (_, i) => `p${String(i)}/package-lock.json`))).toEqual({
      problem: 'inputs must be a list of 1 to 64 paths',
    });
    expect(parseInstallRequest({ manager: 'pip', inputs: ['constraints.txt'], timeoutMs: 1_000 })).toEqual({
      problem: 'inputs must include a requirements file for pip',
    });
  });

  it('accepts a lock in a folder, keeping its relative path', () => {
    expect(parseInstallRequest({ ...GOOD, inputs: ['sub/package-lock.json'] })).toEqual({
      ...GOOD,
      inputs: ['sub/package-lock.json'],
    });
    expect(
      readInstallInputs(
        'npm',
        Array.from({ length: 64 }, (_, i) => `p${String(i)}/package-lock.json`),
        'x',
      ),
    ).toEqual({ paths: Array.from({ length: 64 }, (_, i) => `p${String(i)}/package-lock.json`) });
  });
});

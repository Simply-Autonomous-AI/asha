// One source of truth for each image's base (docs/plans/archive/node-24-upgrade.md, PRINCIPLES §21): a test that needs an image's
// pinned base reads it from that image's Dockerfile through `pinnedBase`, and no test file spells a digest-pinned image
// reference itself. On 2026-11-30 harness c49547075 moved the coding team's bases to node:24-alpine; a copy of the old pin
// in image-workspace.test.ts, which reads the Dockerfile as data and so is not selected by `vitest related`, left main red
// for about 20 minutes. This guard fails on any such copy, naming its file and line.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { baseFromDockerfile, literalPinProblems, pinnedBase, testSources } from '../helpers/base-images.js';

describe('a pinned base is read from its Dockerfile, never copied into a test (node-24-upgrade, §21)', () => {
  it('finds no digest-pinned image reference spelled in a test file', () => {
    expect(testSources().flatMap(({ path, text }) => literalPinProblems(path, text))).toEqual([]);
  });

  it('scans the tree, the agent and eval suites included, and leaves out the fixtures', () => {
    const paths = testSources().map(({ path }) => path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'tests/unit/image-workspace.test.ts',
        'tests/agents/images.test.ts',
        'tests/eval/image-prune.eval.test.ts',
      ]),
    );
    expect(paths.filter((path) => path.startsWith('tests/fixtures/'))).toEqual([]);
  });

  it('names each literal pin by file and line, and passes a pin built from a variable', () => {
    const digest = 'a'.repeat(64);
    expect(
      literalPinProblems(
        't.ts',
        `const a = 1;\nconst BASE = 'FROM node:24-alpine@sha256:${digest}';\nx('python:3.14-slim@sha256:${digest}')`,
      ),
    ).toEqual([
      `t.ts:2: node:24-alpine@sha256:${digest.slice(0, 12)}… is spelled here; read it with pinnedBase(<image>)`,
      `t.ts:3: python:3.14-slim@sha256:${digest.slice(0, 12)}… is spelled here; read it with pinnedBase(<image>)`,
    ]);
    expect(
      literalPinProblems(
        't.ts',
        'const BASE = `FROM ${pinnedBase("default-image")}`;\nconst d = "sha256:' + digest + '";',
      ),
    ).toEqual([]);
  });

  it("reads an image's one pinned FROM, and refuses none, an unpinned one or two", () => {
    const digest = 'b'.repeat(64);
    expect(baseFromDockerfile('d', `# c\nFROM node:24-alpine@sha256:${digest}\nWORKDIR /app\n`)).toBe(
      `node:24-alpine@sha256:${digest}`,
    );
    expect(() => baseFromDockerfile('d', 'WORKDIR /app\n')).toThrow('d: no FROM line pinned by digest; found []');
    expect(() => baseFromDockerfile('d', 'FROM node:24-alpine\n')).toThrow(
      'd: no FROM line pinned by digest; found ["node:24-alpine"]',
    );
    expect(() => baseFromDockerfile('d', `FROM a@sha256:${digest}\nFROM b@sha256:${digest}\n`)).toThrow(
      `d: no FROM line pinned by digest; found ["a@sha256:${digest}","b@sha256:${digest}"]`,
    );
  });

  it("holds the coding team's twin on its member's base (the coding team's completion review, CR-5)", () => {
    expect(pinnedBase('suite-coding-team-member')).toBe(pinnedBase('coding-team-member'));
  });

  it("reads the committed images' bases from images/ and harness-images/, and refuses an unknown image", () => {
    expect(pinnedBase('coding-team-member')).toMatch(/^node:24-alpine@sha256:[0-9a-f]{64}$/);
    expect(pinnedBase('plugin-base')).toMatch(/^node:\d+-bookworm-slim@sha256:[0-9a-f]{64}$/);
    const root = mkdtempSync(join(tmpdir(), 'base-pins-'));
    mkdirSync(join(root, 'images', 'x'), { recursive: true });
    writeFileSync(join(root, 'images', 'x', 'Dockerfile'), `FROM node:1@sha256:${'c'.repeat(64)}\n`);
    expect(pinnedBase('x', root)).toBe(`node:1@sha256:${'c'.repeat(64)}`);
    expect(() => pinnedBase('nope', root)).toThrow('no Dockerfile for image nope under images/ or harness-images/');
  });
});

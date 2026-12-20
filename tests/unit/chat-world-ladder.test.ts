// The ladder Chat's world gives its daemon (tests/helpers/chat-world.ts `putLadder`; chat part 3, T25, review M3): the
// repository's own ladder, each rung that passed there given a record of the world's own, and a candidate (`passed: null`)
// left a candidate, so that the world's daemon, with the real model on the studio too, launches no rung the repository's
// ladder has not qualified.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { putLadder } from '../helpers/chat-world.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const PASSED = 'qwen3.8-27b-q4_k_m';
const CANDIDATE = 'gemma-4-12b-it-q8_0';

const made: string[] = [];
afterAll(() => {
  made.forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-world-ladder-'));
  made.push(dir);
  return dir;
};

describe("the world's ladder", () => {
  it('keeps a candidate rung of the source ladder a candidate, and gives a passed rung a record the daemon reads', async () => {
    const source = temp();
    mkdirSync(join(source, 'modules', 'chat'), { recursive: true });
    cpSync(join(REPO, 'modules', 'chat', 'chat.json'), join(source, 'modules', 'chat', 'chat.json'));
    mkdirSync(join(source, 'ladders'), { recursive: true });
    const real = JSON.parse(readFileSync(join(REPO, 'ladders', 'chat.json'), 'utf8')) as { rungs: unknown[] };
    writeFileSync(
      join(source, 'ladders', 'chat.json'),
      JSON.stringify({ ...real, rungs: [{ model: CANDIDATE, passed: null }, ...real.rungs] }),
    );
    const root = temp();
    mkdirSync(join(root, 'catalogue'), { recursive: true });
    mkdirSync(join(root, 'teams', 'chat'), { recursive: true });
    cpSync(join(REPO, 'modules', 'chat', 'chat.json'), join(root, 'teams', 'chat', 'chat.json'));
    for (const model of [CANDIDATE, PASSED])
      cpSync(join(REPO, 'catalogue', `${model}.json`), join(root, 'catalogue', `${model}.json`));

    await putLadder(root, source);

    const ladder = JSON.parse(readFileSync(join(root, 'ladders', 'chat.json'), 'utf8')) as {
      rungs: { model: string; passed: { file: string } | null }[];
    };
    expect(ladder.rungs.map((r) => [r.model, r.passed === null])).toEqual([
      [CANDIDATE, true],
      [PASSED, false],
    ]);
    expect(ladder.rungs[1]?.passed?.file).toBe(`evals/chat/results/${PASSED}.json`);
  });
});

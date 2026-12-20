// The model ladders as an installation loads them (docs/plans/chat.md R269; docs/plans/archive/model-ladder.md R1, R3,
// R14): the tree a release writes at HEAD, by the same `git archive` arguments pack.mts runs (releaseArchiveArgs), holds
// what a load of `ladders/chat.json` and `ladders/coding.json` reads, so each loads there with its rung passed; and the
// choice of eval files itself on planted listings: every file of a passed ladder's eval but its results, the records its
// rungs cite and their check records, evals/README.md, and nothing of a ladder with no rung passed, nor of another eval;
// and the public export's manifest shipping every one of those files too.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Definitions } from '../../src/daemon/definitions/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { loadPackRoots } from '../../src/daemon/definitions/packs.js';
import { classify, readManifest } from '../../tools/oss/manifest.mjs';
import { HELD_BACK } from '../../tools/release/held-back.mjs';
import { EVALS_NOTE, LadderEvalsInvalid, ladderEvalFiles } from '../../tools/release/ladder-evals.mjs';
import { releaseArchiveArgs } from '../../tools/release/preconditions.mjs';

const REPO = join(import.meta.dirname, '..', '..');
/** `git`'s output bound, far above a listing of the tree or a ladder file. */
const GIT_BYTES = 67_108_864;
/** The archive and its extraction: about 47 MB of the tree at HEAD, a few seconds. */
const ARCHIVE_MS = 120_000;

/**
 * A rung's record or check record, directly under an eval's results/ or results/checks/: matches
 * "evals/chat/results/m.json" and "evals/x/results/checks/m.json", rejects "evals/x/results/run-1/answers.jsonl".
 * https://regex101.com/?regex=%5C%2Fresults%5C%2F(checks%5C%2F)%3F%5B%5E%2F%5D%2B%5C.json%24&testString=evals%2Fchat%2Fresults%2Fm.json%0Aevals%2Fx%2Fresults%2Fchecks%2Fm.json%0Aevals%2Fx%2Fresults%2Frun-1%2Fanswers.jsonl
 */
const RECORD = /\/results\/(checks\/)?[^/]+\.json$/;
/**
 * A file of the two shipped ladders' evals: matches "evals/chat/eval.json" and "evals/coding-team/score.ts", rejects
 * "evals/routing/run.ts".
 * https://regex101.com/?regex=%5Eevals%5C%2F(chat%7Ccoding-team)%5C%2F&testString=evals%2Fchat%2Feval.json%0Aevals%2Fcoding-team%2Fscore.ts%0Aevals%2Frouting%2Frun.ts
 */
const LADDER_EVAL = /^evals\/(chat|coding-team)\//;

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: GIT_BYTES, timeout: ARCHIVE_MS });

/** Every file under `dir`, relative to it, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? filesUnder(dir, path) : [path];
    })
    .sort(byCodeUnit);
}

describe("the shipped ladders load over the release's own tree (chat R269)", () => {
  let root = '';

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'asha-release-ladders-'));
    const archive = join(root, 'source.tar');
    const tree = join(root, 'tree');
    execFileSync('mkdir', [tree]);
    git(...releaseArchiveArgs(archive, HELD_BACK, git));
    execFileSync('tar', ['-xf', archive, '-C', tree], { timeout: ARCHIVE_MS });
    rmSync(archive);
  }, ARCHIVE_MS);

  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
  });

  ['chat', 'coding'].forEach((id) => {
    it(`loads ladders/${id}.json with every rung passed, as an installation does`, async () => {
      const tree = join(root, 'tree');
      const definitions = new Definitions(tree, await loadPackRoots(tree, new Map()));
      const ladder = await definitions.ladder(id);
      expect(ladder.rungs.length).toBeGreaterThan(0);
      expect(ladder.rungs.map((rung) => [rung.model, rung.passed !== null])).toEqual(
        ladder.rungs.map((rung) => [rung.model, true]),
      );
    });
  });

  it("holds of evals/ only the shipped ladders' eval files, their records and the folder's note", () => {
    const shipped = filesUnder(join(root, 'tree', 'evals')).map((path) => `evals/${path}`);
    expect(shipped).toContain(EVALS_NOTE);
    expect(shipped).toContain('evals/chat/eval.json');
    expect(shipped).toContain('evals/chat/results/qwen3.8-27b-q4_k_m.json');
    expect(shipped).toContain('evals/coding-team/eval.json');
    expect(shipped.filter((path) => path.includes('/results/') && !RECORD.test(path))).toEqual([]);
    expect(shipped.filter((path) => !LADDER_EVAL.test(path) && path !== EVALS_NOTE)).toEqual([]);
  });

  // The public export is built from tools/oss/manifest.json, not from the release's archive: a record or check a release
  // ships that the manifest leaves out loads the ladder differently in the export's clone (0.2.14's check record of R272).
  it("ships of evals/ in the public export all that a release ships, so the export's clone loads the ladders as it does", () => {
    const manifest = readManifest(REPO);
    const shipped = filesUnder(join(root, 'tree', 'evals')).map((path) => `evals/${path}`);
    expect(shipped).toContain('evals/chat/results/checks/qwen3.8-27b-q4_k_m.json');
    expect(shipped.filter((path) => classify(manifest, path) !== 'ship')).toEqual([]);
  });
});

describe('ladderEvalFiles: which eval files a release ships (chat R269)', () => {
  const ladder = (evalPath: string, rungs: readonly unknown[]): string => JSON.stringify({ eval: evalPath, rungs });
  const tracked = [
    EVALS_NOTE,
    'evals/a/eval.json',
    'evals/a/score.ts',
    'evals/a/cases/one.json',
    'evals/a/results/m1.json',
    'evals/a/results/checks/m1.json',
    'evals/a/results/m2.json',
    'evals/a/results/run-1/answers.jsonl',
    'evals/b/eval.json',
    'evals/b/results/m3.json',
    'evals/ab/eval.json',
    'ladders/README.md',
    'ladders/a.json',
    'ladders/b.json',
  ];
  const files: Readonly<Record<string, string>> = {
    'ladders/a.json': ladder('evals/a', [
      { model: 'm1', passed: { file: 'evals/a/results/m1.json', sha256: 'x' } },
      { model: 'm2', passed: null },
    ]),
    'ladders/b.json': ladder('evals/b', [{ model: 'm3', passed: null }]),
  };
  const read = (path: string): string => {
    const text = files[path];
    if (text === undefined) throw new Error(`read ${path}`);
    return text;
  };

  it("ships a passed ladder's eval but its results, the cited record and its check, and the note; no candidate's record, no other eval", () => {
    expect(ladderEvalFiles(tracked, read)).toEqual([
      'evals/README.md',
      'evals/a/cases/one.json',
      'evals/a/eval.json',
      'evals/a/results/checks/m1.json',
      'evals/a/results/m1.json',
      'evals/a/score.ts',
    ]);
  });

  it('ships the note alone when no ladder has a rung passed, and nothing when there is no note either', () => {
    const none: Readonly<Record<string, string>> = {
      ...files,
      'ladders/a.json': ladder('evals/a', [{ model: 'm1', passed: null }]),
    };
    expect(ladderEvalFiles(tracked, (path) => none[path] ?? '')).toEqual(['evals/README.md']);
    expect(ladderEvalFiles(['ladders/b.json'], read)).toEqual([]);
  });

  it('refuses a passed record that is not committed, and a ladder it cannot read, naming the file', () => {
    const missing = tracked.filter((path) => path !== 'evals/a/results/m1.json');
    expect(() => ladderEvalFiles(missing, read)).toThrow(
      new LadderEvalsInvalid('ladders/a.json: the record evals/a/results/m1.json of the rung m1 is not committed'),
    );
    expect(() => ladderEvalFiles(['ladders/a.json'], () => '{')).toThrow(LadderEvalsInvalid);
    expect(() => ladderEvalFiles(['ladders/a.json'], () => ladder('../x', []))).toThrow(
      new LadderEvalsInvalid('ladders/a.json: eval is not a folder under evals/'),
    );
  });
});

// The image team's critic on a model ladder (docs/plans/archive/image-generation.md R48 (l), A77, A78; the owner's answer
// `ladder` to `image-critic-bigger-model`, 2026-12-08): ladders/image-critic.json as A78 commits it, the 27B first and
// the 8B below it, earned by evals/image-critic alone — the A75 box set, every case at each of its repeats, the bar
// every placement item. The rung a launch of the team takes on either side of the 27B's threshold, the launch memory
// each rung needs, and the refusals when no rung has passed and when none fits, each through the definitions' own
// ladder load over the tree's catalogue, pack and recipes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BOX_CASES } from '../../evals/image-critic/boxes.js';
import { CriticEvalRefused, criticEvalPlan } from '../../evals/image-critic/plan.js';
import { Definitions, parseRecipe } from '../../src/daemon/definitions/index.js';
import { loadLadder, type ModelLadder } from '../../src/daemon/definitions/ladders.js';
import { hostEnvironments, recipeGrants } from '../../src/daemon/modules/host-catalogue.js';
import { chooseRung } from '../../src/daemon/modules/model-ladder.js';
import { parseEvalDescription } from '../../src/shared/eval-record.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { refusalWithNoOtherVm } from '../helpers/memory-rule.js';

const REPO = join(import.meta.dirname, '..', '..');
const PACK = join(REPO, 'modules', 'image_generation');
const LADDER_FILE = join(REPO, 'ladders', 'image-critic.json');
const G = 2 ** 30;
const BIG = 'qwen3.8-27b-q8_0';
const SMALL = 'qwen3-vl-8b-instruct-q4_k_m';
/** The VM the reference figures assume: colima at 8 GiB, no other VM. */
const COLIMA = 8;
const machine = (hwMemsizeBytes: number) => ({ hwMemsizeBytes, colimaGiB: COLIMA, otherVmsGiB: 0 });
/**
 * A tenth of a GiB in bytes, rounded up: a rung's budget is floored to a tenth after fixing float noise to six decimals
 * (model-ladder.ts's floorTenth), so the choice moves a tenth below a threshold, not a byte below it.
 */
const TENTH = 107_374_183;

const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const manifest = parseModuleManifest(
  json(join(PACK, 'module.json')),
  join(PACK, 'module.json'),
  'image_generation',
) as TeamPackManifest;
const definitions = new Definitions(REPO, [{ id: 'image_generation', manifest, dir: PACK }]);
/** The tree alone, whose catalogue a tree ladder's rungs are found in (model-ladder R1). */
const tree = new Definitions(REPO, []);
/**
 * ladders/image-critic.json as A78 commits it, read here by the definitions' own ladder load over the tree's catalogue
 * until then: the file lands in the commit that adds its rungs' passing records and switches the critic's recipe
 * (R48 (l) (3)), and a ladder in the tree before its small rung holds model-ladder R22's record would turn
 * tests/unit/model-ladder-records.test.ts red. A78 replaces this with `definitions.ladder('image-critic', critic.json)`.
 */
const LADDER_RAW = {
  id: 'image-critic',
  description:
    "The image team's critic's vision models, best first: a rung is earned by evals/image-critic alone, every placement item of the box set on the truth's side at every repeat.",
  eval: 'evals/image-critic',
  evalRuns: 48,
  minContextSize: 8192,
  rungs: [
    { model: 'qwen3.8-27b-q8_0', passed: null },
    { model: 'qwen3-vl-8b-instruct-q4_k_m', passed: null },
  ],
};
const loaded = (): Promise<ModelLadder> =>
  loadLadder({
    raw: LADDER_RAW,
    file: LADDER_FILE,
    name: 'image-critic',
    root: REPO,
    entryOf: async (model) => ({
      file: join(REPO, 'catalogue', `${model}.json`),
      entry: await tree.model(model),
    }),
  });

/** The ladder with every rung qualified, as two passing records would make it: the choice reads only that it passed. */
const qualified = (ladder: ModelLadder): ModelLadder => ({
  ...ladder,
  rungs: ladder.rungs.map((r) => ({
    ...r,
    passed: { file: `evals/image-critic/results/${r.model}.json`, sha256: '0'.repeat(64) },
    llamaServer: 'version: 0.7.0 (build 1, commit 0)',
  })),
});

/**
 * What a launch of the team holds that no ladder chose (model-ladder R4): the four other members' model once, and the
 * artist's host environment at its declared memory — read from the tree's recipes and pack, as the launch reads them.
 */
const teamMembers = (): { name: string; recipe: string }[] =>
  (json(join(PACK, 'team.json')) as { members: { name: string; recipe: string }[] }).members;

const fixed = async (): Promise<{ name: string; peakGiB: number }[]> => {
  // Every member of the pack's team.json but the critic, whose rung is the one chosen.
  const members = teamMembers()
    .filter((m) => m.name !== 'critic')
    .map((m) => parseRecipe(json(join(PACK, m.recipe)), join(PACK, m.recipe)));
  const models = [...new Set(members.flatMap((r) => (r.model === null ? [] : [r.model])))];
  const peaks = await Promise.all(
    models.map(async (id) => ({ name: id, peakGiB: (await definitions.chatModel(id)).serve.residentPeakGiB })),
  );
  const installed = new Map([['image_generation', { manifest, dir: PACK }]]);
  const envs = members.flatMap((r) => hostEnvironments(installed, recipeGrants(r)));
  return [...peaks, ...new Map(envs.map((e) => [e.name, e])).values()];
};

describe("the critic's model ladder, ladders/image-critic.json (R48 (l); A77, A78)", () => {
  it('the 27B first, the 8B below it, earned by evals/image-critic: the box set, sixteen cases three times, 28 items', async () => {
    const ladder = await loaded();
    expect([ladder.id, ladder.eval, ladder.evalRuns, ladder.minContextSize, ladder.file]).toEqual([
      'image-critic',
      'evals/image-critic',
      48,
      8192,
      LADDER_FILE,
    ]);
    expect(ladder.rungs.map((r) => [r.model, r.peakGiB])).toEqual([
      [BIG, 41],
      [SMALL, 19],
    ]);
    const evalFile = join(REPO, 'evals', 'image-critic', 'eval.json');
    expect(parseEvalDescription(json(evalFile), evalFile)).toEqual({
      recipes: ['modules/image_generation/critic.json'],
      cases: 16,
      repeats: 3,
      inputs: ['evals/image-correction/fixtures', 'images/image-generation-director/src'],
    });
    expect([BOX_CASES.length, BOX_CASES.flatMap((c) => Object.keys(c.truth)).length]).toEqual([16, 28]);
  });

  it("the launch's fixed residents: the members' 8B and the artist's images environment", async () => {
    expect(teamMembers().map((m) => m.name)).toEqual(['director', 'artist', 'analyst', 'writer', 'critic']);
    expect(await fixed()).toEqual([
      { name: SMALL, peakGiB: 19 },
      { name: 'image_generation/images', peakGiB: 27 },
    ]);
  });

  it('at 99 GiB, colima 8, the 27B: its budget exactly its 41 GiB, and the launch holds it, 4 + 8 + 19 + 41 + 27', async () => {
    const choice = chooseRung(qualified(await loaded()), machine(99 * G), await fixed());
    expect(choice).toEqual({
      ok: true,
      ladder: 'image-critic',
      model: BIG,
      rung: 1,
      rungs: 2,
      peakGiB: 41,
      budgetGiB: 41,
      skipped: [],
      forced: false,
      candidate: false,
      llamaServer: 'version: 0.7.0 (build 1, commit 0)',
      detail: `image-critic: ${BIG} (rung 1 of 2, 41 GiB of 41 GiB)`,
    });
    const team = [...(await fixed()), { name: BIG, peakGiB: 41 }];
    expect(refusalWithNoOtherVm(team, COLIMA, 99 * G)).toBeUndefined();
    expect(refusalWithNoOtherVm(team, COLIMA, 99 * G - 1)).toBe(
      `the launch would hold 95 GiB resident (${SMALL} 19 GiB, image_generation/images 27 GiB, ${BIG} 41 GiB, colima 8 GiB), over the machine's 98.99999999906868 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
  });

  it('a tenth under 99 GiB, the 8B, the 27B skipped needing 41: its server the members’ own, the launch 58 GiB', async () => {
    const choice = chooseRung(qualified(await loaded()), machine(99 * G - TENTH), await fixed());
    expect(choice).toEqual({
      ok: true,
      ladder: 'image-critic',
      model: SMALL,
      rung: 2,
      rungs: 2,
      peakGiB: 19,
      // The members' server is the rung's: not counted twice (98.9 less 4, 8 and the images' 27).
      budgetGiB: 59.9,
      skipped: [{ model: BIG, why: 'needs 41 GiB' }],
      forced: false,
      candidate: false,
      llamaServer: 'version: 0.7.0 (build 1, commit 0)',
      detail: `image-critic: ${SMALL} (rung 2 of 2, 19 GiB of 59.9 GiB); skipped ${BIG} (needs 41 GiB)`,
    });
    const team = await fixed();
    expect(refusalWithNoOtherVm(team, COLIMA, 99 * G - TENTH)).toBeUndefined();
    expect(refusalWithNoOtherVm(team, COLIMA, 58 * G)).toBeUndefined();
    expect(refusalWithNoOtherVm(team, COLIMA, 58 * G - 1)).toBe(
      `the launch would hold 54 GiB resident (${SMALL} 19 GiB, image_generation/images 27 GiB, colima 8 GiB), over the machine's 57.99999999906868 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
  });

  it('at 58 GiB the 8B at exactly its 19; a tenth less, no rung fits, naming the least and the budget', async () => {
    const ladder = qualified(await loaded());
    expect(chooseRung(ladder, machine(58 * G), await fixed())).toEqual({
      ok: true,
      ladder: 'image-critic',
      model: SMALL,
      rung: 2,
      rungs: 2,
      peakGiB: 19,
      budgetGiB: 19,
      skipped: [{ model: BIG, why: 'needs 41 GiB' }],
      forced: false,
      candidate: false,
      llamaServer: 'version: 0.7.0 (build 1, commit 0)',
      detail: `image-critic: ${SMALL} (rung 2 of 2, 19 GiB of 19 GiB); skipped ${BIG} (needs 41 GiB)`,
    });
    expect(chooseRung(ladder, machine(58 * G - TENTH), await fixed())).toEqual({
      ok: false,
      file: LADDER_FILE,
      detail: `no rung of model ladder image-critic fits this machine: ${SMALL}, the least of them, needs 19 GiB resident and this launch has 18.9 GiB for it (57.89999999944121 GiB less the system's 4, colima's 8, image_generation/images 27 GiB)`,
      needsGiB: 19,
      hasGiB: 18.9,
    });
  });

  it('with no rung qualified, every launch is refused, on the studio too, naming the eval', async () => {
    const ladder = await loaded();
    const unqualified = { ...ladder, rungs: ladder.rungs.map((r) => ({ ...r, passed: null, llamaServer: null })) };
    expect(chooseRung(unqualified, machine(512 * G), await fixed())).toEqual({
      ok: false,
      file: LADDER_FILE,
      detail: 'model ladder image-critic has no rung that has passed evals/image-critic',
    });
  });
});

describe("the eval run's plan (evals/image-critic/plan.ts)", () => {
  const facts = {
    rungs: [BIG, SMALL],
    recipeLadder: 'image-critic',
    caseIds: BOX_CASES.map((c) => c.id),
    repeats: 3,
  };

  it('the whole eval writes the record: every case of the set, at eval.json’s repeats', () => {
    expect(criticEvalPlan({ IMAGE_CRITIC_RUNG: SMALL }, facts)).toEqual({
      model: SMALL,
      cases: BOX_CASES.map((c) => c.id),
      repeats: 3,
      writes: 'record',
    });
  });

  it('chosen cases or other repeats are a diagnostic pass, which writes none; eval.json’s own repeats too, with cases', () => {
    expect(
      criticEvalPlan({ IMAGE_CRITIC_RUNG: BIG, IMAGE_CRITIC_EVAL_CASES: 'ball-888886e77-b2-right, ufo-b18' }, facts),
    ).toEqual({ model: BIG, cases: ['ball-888886e77-b2-right', 'ufo-b18'], repeats: 3, writes: 'none' });
    expect(criticEvalPlan({ IMAGE_CRITIC_RUNG: BIG, IMAGE_CRITIC_EVAL_REPEATS: '1' }, facts)).toEqual({
      model: BIG,
      cases: BOX_CASES.map((c) => c.id),
      repeats: 1,
      writes: 'none',
    });
    expect(criticEvalPlan({ IMAGE_CRITIC_RUNG: BIG, IMAGE_CRITIC_EVAL_REPEATS: '3' }, facts)).toEqual({
      model: BIG,
      cases: BOX_CASES.map((c) => c.id),
      repeats: 3,
      writes: 'record',
    });
  });

  it('refuses, naming every problem: no rung, a recipe not on the ladder, an unknown or repeated case, bad repeats', () => {
    expect(() =>
      criticEvalPlan(
        { IMAGE_CRITIC_EVAL_CASES: 'ufo-b18,nope,ufo-b18', IMAGE_CRITIC_EVAL_REPEATS: '0' },
        { ...facts, recipeLadder: null },
      ),
    ).toThrow(
      new CriticEvalRefused([
        `IMAGE_CRITIC_RUNG must name a rung of ladders/image-critic.json: ${BIG} or ${SMALL}`,
        'modules/image_generation/critic.json names no model ladder, not image-critic, so rung=image-critic:<model> launches nothing',
        'IMAGE_CRITIC_EVAL_CASES names no case of the box set: nope',
        'IMAGE_CRITIC_EVAL_CASES names a case twice: ufo-b18',
        'IMAGE_CRITIC_EVAL_REPEATS must be a positive whole number, not "0"',
      ]),
    );
    expect(() =>
      criticEvalPlan({ IMAGE_CRITIC_RUNG: 'qwen3-8b-q4_k_m' }, { ...facts, recipeLadder: 'coding' }),
    ).toThrow(
      `the critic's ladder eval cannot start:\n- IMAGE_CRITIC_RUNG qwen3-8b-q4_k_m is no rung of ladders/image-critic.json: ${BIG} or ${SMALL}\n- modules/image_generation/critic.json names model ladder coding, not image-critic, so rung=image-critic:<model> launches nothing`,
    );
  });
});

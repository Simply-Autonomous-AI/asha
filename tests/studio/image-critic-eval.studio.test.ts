// The critic's ladder eval on the studio (docs/plans/archive/image-generation.md R48 (l), A77, A78; evals/image-critic/): the real
// image_generation team launched on one rung of ladders/image-critic.json (`rung=image-critic:<model>`, model-ladder
// R9), the box set's pictures (A75) put at its channel root under the names their consults give, and each case sent to
// the critic as the director's own look consult, one message each, at each of eval.json's repeats; its answer read by
// the director's own boxesOf and placedAt and scored against the truth (evals/image-critic/boxes.ts). Then each run's
// answer and score under evals/image-critic/results/runs/<commit>-<model>/results.json, written to a run-unique folder
// and promoted (PRINCIPLES §13), and — the whole eval at every run passed — the rung's record,
// evals/image-critic/results/<model>.json, through model-ladder R14's writer; the bar every item of every run (R33).
// Only the chat models load: no case calls generate or edit. Run on the studio, under its GPU lock, from a clean tree
// whose critic recipe names the ladder:
// IMAGE_CRITIC_RUNG=<model> npm run eval:studio -- image-critic-eval
// IMAGE_CRITIC_EVAL_CASES, or IMAGE_CRITIC_EVAL_REPEATS other than eval.json's, make it a diagnostic pass, which writes
// no record (evals/image-critic/plan.ts).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BOX_CASES, SOURCE_FILES, accuracy, boxScore, type BoxScore } from '../../evals/image-critic/boxes.js';
import { criticEvalPlan } from '../../evals/image-critic/plan.js';
import { RESULTS_PATHS } from '../../evals/patterns/selection.js';
import { readVmAllocations } from '../../src/daemon/container-runtime/index.js';
import { ASHA_VM_PROFILE } from '../../src/daemon/container-runtime/vm.js';
import { parseCatalogueEntry, parseRecipe } from '../../src/daemon/definitions/index.js';
import { entryIdentity, ladderRungModels } from '../../src/daemon/definitions/ladders.js';
import { llamaServerVersionOnce } from '../../src/daemon/modules/model-ladder.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { parseEvalDescription, writeEvalRecord, type EvalRun } from '../../src/shared/eval-record.js';
import { REPO, agentSuite, parseTranscript, type AgentSuite } from '../agents/support.js';
import { putChannelFile } from '../agents/image-generation-support.js';

/** One case's bound: the critic's own message bound (its recipe), and a minute more. */
const MEMBER_MS = 900_000;
const MINUTE_MS = 60_000;
const CASE_MS = MEMBER_MS + MINUTE_MS;
const STDERR_TAIL = 2000;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
/** The tree's git, bounded. */
const GIT_MS = 30_000;
const GIB = 1_073_741_824;
const JSON_INDENT = 2;
const MS_PER_S = 1000;
const LADDER = 'image-critic';
const EVAL_PATH = 'evals/image-critic';
const FIXTURES = join(REPO, 'evals', 'image-correction', 'fixtures');
const CRITIC = 'critic-1';

const recipeFile = join(REPO, 'modules', 'image_generation', 'critic.json');
const description = parseEvalDescription(
  JSON.parse(readFileSync(join(REPO, EVAL_PATH, 'eval.json'), 'utf8')) as unknown,
  join(REPO, EVAL_PATH, 'eval.json'),
);
const PLAN = criticEvalPlan(process.env, {
  rungs: await ladderRungModels([REPO], LADDER),
  recipeLadder: parseRecipe(JSON.parse(readFileSync(recipeFile, 'utf8')) as unknown, recipeFile).modelLadder,
  caseIds: BOX_CASES.map((c) => c.id),
  repeats: description.repeats,
});
const MODEL = PLAN.model;
const CASES = BOX_CASES.filter((c) => PLAN.cases.includes(c.id));

const treeGit = (args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd: REPO, encoding: 'utf8', timeout: GIT_MS }).trim();
const commit = treeGit(['rev-parse', 'HEAD']);
/** The tree's change from its commit, outside the results folders, which a record from a dirty tree is refused for. */
const status = treeGit([
  'status',
  '--porcelain',
  '--',
  '.',
  ...[...RESULTS_PATHS, `${EVAL_PATH}/results/`].map((p) => `:!${p}`),
]);

let suite: AgentSuite;
let work: string;
const runs: EvalRun[] = [];
const scores: (BoxScore & { readonly repeat: number; readonly seconds: number })[] = [];

beforeAll(async () => {
  suite = await agentSuite('image-critic-eval', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-critic-'));
  const launch = await suite.asha(['--launch', 'team=image_generation', `rung=${LADDER}:${MODEL}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  expect(launch.stdout + launch.stderr, 'the launch said the forced rung').toContain(`${LADDER}: ${MODEL} (rung `);
  const files = [...BOX_CASES.map((c): readonly [string, string] => [c.file, c.at]), ...SOURCE_FILES];
  const unique = [...new Map(files.map(([file, at]) => [at, file])).entries()];
  await Promise.all(unique.map(([at, file]) => putChannelFile(suite, join(FIXTURES, file), at)));
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** What R14's record binds a pass to: the entry, the serving llama.cpp, the machine. */
async function servingFacts(): Promise<{
  readonly entry: Awaited<ReturnType<typeof entryIdentity>>;
  readonly llamaServer: string;
  readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
}> {
  const file = join(REPO, 'catalogue', `${MODEL}.json`);
  const parsed = parseCatalogueEntry(JSON.parse(readFileSync(file, 'utf8')), file);
  // Both rungs are served by the stock llama-server (neither entry names an engine build): refused here if one does.
  if (parsed.kind === 'chat' && parsed.engine !== undefined)
    throw new Error(`${MODEL} names the engine ${parsed.engine}: this runner reads the stock llama-server only`);
  const runner = new ExecCommandRunner();
  const llama = await llamaServerVersionOnce(runner)();
  if (!llama.ok) throw new Error(`llama-server's version cannot be read: ${llama.reason}`);
  const vm = await readVmAllocations(runner, ASHA_VM_PROFILE);
  return {
    entry: await entryIdentity({ file, entry: parsed }),
    llamaServer: llama.line,
    machine: { memoryGiB: totalmem() / GIB, colimaGiB: vm.allocatedGiB },
  };
}

describe(`the critic's ladder eval (evals/image-critic) on ${MODEL}, ${String(PLAN.repeats)} repeats`, () => {
  CASES.flatMap((c) => Array.from({ length: PLAN.repeats }, (_, i) => [c, i + 1] as const)).forEach(([c, repeat]) => {
    it(
      `${c.id}, repeat ${String(repeat)}: each placed thing's box on the truth's side of the bounds`,
      async (context) => {
        suite.begin(context, {
          id: `${c.id}-${String(repeat)}`,
          title: `${c.id} (repeat ${String(repeat)}): the critic's boxes on ${c.file}`,
          agents: [CRITIC],
          expectation: 'The critic gives a BOX line per item, each placed thing on the side the truth is.',
        });
        const started = Date.now();
        const sent = await suite.send(context, [`to=${CRITIC}`, 'user=alice', `message=${c.consult}`], CASE_MS, {
          cwd: work,
        });
        const ms = Date.now() - started;
        const replied =
          sent.code === 0 &&
          parseTranscript(sent.stderr, suite.channel).some(
            (e) => e.type === 'output' && e.from === CRITIC && e.to === 'alice',
          );
        const score = boxScore(c, replied ? sent.stdout.trim() : '');
        runs.push({ case: c.id, repeat, passed: replied && score.passed, ms });
        scores.push({ ...score, repeat, seconds: ms / MS_PER_S });
        expect(sent.code, `${c.id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
        if (!replied) throw new Error(`${c.id}: the critic gave alice no output\n${sent.stderr}`);
        expect(score.items.filter((i) => !i.right).map((i) => i.item)).toEqual([]);
      },
      CASE_MS,
    );
  });

  it(
    `writes ${EVAL_PATH}/results/runs/<commit>-${MODEL}/results.json, and the rung's record at every run passed`,
    async () => {
      // The answers first, so a run that failed leaves the others' on the record.
      const final = join(REPO, EVAL_PATH, 'results', 'runs', `${commit}-${MODEL}`);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify({ commit, dirty: status !== '', status, model: MODEL, plan: PLAN, accuracy: accuracy(scores), runs, scores }, null, JSON_INDENT)}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
      expect(
        runs.map((r) => `${r.case} ${String(r.repeat)}`),
        'every run answered',
      ).toEqual(CASES.flatMap((c) => Array.from({ length: PLAN.repeats }, (_, i) => `${c.id} ${String(i + 1)}`)));
      expect(runs.filter((r) => !r.passed).map((r) => `${r.case} repeat ${String(r.repeat)}`)).toEqual([]);
      if (PLAN.writes === 'none') return;
      const written = await writeEvalRecord({
        root: REPO,
        evalPath: EVAL_PATH,
        ...(await servingFacts()),
        tree: { commit, dirty: status !== '' },
        allowDirty: false,
        ranAt: new Date(),
        runs,
      });
      expect([written.record.passed, written.record.dirty]).toEqual([
        `${String(description.cases * description.repeats)}/${String(description.cases * description.repeats)}`,
        false,
      ]);
    },
    MINUTE_MS,
  );
});

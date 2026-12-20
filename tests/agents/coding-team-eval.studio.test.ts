// The coding team's eval (docs/plans/archive/coding-team.md R30; A30), run once per rung on the studio through asha's own
// model server: CODING_TEAM_RUNG=<model> npx vitest run --config vitest.studio.config.mts
// tests/agents/coding-team-eval.studio.test.ts. The plan named tests/eval/coding-team.test.ts under
// vitest.eval.config.mts; the gate's eval step runs every file of that config (tools/gate/steps.mts), and R30 keeps the
// eval out of the gate, so it is here, a studio file outside tests/studio/ as coding-agent A17's is, by the owner's
// answer (b) to `resource-scheduler-sandbox-test-location` (the lead's call, its Answered entry). Each of R30's five
// cases is run three times, one fresh demo repository (R28) and one launch a run, the launch carrying
// `rung=coding:<model>` (model-ladder R9), the task sent to the director; each run is scored by evals/coding-team/
// score.ts — the result line, the fast-forward, the hidden test or the coverage run on the tip in a scoring container
// with no network, AGENTS.md's rules, the record's findings, R29's host invariants and no egress. At 15 of 15 it
// writes evals/coding-team/results/<model>.json through model-ladder R14's writer, which makes the model a rung once
// the ladder names the record (R3); below that it writes nothing and fails, naming each failed run. It refuses to start
// — loudly, at collection — without CODING_TEAM_RUNG, ladders/coding.json, the pack's module.json, or with a model that
// is no rung of the ladder (score.ts's evalReadiness). On the studio only, never on the dev Mac.
// CODING_TEAM_EVAL_CASES and CODING_TEAM_EVAL_REPEATS make it a diagnostic pass of chosen cases, which writes no record
// (score.ts's evalSelection). CODING_TEAM_EVAL_PROGRESS=<absolute path> appends each run's reply and score to that
// file as the run ends, flushed before the next starts (run.sh sets it to <records>/progress.jsonl; the studio's
// a30guard.sh reads it), and CODING_TEAM_EVAL_STOP_ON_FAIL=1 skips every run after a failed one, so the file ends at
// once (./coding-team-eval-progress.ts; the lead, 2026-11-28). Neither changes the record or its 15-of-15 rule.
// Every case once (CODING_TEAM_EVAL_REPEATS=1, no CODING_TEAM_EVAL_CASES) is the re-qualification check after a team
// change (model-ladder R14a; the owner's answer (a) to `coding-team-requalify-after-change`, 2026-11-29): it writes
// evals/coding-team/results/checks/<model>.json, passed or failed, which the ladder's load reads (R3).

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import {
  CODING_TEAM_CASES,
  evalReadiness,
  evalSelection,
  scoreRun,
  type EvalCase,
} from '../../evals/coding-team/score.js';
import { RESULTS_PATHS } from '../../evals/patterns/selection.js';
import { readVmAllocations } from '../../src/daemon/container-runtime/index.js';
import { ASHA_VM_PROFILE } from '../../src/daemon/container-runtime/vm.js';
import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { llamaServerVersionOnce } from '../../src/daemon/modules/model-ladder.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { evalListings, parseEvalDescription, writeEvalRecord, type EvalRun } from '../../src/shared/eval-record.js';
import { CHECK_REPEATS, writeCheckRecord } from '../../src/shared/eval-check-record.js';
import { imageTags, unitFile, writeUnitRecord } from '../../evals/coding-team/units.js';
import { CLI_MS, LAUNCH_MS, caseMs, runMs } from './coding-team-eval-bounds.js';
import {
  appendProgress,
  progressPath,
  replyLine,
  runPlan,
  scoredLine,
  skipReason,
  stopOnFail,
} from './coding-team-eval-progress.js';
import { DIRECTOR, TEAM, observe, packState, rig } from './coding-team-eval-support.js';
import { REPO, agentSuite, type AgentSuite } from './support.js';

const RUNG = process.env['CODING_TEAM_RUNG'];
const problems = evalReadiness(RUNG, packState());
if (problems.length > 0) throw new Error(`the coding team's eval cannot start:\n- ${problems.join('\n- ')}`);
const MODEL = RUNG ?? '';
/**
 * The run's cases and repeats: the eval (every case three times), or a diagnostic pass chosen by
 * CODING_TEAM_EVAL_CASES and CODING_TEAM_EVAL_REPEATS, which never writes the record (score.ts's evalSelection).
 */
const SELECTION = evalSelection(process.env);
/** Where each run's reply and score are appended as it ends, or null (CODING_TEAM_EVAL_PROGRESS). */
const PROGRESS = progressPath(process.env);
/** Every run after a failed one is skipped, not launched (CODING_TEAM_EVAL_STOP_ON_FAIL=1). */
const STOP_ON_FAIL = stopOnFail(process.env);

const EVAL_PATH = 'evals/coding-team';
const LADDER = 'coding';
const USER = 'sam';
/** R30's repeats of each case, or the diagnostic pass's. */
const REPEATS = SELECTION.repeats;
/** One run's task, and one case run's test bound (tests/agents/coding-team-eval-bounds.ts, which lock.sh reads). */
const RUN_MS = runMs();
const CASE_MS = caseMs();
/** The tree's git, bounded. */
const GIT_MS = 30_000;
/** A GiB, for the machine's figure. */
const GIB = 1_073_741_824;

let suite: AgentSuite;
const made: string[] = [];
/** Every case run, in order, as R14's record holds them. */
const runs: EvalRun[] = [];
/** Each failed run's rules, for the last test's message. */
const failed: string[] = [];

beforeAll(async () => {
  suite = await agentSuite('coding-team-eval', 'ct-eval');
});

afterAll(async () => {
  await suite.finish();
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

/** One case run: a fresh repository set as the folder, the launch on the rung, the task, the score and the stop. */
async function caseRun(context: TestContext, evalCase: EvalCase, repeat: number): Promise<string[]> {
  const channel = `ct-eval-${evalCase.id}-${String(repeat)}`;
  const r = await rig({
    suite,
    channel,
    made,
    setFolder: (folder) => ['--set-folder', `team=${TEAM}`, `path=${folder}`],
  });
  const from = new Date().toISOString();
  const launched = await suite.send(
    context,
    ['--launch', `team=${TEAM}`, `channel=${channel}`, `rung=${LADDER}:${MODEL}`, '--accept-all-licenses'],
    LAUNCH_MS,
  );
  if (launched.code !== 0) return [`the launch exited ${String(launched.code)}: ${launched.stderr}`];
  const run = await suite.send(
    context,
    [`user=${USER}`, `channel=${channel}`, `to=${DIRECTOR}`, `message=${evalCase.task}`],
    RUN_MS,
  );
  const to = new Date().toISOString();
  if (PROGRESS !== null && run.code === 0)
    appendProgress(PROGRESS, replyLine({ case: evalCase.id, repeat, reply: run.stdout, at: new Date() }));
  const failures =
    run.code === 0
      ? scoreRun(evalCase.id, await observe({ rig: r, reply: run.stdout, home: suite.home, evalCase, from, to }))
      : [`the task's command exited ${String(run.code)}: ${run.stderr}`];
  const stopped = await suite.asha(['--stop', `channel=${channel}`], CLI_MS);
  if (stopped.code !== 0) failures.push(`--stop channel=${channel} exited ${String(stopped.code)}: ${stopped.stderr}`);
  suite.prove(context, [
    { claim: `${evalCase.id} repeat ${String(repeat)}`, evidence: failures.join('; ') || 'passed' },
  ]);
  return failures;
}

/** git in the tree, for the record's commit and whether the tree is dirty (R14). */
const treeGit = (args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd: REPO, encoding: 'utf8', timeout: GIT_MS }).trim();

describe(`the coding team's eval on ${MODEL} (coding-team R30, A30; model-ladder R9, R14)`, () => {
  const plan = runPlan(SELECTION, CODING_TEAM_CASES);
  plan.forEach(({ evalCase, repeat }) => {
    it(
      `${evalCase.id}, repeat ${String(repeat)}`,
      async (context) => {
        const skip = skipReason(STOP_ON_FAIL, failed);
        if (skip !== null) {
          context.skip(skip);
          return;
        }
        suite.begin(context, {
          id: `${evalCase.id}-${String(repeat)}`,
          title: `${evalCase.id}: "${evalCase.task}"`,
          agents: [DIRECTOR],
          expectation: "R30's pass rule for its case, R29's host invariants, no network call",
        });
        const started = Date.now();
        let failures: string[];
        let thrown: { readonly error: unknown } | null = null;
        try {
          failures = await caseRun(context, evalCase, repeat);
        } catch (error) {
          failures = [`the run threw before it was scored: ${error instanceof Error ? error.message : String(error)}`];
          thrown = { error };
        }
        const ms = Date.now() - started;
        runs.push({ case: evalCase.id, repeat, passed: failures.length === 0, ms });
        if (failures.length > 0) failed.push(`${evalCase.id} repeat ${String(repeat)}: ${failures.join('; ')}`);
        if (PROGRESS !== null) {
          try {
            appendProgress(PROGRESS, scoredLine({ case: evalCase.id, repeat, failures, ms, at: new Date() }));
          } catch (error) {
            // The guard and stop-on-fail read this file: a line not written fails the run, and stops the rest.
            failed.push(`${evalCase.id} repeat ${String(repeat)}: ${String(error)}`);
            throw error;
          }
        }
        if (thrown !== null) throw thrown.error;
        expect(failures).toEqual([]);
      },
      CASE_MS,
    );
  });

  it.runIf(SELECTION.writes === 'none')('a diagnostic pass writes no results record', () => {
    expect(failed, 'the pass made, its failed runs').toEqual([]);
    expect(runs).toHaveLength(SELECTION.cases.length * REPEATS);
  });

  // A30 in units (the owner, 2026-11-29): one case three times writes its unit record at 3 of 3, which the combiner
  // (tools/coding-team/combine-a30.mts) joins with the other four into R14's record.
  it.runIf(SELECTION.writes === 'unit')(
    `writes ${EVAL_PATH}/results/units/${MODEL}/<case>.json at 3 of 3, and nothing below`,
    async () => {
      expect(failed, 'a unit with fewer than 3 passes writes no record').toEqual([]);
      const [id] = SELECTION.cases;
      if (id === undefined || SELECTION.cases.length !== 1) throw new Error('a unit is one case');
      expect(runs).toHaveLength(REPEATS);
      const facts = await servingFacts();
      const description = parseEvalDescription(
        JSON.parse(readFileSync(join(REPO, EVAL_PATH, 'eval.json'), 'utf8')) as unknown,
        join(REPO, EVAL_PATH, 'eval.json'),
      );
      const listings = await evalListings(REPO, EVAL_PATH, description, (p) => new Error(p));
      const file = await writeUnitRecord(
        REPO,
        {
          case: id,
          model: MODEL,
          commit: facts.tree.commit,
          entry: facts.entry,
          llamaServer: facts.llamaServer,
          machine: facts.machine,
          ...listings,
          images: imageTags(readFileSync(join(suite.home, 'logs', 'daemon.jsonl'), 'utf8')),
          ranAt: new Date().toISOString(),
          runs,
        },
        { dirty: facts.tree.dirty },
      );
      expect(file).toBe(unitFile(REPO, MODEL, id));
    },
  );

  /** What R14's record and a unit record bind a pass to: the entry, the serving llama.cpp, the machine, the tree. */
  async function servingFacts(): Promise<{
    readonly entry: Awaited<ReturnType<typeof entryIdentity>>;
    readonly llamaServer: string;
    readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
    readonly tree: { readonly commit: string; readonly dirty: boolean };
  }> {
    const file = join(REPO, 'catalogue', `${MODEL}.json`);
    const parsedEntry = parseCatalogueEntry(JSON.parse(readFileSync(file, 'utf8')), file);
    const entry = await entryIdentity({ file, entry: parsedEntry });
    const runner = new ExecCommandRunner();
    // The binary that served the rung (model-ladder R14, ML-C1): the entry's engine build in the suite's home when it
    // names one, at the engine store's folder `<home>/engines/<id>-<first 12 of commit>`; else the stock one.
    const engineId = parsedEntry.kind === 'chat' ? parsedEntry.engine : undefined;
    const engineCommit =
      engineId === undefined
        ? undefined
        : (JSON.parse(readFileSync(join(REPO, 'engines', `${engineId}.json`), 'utf8')) as { commit: string }).commit;
    const binary =
      engineId === undefined || engineCommit === undefined
        ? undefined
        : join(suite.home, 'engines', `${engineId}-${engineCommit.slice(0, 12)}`, 'bin', 'llama-server');
    const llama = await llamaServerVersionOnce(runner)(binary);
    if (!llama.ok) throw new Error(`llama-server's version cannot be read: ${llama.reason}`);
    const vm = await readVmAllocations(runner, ASHA_VM_PROFILE);
    // The eval's own results folder is outside R14's listings, and a unit's record lands there before the next unit
    // runs, so it never makes the tree dirty.
    const status = treeGit([
      'status',
      '--porcelain',
      '--',
      '.',
      ...[...RESULTS_PATHS, `${EVAL_PATH}/results/`].map((p) => `:!${p}`),
    ]);
    return {
      entry,
      llamaServer: llama.line,
      machine: { memoryGiB: totalmem() / GIB, colimaGiB: vm.allocatedGiB },
      tree: { commit: treeGit(['rev-parse', 'HEAD']), dirty: status !== '' },
    };
  }

  it.runIf(SELECTION.writes === 'record')(
    `writes ${EVAL_PATH}/results/${MODEL}.json through R14's writer at 15 of 15, and nothing below`,
    async () => {
      expect(failed, 'a run with fewer than 15 passes writes no record').toEqual([]);
      expect(runs).toHaveLength(CODING_TEAM_CASES.length * REPEATS);
      const facts = await servingFacts();
      const written = await writeEvalRecord({
        root: REPO,
        evalPath: EVAL_PATH,
        ...facts,
        allowDirty: false,
        ranAt: new Date(),
        runs,
      });
      expect([written.record.passed, written.record.dirty, written.record.cases, written.record.repeats]).toEqual([
        '15/15',
        false,
        CODING_TEAM_CASES.length,
        REPEATS,
      ]);
    },
  );

  // The re-qualification check (model-ladder R14a): every case once writes its record whether it passed or not, so a
  // failed check blocks the rung at the ladder's load (R3) and a passing one clears its "changed since qualified".
  it.runIf(
    SELECTION.writes === 'none' && REPEATS === CHECK_REPEATS && SELECTION.cases.length === CODING_TEAM_CASES.length,
  )(`writes ${EVAL_PATH}/results/checks/${MODEL}.json, passed or failed, from every case once`, async () => {
    expect(runs).toHaveLength(CODING_TEAM_CASES.length);
    const written = await writeCheckRecord({
      root: REPO,
      evalPath: EVAL_PATH,
      ...(await servingFacts()),
      allowDirty: false,
      ranAt: new Date(),
      runs,
    });
    expect([written.record.cases, written.record.repeats, written.record.dirty]).toEqual([
      CODING_TEAM_CASES.length,
      CHECK_REPEATS,
      false,
    ]);
    expect(failed, 'the check, its failed runs').toEqual([]);
  });
});

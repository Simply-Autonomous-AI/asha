// The writer's choices on the studio with the real model (docs/plans/archive/image-team-decides.md A12; evals/image-choice/):
// each of the sixteen cases' consults, the director's own text, sent to the real image_generation team's writer, one
// message each, and its answer scored from its text alone: which model a first picture starts on, given what the team's
// notes count, and which correction follows a look. Only the team's chat models load: no case calls generate or edit.
//
// Until step 9 gives the pack's prompt its RUNG: sentences, the two halves run apart (the plan's step 8):
//   npm run eval:studio -- image-choice -t "a correction"
//   ASHA_IMAGE_CHOICE_DRAFT=1 npm run eval:studio -- image-choice -t "a first picture"
// the second on a copy of the suite pack's team with the pack's own writer, its prompt changed by evals/image-choice/writer-draft.json
// alone, so the pack itself says nothing the team does not do yet. After step 9, whole: npm run eval:studio -- image-choice
//
// What was answered goes to evals/image-choice/results/<commit>[-draft-<sha256>][-<n>-of-16]/results.json, each case's consult,
// answer and score, written to a run-unique folder and promoted (PRINCIPLES §13), passed or not. The bar is every case.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DRAFT_PACK, draftPack } from '../../evals/image-choice/draft-pack.js';
import {
  casesOf,
  consultOf,
  draftedPrompt,
  laddersOf,
  scoreOf,
  type ChoiceCase,
  type ChoiceScore,
} from '../../evals/image-choice/score.js';
import { RESULTS_PATHS } from '../../evals/patterns/selection.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { REPO, agentSuite, parseTranscript, type AgentSuite } from '../agents/support.js';

const EVAL_PATH = 'evals/image-choice';
const PACK = 'image_generation';
/** One case's bound: the writer's own message bound (its recipe), and a minute more. */
const WRITER_MS = 300_000;
const MINUTE_MS = 60_000;
const CASE_MS = WRITER_MS + MINUTE_MS;
const STDERR_TAIL = 2000;
const INSTALL_MS = 900_000;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const JSON_INDENT = 2;
/** How much of a draft's sha256 its record's folder is named by. */
const SHA_SHOWN = 8;

const json = (...path: readonly string[]): unknown => JSON.parse(readFileSync(join(REPO, ...path), 'utf8'));
const CASES = casesOf(json('evals', 'image-choice', 'cases.json'));
const LADDERS = laddersOf(json('modules', PACK, 'module.json'));
/** Whether the writer answers from the draft prompt (evals/image-choice/writer-draft.json), not the pack's. */
const DRAFT = process.env['ASHA_IMAGE_CHOICE_DRAFT'] === '1';

const git = (args: readonly string[]): string => execFileSync('git', [...args], { cwd: REPO, encoding: 'utf8' }).trim();
const commit = git(['rev-parse', 'HEAD']);
const status = git([
  'status',
  '--porcelain',
  '--',
  '.',
  ...[...RESULTS_PATHS, `${EVAL_PATH}/results/`].map((p) => `:!${p}`),
]);

let suite: AgentSuite;
let work: string;
/** The prompt the writer answered from: the pack's, or the draft's. */
let prompt: string;
const scores: ChoiceScore[] = [];

beforeAll(async () => {
  suite = await agentSuite('image-choice', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-choice-'));
  const pack = (json('modules', PACK, 'writer.json') as { readonly prompt: string }).prompt;
  prompt = DRAFT ? draftedPrompt(pack, json('evals', 'image-choice', 'writer-draft.json')) : pack;
  if (DRAFT) {
    const dir = await draftPack({ modules: join(REPO, 'modules'), into: work, prompt });
    const install = await suite.asha(['--install-module', `path=${dir}`, '--yes'], INSTALL_MS);
    expect(install.code, `${install.stdout}\n${install.stderr}`).toBe(0);
  }
  // The copy is no module of the tree, whose licences the suite's home agreed to: its launch agrees to its own.
  const team = DRAFT ? [`team=${DRAFT_PACK}`, '--accept-all-licenses'] : [`team=${PACK}`];
  const launch = await suite.asha(['--launch', ...team], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  if (DRAFT) {
    const installed = join(harnessPaths({ ASHA_HOME: suite.home }).modulesDir, DRAFT_PACK, 'writer.json');
    const { prompt: served } = JSON.parse(await readFile(installed, 'utf8')) as { readonly prompt: string };
    expect(served, 'the launched writer’s prompt is the draft’s').toBe(prompt);
  }
}, SETUP_MS);

/** The run's record, whatever it scored: a red run is read from it too. */
async function record(): Promise<void> {
  if (scores.length === 0) return;
  const part = scores.length === CASES.length ? '' : `-${String(scores.length)}-of-${String(CASES.length)}`;
  // A draft's tries may share a commit: each has the sha256 of its prompt in its name, so no try replaces another's.
  const draft = DRAFT ? `-draft-${createHash('sha256').update(prompt).digest('hex').slice(0, SHA_SHOWN)}` : '';
  const final = join(REPO, EVAL_PATH, 'results', `${commit}${draft}${part}`);
  const staging = `${final}.partial-${String(process.pid)}`;
  await mkdir(staging, { recursive: true });
  const consults = Object.fromEntries(
    CASES.filter((c) => scores.some((s) => s.id === c.id)).map((c) => [c.id, consultOf(c)]),
  );
  const run = { commit, dirty: status !== '', status, draft: DRAFT, prompt, consults, scores };
  await writeFile(join(staging, 'results.json'), `${JSON.stringify(run, null, JSON_INDENT)}\n`);
  await rm(final, { recursive: true, force: true });
  await rename(staging, final);
}

afterAll(async () => {
  try {
    await record();
  } finally {
    await suite.finish();
    await rm(work, { recursive: true, force: true });
  }
});

/** One case: its consult sent to the writer as the director's, its answer scored, and the bar held for it. */
async function answered(context: Parameters<AgentSuite['begin']>[0], c: ChoiceCase): Promise<void> {
  suite.begin(context, {
    id: c.id,
    title: `${c.id}: the writer's ${c.step} consult`,
    agents: ['writer-1'],
    expectation: `${JSON.stringify(c.expect)}, its words naming ${c.says.things.join(' and ')}.`,
  });
  const args = ['to=writer-1', 'user=alice', `message=${consultOf(c)}`];
  const sent = await suite.send(context, args, CASE_MS, { cwd: work });
  expect(sent.code, `${c.id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
  const replied = parseTranscript(sent.stderr, suite.channel).some(
    (e) => e.type === 'output' && e.from === 'writer-1' && e.to === 'alice',
  );
  expect(replied, `${c.id}: writer-1 gave alice an output\n${sent.stderr}`).toBe(true);
  const scored = scoreOf(c, sent.stdout.trim(), LADDERS);
  scores.push(scored);
  expect(scored.missing, `${c.id}: ${scored.answer}`).toEqual([]);
}

describe.each([
  { half: 'a first picture', cases: CASES.filter((c) => c.step !== 'correct') },
  { half: 'a correction', cases: CASES.filter((c) => c.step === 'correct') },
])('$half, chosen by the writer (evals/image-choice)', ({ cases }) => {
  it.for<ChoiceCase>(cases)('$id', { timeout: CASE_MS }, (c, context) => answered(context, c));
});

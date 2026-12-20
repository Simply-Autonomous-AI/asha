// `npm run test:affected` (CONTRIBUTING.md): the unit tests related to the changed files (and the ladder guard when a path
// a committed ladder hashes changed, select.mts LADDER_GUARD; and the relay's and the daemon's integration tests when a
// path each guards changed, select.mts INTEGRATION_GUARDS, each the public export leaves out noted and not run in the
// published clone, which lacks it; and each integration test that changed itself, but
// one that drives a browser or cannot run here: test-graph.mts), the guards (each unit test whose recorded reads of the
// tree, tests/unit/tree-reads.json, hold a changed path, since no import shows what it reads: tree-reads.mts; each
// given the files not yet added as well as the tracked ones: new-files.mts), ESLint,
// knip, Prettier and the whole-project typecheck as the change needs them, and the secret scan of the changed files
// (tools/oss/scan-secrets.mts), from the repository's root. Exits non-zero when any step fails or a changed file under
// src/ has no unit test that imports it. The paths and the programs are select.mts's, what the tests read of the tree
// inputs.mts's; this file reads git and runs them. A changed test file of a suite it does not run, as one that loads a
// model, is named in its last lines as NOT RUN.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createVitest } from 'vitest/node';

import { affectedInputs } from './inputs.mjs';
import { runSteps } from './run-steps.mjs';
import { changedPaths, missingTests, selection, verdict } from './select.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** Each git call's bound, and each program's: the unit suite's whole run fits in the second. */
const GIT_BOUND_MS = 120_000;
const STEP_BOUND_MS = 1_800_000;

function git(args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: GIT_BOUND_MS });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${String(result.status)}: ${result.stderr}`);
  return result.stdout;
}

/** The number of unit test files that import each file, read from vitest's own module graph. */
async function relatedCounts(files: readonly string[]): Promise<ReadonlyMap<string, number>> {
  const counts = new Map<string, number>();
  if (files.length === 0) return counts;
  const vitest = await createVitest({ config: 'vitest.config.mts', root: ROOT, watch: false, run: true });
  try {
    for (const file of files) {
      // vitest reads `related` from its resolved config: one file at a time, so each count is that file's alone.
      (vitest.config as { related?: string[] }).related = [resolve(ROOT, file)];
      counts.set(file, (await vitest.getRelevantTestSpecifications()).length);
    }
  } finally {
    await vitest.close();
  }
  return counts;
}

const changed = changedPaths({ env: process.env, readFile: (path) => readFileSync(path, 'utf8'), git });
if (changed.note !== null) console.log(changed.note);
const chosen = selection(changed.paths, (path) => existsSync(resolve(ROOT, path)), affectedInputs(ROOT));
for (const note of chosen.notes) console.log(note);
console.log(
  `test:affected: ${String(changed.paths.length)} changed paths, ${String(chosen.prettier.length)} present, ${String(chosen.guards.length)} guards`,
);
const counts = await relatedCounts(chosen.source);
const untested = missingTests(chosen.source, (path) => counts.get(path) ?? 0);
const failed = [
  ...runSteps({ root: ROOT, chosen, changed, env: process.env }, (step, env) => {
    console.log(`test:affected: ${step.name}`);
    return spawnSync(step.file, step.args, { cwd: ROOT, stdio: 'inherit', timeout: STEP_BOUND_MS, env });
  }),
];
for (const path of untested) console.log(`test:affected: ${path} changed and no unit test imports it`);
if (untested.length > 0) failed.push(`${String(untested.length)} src/ files with no unit test`);
for (const line of verdict(failed, chosen.notRun)) console.log(line);
if (failed.length > 0) process.exit(1);

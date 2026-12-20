// The two exceptions to "every folder under modules/ is a module". The first is the retired Non-neural 3D Modeler's
// checker, kept at modules/modeler_3d/ with no module.json (docs/plans/archive/nonneural-3d-modeler-removal.md R4). (The coding
// team's pack, held here with its manifest as module.pending.json until its ladder was in the tree, left this list at
// docs/plans/archive/coding-team.md step 10, Answered 45.) The second is the model training pack while only its `train` environment's scorer is built (docs/plans/archive/model-training-team.md
// Answered 66, the lead's call): modules/model_training/ holds python/train/scorer/, a lock that pins nothing yet and no manifest, which step 6
// writes with the blocks; it leaves this list then. Beside the scorer it holds step 8's team.json, recipes and briefs
// (Answered 75, the lead's call), whose fields probes P3, P4 and P6 fix are not yet written, and step 3's eval
// evals/reasoning/ (R23: its runner's checks, its consults, its scorers and fixtures, and the strategy cases' sha256 list) with the ladder ladders/training-reasoning.json
// that it earns rungs of (R22), no rung passed. A folder
// without a module.json is no module to the daemon (the tree pack loader's rule), so none is installed. The three
// guards that read every module folder (reference-modules, modules-manifest and docs) skip both by name and assert
// their exact contents here, so a module.json, a new file or a new folder in any still fails them.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { byCodeUnit } from '../../src/shared/order.js';

/** The one folder under modules/ that is the retired Non-neural 3D Modeler's checker (R4). */
const CHECKER_ONLY = 'modeler_3d';

/** Its exact contents, top level and python/, asserted wherever modules/ is scanned. */
export const CHECKER_ONLY_ENTRIES = { top: ['checks', 'python'], python: ['csg'] } as const;

/** The model training pack while only its scorer, team and recipes are built (Answered 66 and 75). */
const SCORER_ONLY = 'model_training';

/** Its exact files, in code-unit order: no module.json among them. */
const SCORER_ONLY_FILES = [
  'LICENSE-APACHE-2.0',
  'NOTICE',
  'analyst.json',
  'bases/ministral-3-8b-instruct-2512-bf16.json',
  'bases/qwen3-0.6b-base.json',
  'briefs/analyst.md',
  'briefs/data-curator.md',
  'briefs/data-reviewer.md',
  'briefs/defect-hunter.md',
  'briefs/eval-builder.md',
  'briefs/eval-reviewer.md',
  'briefs/eval-writer.md',
  'briefs/intake.md',
  'briefs/release-engineer.md',
  'briefs/reporter.md',
  'briefs/strategist.md',
  'catalogue/ministral-3-8b-instruct-2512-bf16.json',
  'catalogue/ministral-3-8b-instruct-2512-q8_0.json',
  'catalogue/qwen3-0.6b-base-q8_0.json',
  'catalogue/qwen3-0.6b-base.json',
  'data-curator.json',
  'data-reviewer.json',
  'defect-hunter.json',
  'director.json',
  'engines/analyses/llama-cpp-1.0.0-train.md',
  'engines/llama-cpp-1.0.0-train.json',
  'eval-builder.json',
  'eval-reviewer.json',
  'eval-writer.json',
  'evals/reasoning/consult.ts',
  'evals/reasoning/eval.json',
  'evals/reasoning/fixtures/intake/input/ITERATIONS.md',
  'evals/reasoning/fixtures/intake/input/checkout-system.md',
  'evals/reasoning/fixtures/intake/input/checkout-tools.json',
  'evals/reasoning/fixtures/intake/input/checkout-workflow.md',
  'evals/reasoning/fixtures/intake/input/notes.md',
  'evals/reasoning/fixtures/intake/input/photo.png',
  'evals/reasoning/fixtures/intake/input/rows-oct.jsonl',
  'evals/reasoning/fixtures/intake/input/support-items.jsonl',
  'evals/reasoning/fixtures/intake/key.json',
  'evals/reasoning/fixtures/intake/spec.json',
  'evals/reasoning/fixtures/review/draft.jsonl',
  'evals/reasoning/fixtures/review/planted.json',
  'evals/reasoning/fixtures/writing/checkout-system.md',
  'evals/reasoning/fixtures/writing/checkout-tools.json',
  'evals/reasoning/fixtures/writing/checkout-workflow.md',
  'evals/reasoning/fixtures/writing/spec.json',
  'evals/reasoning/run.ts',
  'evals/reasoning/score.ts',
  'evals/reasoning/strategy-cases.sha256',
  'intake.json',
  'ladders/training-reasoning.json',
  'python/lab/job.py',
  'python/lab/licences.json',
  'python/lab/requirements.lock',
  'python/train/blocks/__init__.py',
  'python/train/blocks/adapt_dataset.py',
  'python/train/blocks/asbase.py',
  'python/train/blocks/card.py',
  'python/train/blocks/defects.py',
  'python/train/blocks/delta.py',
  'python/train/blocks/evalitems.py',
  'python/train/blocks/export_evals.py',
  'python/train/blocks/export_rows.py',
  'python/train/blocks/formats.py',
  'python/train/blocks/fuse.py',
  'python/train/blocks/fusecheck.py',
  'python/train/blocks/import_rows.py',
  'python/train/blocks/influence.py',
  'python/train/blocks/inspect.py',
  'python/train/blocks/leak.py',
  'python/train/blocks/matcher.py',
  'python/train/blocks/measure.py',
  'python/train/blocks/parity.py',
  'python/train/blocks/profile.py',
  'python/train/blocks/quantise.py',
  'python/train/blocks/requests.py',
  'python/train/blocks/review.py',
  'python/train/blocks/review_data.py',
  'python/train/blocks/rows.py',
  'python/train/blocks/score.py',
  'python/train/blocks/screen.py',
  'python/train/blocks/sets.py',
  'python/train/blocks/source.py',
  'python/train/blocks/textonly.py',
  'python/train/blocks/tokens.py',
  'python/train/blocks/train.py',
  'python/train/blocks/validate_evals.py',
  'python/train/job.py',
  'python/train/licences.json',
  'python/train/requirements.lock',
  'python/train/scorer/__init__.py',
  'python/train/scorer/ast_checker.py',
  'python/train/scorer/behaviour.py',
  'python/train/scorer/defects.py',
  'python/train/scorer/function_calling.py',
  'python/train/scorer/items.py',
  'python/train/scorer/replies.py',
  'python/train/scorer/toolgate.py',
  'release-engineer.json',
  'reporter.json',
  'strategist.json',
  'team.json',
] as const;

/** Each pack in progress with its exact files, asserted wherever modules/ is scanned. */
export const PACK_IN_PROGRESS_FILES = {
  [SCORER_ONLY]: SCORER_ONLY_FILES,
} as const;

/** The folders under modules/ that are not modules, which the guards skip by name. */
export const NOT_MODULES: readonly string[] = [CHECKER_ONLY, SCORER_ONLY];

/** The checker folder's top level and its python/ under `modules`, as they are on disk, in code-unit order. */
export function checkerOnlyEntries(modules: string): { top: string[]; python: string[] } {
  const dir = join(modules, CHECKER_ONLY);
  return {
    top: readdirSync(dir).sort(byCodeUnit),
    python: readdirSync(join(dir, 'python')).sort(byCodeUnit),
  };
}

/** Every file under each pack in progress, relative to it, in code-unit order. */
export function packInProgressFiles(modules: string): Record<string, string[]> {
  const filesOf = (name: string): string[] =>
    readdirSync(join(modules, name), { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name).slice(join(modules, name).length + 1))
      .sort(byCodeUnit);
  return Object.fromEntries(Object.keys(PACK_IN_PROGRESS_FILES).map((name) => [name, filesOf(name)]));
}

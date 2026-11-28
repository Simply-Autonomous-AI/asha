// The two exceptions to "every folder under modules/ is a module". The first is the retired Non-neural 3D Modeler's
// checker, kept at modules/modeler_3d/ with no module.json (docs/plans/nonneural-3d-modeler-removal.md R4). (The coding
// team's pack, held here with its manifest as module.pending.json until its ladder was in the tree, left this list at
// docs/plans/coding-team.md step 10, Answered 45.) The second is the model training pack while only its `train` environment's scorer is built (docs/plans/model-training-team.md
// Answered 66, the lead's call): modules/model_training/ holds python/train/scorer/, a lock that pins nothing yet and no manifest, which step 6
// writes with the blocks; it leaves this list then. Beside the scorer it holds step 8's team.json, recipes and briefs
// (Answered 75, the lead's call), whose fields probes P3, P4 and P6 fix are not yet written. A folder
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
  'analyst.json',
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
  'data-curator.json',
  'data-reviewer.json',
  'defect-hunter.json',
  'director.json',
  'eval-builder.json',
  'eval-reviewer.json',
  'eval-writer.json',
  'intake.json',
  'python/lab/job.py',
  'python/lab/licences.json',
  'python/lab/requirements.lock',
  'python/train/blocks/__init__.py',
  'python/train/blocks/inspect.py',
  'python/train/job.py',
  'python/train/licences.json',
  'python/train/requirements.lock',
  'python/train/scorer/__init__.py',
  'python/train/scorer/behaviour.py',
  'python/train/scorer/defects.py',
  'python/train/scorer/items.py',
  'python/train/scorer/replies.py',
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

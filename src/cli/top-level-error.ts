// What the CLI says when a failure reaches the top of `main.ts` that has a known cause and a known fix, instead of
// Node's stack trace (leftover 74, owner policy R282: a blocked state says how to fix it). Today that is one: a
// `module.json` this build does not accept — `ManifestInvalid: module app_chat: application.api: unknown field`, met when an
// asha is updated (`git pull`, `brew upgrade asha`) and its build is older than the modules beside it. Any other failure
// is not described here: it is rethrown, stack and all.

import { join } from 'node:path';

import { REBUILD_COMMAND } from '../shared/lines.js';
import { ManifestInvalid } from '../shared/modules.js';

/**
 * Where this asha runs from: its folder, whether that is a git checkout (its own build) rather than a release's files, and
 * the home where modules are installed.
 */
export interface WhereAshaRuns {
  readonly root: string;
  readonly home: string;
  readonly checkout: boolean;
}

/** The deepest cause chain read: a failure wraps its cause once or twice, never this often. */
const CAUSE_DEPTH = 8;

/** The ManifestInvalid `error` is, or has as a cause. */
function manifestInvalidIn(error: unknown): ManifestInvalid | undefined {
  let current = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (current instanceof ManifestInvalid) return current;
    if (!(current instanceof Error)) return undefined;
    current = current.cause;
  }
  return undefined;
}

/**
 * The lines a top-level failure is answered with — the module, the field and why, the file it is in, then what to do —
 * or undefined for a failure this does not describe, which the caller rethrows. A build older than the module is the
 * likelier cause after an update, and a module.json that is itself wrong the other: both are said, with their fixes.
 */
export function topLevelProblem(error: unknown, where: WhereAshaRuns): string | undefined {
  const invalid = manifestInvalidIn(error);
  if (invalid === undefined) return undefined;
  const id = invalid.module;
  const update = where.checkout
    ? `Rebuild it: run \`${REBUILD_COMMAND}\` in ${where.root}.`
    : 'Update it: run `brew upgrade asha`.';
  return (
    `✗ module ${id}: ${invalid.field}: ${invalid.detail}\n` +
    `  This build of asha does not accept that part of module ${id}'s module.json: ${join(where.root, 'modules', id, 'module.json')}, or ${join(where.home, 'modules', id, 'module.json')} if you installed it.\n` +
    `  If asha was updated and not rebuilt, its build is older than the module. ${update}\n` +
    `  If not, that part of the file is wrong: correct it, or \`asha --uninstall-module id=${id}\` removes a module you installed.\n`
  );
}

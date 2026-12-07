// `asha --set-folder recipe=<id>|team=<id> path=<path>` and `asha --unset-folder recipe=<id>|team=<id>`
// (docs/plans/archive/coding-agent.md R10): the one git repository a folder member works on. The CLI alone writes
// ASHA_HOME/folders.json, never through the daemon (the lead's call of 2026-11-26, following --set-secret's precedent);
// a launch reads it. The target is read from the tree's definitions, the places from this CLI's home, ASHA_HOME and
// root, and R11's checks 1 and 2a run by the host's git, as the daemon would run them.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { DefinitionError, Definitions, UnknownImage, UnknownRecipe } from '../daemon/definitions/index.js';
import { loadCheckedPackRoots } from '../daemon/definitions/packs.js';
import { TeamDefinitionError, UnknownTeam } from '../daemon/definitions/teams.js';
import type { Logger } from '../daemon/log.js';
import { installCommand, treeModuleIds } from '../daemon/modules/install-command.js';
import { loadInstalledModules } from '../daemon/modules/installed.js';
import { ExecCommandRunner } from '../daemon/process/index.js';
import type { RepoOwner } from '../daemon/repo/copy-in.js';
import { folderPlaces, folderTarget } from '../daemon/repo/folder-target.js';
import { HostGit } from '../daemon/repo/git.js';
import { checkRepositoryTop } from '../daemon/repo/preflight.js';
import {
  FOLDERS_LOCK_WAIT_MS,
  FoldersFileInvalid,
  FoldersLocked,
  StoredFolderUnreadable,
  setDataFolder,
  setFolder,
  unsetDataFolder,
  unsetFolder,
  type FolderPlaces,
  type FolderTarget,
  type FoldersLock,
} from '../daemon/repo/settings.js';
import { EXIT } from '../shared/lines.js';
import { ensureHome, harnessPaths, type HarnessPaths } from '../shared/paths.js';
import { ImageManifestInvalid } from '../shared/tools.js';
import type { Ctx } from './commands.js';

const SET_USAGE = 'usage: asha --set-folder recipe=<id>|team=<id> path=<path>\n';
const UNSET_USAGE = 'usage: asha --unset-folder recipe=<id>|team=<id>\n';
const SET_DATA_USAGE = 'usage: asha --set-data-folder team=<id> path=<path>\n';
const UNSET_DATA_USAGE = 'usage: asha --unset-data-folder team=<id>\n';

/** What a command names: a recipe or a team, by its id. */
type Named = RepoOwner;

/** The command's words: the target, and the path when the command takes one; or what is wrong with them. */
type Words = { readonly named: Named; readonly path: string | undefined } | { readonly problem: string };

/** `key=value` words of `keys`, each once and not empty, and nothing else; or what is wrong with them. */
function pairs(
  argv: readonly string[],
  keys: readonly string[],
): { readonly given: ReadonlyMap<string, string> } | { readonly problem: string } {
  const given = new Map<string, string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 || !keys.includes(key)) return { problem: `unrecognized argument: ${arg}` };
    if (given.has(key)) return { problem: `${key}= given twice` };
    if (arg.slice(eq + 1) === '') return { problem: `${key}= is empty` };
    given.set(key, arg.slice(eq + 1));
  }
  return { given };
}

/** `recipe=` or `team=`, and `path=` when `withPath`, each once and nothing else; or what is wrong with them. */
function words(argv: readonly string[], withPath: boolean): Words {
  const parsed = pairs(argv, withPath ? ['recipe', 'team', 'path'] : ['recipe', 'team']);
  if ('problem' in parsed) return parsed;
  const { given } = parsed;
  const recipe = given.get('recipe');
  const team = given.get('team');
  if (recipe !== undefined && team !== undefined) return { problem: 'recipe= and team= are not given together' };
  if (recipe === undefined && team === undefined) return { problem: 'recipe= or team= is required' };
  const path = given.get('path');
  if (withPath && path === undefined) return { problem: 'path= is required' };
  const named: Named = recipe === undefined ? { kind: 'team', id: team ?? '' } : { kind: 'recipe', id: recipe };
  return { named, path };
}

/** A definition the tree refuses or does not have: the command's own ✗ line, not a defect. */
function definitionProblem(error: unknown): error is Error {
  return (
    error instanceof DefinitionError ||
    error instanceof UnknownRecipe ||
    error instanceof UnknownImage ||
    error instanceof ImageManifestInvalid ||
    error instanceof UnknownTeam ||
    error instanceof TeamDefinitionError
  );
}

/** folders.json's lock as this CLI takes it: its own pid, the liveness probe, its logger, R10's bound. */
function foldersLock(ctx: Ctx, logger: Logger): FoldersLock {
  return { pid: ctx.pid, isAlive: ctx.isAlive, logger, waitMs: FOLDERS_LOCK_WAIT_MS, now: ctx.now, sleep: ctx.sleep };
}

/**
 * Runs `command`; a folders.json that is not R10's, a lock another writer holds, or a stored folder that cannot be
 * resolved is a ✗ line, not a stack.
 */
async function orFoldersFileLine(ctx: Ctx, command: () => Promise<number>): Promise<number> {
  try {
    return await command();
  } catch (error) {
    if (!(
      error instanceof FoldersFileInvalid ||
      error instanceof FoldersLocked ||
      error instanceof StoredFolderUnreadable
    ))
      throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
}

/** The tree's definitions with its packs, as the daemon resolves them (compose.ts loadModulesAndPacks). */
export async function treeDefinitions(root: string, paths: HarnessPaths, logger: Logger): Promise<Definitions> {
  const treeIds = await treeModuleIds(root);
  const installed = await loadInstalledModules(paths.modulesDir, logger, (id) => installCommand(id, treeIds), treeIds);
  return new Definitions(root, (await loadCheckedPackRoots(root, installed, logger)).packs);
}

/** --set-folder: R10's checks, the git ones by the host's git in empty folders under ASHA_HOME, then the store. */
export async function setFolderCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = words(argv, true);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${SET_USAGE}`);
    return EXIT.usage;
  }
  const { named } = parsed;
  const paths = harnessPaths(ctx.env);
  await ensureHome(paths);
  const logger = ctx.createLogger(paths);
  const definitions = await treeDefinitions(ctx.root, paths, logger);
  let target: FolderTarget;
  let places: FolderPlaces;
  try {
    target = await folderTarget(definitions, named);
    places = await folderPlaces({ definitions, root: ctx.root, home: ctx.homeDir(), ashaHome: paths.home });
  } catch (error) {
    if (!definitionProblem(error)) throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
  // git's HOME and hooks path: empty folders under ASHA_HOME (R11's invocation shape), made for this command alone.
  const gitHome = await mkdtemp(join(paths.home, 'git-home-'));
  const hooks = await mkdtemp(join(paths.home, 'git-hooks-'));
  try {
    return await orFoldersFileLine(ctx, async () => {
      const git = new HostGit({ runner: new ExecCommandRunner(), path: ctx.env['PATH'] ?? '', home: gitHome, hooks });
      const set = await setFolder({
        target,
        path: resolve(ctx.cwd(), parsed.path ?? ''),
        places,
        lock: foldersLock(ctx, logger),
        checkTop: (folder) =>
          checkRepositoryTop({
            git,
            folder,
            // Checks 1 and 2a read no ignore file; only check 4 would.
            lookupExcludes: () =>
              Promise.reject(new Error('the set runs R11 checks 1 and 2a alone, which read no ignore file')),
            logger,
            where: { [named.kind]: named.id },
          }),
      });
      if (!set.ok) {
        ctx.stderr(`✗ ${set.reason}\n`);
        return EXIT.failed;
      }
      ctx.stdout(`folder of ${named.kind} ${named.id} set: ${set.folder}\n`);
      return EXIT.ok;
    });
  } finally {
    await rm(gitHome, { recursive: true, force: true });
    await rm(hooks, { recursive: true, force: true });
  }
}

/** --unset-folder: the target's folder removed; one with none is a ✗ line. */
export async function unsetFolderCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = words(argv, false);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${UNSET_USAGE}`);
    return EXIT.usage;
  }
  const { named } = parsed;
  const paths = harnessPaths(ctx.env);
  await ensureHome(paths);
  const logger = ctx.createLogger(paths);
  return orFoldersFileLine(ctx, async () => {
    if (!(await unsetFolder(paths.home, named, foldersLock(ctx, logger)))) {
      ctx.stderr(`✗ ${named.kind} ${named.id} has no folder set\n`);
      return EXIT.failed;
    }
    ctx.stdout(`folder of ${named.kind} ${named.id} removed\n`);
    return EXIT.ok;
  });
}

/** `team=`, and `path=` when `withPath`, each once and nothing else; or what is wrong with them. */
function dataWords(
  argv: readonly string[],
  withPath: boolean,
): { readonly team: string; readonly path: string | undefined } | { readonly problem: string } {
  const parsed = pairs(argv, withPath ? ['team', 'path'] : ['team']);
  if ('problem' in parsed) return parsed;
  const team = parsed.given.get('team');
  if (team === undefined) return { problem: 'team= is required' };
  const path = parsed.given.get('path');
  if (withPath && path === undefined) return { problem: 'path= is required' };
  return { team, path };
}

/**
 * --set-data-folder (model-training-team R21, Answered 31, 34 and 35): accepted only for a team the tree defines whose
 * team.json says `"dataFolder": true`; then the roots rules, a link, and an overlap with any coding folder refused, by
 * settings.ts setDataFolder, and the real path stored. No git command runs.
 */
export async function setDataFolderCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = dataWords(argv, true);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${SET_DATA_USAGE}`);
    return EXIT.usage;
  }
  const paths = harnessPaths(ctx.env);
  await ensureHome(paths);
  const logger = ctx.createLogger(paths);
  const definitions = await treeDefinitions(ctx.root, paths, logger);
  try {
    const team = await definitions.team(parsed.team);
    if (team.dataFolder !== true) {
      ctx.stderr(`✗ team ${parsed.team} takes no data folder (its team.json does not say "dataFolder": true)\n`);
      return EXIT.failed;
    }
  } catch (error) {
    if (!definitionProblem(error)) throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
  return orFoldersFileLine(ctx, async () => {
    const set = await setDataFolder({
      team: parsed.team,
      path: resolve(ctx.cwd(), parsed.path ?? ''),
      places: { home: await realpath(ctx.homeDir()), ashaHome: await realpath(paths.home) },
      lock: foldersLock(ctx, logger),
    });
    if (!set.ok) {
      ctx.stderr(`✗ ${set.reason}\n`);
      return EXIT.failed;
    }
    ctx.stdout(`data folder of team ${parsed.team} set: ${set.folder}\n`);
    return EXIT.ok;
  });
}

/** --unset-data-folder: the team's data folder removed; one with none is a ✗ line. */
export async function unsetDataFolderCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = dataWords(argv, false);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${UNSET_DATA_USAGE}`);
    return EXIT.usage;
  }
  const paths = harnessPaths(ctx.env);
  await ensureHome(paths);
  const logger = ctx.createLogger(paths);
  return orFoldersFileLine(ctx, async () => {
    if (!(await unsetDataFolder(paths.home, parsed.team, foldersLock(ctx, logger)))) {
      ctx.stderr(`✗ team ${parsed.team} has no data folder set\n`);
      return EXIT.failed;
    }
    ctx.stdout(`data folder of team ${parsed.team} removed\n`);
    return EXIT.ok;
  });
}

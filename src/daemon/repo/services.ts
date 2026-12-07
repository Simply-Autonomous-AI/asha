// The repository mechanism's services for the daemon (docs/plans/archive/coding-agent.md R10–R12, R20, R24): the host git
// under the invocation shape, its HOME, hooks path and lookup folder empty folders under ASHA_HOME made fresh at each
// daemon start; the user's global ignore file's lookup; the folder gate a folder member's launch passes (R10's checks
// on the definitions as they are at the launch, R11 in full, the lock, given back once the routes' work settles); and the two
// repository routes' work. The composition root makes them once and hands them on.

import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Definitions } from '../definitions/index.js';
import type { CommandRunner } from '../process/index.js';
import type { Logger } from '../log.js';
import type { SecretScan } from './copy-in.js';
import { folderPlaces, folderTarget } from './folder-target.js';
import { HostGit, lookupExcludesFile } from './git.js';
import { preflight } from './preflight.js';
import { RepoRoutes, type RepoAgent, type RepoRuntime } from './routes.js';
import { FolderGate, FolderLocks } from './settings.js';

/** Under ASHA_HOME: the shape's empty folders and the temporary repositories, all remade at each start. */
const REPO_DIR = 'repo';
/** Under ASHA_HOME: each task's folder, the 20 newest kept per recipe or team (R24). */
const RESULTS_DIR = 'folder-results';
/** Each folder this user's alone. */
const PRIVATE_DIR_MODE = 0o700;

export interface RepoServicesProps {
  /** ASHA_HOME, resolved. */
  readonly ashaHome: string;
  /** The folder asha runs from, and the tree's definitions with its packs: what R10 asks of a launch, read there. */
  readonly root: string;
  readonly definitions: Definitions;
  readonly runner: CommandRunner;
  /** The daemon's PATH, where git is found. */
  readonly path: string;
  /** The daemon's own HOME and XDG_CONFIG_HOME, where the user's git settings name their global ignore file (R11). */
  readonly userHome: string;
  readonly xdgConfigHome: string | undefined;
  /** The stored secret values now, and a scan for them (the daemon's SecretScanner). */
  readonly secrets: () => readonly string[];
  readonly scanner: (secrets: readonly string[]) => SecretScan;
  readonly runtime: RepoRuntime;
  /** The token's live agent (the supervisor's repoAgent); given late, as the supervisor is made after these. */
  readonly agent: (token: string) => RepoAgent | undefined;
  readonly logger: Logger;
}

/** The services, their folders made fresh: nothing an earlier daemon of this home left in them is read. */
export async function makeRepoServices(
  props: RepoServicesProps,
): Promise<{ readonly routes: RepoRoutes; readonly folders: FolderGate }> {
  const base = join(props.ashaHome, REPO_DIR);
  await rm(base, { recursive: true, force: true });
  const home = join(base, 'git-home');
  const hooks = join(base, 'git-hooks');
  const lookup = join(base, 'git-lookup');
  const tempRoot = join(base, 'tmp');
  const resultsRoot = join(props.ashaHome, RESULTS_DIR);
  await Promise.all(
    [home, hooks, lookup, tempRoot, resultsRoot].map((folder) =>
      mkdir(folder, { recursive: true, mode: PRIVATE_DIR_MODE }),
    ),
  );
  const git = new HostGit({ runner: props.runner, path: props.path, home, hooks });
  const lookupExcludes = (): Promise<string | undefined> =>
    lookupExcludesFile({
      runner: props.runner,
      path: props.path,
      home: props.userHome,
      xdgConfigHome: props.xdgConfigHome,
      cwd: lookup,
    });
  const routes = new RepoRoutes({
    agent: props.agent,
    git,
    preflight: (folder, where, signal) =>
      preflight({ git, folder, lookupExcludes, logger: props.logger, where, signal }),
    lookupExcludes,
    resultsRoot,
    tempRoot,
    ashaHome: props.ashaHome,
    secrets: props.secrets,
    scanner: props.scanner,
    runtime: props.runtime,
    logger: props.logger,
    now: () => Date.now(),
  });
  const folders = new FolderGate({
    ashaHome: props.ashaHome,
    locks: new FolderLocks(),
    target: (owner) => folderTarget(props.definitions, owner),
    places: () =>
      folderPlaces({
        definitions: props.definitions,
        root: props.root,
        home: props.userHome,
        ashaHome: props.ashaHome,
      }),
    preflight: (folder, where) => preflight({ git, folder, lookupExcludes, logger: props.logger, where }),
    settled: (folder) => routes.settled(folder),
  });
  return { routes, folders };
}

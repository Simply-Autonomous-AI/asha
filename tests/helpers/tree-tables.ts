// The repository's own tree, walked as a shipped test and its internal twin both read it (docs/plans/archive/oss-release.md
// R12): each shipped test asserts its exact table over the paths the public export ships, and its `*-tree.test.ts`
// twin, which tools/oss/manifest.json leaves out, the exact table over the paths it leaves out (tests/helpers/
// oss-tree.ts), so the walk itself lives here, once.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { parseTeam } from '../../src/daemon/definitions/index.js';
import { offeredTools, parseAnyModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { moduleToolWireName } from '../../src/shared/tools.js';
import { runGit } from './bounded-git.js';
import { NOT_MODULES } from './module-folders.js';

/** How long the git listing may take, in milliseconds. */
const GIT_TIMEOUT_MS = 30_000;

/**
 * Every committed Dockerfile of `root`'s tree but the tests' own, as git lists them: the agents' images (images/*), a
 * pack's agent images (modules/<pack>/images/<name>/, which Definitions.image resolves and the daemon builds — R1-SEM-006),
 * the module plugins' (modules/*\/Dockerfile, extension-modules R27), the harness images' (harness-images/*, A16) and
 * the pack image a dated probe keeps (evals/probes/<probe>/pack/images/<name>/) — the s2 review's R1-STATIC-001. Read
 * from the index, so a folder or a Dockerfile left in the working tree is never read (R1-REL-003). `env` is the
 * environment git runs in: the process's unless a test pins its own.
 * Not read: the Dockerfiles the daemon writes at run time (a module's python environment, src/daemon/modules/install.ts,
 * and a caller's in src/daemon/modules/images.ts), whose builds run with --network=none (the unit-test review's
 * R3-SEM-032).
 */
export function committedDockerfiles(root: string, env?: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  const listed = runGit(root, ['ls-files', '-z', '--', '*Dockerfile', ':(exclude)tests/'], {
    env: env ?? process.env,
    boundMs: GIT_TIMEOUT_MS,
  });
  return Object.fromEntries(
    listed
      .split('\0')
      .filter((path) => path !== '')
      .sort(byCodeUnit)
      .map((path): [string, string] => [path, readFileSync(join(root, path), 'utf8')]),
  );
}

/** Every module's checked-in catalogue entry under `root`'s modules/, as its pack and its file name. */
export function moduleCatalogueFiles(root: string): (readonly [string, string])[] {
  const packs = readdirSync(join(root, 'modules')).filter((pack) =>
    existsSync(join(root, 'modules', pack, 'catalogue')),
  );
  return packs.flatMap((pack) =>
    readdirSync(join(root, 'modules', pack, 'catalogue'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => [pack, f] as const),
  );
}

/**
 * The reference modules in `modules` (the folder): every directory but NOT_MODULES, in code-unit order. NOT_MODULES
 * are the retired Non-neural 3D Modeler's checker, which holds no module.json and exactly CHECKER_ONLY_ENTRIES
 * (docs/plans/archive/nonneural-3d-modeler-removal.md R4), and each pack in progress, which holds exactly its
 * PACK_IN_PROGRESS_FILES (tests/helpers/module-folders.ts says which and why).
 */
export function referenceModuleIds(modules: string): string[] {
  return readdirSync(modules)
    .filter((name) => statSync(join(modules, name)).isDirectory() && !NOT_MODULES.includes(name))
    .sort(byCodeUnit);
}

/** The wire name, `<id>__<name>`, of each tool and plugin command the modules `ids` of `modules` offer, in order. */
export function moduleWireNames(modules: string, ids: readonly string[]): string[] {
  return ids.flatMap((id) => {
    const raw: unknown = JSON.parse(readFileSync(join(modules, id, 'module.json'), 'utf8'));
    const manifest = parseAnyModuleManifest(raw, 'module.json', id);
    // An Application offers no tool (docs/plans/archive/applications.md R54); a provider offers none either: it is used by
    // naming its model (R29).
    if (manifest.kind === 'Application') return [];
    return offeredTools(manifest).map((t) => moduleToolWireName(manifest.id, t.name));
  });
}

/** Each team.json under `root`'s teams/ and modules/, by its folder (`teams/<id>`, `modules/<id>`), and its entry. */
export function teamEntries(root: string): Record<string, string> {
  return Object.fromEntries(
    ['teams', 'modules'].flatMap((parent) =>
      readdirSync(join(root, parent), { withFileTypes: true })
        .filter((e) => e.isDirectory() && readdirSync(join(root, parent, e.name)).includes('team.json'))
        .map((e): [string, string] => {
          const text = readFileSync(join(root, parent, e.name, 'team.json'), 'utf8');
          return [`${parent}/${e.name}`, parseTeam(JSON.parse(text), 'team.json', e.name).entry];
        }),
    ),
  );
}

/** Every team `root` holds: each `teams/<id>/team.json` and each module's `team.json`, its file and its members' names. */
export function shippedTeams(root: string): { readonly file: string; readonly members: readonly string[] }[] {
  const teams = readdirSync(join(root, 'teams')).map((id) => join('teams', id, 'team.json'));
  const modules = readdirSync(join(root, 'modules'))
    .map((id) => join('modules', id, 'team.json'))
    .filter((file) => readdirSync(join(root, file, '..')).includes('team.json'));
  return [...teams, ...modules].map((file) => {
    const team = JSON.parse(readFileSync(join(root, file), 'utf8')) as { members: { name: string }[] };
    return { file, members: team.members.map((m) => m.name) };
  });
}

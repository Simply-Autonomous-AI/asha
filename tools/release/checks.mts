// The release's checks (docs/deployments/index.md#release), apart from pack.mts, which cuts a release when it is
// imported, so that each decision is a plain function its tests call directly (tests/unit/release-checks.test.ts;
// the owner's record review-coverage-scope): Homebrew's trust of the local tap, the tag's match with HEAD, the engines
// verified against upstream (model-builds R5), and what the finished tarball holds. Every child process the release runs through here is bounded (PRINCIPLES §11).

import { spawn, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { join } from 'node:path';

import { byCodeUnit } from '../../src/shared/order.js';
import { heldBackIn, type HeldBackPaths } from './held-back.mjs';

/** A precondition does not hold; nothing was written. */
export class ReleaseRefused extends Error {}

/**
 * spawnSync as the release calls it, text out and bounded: node's own in a release, a scripted one in the tests of the
 * release's preconditions (tools/release/preconditions.mts; the unit-test review's R1-LAT-004).
 */
export type SpawnText = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly encoding: 'utf8';
    readonly timeout: number;
  },
) => SpawnSyncReturns<string>;

/**
 * What a release ships and an installation holds (R2), each entry installed into the keg's libexec/ by the formula
 * (asha.rb.in; tests/unit/release.test.ts): the built code, what it reads at run time — teams/ since `--launch team=`
 * (collaborating-agents R5), decider/ (decider-tool R3), engines/ (model-builds R3: an installation's engines are read
 * from it), evals/ holding only what the shipped ladders' loads read (chat R269: tools/release/ladder-evals.mts) — and the
 * README and third-party licences (oss-release R30).
 */
export const ENTRIES = [
  'LICENSE',
  'README.md',
  'THIRD_PARTY_LICENSES.md',
  'asha',
  'catalogue',
  'decider',
  'dist',
  'engines',
  'evals',
  'harness-images',
  'images',
  'ladders',
  'modules',
  'node_modules',
  'package-lock.json',
  'package.json',
  'portal',
  'recipes',
  'teams',
] as const;
/** The portal's page (docs/plans/archive/portal.md R17): its static files and its compiled modules, each checked present. */
const PORTAL_SHIPPED = ['portal/index.html', 'dist/portal-build/src/portal/app.js'] as const;
/** The browser-test dependency, never shipped (R12, R17): npm ci --omit=dev leaves it out, and the tarball is checked. */
const NEVER_SHIPPED = /^node_modules\/playwright(-core)?\//;
/** Any path of an agent-suite fixture or test-only image, as the finished tarball is checked for (relative to its top). */
const SUITE_PATH = /^(images|dist\/images|teams|recipes)\/suite-|^modules\/suite_/;

/**
 * What only a test application's builds make, whatever its name (docs/plans/chat.md R69, R99, R180): its bundles' own
 * folder, outside dist/ (tools/apps/bundle.mts --fixture), and a page of tests/fixtures/apps/ compiled into the build's
 * folder of the pages. Relative to the release's top.
 * Matches "dist-fixtures/apps/x/bundle.json" and "dist/apps-build/tests/fixtures/apps/x/src/app.js"; rejects
 * "dist/apps-build/modules/app_x/src/app.js" and "dist/apps/x/bundle.json".
 * https://regex101.com/?flavor=javascript&regex=%5Edist-fixtures%5C%2F%7C%5Edist%5C%2Fapps-build%5C%2Ftests%5C%2F&testString=dist-fixtures%2Fapps%2Fx%2Fbundle.json%0Adist%2Fapps-build%2Ftests%2Ffixtures%2Fapps%2Fx%2Fsrc%2Fapp.js%0Adist%2Fapps-build%2Fmodules%2Fapp_x%2Fsrc%2Fapp.js%0Adist%2Fapps%2Fx%2Fbundle.json
 */
const TEST_APPLICATION_PATH = /^dist-fixtures\/|^dist\/apps-build\/tests\//;

/** What a test application's manifest and folder name, which is all of it a release is checked for: its bundle, its module, its teams and its folder. */
export interface TestApplicationNames {
  readonly folder: string;
  readonly slug: string;
  readonly id: string;
  readonly teams: readonly string[];
}

/**
 * The places of a release's tree where each of these test applications' own files would be, as folders from the
 * top: its bundle (`dist/apps/<slug>/`), its module (`modules/<id>/`) and each team's folder (`teams/<team>/`), where
 * a stage build places them (tools/stage-e2e/place-test-app.mts), and its page compiled into the build's folder
 * (`dist/tests/fixtures/apps/<folder>/`), which a type-only import of the page from src/ makes the compiler emit.
 * `tarballProblem` takes the list as its last argument.
 */
export function testApplicationPaths(apps: readonly TestApplicationNames[]): string[] {
  return apps.flatMap((app) => [
    `dist/apps/${app.slug}/`,
    `modules/${app.id}/`,
    ...app.teams.map((team) => `teams/${team}/`),
    `dist/tests/fixtures/apps/${app.folder}/`,
  ]);
}

/** The bound on the build and on each git and tar the release runs. */
export const CHILD_BOUND_MS = 600_000;

/** The local tap (docs/plans/archive/brew-install.md#procedure) and the bound on reading Homebrew's trust (debt-paydown-2 R9). */
const TAP = 'simplyautonomous/tap';
const TAP_TRUST_MS = 30_000;
const TRUST_COMMAND = 'brew trust --json=v1';
const TRUST_KEYS = ['casks', 'commands', 'formulae', 'taps'] as const;

/** How a command run by runGroupBounded ended: its exit code or signal, and whether its bound killed it. */
export interface GroupRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
}

/** The signals a release passes on to a group it runs: out of the terminal's process group, the group gets none. */
const PASSED_ON: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Runs `command` in a process group of its own, its output to this process's stderr, to its end or `boundMs`. At the
 * bound the whole group is killed with SIGKILL — the command and every process it started — never the command alone:
 * `npm run build` killed alone leaves its script's tsc, node and npm ci running (the 3d-modeler code review,
 * R3-RELIABILITY-001; tools/gate/process.mts kills a step's group the same way). Whatever is left of the group when
 * the command ends is killed too, and a SIGINT, SIGTERM or SIGHUP the release gets meanwhile is passed on to the group.
 * Rejects only when the command cannot start.
 */
export function runGroupBounded(
  command: string,
  args: readonly string[],
  cwd: string,
  boundMs: number,
): Promise<GroupRun> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 2, 2] });
    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals): void => {
      // A child that never started has no pid, and pid 0 would signal the release's own group.
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch (error) {
        // The group is already gone, nothing left to signal: ESRCH, no such group; or EPERM, on macOS, a group left with
        // only exited processes not yet reaped, which a group signal skips (src/daemon/process/launcher.ts's
        // signalGroup cites xnu's killpg1). Every process of the group runs as this user, so EPERM means nothing else.
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      }
    };
    const passOn = (signal: NodeJS.Signals): void => {
      killGroup(signal);
    };
    for (const signal of PASSED_ON) process.on(signal, passOn);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGKILL');
    }, boundMs);
    const done = (): void => {
      clearTimeout(timer);
      for (const signal of PASSED_ON) process.off(signal, passOn);
    };
    child.on('error', (error) => {
      done();
      reject(error);
    });
    child.on('exit', (code, signal) => {
      done();
      killGroup('SIGKILL');
      resolveRun({ code, signal, timedOut });
    });
  });
}

/** Runs `command` to its end within CHILD_BOUND_MS; one that cannot run, or outlives the bound, is thrown, named. */
function spawnBounded(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  spawn: SpawnText,
): SpawnSyncReturns<string> {
  const result = spawn(command, args, { cwd, env, encoding: 'utf8', timeout: CHILD_BOUND_MS });
  if (result.error === undefined) return result;
  const line = `${command} ${args.join(' ')}`;
  if ((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')
    throw new Error(`${line} did not finish within ${String(CHILD_BOUND_MS)} ms`, { cause: result.error });
  throw new Error(`${line} could not run`, { cause: result.error });
}

/** Runs `command` within CHILD_BOUND_MS: its stdout, or a thrown error naming its exit and its stderr. */
export function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  spawn: SpawnText = spawnSync,
): string {
  const result = spawnBounded(command, args, cwd, env, spawn);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status ?? result.signal)}:\n${result.stderr}`);
  }
  return result.stdout;
}

/**
 * Why Homebrew's answer to `brew trust --json=v1` refuses the release, or undefined when it need not (debt-paydown-2
 * R9, debt D12): Homebrew trusts the local tap, or any formula of it, by name, so a same-name tap cloned from GitHub
 * would be trusted for a load by short name. Homebrew's own interface is read:
 * `{"taps":[…],"formulae":[…],"casks":[…],"commands":[…]}`. A `brew` that is missing, fails, times out or prints
 * anything else refuses too: a check that cannot run never passes.
 */
export function tapTrustRefusal(
  read: Pick<SpawnSyncReturns<string>, 'error' | 'status' | 'signal' | 'stdout' | 'stderr'>,
): string | undefined {
  const cannot = "the local tap's trust cannot be read";
  if (read.error !== undefined) {
    const code = (read.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT')
      return `${cannot}: brew was not found on PATH (${TRUST_COMMAND}); the release is a Homebrew release and needs it`;
    if (code === 'ETIMEDOUT') return `${cannot}: ${TRUST_COMMAND} did not answer within ${String(TAP_TRUST_MS)} ms`;
    return `${cannot}: ${TRUST_COMMAND} could not run: ${read.error.message}`;
  }
  if (read.status !== 0)
    return `${cannot}: ${TRUST_COMMAND} exited ${String(read.status ?? read.signal)}:\n${read.stderr.trimEnd()}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.stdout);
  } catch (error) {
    return `${cannot}: ${TRUST_COMMAND} printed something that is not JSON (${(error as Error).message}): ${JSON.stringify(read.stdout.slice(0, 200))}`;
  }
  const store = parsed as Record<string, unknown>;
  const shaped =
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    JSON.stringify(Object.keys(store).sort(byCodeUnit)) === JSON.stringify(TRUST_KEYS) &&
    TRUST_KEYS.every(
      (key) => Array.isArray(store[key]) && (store[key] as unknown[]).every((entry) => typeof entry === 'string'),
    );
  if (!shaped)
    return `${cannot}: ${TRUST_COMMAND} printed JSON of another shape than {"taps":[…],"formulae":[…],"casks":[…],"commands":[…]}: ${JSON.stringify(read.stdout.slice(0, 200))}`;
  const taps = (store['taps'] as string[]).filter((entry) => entry === TAP);
  const formulae = (store['formulae'] as string[]).filter((entry) => entry.startsWith(`${TAP}/`));
  if (taps.length + formulae.length === 0) return undefined;
  const fix = [
    ...taps.map((tap) => `HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --tap ${tap}`),
    ...formulae.map((formula) => `HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --formula ${formula}`),
    `git -C "$(brew --repository ${TAP})" remote add origin "$(brew --repository ${TAP})"   # once, when the tap has no remote yet`,
    `HOMEBREW_NO_AUTO_UPDATE=1 brew trust --tap ${TAP}`,
  ];
  const fixLines = fix.map((line) => `  ${line}`).join('\n');
  return `Homebrew trusts the local tap by name (${[...taps, ...formulae].join(', ')}): a same-name tap cloned from GitHub would be trusted too (debt D12). Trust it by its folder instead (docs/deployments/index.md#release):\n${fixLines}`;
}

/** Reads Homebrew's trust of the local tap, bounded, and refuses as tapTrustRefusal decides. */
export function checkTapTrust(root: string, spawn: SpawnText = spawnSync): void {
  // Read-only: no auto-update, no analytics, no hints (each would add a network call or noise to a read).
  const env = { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_ENV_HINTS: '1' };
  const read = spawn('brew', ['trust', '--json=v1'], { cwd: root, env, encoding: 'utf8', timeout: TAP_TRUST_MS });
  const refusal = tapTrustRefusal(read);
  if (refusal !== undefined) throw new ReleaseRefused(refusal);
}

/** The tag `v<version>` exists and names HEAD (debt-paydown-2): HEAD's commit. Both git calls are bounded. */
export function checkTagMatchesHead(root: string, version: string, spawn: SpawnText = spawnSync): string {
  const tag = `v${version}`;
  const tagged = spawnBounded(
    'git',
    ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`],
    root,
    process.env,
    spawn,
  );
  if (tagged.status === 1 && tagged.stdout === '')
    throw new ReleaseRefused(`there is no tag ${tag} (package.json version ${version})`);
  if (tagged.status !== 0)
    throw new Error(`git rev-parse ${tag} exited ${String(tagged.status ?? tagged.signal)}:\n${tagged.stderr}`);
  const commit = run('git', ['rev-parse', 'HEAD'], root, process.env, spawn).trim();
  if (tagged.stdout.trim() !== commit)
    throw new ReleaseRefused(`HEAD (${commit}) is not the commit tagged ${tag} (${tagged.stdout.trim()})`);
  return commit;
}

/** How tools/engines/verify.mts answered for one engine (model-builds R5): verified, a difference, or no answer. */
export type EngineVerdict =
  | { readonly kind: 'verified' }
  | { readonly kind: 'failed'; readonly detail: string }
  | { readonly kind: 'network'; readonly detail: string };

/** Verifies one engine, by its id, against upstream as it is now. */
export type EngineVerifier = (id: string) => EngineVerdict;

/**
 * Refuses the release at the first engine the verifier does not verify, naming it (model-builds R5): one that differs
 * from upstream, and one the network did not answer for, since a check that cannot run never passes.
 */
export function checkEnginesVerified(ids: readonly string[], verify: EngineVerifier): void {
  for (const id of ids) {
    const verdict = verify(id);
    const how = `(npm run engines:verify -- ${id})`;
    if (verdict.kind === 'failed')
      throw new ReleaseRefused(`the engine ${id} does not verify against upstream ${how}: ${verdict.detail}`);
    if (verdict.kind === 'network')
      throw new ReleaseRefused(
        `the engine ${id} cannot be verified, the network did not answer ${how}: ${verdict.detail}`,
      );
  }
}

/**
 * The verifier the release runs: tools/engines/verify.mts under this node, in the root, bounded at CHILD_BOUND_MS
 * (model-builds R5). verify.mts exits 1 with one line `<id>: <what differs>`, `<id>: network: …` for a call that did
 * not answer; a run past the bound did not answer either. At the bound spawnSync sends node SIGTERM, on which
 * verify.mts kills each of its git commands' process groups and removes its scratch folder before it exits
 * (stopOnSignals; the short review's R1-RELIABILITY-002). A node that cannot run is thrown.
 */
export function engineVerifier(root: string, spawn: SpawnText = spawnSync): EngineVerifier {
  const script = join(root, 'tools', 'engines', 'verify.mts');
  return (id) => {
    const args = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', script, id];
    const result = spawn(process.execPath, args, {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
      timeout: CHILD_BOUND_MS,
    });
    if (result.error !== undefined) {
      if ((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')
        return { kind: 'network', detail: `verify.mts did not finish within ${String(CHILD_BOUND_MS)} ms` };
      throw new Error(`${process.execPath} ${script} ${id} could not run`, { cause: result.error });
    }
    if (result.status === 0) return { kind: 'verified' };
    const line = result.stderr.split('\n')[0] ?? '';
    const prefix = `${id}: `;
    if (result.status !== 1 || !line.startsWith(prefix))
      return { kind: 'failed', detail: `exited ${String(result.status ?? result.signal)}: ${line}` };
    const detail = line.slice(prefix.length);
    return detail.startsWith('network: ') ? { kind: 'network', detail } : { kind: 'failed', detail };
  };
}

/**
 * What is wrong with the finished tarball, as `tar -tzf` lists it, or undefined when nothing is: the release checks
 * the tarball itself, not only the steps that built it. Its one folder, `name`, holds exactly the entries ENTRIES
 * names, no agent-suite fixture or test-only image, nothing that is held back (tools/release/held-back.mts: `held`, its
 * list and the build's folders for it), the portal whole, no browser-test package (portal R17, R12), and nothing of a
 * test application (R69, R99, R180): not its bundles' folder, a page of tests/fixtures/apps/ compiled into the build, nor
 * any folder of `testApplications` (`testApplicationPaths` of the tree's test applications), as a folder with its slash or
 * as the one entry a link or a file of that name makes. The list is required: a caller with none to give passes `[]`, which
 * says there are none, and a call that leaves it out is an error, not a release that is taken to hold none.
 */
export function tarballProblem(
  listed: readonly string[],
  name: string,
  held: HeldBackPaths,
  testApplications: readonly string[],
): string | undefined {
  const testApp = listed.filter((entry) => {
    const path = entry.slice(name.length + 1);
    return (
      TEST_APPLICATION_PATH.test(path) ||
      testApplications.some((folder) => path.startsWith(folder) || path === folder.slice(0, -1))
    );
  });
  if (testApp.length > 0) return `holds a test application's files (R69, R99, R180): ${testApp.join(', ')}`;
  const topLevel = [...new Set(listed.map((entry) => entry.split('/').slice(0, 2).join('/')))];
  const expected = new Set([name, `${name}/`, ...ENTRIES.map((entry) => `${name}/${entry}`)]);
  const unexpected = topLevel.filter((entry) => !expected.has(entry));
  if (unexpected.length > 0) return `holds unexpected entries: ${unexpected.join(', ')}`;
  const testOnly = listed.filter((entry) => SUITE_PATH.test(entry.slice(name.length + 1)));
  if (testOnly.length > 0) return `holds the agent suite's test-only files: ${testOnly.join(', ')}`;
  const heldIn = heldBackIn(
    listed.filter((entry) => entry.startsWith(`${name}/`)).map((entry) => entry.slice(name.length + 1)),
    held,
  );
  if (heldIn.length > 0) return `holds what is held back (tools/release/held-back.mts): ${heldIn.join(', ')}`;
  const missingPortal = PORTAL_SHIPPED.filter((path) => !listed.includes(`${name}/${path}`));
  if (missingPortal.length > 0) return `lacks the portal's ${missingPortal.join(', ')}`;
  const testPackages = listed.filter((entry) => NEVER_SHIPPED.test(entry.slice(name.length + 1)));
  if (testPackages.length > 0) return `holds a test-only package: ${testPackages.join(', ')}`;
  return undefined;
}

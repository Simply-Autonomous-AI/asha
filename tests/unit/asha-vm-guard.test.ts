// The guard of docs/plans/archive/asha-vm.md R1, R9 and R12 (A1, A18): no file under src/, tools/ or the suites' folders names
// colima's shared VM — its socket path, its profile or the Docker context `colima` — but `vm.ts`, where
// SHARED_VM_PROFILE is defined, recorded results and release evidence. Each of the build notes' six patterns, and the
// comparison the fifth completion review found (M2), is seen to fail on a planted literal (PRINCIPLES §3). tests/unit/
// is not read: a fake's own profile may be any string. evals/ is not read either, R12 naming the suites' folders
// alone: it holds dated probe records, each run by hand and kept as it
// ran, and 34 of them name `default` (counted 2026-11-26, the short review's R1-DESIGN-004), as does
// evals/patterns/selection.ts's read of the environment; D213 holds them until each is ported or retired. The one a
// review found could start `default` with new mounts, the film crew's r34 probe, targets asha's VM alone since.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO = join(import.meta.dirname, '..', '..');

/** The build notes' patterns (#notes-guard), each by the name a failure gives. `\s` spans a line break. */
const PATTERNS: readonly (readonly [string, RegExp])[] = [
  // The shared VM's folder: matches "~/.colima/default/docker.sock"; rejects "~/.colima/asha/docker.sock".
  ['the shared socket path', /\.colima\/default\b/g],
  // The context as two arguments, on one line or two: matches "'--context', 'colima'"; rejects "'--context', 'colima-asha'".
  ["'--context', 'colima'", /['"]--context['"]\s*,\s*['"]colima['"]/g],
  // The context in a command line: matches "--context colima ps"; rejects "--context colima-asha ps".
  ['--context colima', /--context[ =]colima(?![-\w])/g],
  // A runtime's profile prop: matches "profile: 'default'"; rejects "profile: ASHA_VM_PROFILE".
  ["profile: 'default'", /profile:\s*['"]default['"]/g],
  // The profile as two arguments: matches "'--profile', 'default'"; rejects "'--profile', ASHA_VM_PROFILE".
  ["'--profile', 'default'", /['"]--profile['"]\s*,\s*['"]default['"]/g],
  // The profile in a command line: matches "--profile default --"; rejects "--profile defaults".
  ['--profile default', /--profile[ =]default\b/g],
  // A profile compared to the literal, either way round: matches "profile === 'default'", "'default' !== profile";
  // rejects "profile === SHARED_VM_PROFILE" (the fifth completion review's M2: resources/reader.ts held it so).
  ["profile === 'default'", /\bprofile\s*[!=]==?\s*['"]default['"]|['"]default['"]\s*[!=]==?\s*profile\b/g],
  // The read removed in step 7: matches "readVmResources(runner, 'colima')"; rejects "readVmReport(runner, socket)".
  ["readVmResources(…, 'colima')", /readVmResources\([^)]*['"]colima['"]/g],
];

const PRODUCTION = ['src', 'tools'] as const;
const SUITES = [
  'tests/agents',
  'tests/eval',
  'tests/integration',
  'tests/live',
  'tests/studio',
  'tests/helpers',
] as const;
const EXEMPT = ['src/daemon/container-runtime/vm.ts', 'tests/agents/results/', 'tools/release/evidence/'] as const;
/** The files read: matches "film-run.ts", "make.mts", "sample.sh"; rejects "README.md". */
const READ = /\.(ts|mts|mjs|sh)$/;
/** More files than any one folder holds: the walk reached the whole tree. */
const AT_LEAST_READ = 100;

interface Source {
  readonly path: string;
  readonly text: string;
}

const exempt = (rel: string): boolean =>
  EXEMPT.some((path) => rel === path || rel.startsWith(path) || `${rel}/` === path);

/** Every file the guard reads under `dir`, relative to the repository, whole. */
function walk(dir: string): Source[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry): Source[] => {
    const path = join(dir, entry.name);
    const rel = relative(REPO, path);
    if (exempt(rel)) return [];
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path);
    return READ.test(entry.name) ? [{ path: rel, text: readFileSync(path, 'utf8') }] : [];
  });
}

/** Every file the guard reads under `folders`. */
function sources(folders: readonly string[]): Source[] {
  return folders.flatMap((folder) => walk(join(REPO, folder)));
}

/** Each match, as `<file>:<line>: <pattern>`, the line the match begins on. */
function matches(files: readonly Source[]): string[] {
  return files.flatMap(({ path, text }) =>
    PATTERNS.flatMap(([name, pattern]) =>
      [...text.matchAll(pattern)].map(
        (match) => `${path}:${String(text.slice(0, match.index).split('\n').length)}: ${name}`,
      ),
    ),
  );
}

/** `files` with `path`'s text changed by `plant`. */
function planted(files: readonly Source[], path: string, plant: (text: string) => string): Source[] {
  const index = files.findIndex((file) => file.path === path);
  expect(index, `${path} is read by the guard`).toBeGreaterThanOrEqual(0);
  return files.map((file, i) => (i === index ? { path, text: plant(file.text) } : file));
}

/** The 1-based line of `text` that holds `needle` first. */
function lineOf(text: string, needle: string): number {
  const at = text.indexOf(needle);
  expect(at, `${JSON.stringify(needle)} is in the text`).toBeGreaterThanOrEqual(0);
  return text.slice(0, at).split('\n').length;
}

describe('the shared VM named nowhere but vm.ts (docs/plans/archive/asha-vm.md R1, R9, R12)', () => {
  it('production: no file under src/ or tools/ matches a pattern (A1)', () => {
    expect(matches(sources(PRODUCTION))).toEqual([]);
  });

  it("production: profile: 'default' put back in compose.ts, or the literal passed to the sweep's runtime, fails naming the file and line (A1)", () => {
    const files = sources(PRODUCTION);
    const COMPOSE = 'src/daemon/compose.ts';
    const text = present(files.find((file) => file.path === COMPOSE)).text;
    const plants = [
      ['profile: ASHA_VM_PROFILE,', "profile: 'default',"],
      ['profile: SHARED_VM_PROFILE,\n    homeId', "profile: 'default',\n    homeId"],
    ] as const;
    expect(
      plants.map(([constant, literal]) => matches(planted(files, COMPOSE, (t) => t.replace(constant, literal)))),
    ).toEqual(plants.map(([constant]) => [`${COMPOSE}:${String(lineOf(text, constant))}: profile: 'default'`]));
  });

  it('production: vm.ts, which defines SHARED_VM_PROFILE, is the one file exempt', () => {
    const vm = readFileSync(join(REPO, 'src/daemon/container-runtime/vm.ts'), 'utf8');
    expect(vm).toContain("export const SHARED_VM_PROFILE = 'default';");
    expect(sources(PRODUCTION).map((file) => file.path)).not.toContain('src/daemon/container-runtime/vm.ts');
  });

  it('suites: no file under the suites’ folders matches a pattern (A18)', () => {
    expect(matches(sources(SUITES))).toEqual([]);
  });

  it.each([
    ["'--context', 'colima' on one line", "['--context', 'colima', 'exec']", "'--context', 'colima'"],
    ["'--context', 'colima' split over two lines", "'--context',\n      'colima',", "'--context', 'colima'"],
    ['the shared socket path', '`unix://${homedir()}/.colima/default/docker.sock`', 'the shared socket path'],
    ["profile: 'default'", "{ profile: 'default' }", "profile: 'default'"],
    ["'--profile', 'default'", "['ssh', '--profile', 'default', '--']", "'--profile', 'default'"],
    ["readVmResources(runner, 'colima')", "readVmResources(runner, 'colima')", "readVmResources(…, 'colima')"],
    ['--context colima in a command line', "'docker --context colima ps'", '--context colima'],
    ['--profile default in a command line', "'colima ssh --profile default -- uname -m'", '--profile default'],
    ["profile === 'default'", "return profile === 'default' ? 'colima' : x;", "profile === 'default'"],
    ["'default' !== profile", "if ('default' !== profile) return;", "profile === 'default'"],
  ])(
    'suites: %s planted in tests/studio/video-preflight.ts fails naming the file and line (A18)',
    (_, literal, name) => {
      // A suite file the public export ships, so a published clone plants it too (it planted tests/studio/film-run.ts
      // until the film crew left the export: the owner's answer to oss-0-2-8-film-crew; docs/plans/archive/oss-release.md R12).
      const HOST = 'tests/studio/video-preflight.ts';
      const files = sources(SUITES);
      const text = present(files.find((file) => file.path === HOST)).text;
      // Planted after the file's last newline: on the line after its last.
      const line = text.split('\n').length;
      expect(matches(planted(files, HOST, (t) => `${t}${literal}\n`))).toEqual([`${HOST}:${String(line)}: ${name}`]);
    },
  );

  it("suites: asha's own context, --context colima-asha, passes", () => {
    expect(
      matches([{ path: 'x.sh', text: 'docker --context colima-asha ps\ndocker --context=colima-asha ps\n' }]),
    ).toEqual([]);
  });

  it('suites: recorded results and release evidence are not read', () => {
    const read = [...sources(SUITES), ...sources(PRODUCTION)].map((file) => file.path);
    expect(
      read.filter((path) => path.startsWith('tests/agents/results/') || path.startsWith('tools/release/evidence/')),
    ).toEqual([]);
    expect(read.length).toBeGreaterThan(AT_LEAST_READ);
  });
});

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value');
  return value;
}

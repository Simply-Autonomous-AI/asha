// One Node version everywhere (docs/plans/archive/node-24-upgrade.md R4, R20; PRINCIPLES §21): `.nvmrc`, GitHub's job,
// the Homebrew formula's pin, the `asha` script's NODE_RANGE (which refuses another Node before anything runs: leftover 74),
// `engines.node` and `@types/node` all name NODE_MAJOR, and each mismatch is named by its
// source, and every Dockerfile under images/ and harness-images/ joins since the plan's step 6, the commit that moved
// every image's base (a `FROM ${ARG}` names no version and is left to the image it names).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The Node major every source names (the owner's answers to node-upgrade-target (c) and node24-engines-drop-22 (a)). */
const NODE_MAJOR = 24;
/** The texts the version is read from, each by its path. */
interface Sources {
  readonly nvmrc: string;
  readonly checkYml: string;
  readonly formula: string;
  readonly launcher: string;
  readonly packageJson: string;
  /** Each Dockerfile's text by its repository path. */
  readonly dockerfiles: Readonly<Record<string, string>>;
}

const PATHS = {
  nvmrc: '.nvmrc',
  checkYml: '.github/workflows/check.yml',
  formula: 'tools/release/asha.rb.in',
  launcher: 'asha',
  packageJson: 'package.json',
} as const;

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** Every Dockerfile under images/ and harness-images/, by repository path. */
function dockerfilePaths(): string[] {
  return ['images', 'harness-images']
    .flatMap((folder) => readdirSync(join(ROOT, folder)).map((image) => `${folder}/${image}/Dockerfile`))
    .filter((path) => existsSync(join(ROOT, path)))
    .sort((a, b) => a.localeCompare(b));
}

/** Every file named Dockerfile at any depth under images/ and harness-images/, by repository path, in the order of the list above. */
function dockerfilesAnywhere(): string[] {
  return ['images', 'harness-images']
    .flatMap((folder) =>
      readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name === 'Dockerfile')
        .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).split(sep).join('/')),
    )
    .sort((a, b) => a.localeCompare(b));
}

function repoSources(): Sources {
  return {
    nvmrc: read(PATHS.nvmrc),
    checkYml: read(PATHS.checkYml),
    formula: read(PATHS.formula),
    launcher: read(PATHS.launcher),
    packageJson: read(PATHS.packageJson),
    dockerfiles: Object.fromEntries(dockerfilePaths().map((path) => [path, read(path)])),
  };
}

/**
 * One range clause, its major captured: matches "^24.0.0", "~24.0.0" and ">=26"; rejects "24.0.0" and "^24.x". Tester:
 * https://regex101.com/?regex=%5E(%3F%3A%5C%5E%7C~%7C%3E%3D)(%5Cd%2B)(%3F%3A%5C.%5Cd%2B)%7B0%2C2%7D%24&testString=%5E24.0.0
 */
const CLAUSE = /^(?:\^|~|>=)(\d+)(?:\.\d+){0,2}$/;
/**
 * A workflow's `node-version:` line, its value captured: matches "          node-version: 24"; rejects "node: 24". Tester:
 * https://regex101.com/?regex=%5E%20*node-version%3A%20*(%5Cw%2B)%24&testString=%20%20node-version%3A%2024&flags=gm
 */
const NODE_VERSION_LINE = /^ *node-version: *(\w+)$/gm;
/**
 * A formula's dependency on a node formula, its name captured: matches `depends_on "node@24"` and `depends_on "node"`;
 * rejects `depends_on "colima"`. Tester:
 * https://regex101.com/?regex=depends_on%20%22(node%5B%5E%22%5D*)%22&testString=depends_on%20%22node%4024%22&flags=g
 */
const DEPENDS_ON_NODE = /depends_on "(node[^"]*)"/g;
/**
 * A formula's `formula_opt_bin("…")`, its argument captured: matches `formula_opt_bin("node@24")`; rejects
 * `opt_bin("node")`. Tester:
 * https://regex101.com/?regex=formula_opt_bin%5C(%22(%5B%5E%22%5D*)%22%5C)&testString=formula_opt_bin(%22node%4024%22)&flags=g
 */
const OPT_BIN = /formula_opt_bin\("([^"]*)"\)/g;
/**
 * A Dockerfile's FROM naming the node image, its tag captured: matches "FROM node:24-alpine@sha256:…" (captures
 * "24-alpine"); rejects "FROM ${ASHA_PLUGIN_BASE}" and "FROM python:3.14". Tester:
 * https://regex101.com/?regex=%5EFROM%20node%3A(%5B%5E%40%5Cs%5D%2B)&testString=FROM%20node%3A24-alpine%40sha256%3Aab&flags=gm
 */
const FROM_NODE = /^FROM node:([^@\s]+)/gm;
/**
 * The launcher's range line, its value captured: matches `NODE_RANGE='^24.0.0'`; rejects `NODE_RANGE=24`. Tester:
 * https://regex101.com/?regex=%5ENODE_RANGE%3D'(%5B%5E'%5D*)'%24&testString=NODE_RANGE%3D'%5E24.0.0'&flags=gm
 */
const NODE_RANGE_LINE = /^NODE_RANGE='([^']*)'$/gm;

/** The major of `^M.m.p`, `~M.m.p` or `>=M[.m[.p]]`; NaN for anything else. */
function majorOf(clause: string): number {
  const m = CLAUSE.exec(clause.trim());
  return m === null ? Number.NaN : Number(m[1]);
}

/** Every source that names a Node major other than `major`, as `<path>: <what it says>`; none when all agree. */
function nodeVersionProblems(sources: Sources, major: number): string[] {
  const problems: string[] = [];
  if (sources.nvmrc.trim() !== String(major)) {
    problems.push(`${PATHS.nvmrc}: ${JSON.stringify(sources.nvmrc.trim())}, not ${String(major)}`);
  }
  const ymlVersions = [...sources.checkYml.matchAll(NODE_VERSION_LINE)].map((m) => m[1] ?? '');
  if (ymlVersions.length !== 1 || ymlVersions[0] !== String(major)) {
    problems.push(`${PATHS.checkYml}: node-version ${JSON.stringify(ymlVersions)}, not [${String(major)}]`);
  }
  const dependsOn = [...sources.formula.matchAll(DEPENDS_ON_NODE)].map((m) => m[1] ?? '');
  if (dependsOn.length !== 1 || dependsOn[0] !== `node@${String(major)}`) {
    problems.push(`${PATHS.formula}: depends_on ${JSON.stringify(dependsOn)}, not ["node@${String(major)}"]`);
  }
  const optBin = [...sources.formula.matchAll(OPT_BIN)].map((m) => m[1] ?? '');
  if (optBin.length !== 1 || optBin[0] !== `node@${String(major)}`) {
    problems.push(`${PATHS.formula}: formula_opt_bin ${JSON.stringify(optBin)}, not ["node@${String(major)}"]`);
  }
  const pkg = JSON.parse(sources.packageJson) as {
    engines?: { node?: string };
    devDependencies?: Record<string, string>;
  };
  const engines = pkg.engines?.node ?? '';
  const clauses = engines.split('||').map((c) => c.trim());
  if (!clauses.includes(`^${String(major)}.0.0`)) {
    problems.push(`${PATHS.packageJson}: engines.node ${JSON.stringify(engines)} holds no ^${String(major)}.0.0`);
  }
  const lowest = Math.min(...clauses.map(majorOf));
  if (lowest !== major) {
    problems.push(`${PATHS.packageJson}: engines.node's lowest major is ${String(lowest)}, not ${String(major)}`);
  }
  // The launcher reads one caret range on one major (`^M.0.0`: the major must be M), so engines must be exactly that.
  const ranges = [...sources.launcher.matchAll(NODE_RANGE_LINE)].map((m) => m[1] ?? '');
  if (ranges.length !== 1 || ranges[0] !== `^${String(major)}.0.0` || ranges[0] !== engines) {
    problems.push(
      `${PATHS.launcher}: NODE_RANGE ${JSON.stringify(ranges)} is not ["^${String(major)}.0.0"] or not package.json's engines.node ${JSON.stringify(engines)}`,
    );
  }
  const types = pkg.devDependencies?.['@types/node'] ?? '';
  if (majorOf(types) !== major) {
    problems.push(`${PATHS.packageJson}: @types/node ${JSON.stringify(types)}, not major ${String(major)}`);
  }
  Object.entries(sources.dockerfiles).forEach(([path, text]) => {
    [...text.matchAll(FROM_NODE)]
      .map((m) => m[1] ?? '')
      .filter((tag) => !tag.startsWith(`${String(major)}-`))
      .forEach((tag) => problems.push(`${path}: FROM node:${tag}, not node:${String(major)}-…`));
  });
  return problems;
}

describe(`one Node version, ${String(NODE_MAJOR)}, in every source (node-24-upgrade R4, R20)`, () => {
  it('finds no source that names another major in the tree', () => {
    expect(nodeVersionProblems(repoSources(), NODE_MAJOR)).toEqual([]);
  });

  const tree = repoSources();
  const cases: readonly [string, Sources, readonly string[]][] = [
    ['.nvmrc', { ...tree, nvmrc: '22\n' }, ['.nvmrc: "22", not 24']],
    [
      'engines.node without its ^24.0.0',
      { ...tree, packageJson: tree.packageJson.replace('"node": "^24.0.0"', '"node": "^22.13.0"') },
      [
        'package.json: engines.node "^22.13.0" holds no ^24.0.0',
        "package.json: engines.node's lowest major is 22, not 24",
        'asha: NODE_RANGE ["^24.0.0"] is not ["^24.0.0"] or not package.json\'s engines.node "^22.13.0"',
      ],
    ],
    [
      'engines.node admitting 22 below 24',
      { ...tree, packageJson: tree.packageJson.replace('"node": "^24.0.0"', '"node": "^22.13.0 || ^24.0.0"') },
      [
        "package.json: engines.node's lowest major is 22, not 24",
        'asha: NODE_RANGE ["^24.0.0"] is not ["^24.0.0"] or not package.json\'s engines.node "^22.13.0 || ^24.0.0"',
      ],
    ],
    [
      '@types/node',
      { ...tree, packageJson: tree.packageJson.replace('"@types/node": "~24.0.0"', '"@types/node": "~22.13.0"') },
      ['package.json: @types/node "~22.13.0", not major 24'],
    ],
    [
      "the launcher's NODE_RANGE",
      { ...tree, launcher: tree.launcher.replace("NODE_RANGE='^24.0.0'", "NODE_RANGE='^22.13.0'") },
      ['asha: NODE_RANGE ["^22.13.0"] is not ["^24.0.0"] or not package.json\'s engines.node "^24.0.0"'],
    ],
    [
      'check.yml',
      { ...tree, checkYml: tree.checkYml.replace('node-version: 24', 'node-version: 22') },
      ['.github/workflows/check.yml: node-version ["22"], not [24]'],
    ],
    [
      "the formula's node@24 as node@22",
      { ...tree, formula: tree.formula.replaceAll('node@24', 'node@22') },
      [
        'tools/release/asha.rb.in: depends_on ["node@22"], not ["node@24"]',
        'tools/release/asha.rb.in: formula_opt_bin ["node@22"], not ["node@24"]',
      ],
    ],
    [
      "the formula's node@24 as the unversioned node",
      { ...tree, formula: tree.formula.replaceAll('node@24', 'node') },
      [
        'tools/release/asha.rb.in: depends_on ["node"], not ["node@24"]',
        'tools/release/asha.rb.in: formula_opt_bin ["node"], not ["node@24"]',
      ],
    ],
    [
      'a Dockerfile on node:22-alpine',
      {
        ...tree,
        dockerfiles: { ...tree.dockerfiles, 'images/memory/Dockerfile': 'FROM node:22-alpine@sha256:ab\nUSER node\n' },
      },
      ['images/memory/Dockerfile: FROM node:22-alpine, not node:24-…'],
    ],
    [
      'plugin-base on an unversioned node tag',
      {
        ...tree,
        dockerfiles: {
          ...tree.dockerfiles,
          'harness-images/plugin-base/Dockerfile': 'FROM node:bookworm-slim@sha256:ab\n',
        },
      },
      ['harness-images/plugin-base/Dockerfile: FROM node:bookworm-slim, not node:24-…'],
    ],
  ];
  it("reads every Dockerfile under images/ and harness-images/, plugin-base and the coding team's twin included", () => {
    expect(Object.keys(tree.dockerfiles)).toEqual(
      expect.arrayContaining([
        'harness-images/plugin-base/Dockerfile',
        'images/coding-team-member/Dockerfile',
        'images/suite-coding-team-member/Dockerfile',
      ]),
    );
    // ... and every Dockerfile there is, found a second way, by a walk of the whole folders for a file of that name: a count
    // kept by hand needed a line for each image added (the film crew's, which the public export leaves out, is named in
    // tests/unit/node-version-tree.test.ts, and is in the other tree's list as in this one's).
    expect(Object.keys(tree.dockerfiles)).toEqual(dockerfilesAnywhere());
  });

  it.each(cases)('names %s, changed to another major, and that source alone', (_, sources, expected) => {
    expect(sources).not.toEqual(tree);
    expect(nodeVersionProblems(sources, NODE_MAJOR)).toEqual(expected);
  });
});

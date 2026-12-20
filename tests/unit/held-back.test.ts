// The one list of what is held back from every artifact (tools/release/held-back.mts; chat R115, R119, R123, R126): its
// entries and their forms, read as git's `:(glob)` reads them, the folders the build makes for them, and, on
// repositories of their own with a held image, a held team pack, a held application and the tests and the docs page that
// go with them, that the release's listings, its archive and its tarball check, and the public export leave them out,
// and that a release is not refused for them (an API no record holds, a notice no agreement shows) though the same tree
// is refused without the list. The tree's own list is empty since Chat's release task (T28) took Chat's entries out; what
// is asserted here holds for any list, and in a clone of the export.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { ENTRIES, ReleaseRefused, tarballProblem, type SpawnText } from '../../tools/release/checks.mjs';
import {
  HELD_BACK,
  HeldBackInvalid,
  checkHeldBack,
  exceptionReaches,
  heldBackIn,
  heldBackPathspecs,
  heldBackPaths,
  heldBackWithin,
  isHeldBack,
  releasedWhileHeld,
} from '../../tools/release/held-back.mjs';
import { NOT_SHIPPED, archiveArgs, checkPreconditions, notShipped } from '../../tools/release/preconditions.mjs';
import { exportRelease } from '../../tools/oss/export.mjs';
import { classify, parseManifest, readManifest } from '../../tools/oss/manifest.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const MAX_LISTING = 268_435_456;
const DIGEST_LENGTH = 64;

describe('the list: its entries are folders, files and patterns, and a bad one is refused by name', () => {
  it('accepts the tree-s own list and every form: a folder, a file, a pattern, an exception, a path not made yet', () => {
    expect(() => {
      checkHeldBack(HELD_BACK);
      checkHeldBack(['images/a/', 'docs/b.md', 'tests/**/c-*', '!tests/unit/c-old.test.ts', 'modules/not_made_yet/']);
      checkHeldBack([]);
    }).not.toThrow();
  });

  it.each([
    ['an empty entry', [''], 'the entry "" is empty'],
    ['an absolute entry', ['/images/a/'], 'the entry "/images/a/" starts with /'],
    ['a .. segment', ['images/../a/'], 'the entry "images/../a/" has an empty, . or .. segment'],
    ['an empty segment', ['images//a/'], 'the entry "images//a/" has an empty, . or .. segment'],
    ['a backslash', ['images\\a/'], 'holds a character other than'],
    ['a ? in a name', ['images/a?'], 'holds a character other than'],
    ['a space in a name', ['images/a b'], 'holds a character other than'],
    ['a ** inside a name', ['tests/a**b'], 'has ** inside a name: ** is a whole segment'],
    ['a ** at the end', ['tests/**'], 'ends in **: write the folder with its trailing /'],
    ['a folder with a * in it', ['tests/*/'], 'is a folder with a * in it: write a pattern'],
    [
      'an exception that keeps a folder in',
      ['!tests/a/'],
      'keeps a folder in: an exception is one file or one pattern',
    ],
    ['an entry twice', ['images/a/', 'images/a/'], 'the entry "images/a/" is listed twice'],
    [
      'an exception for a file inside a held folder',
      ['images/a/', '!images/a/src/x.ts'],
      'the entry "!images/a/src/x.ts" keeps a path of the held folder "images/a/" in',
    ],
    [
      'an exception that is a pattern, outside every held folder',
      ['tests/**/c-*', '!tests/unit/c-*.test.ts'],
      'the entry "!tests/unit/c-*.test.ts" has a * in it: an exception is one file, never a pattern',
    ],
    [
      'an exception with ** in it, which would un-hold every Chat test of a folder',
      ['tests/**/chat-*', '!tests/**/chat-old'],
      'the entry "!tests/**/chat-old" has a * in it: an exception is one file, never a pattern',
    ],
    [
      'an exception pattern that starts with ** and so reaches into a held folder',
      ['images/a/', '!**/chat-*'],
      'the entry "!**/chat-*" keeps a path of the held folder "images/a/" in',
    ],
    [
      'an exception pattern with a * for a folder name that reaches into a held folder',
      ['tests/fixtures/a/', 'tests/**/c-*', '!tests/*/a/x.json'],
      'the entry "!tests/*/a/x.json" keeps a path of the held folder "tests/fixtures/a/" in',
    ],
  ])('refuses %s', (_what, held, rule) => {
    expect(() => {
      checkHeldBack(held);
    }).toThrow(HeldBackInvalid);
    expect(() => {
      checkHeldBack(held);
    }).toThrow(rule);
  });

  it('holds a path inside a held folder, a held file and a file a pattern matches, and no neighbour', () => {
    const held = ['images/a/', 'docs/b.md', 'tests/**/c-*', 'tests/helpers/d-*'];
    const inside = [
      'images/a/',
      'images/a/Dockerfile',
      'images/a/src/api.ts',
      'docs/b.md',
      'tests/c-top.ts',
      'tests/unit/c-one.test.ts',
      'tests/x/y/c-deep.ts',
      'tests/helpers/d-one.ts',
    ];
    const beside = [
      'images/a',
      'images/ab/Dockerfile',
      'images/b/a/x',
      'docs/b.md.bak',
      'docs/b.html',
      'tests/unit/c.test.ts',
      'tests/unit/xc-one.test.ts',
      'tests/x/c-dir/file.ts',
      'tests/unit/d-one.ts',
      'tests/helpers/sub/d-one.ts',
    ];
    expect(inside.map((path) => isHeldBack(held, path))).toEqual(inside.map(() => true));
    expect(beside.map((path) => isHeldBack(held, path))).toEqual(beside.map(() => false));
  });

  it('keeps in the file an exception names, and the files its pattern matches', () => {
    const held = ['tests/**/chat-*', '!tests/unit/chat-old.test.ts', '!tests/old/chat-*'];
    expect(
      [
        'tests/unit/chat-new.test.ts',
        'tests/unit/chat-old.test.ts',
        'tests/old/chat-a.ts',
        'tests/other/chat-a.ts',
      ].map((path) => isHeldBack(held, path)),
    ).toEqual([true, false, false, true]);
  });

  it('says whether an exception names or matches a path that is a folder or inside it', () => {
    const reaches = (exception: string, folder: string): boolean => exceptionReaches(exception, folder);
    expect([
      reaches('!images/a/src/x.ts', 'images/a'),
      reaches('images/a/src/x.ts', 'images/a'),
      reaches('!**/c-*', 'images/a'),
      reaches('!**/c-*', 'tests'),
      reaches('!*/a/x', 'images/a'),
      reaches('!images/a', 'images/a'),
      reaches('!tests/unit/x.ts', 'tests'),
      reaches('!tests/**/c-*', 'tests/unit'),
    ]).toEqual([true, true, true, true, true, true, true, true]);
    expect([
      reaches('!tests/unit/x.ts', 'images/a'),
      reaches('!tests/unit/x.ts', 'tests/fixtures/a'),
      reaches('!images/a/x', 'images/b'),
      reaches('!images/x', 'images/a'),
      reaches('!tests/old/c-*', 'tests/other'),
    ]).toEqual([false, false, false, false, false]);
  });

  it('writes each entry as git leaves it out, a pattern as its own glob, and no pathspec for an exception', () => {
    expect(heldBackPathspecs(['images/a/', 'docs/b.md', 'tests/**/c-*', '!tests/unit/c-old.test.ts'])).toEqual([
      ':(exclude)images/a/',
      ':(exclude)docs/b.md',
      ':(exclude,glob)tests/**/c-*',
    ]);
  });

  it("builds the release's own exclusions from the list: the suite fixtures first, then each held path", () => {
    expect(notShipped(['images/a/', 'tests/**/c-*'])).toEqual([
      ':(exclude)teams/suite-*',
      ':(exclude)images/suite-*',
      ':(exclude)recipes/suite-*',
      ':(exclude)modules/suite_*',
      ':(exclude)images/a/',
      ':(exclude,glob)tests/**/c-*',
    ]);
    expect(NOT_SHIPPED).toEqual(notShipped(HELD_BACK));
  });

  it('says which folders may hold a held path, so that a test that walks a folder is read for the names of held paths', () => {
    const held = ['images/a/', 'docs/b.md', 'tests/**/c-*', 'tests/helpers/d-*', '!tests/unit/c-old.test.ts'];
    const may = ['images', 'images/a', 'docs', 'tests', 'tests/unit', 'tests/x/y', 'tests/helpers'];
    const may_not = ['src', 'images/b', 'docs/plans', 'tools'];
    expect(may.map((folder) => heldBackWithin(held, folder))).toEqual(may.map(() => true));
    expect(may_not.map((folder) => heldBackWithin(held, folder))).toEqual(may_not.map(() => false));
    expect(heldBackWithin(['tests/helpers/d-*'], 'tests/unit')).toBe(false);
  });
});

describe("the list's patterns are read as git reads them", () => {
  const FILES = [
    'tests/c-top.ts',
    'tests/unit/c-one.test.ts',
    'tests/unit/xc-one.test.ts',
    'tests/unit/c.test.ts',
    'tests/x/y/c-deep.ts',
    'tests/x/c-dir/file.ts',
    'tests/helpers/d-one.ts',
    'tests/helpers/sub/d-one.ts',
    'tests/unit/d-one.ts',
    'docs/architecture/modules-a.md',
    'docs/architecture/modules-a.html',
    'docs/modules-b.md',
    'docs/sub/deep/modules-c.md',
    'a/b/c',
    'a/x/b/y/c',
    'a/x/y/b/c',
    'a/c',
    'ab/c',
  ];
  const PATTERNS = [
    'tests/**/c-*',
    'tests/*/c-*',
    'tests/helpers/d-*',
    'tests/**/d-*',
    'docs/**/modules-*.md',
    'docs/*/modules-*',
    'a/**/b/**/c',
    'a/**/c',
    '**/c-one.test.ts',
    '*/c',
    'tests/unit/*-one*',
    'tests/unit/*c*one*',
  ];

  it('holds exactly the files that git lists for the same pattern in `:(glob)` form', () => {
    const repo = mkdtempSync(join(tmpdir(), 'asha-held-glob-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    FILES.forEach((path) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), 'x\n');
    });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    const listed = (pattern: string): string[] =>
      execFileSync('git', ['ls-files', '--', `:(glob)${pattern}`], { cwd: repo, encoding: 'utf8' })
        .split('\n')
        .filter((path) => path !== '');
    const ours = (pattern: string): string[] => FILES.filter((path) => isHeldBack([pattern], path));
    expect(PATTERNS.map((pattern) => [pattern, ours(pattern).sort(byCodeUnit)])).toEqual(
      PATTERNS.map((pattern) => [pattern, listed(pattern).sort(byCodeUnit)]),
    );
  });
});

describe("the build's folders for what is held back (tsconfig.build.json, tsconfig.apps.json, tools/apps/bundle.mts)", () => {
  const files: Readonly<Record<string, string>> = {
    'modules/app_a/module.json': JSON.stringify({ application: { slug: 'a-slug' } }),
  };
  const read = (path: string): string | undefined => files[path];

  it('names where the build writes for an image, an evals folder and an application, the slug read from its manifest', () => {
    const held = ['images/i/', 'evals/e/', 'modules/app_a/', 'tests/**/x-*', 'docs/y.md'];
    expect(heldBackPaths(held, read).dist).toEqual([
      'dist/images/i',
      'dist/evals/e',
      'dist/modules/app_a',
      'dist/apps-build/modules/app_a',
      'dist/apps/a-slug',
    ]);
  });

  it('names no slug folder for an application not made yet, and refuses a manifest it cannot read a slug from', () => {
    expect(heldBackPaths(['modules/app_none/'], read).dist).toEqual([
      'dist/modules/app_none',
      'dist/apps-build/modules/app_none',
    ]);
    expect(() => heldBackPaths(['modules/app_b/'], () => '{')).toThrow('modules/app_b/module.json is not JSON');
    expect(() => heldBackPaths(['modules/app_b/'], () => '{}')).toThrow('names no application slug');
    expect(() => heldBackPaths(['modules/app_b/'], () => '{"application":{"slug":"../x"}}')).toThrow(
      'names no application slug',
    );
  });

  it("finds a tarball's held paths, in the tree and in what the build made for them", () => {
    const paths = heldBackPaths(['images/i/', 'modules/app_a/', 'tests/**/x-*'], read);
    const listed = [
      'images/i/Dockerfile',
      'images/other/Dockerfile',
      'dist/images/i/src/main.js',
      'dist/images/other/src/main.js',
      'dist/apps/a-slug/ui/app.js',
      'dist/apps/other/ui/app.js',
      'dist/apps-build/modules/app_a/src/app.js',
      'tests/unit/x-1.test.ts',
    ];
    expect(heldBackIn(listed, paths)).toEqual([
      'images/i/Dockerfile',
      'dist/images/i/src/main.js',
      'dist/apps/a-slug/ui/app.js',
      'dist/apps-build/modules/app_a/src/app.js',
      'tests/unit/x-1.test.ts',
    ]);
  });

  it("makes the finished tarball's check refuse any of them, naming each", () => {
    const name = 'asha-1.2.3';
    const paths = heldBackPaths(['images/i/', 'modules/app_a/'], read);
    const shown = [
      `${name}/images/other/Dockerfile`,
      `${name}/portal/index.html`,
      `${name}/dist/portal-build/src/portal/app.js`,
    ];
    expect(tarballProblem(shown, name, paths, [])).toBeUndefined();
    const held = [`${name}/dist/images/i/src/main.js`, `${name}/dist/apps/a-slug/ui/app.js`];
    expect(tarballProblem([...shown, ...held], name, paths, [])).toBe(
      'holds what is held back (tools/release/held-back.mts): dist/images/i/src/main.js, dist/apps/a-slug/ui/app.js',
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Repositories of their own, committed and tagged, with what is held back planted beside what ships.

const HELD = [
  'docs/architecture/modules-held-module.html',
  'docs/architecture/modules-held-module.md',
  'images/held-image/',
  'modules/app_held/',
  'modules/held_module/',
  'tests/**/held-*',
];
const NOTICED_PACK = JSON.stringify({
  id: 'held_module',
  kind: 'TeamPack',
  version: '0.1.0',
  files: { 'team.json': 'a'.repeat(DIGEST_LENGTH) },
  licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', read: '2026-12-07' },
  hosts: [],
  secrets: [],
  cost: { model: 'local' },
  python: [],
  commands: [],
  notice: 'unscreened',
});
const DOCUMENT = '{"openapi":"3.2.0","paths":{}}\n';

const temp = (): string => mkdtempSync(join(tmpdir(), 'asha-held-'));
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Maintainer', '-c', 'user.email=m@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const put = (repo: string, files: Readonly<Record<string, string>>): void => {
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  });
};

/** One file for every entry the release archives, so that no pathspec of the archive matches nothing (git refuses one). */
const ENTRY_FILES: readonly string[] = [
  'LICENSE',
  'README.md',
  'THIRD_PARTY_LICENSES.md',
  'asha',
  'package-lock.json',
  'package.json',
];
const ARCHIVED_ENTRIES = ENTRIES.filter((entry) => entry !== 'dist' && entry !== 'node_modules');
const ARCHIVED: Readonly<Record<string, string>> = Object.fromEntries(
  ARCHIVED_ENTRIES.map((entry) => [ENTRY_FILES.includes(entry) ? entry : `${entry}/x`, 'x\n']),
);
/** What the planted export's manifest ships: every archived entry, and the folders the plant holds beside them. */
const PLANTED_SHIP = [
  ...ARCHIVED_ENTRIES.map((entry) => (ENTRY_FILES.includes(entry) ? entry : `${entry}/`)),
  'docs/',
  'tests/',
  'tools/',
];

/**
 * A repository at one clean commit tagged v1.2.3: every entry a release archives, an image with its API recorded, a
 * shipped pack with no notice, and what HELD names: an image whose API has no record, a pack with a notice no agreement
 * shows, an application, a docs page with its rendering, and tests; the export's manifest beside them.
 */
function plantedRepo(): string {
  const repo = temp();
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, {
    ...ARCHIVED,
    'package.json': '{ "name": "asha", "version": "1.2.3" }\n',
    'tools/oss/manifest.json': `${JSON.stringify({ ship: PLANTED_SHIP, exclude: [] })}\n`,
    'images/shown/Dockerfile': 'FROM scratch\n',
    'images/shown/src/api.ts': 'export const api = {};\n',
    'images/shown/openapi.json': DOCUMENT,
    'images/shown/openapi.released.json': DOCUMENT,
    'modules/shown_module/module.json': '{ "id": "shown_module" }\n',
    'docs/architecture/modules-shown-module.md': '# shown\n',
    'docs/architecture/modules-shown-module.html': '<h1>shown</h1>\n',
    'tests/unit/shown.test.ts': '// shown\n',
    'images/held-image/Dockerfile': 'FROM scratch\n',
    'images/held-image/src/api.ts': 'export const api = {};\n',
    'images/held-image/openapi.json': DOCUMENT,
    'modules/held_module/module.json': `${NOTICED_PACK}\n`,
    'modules/app_held/module.json': '{ "id": "app_held" }\n',
    'modules/app_held/src/app.ts': 'export {};\n',
    'docs/architecture/modules-held-module.md': '# held\n',
    'docs/architecture/modules-held-module.html': '<h1>held</h1>\n',
    'tests/unit/held-one.test.ts': '// held\n',
    'tests/helpers/held-two.ts': '// held\n',
  });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'planted');
  git(repo, 'tag', '-a', 'v1.2.3', '-m', 'v1.2.3');
  return repo;
}

/** Homebrew's answer is scripted; every other command runs for real, in the planted repository. */
const BREW_TRUSTS_NOTHING = '{"taps":[],"formulae":[],"casks":[],"commands":[]}';
const spawn: SpawnText = (command, args, options) =>
  command === 'brew'
    ? {
        pid: 1,
        output: [null, BREW_TRUSTS_NOTHING, ''],
        stdout: BREW_TRUSTS_NOTHING,
        stderr: '',
        status: 0,
        signal: null,
      }
    : spawnSync(command, args, options);
const deps = { spawn, readFile: (path: string) => readFileSync(path, 'utf8'), exists: existsSync };

/** What checkPreconditions refuses with when it holds back `held`, or '' when it is not refused. */
function refusalOf(repo: string, held: readonly string[]): string {
  try {
    checkPreconditions(repo, deps, held);
    return '';
  } catch (error) {
    if (error instanceof ReleaseRefused) return error.message;
    throw error;
  }
}
const commit = (repo: string, message: string): void => {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  git(repo, 'tag', '-f', '-a', 'v1.2.3', '-m', 'v1.2.3');
};
const tracked = (repo: string): string[] => git(repo, 'ls-files').split('\n');
const archived = (repo: string, held: readonly string[]): string[] => {
  const tar = join(temp(), 'source.tar');
  git(repo, ...archiveArgs(tar, held));
  return execFileSync('tar', ['-tf', tar], { encoding: 'utf8' }).trim().split('\n');
};

describe('a release leaves out what is held back, and is not refused for it', () => {
  it('passes every precondition for a tree whose held image has no record of its API and whose held pack has a notice no agreement shows', () => {
    const repo = plantedRepo();
    expect(refusalOf(repo, HELD)).toBe('');
    expect(checkPreconditions(repo, deps, HELD)).toMatchObject({ version: '1.2.3' });
  });

  it('refuses the same tree for the pack with a notice when nothing is held: the plant is what the list holds out', () => {
    expect(refusalOf(plantedRepo(), [])).toContain('the pack(s) held_module carry a notice');
  });

  it("leaves a held image's API out of the check of the records: refused for it with the list empty, and not with it on the list", () => {
    const repo = plantedRepo();
    git(repo, 'rm', '-q', '-r', 'modules/held_module');
    commit(repo, 'no pack');
    expect(refusalOf(repo, ['images/held-image/'])).toBe('');
    expect(refusalOf(repo, [])).toContain('images/held-image/openapi.released.json is not committed');
  });

  it('archives the shipped entries and none of the held ones, whether or not a held path exists', () => {
    const repo = plantedRepo();
    const listed = archived(repo, [...HELD, 'modules/not_made_yet/', 'tests/**/never-*']);
    expect(listed).toContain('images/shown/Dockerfile');
    expect(listed).toContain('modules/shown_module/module.json');
    expect(listed.filter((path) => path.includes('held'))).toEqual([]);
    expect(archived(repo, [])).toContain('images/held-image/Dockerfile');
  });
});

describe('the public export leaves out what is held back, and classes it so for every guard that reads the manifest', () => {
  it('commits the shipped paths and not the held ones', () => {
    const repo = plantedRepo();
    const out = join(temp(), 'out');
    exportRelease({ repo, commit: 'HEAD', out, env: {}, held: HELD });
    const exported = tracked(out);
    expect(exported).toContain('images/shown/Dockerfile');
    expect(exported).toContain('tests/unit/shown.test.ts');
    expect(exported.filter((path) => path.includes('held'))).toEqual([]);
    // `x` is the file planted for the archive's `modules` entry; the two held folders are not there.
    expect(readdirSync(join(out, 'modules'))).toEqual(['shown_module', 'x']);
  });

  it('exports what the same tree holds when nothing is held back: the plant is what the list holds out', () => {
    const repo = plantedRepo();
    const out = join(temp(), 'out');
    expect(() => exportRelease({ repo, commit: 'HEAD', out, env: {}, held: [] })).toThrow('held_module');
  });

  it('classes a held path exclude whatever the manifest says, and leaves every other path as the manifest has it', () => {
    const manifest = parseManifest('{"ship":["images/","tests/"],"exclude":["tests/private/"]}');
    const paths = [
      'images/shown/Dockerfile',
      'images/held-image/',
      'images/held-image/src/api.ts',
      'tests/unit/held-one.test.ts',
      'tests/unit/shown.test.ts',
      'tests/private/x.ts',
      'other',
    ];
    expect(paths.map((path) => classify(manifest, path, HELD))).toEqual([
      'ship',
      'exclude',
      'exclude',
      'exclude',
      'ship',
      'exclude',
      undefined,
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The real tree

/** Text files a held path may be named in. */
const TEXT_EXTENSIONS = [
  '.ts',
  '.mts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.js',
  '.json',
  '.md',
  '.html',
  '.css',
  '.sh',
  '.py',
  '.txt',
  '.toml',
  '.yml',
  '.yaml',
];
const isText = (path: string): boolean => TEXT_EXTENSIONS.some((extension) => path.endsWith(extension));
/** The characters a name is made of: a path named inside a longer name is another path. */
const NAME_CHARS = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-');
const isNameChar = (char: string | undefined): boolean => char !== undefined && NAME_CHARS.has(char);

/** A folder without its trailing `/`, or a file by its name alone (a link names it so); patterns name no one thing. */
const needles = (held: readonly string[]): string[] =>
  held
    .filter((entry) => !entry.includes('*') && !entry.startsWith('!'))
    .map((entry) => (entry.endsWith('/') ? entry.slice(0, -1) : (entry.split('/').at(-1) ?? entry)));

/** Whether `text` holds `needle` between characters that are no part of a name (so `images/chat` is not `images/chats`). */
const names = (text: string, needle: string): boolean => {
  const pieces = text.split(needle);
  return pieces.slice(0, -1).some((piece, i) => !isNameChar(piece.at(-1)) && !isNameChar(pieces[i + 1]?.at(0)));
};

/** Each text of `files`, by path, that `shipped` says the export ships and that names a held folder or file, with what it names. */
function leaks(
  held: readonly string[],
  files: ReadonlyMap<string, string>,
  shipped: (path: string) => boolean,
): string[] {
  const found = needles(held);
  return [...files.entries()]
    .filter(([path]) => shipped(path))
    .flatMap(([path, text]) => found.filter((needle) => names(text, needle)).map((needle) => `${path}: ${needle}`));
}

describe("the tree's own list, and the shipped files that name what it holds", () => {
  const manifest = readManifest(ROOT);
  const everything = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_LISTING })
    .split('\0')
    .filter((path) => path !== '');
  const texts = new Map(
    everything.filter(isText).map((path) => [path, readFileSync(join(ROOT, path), 'utf8')] as const),
  );
  /** The files that name held paths on purpose: the list, and the cases that plant held paths of their own. */
  const NAMING_ON_PURPOSE = ['tools/release/held-back.mts', 'tests/unit/held-back.test.ts'];
  /**
   * A shipped test that writes held names into a temporary tree of its own as the fixture of what it checks and reads
   * none of what is held: it passes in the export clone, which the export proof of T5a ran (the report names the run).
   */
  const PLANTS_ONLY = ['tests/unit/application-names-guard.test.ts'];
  /**
   * The records `npm run docs` and `npm run tree-reads` write: the Testing table and the pages table list every test and
   * every module by its path, and a test's reads, and the export's own tests are the ones that run in it, so a name in
   * one of them is a record of what exists, not a read. They are the only files exempt by what they are.
   */
  const GENERATED = [
    'docs/architecture/index.html',
    'docs/architecture/index.md',
    'docs/architecture/modules.html',
    'docs/architecture/modules.md',
    'docs/testing/index.html',
    'docs/testing/index.md',
    'tests/unit/tree-reads.json',
  ];
  const shipped = (path: string): boolean =>
    classify(manifest, path) === 'ship' && ![...NAMING_ON_PURPOSE, ...PLANTS_ONLY, ...GENERATED].includes(path);

  it('is well formed, and the manifest classes every path it holds exclude, whatever the manifest lists', () => {
    expect(() => {
      checkHeldBack(HELD_BACK);
    }).not.toThrow();
    expect(everything.filter((path) => isHeldBack(HELD_BACK, path) && classify(manifest, path) !== 'exclude')).toEqual(
      [],
    );
  });

  it("is sorted, one entry a line, so that tasks that add to it do not move each other's lines", () => {
    const source = readFileSync(join(ROOT, 'tools', 'release', 'held-back.mts'), 'utf8');
    const block = source.slice(
      source.indexOf('HELD_BACK: readonly string[] = ['),
      source.indexOf('];', source.indexOf('HELD_BACK: readonly string[] = [')),
    );
    const lines = block
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    expect(lines).toEqual(HELD_BACK.map((entry) => `'${entry}',`));
    expect([...HELD_BACK].sort(byCodeUnit)).toEqual(HELD_BACK);
  });

  it('has an exception only for a path the release never archives, whatever its pattern: git cannot put one back', () => {
    const exceptions = HELD_BACK.filter((entry) => entry.startsWith('!')).map((entry) => entry.slice(1));
    expect(exceptions.filter((path) => ENTRIES.some((entry) => exceptionReaches(path, entry)))).toEqual([]);
    expect(exceptions.filter((path) => !everything.includes(path) && !path.includes('*'))).toEqual([]);
    // The release archives these folders; a pattern that starts with ** reaches into every one of them.
    expect(ENTRIES.filter((entry) => exceptionReaches('**/chat-*', entry))).toEqual(ENTRIES);
  });

  it('has no held image whose API a release holds: a recorded document means it is released, and the hold is to go (R119)', () => {
    expect(releasedWhileHeld(HELD_BACK, everything)).toEqual([]);
  });

  it('finds an image whose record is committed while the image is held, and no other', () => {
    const planted = [
      'images/a/openapi.released.json',
      'images/b/openapi.released.json',
      'images/a/openapi.json',
      'images/c/src/openapi.released.json',
    ];
    expect(releasedWhileHeld(['images/a/', 'images/c/'], planted)).toEqual(['images/a/openapi.released.json']);
    expect(releasedWhileHeld([], planted)).toEqual([]);
  });

  it('is named by no file the export ships: a shipped file that names a held folder or file fails in the export clone', () => {
    expect(leaks(HELD_BACK, texts, shipped)).toEqual([]);
  });

  it('leaves the generated records to name what exists: the Testing table, the pages table and the reads of a test', () => {
    const planted = new Map(
      GENERATED.map((path) => [path, 'see modules/app_chat and tests/fixtures/chat and modules-app-chat.md\n']),
    );
    const listed = ['modules/app_chat/', 'tests/fixtures/chat/', 'docs/architecture/modules-app-chat.md'];
    expect(leaks(listed, planted, () => true)).not.toEqual([]);
    expect(leaks(listed, planted, shipped)).toEqual([]);
    expect(GENERATED.map((path) => classify(manifest, path))).toEqual(GENERATED.map(() => 'ship'));
  });

  it('reads as text the files a script, a note or a setting is written in: .cjs, .py, .txt and .toml too', () => {
    expect(['a.cjs', 'b.py', 'c.txt', 'd.toml', 'e.ts', 'f.mts', 'g.sh'].map(isText)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['a.png', 'b.gz', 'c'].map(isText)).toEqual([false, false, false]);
  });

  it('finds such a file when one is planted: a shipped test, a shipped doc and a shipped tool each naming a held path', () => {
    const planted = new Map([
      ['tests/unit/a.test.ts', "import { x } from '../../images/held-image/src/x.js';\n"],
      ['docs/a.md', 'see [the page](modules-held-module.md) and `images/held-image`.\n'],
      ['tools/a.mts', "const p = 'modules/held_module/module.json';\n"],
      [
        'tests/unit/b.test.ts',
        '// images/held-images and images/held-image-two and modules/held_modules are other paths\n',
      ],
    ]);
    const listed = ['images/held-image/', 'docs/architecture/modules-held-module.md', 'modules/held_module/'];
    expect(leaks(listed, planted, () => true)).toEqual([
      'tests/unit/a.test.ts: images/held-image',
      'docs/a.md: images/held-image',
      'docs/a.md: modules-held-module.md',
      'tools/a.mts: modules/held_module',
    ]);
    expect(leaks(listed, planted, (path) => path !== 'docs/a.md')).toEqual([
      'tests/unit/a.test.ts: images/held-image',
      'tools/a.mts: modules/held_module',
    ]);
  });
});

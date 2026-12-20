// The build stamp (tools/build-stamp/stamp.mts; leftover 74, owner policy R282): the digest of what `npm run build` reads, taken
// when the build begins, and the verdict on dist/ it gives. Run over real git repositories of a small world
// (tests/helpers/stamp-repo.ts). The `asha` script that calls it is in launcher-checks.test.ts. The property that matters
// most is the one no timestamp or HEAD alone has: a correct build is never called stale.

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  BUILD_INPUTS,
  REBUILD,
  check,
  finish,
  begin,
  gitIn,
  inputsDigest,
  isCheckout,
  staleLine,
  takeStamp,
  verdict,
  type Git,
} from '../../tools/build-stamp/stamp.mjs';
import { REBUILD_COMMAND } from '../../src/shared/lines.js';
import { REPO, removeWorlds, world } from '../helpers/stamp-repo.js';

afterEach(removeWorlds);

const NOW = new Date('2026-12-19T12:00:00.000Z');

describe('the digest of the build inputs', () => {
  it('is the same for the same content, whatever touched, committed or checked out around it', () => {
    const w = world();
    const first = inputsDigest(w.root);
    // A touch: newer mtime, same bytes.
    w.bump('src/a.ts');
    expect(inputsDigest(w.root)).toBe(first);
    // Commits that change nothing the build reads.
    w.write('README.md', 'changed readme\n');
    w.write('docs/guide.md', 'changed guide\n');
    w.write('tests/unit/a.test.ts', 'changed test\n');
    w.write('evals/probe.ts', 'changed eval\n');
    w.write('recipes/r.json', '{"changed":true}\n');
    w.write('modules/other/module.json', '{"id":"other","changed":true}\n');
    w.commit('docs, tests, evals, recipes, another module');
    expect(inputsDigest(w.root)).toBe(first);
    // A change and its undoing, across branches.
    w.git('checkout', '-q', '-b', 'other');
    w.write('src/a.ts', 'export const a = 99;\n');
    w.commit('on another branch');
    expect(inputsDigest(w.root)).not.toBe(first);
    w.git('checkout', '-q', 'main');
    expect(inputsDigest(w.root)).toBe(first);
  });

  it('is the same before and after the same uncommitted content is committed', () => {
    const w = world();
    w.write('src/a.ts', 'export const a = 2;\n');
    const dirty = inputsDigest(w.root);
    w.commit('what the build saw');
    expect(inputsDigest(w.root)).toBe(dirty);
    w.git('add', '-A');
    expect(inputsDigest(w.root)).toBe(dirty);
  });

  it('is the same whatever else is in the folders: swap files, notes, other types, tracked or not, and files of no input', () => {
    const w = world();
    const first = inputsDigest(w.root);
    // Untracked files the build never reads: an editor's swap and backup files, a note, a stray data file.
    w.write('src/.a.ts.swp', 'swap\n');
    w.write('src/a.ts~', 'backup\n');
    w.write('src/NOTES.md', 'a note\n');
    w.write('src/shared/scratch.txt', 'x\n');
    w.write('images/agent/src/README.md', 'x\n');
    w.write('modules/app_chat/src/.app.ts.swp', 'swap\n');
    w.write('modules/app_chat/NOTES.md', 'x\n');
    w.write('tools/apps/notes.md', 'x\n');
    w.write('tools/apps/api-check.mts', 'export const apiCheck = 60;\n');
    w.write('tools/demos/record.mts', 'export const record = 90;\n');
    expect(inputsDigest(w.root)).toBe(first);
    // A tracked file of a type tsc never reads, edited.
    w.write('src/shared/catalog.json', '{"data":false}\n');
    expect(inputsDigest(w.root)).toBe(first);
    // And committed, with the notes.
    w.commit('notes and data');
    expect(inputsDigest(w.root)).toBe(first);
  });

  it('is not the same once a file the build reads changes: edited, staged, added, deleted, or another path', () => {
    const w = world();
    const first = inputsDigest(w.root);
    const digests = new Set<string>([first]);
    const seen = (): string => {
      const digest = inputsDigest(w.root);
      expect(digests.has(digest)).toBe(false);
      digests.add(digest);
      return digest;
    };
    w.write('src/shared/b.ts', 'export const b = 3;\n');
    seen();
    w.git('add', '-A');
    expect(inputsDigest(w.root)).toBe([...digests][1]);
    w.write('src/new.ts', 'export const n = 1;\n');
    seen();
    w.git('rm', '-q', '-f', 'src/a.ts');
    seen();
    w.write('images/agent/src/extra.ts', 'x\n');
    seen();
    w.write('modules/app_chat/module.json', '{"id":"app_chat","api":{}}\n');
    seen();
    w.write('modules/app_chat/static/page.css', 'a{}\n');
    seen();
    w.write('tools/apps/bundle.mts', 'export const bundle = 55;\n');
    seen();
    w.write('tools/agent-packages/build.mts', 'export const packages = 77;\n');
    seen();
    w.write('tools/demos/register.mjs', 'export const register = 88;\n');
    seen();
    w.write('package.json', '{"name":"asha","version":"1.0.1"}\n');
    seen();
    w.write('tsconfig.build.json', '{"changed":1}\n');
    seen();
  });

  it('skips what git ignores, and a deleted file that was never staged is not an error', () => {
    const w = world();
    const first = inputsDigest(w.root);
    w.write('src/ignored.ts', 'ignored\n');
    expect(inputsDigest(w.root)).toBe(first);
    w.git('rm', '-q', '--cached', 'src/a.ts');
    w.write('src/a.ts', 'export const a = 1;\n');
    // The same bytes, now untracked: the same content.
    expect(inputsDigest(w.root)).toBe(first);
  });
});

describe('the verdict on dist/', () => {
  it('a finished build of the tree as it is, is current — and stays so for a touch, docs and a round trip', () => {
    const w = world();
    w.build();
    expect(verdict(w.root)).toEqual({ kind: 'current' });
    w.bump('src/a.ts');
    w.write('README.md', 'x\n');
    w.commit('docs');
    expect(verdict(w.root)).toEqual({ kind: 'current' });
  });

  it('a build begun on uncommitted work is current for that work, and when it is committed unchanged', () => {
    const w = world();
    w.write('src/a.ts', 'export const a = 7;\n');
    w.build();
    expect(verdict(w.root)).toEqual({ kind: 'current' });
    w.commit('the work');
    expect(verdict(w.root)).toEqual({ kind: 'current' });
  });

  it('changed source is stale: committed, edited, or added since the build', () => {
    const w = world();
    w.build();
    w.write('src/a.ts', 'export const a = 2;\n');
    expect(verdict(w.root)).toMatchObject({ kind: 'stale', why: 'changed' });
    w.write('src/a.ts', 'export const a = 1;\n');
    expect(verdict(w.root)).toEqual({ kind: 'current' });
    w.write('src/more.ts', 'x\n');
    expect(verdict(w.root)).toMatchObject({ kind: 'stale', why: 'changed' });
  });

  it('a file edited while the build ran leaves it stale: the digest is of the start', () => {
    const w = world();
    expect(w.stamp('begin').status).toBe(0);
    w.write('src/a.ts', 'export const a = 3;\n');
    expect(w.stamp('finish').status).toBe(0);
    expect(verdict(w.root)).toMatchObject({ kind: 'stale', why: 'changed' });
  });

  it('a dist with no stamp, no end mark, or a stamp of another format is stale, each its own way', () => {
    const w = world();
    expect(verdict(w.root)).toEqual({ kind: 'stale', why: 'unstamped' });
    expect(w.stamp('begin').status).toBe(0);
    expect(verdict(w.root)).toMatchObject({ kind: 'stale', why: 'unfinished' });
    w.write('dist/build-stamp.json', '{"format":2}\n');
    expect(verdict(w.root)).toEqual({ kind: 'stale', why: 'other-format' });
    w.write('dist/build-stamp.json', 'not json');
    expect(verdict(w.root)).toEqual({ kind: 'stale', why: 'other-format' });
  });

  it('a build made where there was no git cannot be judged, and is never called stale', () => {
    const w = world({ git: false });
    expect(isCheckout(w.root)).toBe(false);
    expect(takeStamp(w.root, NOW).inputs).toBeNull();
    w.build();
    expect(verdict(w.root)).toEqual({ kind: 'unjudged', why: 'it was built where there is no git checkout' });
  });

  it('begin never fails the build for want of git: one line, a stamp of a build nobody can judge, no throw', () => {
    const w = world();
    const failing: Git = () => {
      throw new Error('git ls-files failed: fatal: detected dubious ownership in repository');
    };
    const warned: string[] = [];
    expect(() => {
      begin(w.root, NOW, failing, (text) => warned.push(text));
    }).not.toThrow();
    const why =
      'git could not read the source when it was built: git ls-files failed: fatal: detected dubious ownership in repository';
    expect(warned).toEqual([
      `asha: could not stamp this build (${why}); ./asha will not be able to tell whether it is current\n`,
    ]);
    expect(JSON.parse(readFileSync(join(w.root, 'dist', 'build-stamp.json'), 'utf8'))).toEqual({
      format: 1,
      inputs: null,
      commit: null,
      startedAt: '2026-12-19T12:00:00.000Z',
      unjudged: why,
    });
    finish(w.root, NOW);
    expect(verdict(w.root)).toEqual({ kind: 'unjudged', why });
  });

  it('with no git on the PATH, `npm run build`’s begin step exits 0 with one line and no stack; check then says it cannot tell', () => {
    const w = world();
    const begun = w.stamp('begin', { PATH: '/nonexistent' });
    expect(begun.status).toBe(0);
    expect(begun.stderr.split('\n').filter((line) => line !== '')).toHaveLength(1);
    expect(begun.stderr).toMatch(
      /^asha: could not stamp this build \(git could not read the source when it was built: git ls-files failed/,
    );
    expect(begun.stderr).not.toContain('    at ');
    expect(w.stamp('finish').status).toBe(0);
    const said: string[] = [];
    expect(check(w.root, (t) => said.push(t))).toBe(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(
      /^asha: cannot tell whether this build is current \(git could not read the source when it was built: .*\), going on; run `npm install && npm run build` where git works to stamp it\n$/,
    );
  });

  it('begin clears an old end mark; finish without a stamp is a defect of the script', () => {
    const w = world();
    w.build();
    begin(w.root, NOW);
    expect(verdict(w.root)).toMatchObject({ kind: 'stale', why: 'unfinished' });
    finish(w.root, NOW);
    expect(verdict(w.root)).toEqual({ kind: 'current' });
    const bare = world();
    expect(() => {
      finish(bare.root, NOW);
    }).toThrow('dist/build-stamp.json is missing');
  });
});

describe('check', () => {
  it('says nothing and returns 0 for a current build', () => {
    const w = world();
    w.build();
    const said: string[] = [];
    expect(check(w.root, (t) => said.push(t))).toBe(0);
    expect(said).toEqual([]);
  });

  it('names what is stale and what to run, in the folder, and returns 1', () => {
    const w = world();
    const at = w.git('rev-parse', '--short=7', 'HEAD').trim();
    w.build();
    w.write('src/a.ts', 'export const a = 2;\n');
    const edited: string[] = [];
    expect(check(w.root, (t) => edited.push(t))).toBe(1);
    expect(edited).toEqual([
      `asha: this asha was built from older source (built at ${at}; the source has been edited since): run \`npm install && npm run build\` in ${w.root}\n`,
    ]);
    const next = w.commit('moves on');
    const moved: string[] = [];
    expect(check(w.root, (t) => moved.push(t))).toBe(1);
    expect(moved).toEqual([
      `asha: this asha was built from older source (built at ${at}; the source is now at ${next}): run \`npm install && npm run build\` in ${w.root}\n`,
    ]);
    w.write('src/a.ts', 'export const a = 3;\n');
    const dirty: string[] = [];
    check(w.root, (t) => dirty.push(t));
    expect(dirty[0]).toContain(`the source is now at ${next}, with uncommitted changes)`);
  });

  it('an unstamped and an unfinished build are told apart', () => {
    const w = world();
    const said: string[] = [];
    check(w.root, (t) => said.push(t));
    w.stamp('begin');
    check(w.root, (t) => said.push(t));
    expect(said).toEqual([
      `asha: this asha was built from older source (this build predates the build stamp): run \`npm install && npm run build\` in ${w.root}\n`,
      `asha: this asha's build did not finish (it has no end mark): run \`npm install && npm run build\` in ${w.root}\n`,
    ]);
  });

  it('when git cannot answer, says so, goes on, and returns 0: a build is never refused on a guess', () => {
    const w = world();
    w.build();
    const broken: Git = () => {
      throw new Error('git ls-files failed: fatal: detected dubious ownership');
    };
    const said: string[] = [];
    expect(check(w.root, (t) => said.push(t), broken)).toBe(0);
    expect(said).toEqual([
      'asha: could not check that this build is current, going on (git ls-files failed: fatal: detected dubious ownership)\n',
    ]);
  });
});

describe('gitIn', () => {
  /** A `git` that records its arguments and then takes `seconds` to answer, first on the PATH it is given. */
  function slowGit(w: ReturnType<typeof world>, seconds: number): NodeJS.ProcessEnv {
    const log = join(w.bin, 'git-args.log');
    const script = join(w.bin, 'git');
    writeFileSync(script, `#!/bin/sh\necho "$@" >> "${log}"\nsleep ${String(seconds)}\n`);
    chmodSync(script, 0o755);
    return { PATH: `${w.bin}:/usr/bin:/bin` };
  }

  it('shares one bound among its calls: past it, it says git did not answer, in as long as it was given and no longer', () => {
    const w = world();
    const git = gitIn(w.root, { totalMs: 400, env: slowGit(w, 5) });
    const started = Date.now();
    expect(() => git(['ls-files'])).toThrow('git ls-files did not answer within 400 ms');
    expect(Date.now() - started).toBeLessThan(3_000);
    // The budget is spent: the next call is refused at once.
    const again = Date.now();
    expect(() => git(['status'])).toThrow('git did not answer within 400 ms');
    expect(Date.now() - again).toBeLessThan(500);
  });

  it('runs git without the optional locks a `git status` of a launcher would take on the index', () => {
    const w = world();
    const env = slowGit(w, 0);
    gitIn(w.root, { totalMs: 5_000, env })(['status']);
    expect(readFileSync(join(w.bin, 'git-args.log'), 'utf8')).toBe(
      '--no-optional-locks -c core.quotepath=off status\n',
    );
  });

  it('check, given a git that is too slow, says it could not tell and goes on', () => {
    const w = world();
    w.build();
    const said: string[] = [];
    const git = gitIn(w.root, { totalMs: 300, env: slowGit(w, 5) });
    expect(check(w.root, (t) => said.push(t), git)).toBe(0);
    expect(said).toEqual([
      'asha: could not check that this build is current, going on (git ls-files did not answer within 300 ms)\n',
    ]);
  });
});

describe('what the stamp is held to', () => {
  const read = (path: string): string => readFileSync(join(REPO, path), 'utf8');
  /** The folder a tsconfig include or a pathspec starts in, with its globs and magic taken off. */
  const folder = (pattern: string): string =>
    pattern
      .replace(/^:\(glob\)/, '')
      .replace(/\/\*\*(\/\*\.ts)?$/, '')
      .replace(/\/$/, '');
  const noMagic = (input: string): string => input.replace(/^:\(glob\)/, '');
  /** Whether the stamp reads every file `include` (a tsconfig's) names: the same type, in the same folders or under them. */
  const covered = (include: string): boolean =>
    BUILD_INPUTS.map(noMagic).some(
      (input) =>
        input === include || (input.endsWith('/**/*.ts') && include.startsWith(input.slice(0, -'**/*.ts'.length))),
    );

  it('covers every folder the build compiles, but the evals, which asha never runs', () => {
    const includes = ['tsconfig.build.json', 'tsconfig.portal.json', 'tsconfig.apps.json'].flatMap((name) => {
      const text = read(name)
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n');
      return (JSON.parse(text) as { include: string[] }).include;
    });
    expect(includes.length).toBeGreaterThan(5);
    expect(includes.filter((include) => !covered(include)).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'evals/**/*.ts',
      'modules/*/evals/**/*.ts',
    ]);
  });

  it('reads, of the scripts `npm run build` runs and of what they import in tools/, every file: none is left out', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const named = [...(scripts['build'] ?? '').matchAll(/(?:\.\/)?(tools\/[\w/.-]+\.m[tj]s)/g)].flatMap((m) =>
      m[1] === 'tools/build-stamp/stamp.mts' || m[1] === undefined ? [] : [m[1]],
    );
    const seen = new Set<string>();
    const queue = [...named];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      for (const m of read(file).matchAll(/['"](\.{1,2}\/[\w/.-]+\.m[tj]s)['"]/g)) {
        const resolved = join(file, '..', m[1] ?? '');
        if (resolved.startsWith('tools/')) queue.push(resolved);
      }
    }
    expect([...seen].toSorted((a, b) => a.localeCompare(b))).toEqual([
      'tools/agent-packages/build.mts',
      'tools/apps/bundle.mts',
      'tools/demos/register.mjs',
      'tools/demos/ts-hooks-register.mjs',
      'tools/demos/ts-hooks.mjs',
    ]);
    expect([...seen].filter((file) => !BUILD_INPUTS.includes(file))).toEqual([]);
  });

  it('reads no eval, test or doc, whatever the pathspecs say', () => {
    for (const input of BUILD_INPUTS.map(noMagic))
      expect(input).not.toMatch(/^(evals|tests|docs|catalogue|recipes|teams)\//);
  });

  it("is under the launcher's cheap test: every input's folder is one of the folders it looks in", () => {
    const script = read('asha');
    const line = /^ {2}build_inputs="([^"]+)"$/m.exec(script)?.[1];
    expect(line).toBeDefined();
    const roots = (line ?? '').split(' ');
    for (const input of BUILD_INPUTS) {
      const base = folder(input).split('*')[0]?.replace(/\/$/, '') ?? '';
      const first = base === '' ? folder(input) : base;
      expect(roots.some((root) => first === root || first.startsWith(`${root}/`))).toBe(true);
    }
  });

  it('is written by `npm run build` last and first: begin right after dist is cleared, finish after everything', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const steps = (scripts['build'] ?? '').split(' && ');
    expect(steps[0]).toBe('rm -rf dist');
    expect(steps[1]).toMatch(/^node .* tools\/build-stamp\/stamp\.mts begin$/);
    expect(steps.at(-1)).toMatch(/^node .* tools\/build-stamp\/stamp\.mts finish$/);
    expect(steps.filter((step) => step.includes('stamp.mts'))).toHaveLength(2);
  });

  it('says the same rebuild command as the CLI and the launcher', () => {
    expect(REBUILD).toBe(REBUILD_COMMAND);
    expect(read('asha')).toContain(`run \\\`${REBUILD_COMMAND}\\\` in`);
    expect(staleLine('/x', 'unstamped', '')).toContain(`\`${REBUILD_COMMAND}\``);
  });
});

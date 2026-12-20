// A small git repository laid out like the harness where the build stamp looks (tools/build-stamp/stamp.mts): the inputs it
// digests (src/, package.json, ...), things it must not (README.md, docs/, tests/, evals/), the stamp's own script and the
// `asha` launcher copied in, and a `node` stub that answers `--version` as a test says and runs everything else for real.
// Shared by tests/unit/build-stamp.test.ts and tests/unit/launcher-checks.test.ts.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { runGit } from './bounded-git.js';

const HERE = import.meta.dirname;
export const REPO = join(HERE, '..', '..');
const STAMP_SCRIPT = join(REPO, 'tools', 'build-stamp', 'stamp.mts');
const NODE_FLAGS = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'];

const dirs: string[] = [];

/** Removes every folder a world made: each test file runs it after each test. */
export function removeWorlds(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** What the files of a fresh world hold: a path, and its text. */
const FILES: Readonly<Record<string, string>> = {
  'src/a.ts': 'export const a = 1;\n',
  'src/shared/b.ts': 'export const b = 2;\n',
  'src/shared/catalog.json': '{"data":true}\n',
  'images/agent/src/main.ts': 'export const main = 3;\n',
  'modules/app_chat/module.json': '{"id":"app_chat"}\n',
  'modules/app_chat/src/app.ts': 'export const app = 4;\n',
  'modules/other/module.json': '{"id":"other"}\n',
  'tools/apps/bundle.mts': 'export const bundle = 5;\n',
  'tools/apps/api-check.mts': 'export const apiCheck = 6;\n',
  'tools/agent-packages/build.mts': 'export const packages = 7;\n',
  'tools/demos/register.mjs': 'export const register = 8;\n',
  'tools/demos/record.mts': 'export const record = 9;\n',
  'package.json': '{"name":"asha","version":"1.0.0"}\n',
  'package-lock.json': '{"lockfileVersion":3}\n',
  'tsconfig.json': '{}\n',
  'tsconfig.build.json': '{}\n',
  'tsconfig.portal.json': '{}\n',
  'tsconfig.apps.json': '{}\n',
  'README.md': 'readme\n',
  'docs/guide.md': 'guide\n',
  'tests/unit/a.test.ts': 'test\n',
  'evals/probe.ts': 'eval\n',
  'recipes/r.json': '{}\n',
  '.gitignore': 'src/ignored.ts\ndist/\n',
};

/** A world: a git repository `root` and the tools to build, change and run it. */
export interface World {
  /** The folder, as the OS gives it (symlinks resolved), which `stamp.mts` also names. */
  readonly root: string;
  /** Runs git in the world; its output. */
  git: (...args: string[]) => string;
  /** Writes `text` to a file of the world, making its folders. */
  write: (path: string, text: string) => void;
  /** Commits everything, with a message; the new commit's short id. */
  commit: (message: string) => string;
  /** Sets a file's mtime to now plus `seconds`: newer than the stamp whatever the clock's grain. */
  bump: (path: string, seconds?: number) => void;
  /** The folder the `node` stub and anything else a test puts first on the script's PATH lives in. */
  readonly bin: string;
  /** Runs `stamp.mts <command>` for real, in the process's environment with `env` laid over it. */
  stamp: (command: 'begin' | 'finish' | 'check', env?: NodeJS.ProcessEnv) => { status: number | null; stderr: string };
  /** `begin`, a stand-in for what the build writes, and `finish`: a finished build of the world as it is. */
  build: () => void;
  /**
   * Runs the world's `asha` with this `node` version printed by `node --version` (a `node` that exits 3 instead when
   * `nodeVersion` is `fail`); status, stdout and stderr.
   */
  asha: (nodeVersion: string, args?: readonly string[]) => { status: number | null; stdout: string; stderr: string };
}

/** A repository with the files above, committed; and `asha` and `tools/build-stamp/stamp.mts` copied in, committed too. */
export function world(options: { readonly git?: boolean } = {}): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'asha-stamp-world-')));
  dirs.push(root);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args: string[]): string => runGit(root, ['-c', 'commit.gpgsign=false', ...args], { env });
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(FILES)) write(path, text);
  mkdirSync(join(root, 'tools', 'build-stamp'), { recursive: true });
  copyFileSync(STAMP_SCRIPT, join(root, 'tools', 'build-stamp', 'stamp.mts'));
  copyFileSync(join(REPO, 'asha'), join(root, 'asha'));
  chmodSync(join(root, 'asha'), 0o755);
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'asha-stamp-bin-')));
  dirs.push(bin);
  const node = join(bin, 'node');
  writeFileSync(
    node,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  if [ "$FAKE_NODE_VERSION" = fail ]; then exit 3; fi\n  echo "$FAKE_NODE_VERSION"; exit 0\nfi\nexec "${process.execPath}" "$@"\n`,
  );
  chmodSync(node, 0o755);
  if (options.git !== false) {
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
  }
  const stamp: World['stamp'] = (command, extra = {}) => {
    const done = spawnSync(
      process.execPath,
      [...NODE_FLAGS, join(root, 'tools', 'build-stamp', 'stamp.mts'), command],
      {
        cwd: root,
        env: { ...env, ...extra },
        encoding: 'utf8',
      },
    );
    return { status: done.status, stderr: done.stderr };
  };
  return {
    root,
    bin,
    git,
    write,
    commit: (message) => {
      git('add', '-A');
      git('commit', '-q', '-m', message);
      return git('rev-parse', '--short=7', 'HEAD').trim();
    },
    bump: (path, seconds = 5) => {
      const when = new Date(Date.now() + seconds * 1000);
      utimesSync(join(root, path), when, when);
    },
    stamp,
    build: () => {
      const begun = stamp('begin');
      if (begun.status !== 0) throw new Error(`stamp begin failed: ${begun.stderr}`);
      write('dist/src/cli/main.js', "console.log('ran main', process.argv.slice(2).join(' '));\n");
      const finished = stamp('finish');
      if (finished.status !== 0) throw new Error(`stamp finish failed: ${finished.stderr}`);
    },
    asha: (nodeVersion, args = []) => {
      const done = spawnSync(join(root, 'asha'), [...args], {
        env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_NODE_VERSION: nodeVersion, HOME: root },
        encoding: 'utf8',
        timeout: 30_000,
      });
      return { status: done.status, stdout: done.stdout, stderr: done.stderr };
    },
  };
}

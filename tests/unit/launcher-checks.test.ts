// The `asha` script's two checks before it runs the build (leftover 74, owner policy R282): the real script, run by the real
// bash, over a stub `node` that answers `--version` and runs everything else, and real git repositories of a small world
// (tests/helpers/stamp-repo.ts). The owner ran `./asha --login` with a Node 22.13.1 shell and a dist built 12 days before its
// source, and met a stack trace for `ManifestInvalid: module app_chat: application.api: unknown field`. Now the script says
// what is wrong and the command that fixes it, and exits 1, before any of it runs. The launcher's launchd behaviour is
// in service-starts.test.ts; the build stamp's own rules, in build-stamp.test.ts.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, describe, expect, it } from 'vitest';

import { removeWorlds, world } from '../helpers/stamp-repo.js';

afterEach(removeWorlds);

const HOMEBREW_HINT = 'brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"';
const needed = (found: string, hint = HOMEBREW_HINT): string =>
  `asha: Node.js ${found} found, ^24.0.0 needed (engines in package.json) — get it with: ${hint}\n`;

describe('Node, checked first', () => {
  it.each([
    ['older: 22.13.1, the owner’s', 'v22.13.1', '22.13.1'],
    ['older: 23.11.0', 'v23.11.0', '23.11.0'],
    ['newer: 25.0.0', 'v25.0.0', '25.0.0'],
  ])(
    '%s: one line on stderr with the version found, the range needed and how to get it, exit 1, nothing run',
    (_, printed, found) => {
      const w = world();
      w.build();
      const done = w.asha(printed, ['--status']);
      expect(done).toEqual({ status: 1, stdout: '', stderr: needed(found) });
    },
  );

  it('is checked before the build is looked at: an unbuilt checkout on the wrong Node is told about Node', () => {
    const w = world();
    expect(w.asha('v22.13.1')).toEqual({ status: 1, stdout: '', stderr: needed('22.13.1') });
  });

  it('a version it cannot read is refused as unknown, not taken for a pass', () => {
    const w = world();
    w.build();
    expect(w.asha('banana')).toEqual({ status: 1, stdout: '', stderr: needed('banana') });
    expect(w.asha('')).toEqual({ status: 1, stdout: '', stderr: needed('unknown') });
  });

  it('a node that cannot say its version (a broken shim that exits 3) is refused as unknown, not left to end the script unheard', () => {
    const w = world();
    w.build();
    expect(w.asha('fail')).toEqual({ status: 1, stdout: '', stderr: needed('unknown') });
  });

  it('for a Node that nvm keeps, names nvm', () => {
    const w = world();
    w.build();
    const nvm = mkdtempSync(join(tmpdir(), 'asha-nvm-'));
    try {
      const bin = join(nvm, '.nvm', 'versions', 'node', 'v22.13.1', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'node'), '#!/bin/sh\necho v22.13.1\n');
      chmodSync(join(bin, 'node'), 0o755);
      const done = spawnSync(join(w.root, 'asha'), [], {
        env: { PATH: `${bin}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      expect([done.status, done.stderr]).toEqual([1, needed('22.13.1', 'nvm install 24 && nvm use 24')]);
    } finally {
      rmSync(nvm, { recursive: true, force: true });
    }
  });

  it('no Node at all is said, with how to get it', () => {
    const w = world();
    w.build();
    const done = spawnSync(join(w.root, 'asha'), [], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    expect([done.status, done.stdout, done.stderr]).toEqual([
      1,
      '',
      `asha: Node.js not found, ^24.0.0 needed (engines in package.json) — get it with: ${HOMEBREW_HINT}\n`,
    ]);
  });

  it('Node 24, any minor, goes on to run the build with its arguments', () => {
    const w = world();
    w.build();
    expect(w.asha('v24.0.0', ['--status', '--verbose'])).toEqual({
      status: 0,
      stdout: 'ran main --status --verbose\n',
      stderr: '',
    });
  });
});

describe('a checkout whose dist is older than its source', () => {
  it('a current build runs, and costs the script no node of its own: nothing newer than the stamp, no check', () => {
    const w = world();
    w.build();
    expect(w.asha('v24.22.3', ['--help'])).toEqual({ status: 0, stdout: 'ran main --help\n', stderr: '' });
  });

  it('source committed after the build: says it was built from older source and what to run, exit 1, nothing run', () => {
    const w = world();
    const built = w.git('rev-parse', '--short=7', 'HEAD').trim();
    w.build();
    w.write('modules/app_chat/module.json', '{"id":"app_chat","application":{"api":{}}}\n');
    w.write('src/a.ts', 'export const a = 2;\n');
    const now = w.commit('a newer module.json and its parser');
    w.bump('src/a.ts');
    const done = w.asha('v24.22.3', ['--login']);
    expect(done).toEqual({
      status: 1,
      stdout: '',
      stderr: `asha: this asha was built from older source (built at ${built}; the source is now at ${now}): run \`npm install && npm run build\` in ${w.root}\n`,
    });
  });

  it('a build from before the stamp existed (no stamp at all): the same words, exit 1', () => {
    const w = world();
    w.write('dist/src/cli/main.js', "console.log('old build');\n");
    const done = w.asha('v24.22.3');
    expect(done).toEqual({
      status: 1,
      stdout: '',
      stderr: `asha: this asha was built from older source (this build predates the build stamp): run \`npm install && npm run build\` in ${w.root}\n`,
    });
  });

  it('a build that did not finish (a stamp, no end mark) says so', () => {
    const w = world();
    expect(w.stamp('begin').status).toBe(0);
    w.write('dist/src/cli/main.js', "console.log('half a build');\n");
    expect(w.asha('v24.22.3')).toEqual({
      status: 1,
      stdout: '',
      stderr: `asha: this asha's build did not finish (it has no end mark): run \`npm install && npm run build\` in ${w.root}\n`,
    });
  });

  it('an edit not yet committed is caught, and undone is current again', () => {
    const w = world();
    w.build();
    w.write('src/shared/b.ts', 'export const b = 3;\n');
    w.bump('src/shared/b.ts');
    expect(w.asha('v24.22.3').status).toBe(1);
    w.write('src/shared/b.ts', 'export const b = 2;\n');
    w.bump('src/shared/b.ts');
    expect(w.asha('v24.22.3')).toMatchObject({ status: 0, stdout: 'ran main \n' });
  });

  it('a new file of the source that git does not know yet is caught', () => {
    const w = world();
    w.build();
    w.write('src/brand-new.ts', 'export const n = 1;\n');
    w.bump('src/brand-new.ts');
    expect(w.asha('v24.22.3').status).toBe(1);
  });

  it('never refuses a correct build: touched files, a docs commit and a branch round trip all run', () => {
    const w = world();
    w.build();
    // Every input newer than the stamp, with the same content: the script's cheap test sends it to the digest, which agrees.
    for (const path of ['src/a.ts', 'src/shared/b.ts', 'package.json', 'modules/app_chat/module.json']) w.bump(path);
    expect(w.asha('v24.22.3')).toMatchObject({ status: 0, stderr: '' });
    w.write('README.md', 'x\n');
    w.write('docs/guide.md', 'y\n');
    w.commit('docs only');
    expect(w.asha('v24.22.3')).toMatchObject({ status: 0, stderr: '' });
    w.git('checkout', '-q', '-b', 'side');
    w.write('src/a.ts', 'export const a = 5;\n');
    w.commit('side');
    w.git('checkout', '-q', 'main');
    w.bump('src/a.ts');
    expect(w.asha('v24.22.3')).toMatchObject({ status: 0, stderr: '' });
  });

  it('never refuses a correct build for a file the build never reads: swap files, notes and data under the source', () => {
    const w = world();
    w.build();
    // Newer than the stamp, and untracked: none is a file of the inputs, whatever its folder.
    for (const path of [
      'src/.a.ts.swp',
      'src/NOTES.md',
      'src/a.ts~',
      'src/shared/scratch.txt',
      'modules/app_chat/src/.app.ts.swp',
    ]) {
      w.write(path, 'x\n');
      w.bump(path);
    }
    w.write('src/shared/catalog.json', '{"data":false}\n');
    w.bump('src/shared/catalog.json');
    expect(w.asha('v24.22.3')).toEqual({ status: 0, stdout: 'ran main \n', stderr: '' });
    // Said another way: the exact check agrees too, so even a script that sent it there would not refuse.
    expect(w.stamp('check')).toEqual({ status: 0, stderr: '' });
  });

  it('a build stamped where git could not run says, in one line, that it cannot tell, and runs', () => {
    const w = world();
    expect(w.stamp('begin', { PATH: '/nonexistent' }).status).toBe(0);
    w.write('dist/src/cli/main.js', "console.log('ran main', process.argv.slice(2).join(' '));\n");
    expect(w.stamp('finish').status).toBe(0);
    const done = w.asha('v24.22.3', ['--status']);
    expect(done.status).toBe(0);
    expect(done.stdout).toBe('ran main --status\n');
    expect(done.stderr).toMatch(
      /^asha: cannot tell whether this build is current \(git could not read the source when it was built: git ls-files failed\), going on; run `npm install && npm run build` where git works to stamp it\n$/,
    );
  });

  it('when find fails, goes on and says it could not look, in one line', () => {
    const w = world();
    w.build();
    writeFileSync(join(w.bin, 'find'), '#!/bin/sh\nexit 2\n');
    chmodSync(join(w.bin, 'find'), 0o755);
    expect(w.asha('v24.22.3')).toEqual({
      status: 0,
      stdout: 'ran main \n',
      stderr: 'asha: could not look for changes to the source (find failed), going on\n',
    });
  });

  it('when git cannot answer, runs the build anyway and says it could not check', () => {
    const w = world();
    w.build();
    w.bump('src/a.ts');
    // A repository git cannot read: .git exists, so this is a checkout, and git fails on it.
    w.write('.git/HEAD', 'garbage\n');
    const done = w.asha('v24.22.3');
    expect(done.status).toBe(0);
    expect(done.stdout).toBe('ran main \n');
    expect(done.stderr).toMatch(/^asha: could not check that this build is current, going on \(git .* failed: .*\)\n$/);
  });
});

describe('a release’s files (no .git)', () => {
  it('are never judged: a dist with no stamp runs as it did', () => {
    const w = world({ git: false });
    w.write('dist/src/cli/main.js', "console.log('release build');\n");
    expect(w.asha('v24.22.3')).toEqual({ status: 0, stdout: 'release build\n', stderr: '' });
  });

  it('are still held to the Node range', () => {
    const w = world({ git: false });
    w.write('dist/src/cli/main.js', "console.log('release build');\n");
    expect(w.asha('v22.1.0')).toEqual({ status: 1, stdout: '', stderr: needed('22.1.0') });
  });
});

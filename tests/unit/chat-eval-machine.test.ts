// The machine the chat comparison runs on (evals/chat/machine.ts; chat Part 3, task 22): the tree's git state as the
// results record it, and the promise that nothing on the machine starts before the engine asks. The real model server,
// the store and the llama-server version need the studio and are never started here: what is checked is that building the
// machine, taking its lock, stopping and closing it start none of them and make no file.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CLEAN_DIFF, RESULTS_FOLDER, RealMachine, gitOf } from '../../evals/chat/machine.js';

const ROOT = join(import.meta.dirname, '..', '..');
const GEMMA = 'gemma-4-12b-it-q8_0';
const GEMMA_WINDOW = 114_688;
const KIB = 1024;
const GIB = KIB * KIB * KIB;
const SHA_LENGTH = 40;
const DIGEST_LENGTH = 64;
const HEX = '0123456789abcdef';
/** Two bytes that are no UTF-8 text on their own, and read alike as text: both become the replacement character. */
const BYTE_A = 0xff;
const BYTE_B = 0xfe;

/** A sha-256 digest as the results write it: sixty-four characters of lower-case hexadecimal. */
const isDigest = (text: string): boolean =>
  text.length === DIGEST_LENGTH && text.split('').every((c) => HEX.includes(c));

const made: string[] = [];
afterEach(() => {
  made.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-eval-machine-'));
  made.push(dir);
  return dir;
};

/** A git command in `dir`, with no configuration of the person's own. */
const git = (dir: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    },
  );

/** A repository of one committed file, `a.txt`, and a committed `.gitignore` naming `.tmp/`. */
function repo(): string {
  const dir = temp();
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  writeFileSync(join(dir, '.gitignore'), '.tmp/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

describe('the tree the run is made from, as the results record it', () => {
  it('is the commit of the tree, clean, with a digest of all zeros', () => {
    const dir = repo();
    const state = gitOf(dir);
    expect(state.commit).toBe(git(dir, 'rev-parse', 'HEAD').trim());
    expect(state.commit).toHaveLength(SHA_LENGTH);
    expect(state.dirty).toBe(false);
    expect(state.diffSha256).toBe(CLEAN_DIFF);
    expect(CLEAN_DIFF).toBe('0'.repeat(DIGEST_LENGTH));
  });

  it('is dirty when a tracked file differs, with a digest that is the changes’: the same change twice is the same digest, another change another', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    const first = gitOf(dir);
    expect(first.dirty).toBe(true);
    expect(isDigest(first.diffSha256)).toBe(true);
    expect(first.diffSha256).not.toBe(CLEAN_DIFF);
    expect(gitOf(dir).diffSha256).toBe(first.diffSha256);
    writeFileSync(join(dir, 'a.txt'), 'three\n');
    expect(gitOf(dir).diffSha256).not.toBe(first.diffSha256);
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    expect(gitOf(dir).diffSha256).toBe(first.diffSha256);
  });

  it('is dirty when a file is not tracked yet, and its bytes are in the digest', () => {
    const dir = repo();
    writeFileSync(join(dir, 'new.txt'), 'x\n');
    const first = gitOf(dir);
    expect(first.dirty).toBe(true);
    expect(first.diffSha256).not.toBe(CLEAN_DIFF);
    writeFileSync(join(dir, 'new.txt'), 'y\n');
    expect(gitOf(dir).diffSha256).not.toBe(first.diffSha256);
  });

  it('is the same tree again once the change is undone: clean, zeros', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    expect(gitOf(dir)).toEqual({ commit: git(dir, 'rev-parse', 'HEAD').trim(), dirty: false, diffSha256: CLEAN_DIFF });
  });

  it('does not count the run’s own results, written under the tree, as a change of it', () => {
    const dir = repo();
    mkdirSync(join(dir, RESULTS_FOLDER, 'abc'), { recursive: true });
    writeFileSync(join(dir, RESULTS_FOLDER, 'abc', 'results.json'), '{}\n');
    expect(gitOf(dir).dirty).toBe(false);
  });

  it('keeps the digest of a dirty tree the same when only an ignored file or the run’s own results change', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    const before = gitOf(dir);
    mkdirSync(join(dir, '.tmp'));
    writeFileSync(join(dir, '.tmp', 'scratch'), 'x\n');
    mkdirSync(join(dir, RESULTS_FOLDER, 'abc'), { recursive: true });
    writeFileSync(join(dir, RESULTS_FOLDER, 'abc', 'results.json'), '{}\n');
    expect(gitOf(dir)).toEqual(before);
  });

  it('does not count an ignored file, and counts a file beside the results folder', () => {
    const dir = repo();
    mkdirSync(join(dir, '.tmp'));
    writeFileSync(join(dir, '.tmp', 'scratch'), 'x\n');
    expect(gitOf(dir).dirty).toBe(false);
    mkdirSync(join(dir, 'evals', 'chat'), { recursive: true });
    writeFileSync(join(dir, 'evals', 'chat', 'cases.json'), '[]\n');
    expect(gitOf(dir).dirty).toBe(true);
  });

  it('digests an untracked file by its bytes, not by the text they would read as: two invalid bytes are two files', () => {
    const dir = repo();
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([BYTE_A]));
    const first = gitOf(dir);
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([BYTE_B]));
    expect(gitOf(dir).diffSha256).not.toBe(first.diffSha256);
  });

  it('digests an untracked link by where it points, and does not follow it: a folder, or nothing at all', () => {
    const dir = repo();
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(dir, 'target', 'inside.txt'), 'x\n');
    git(dir, 'add', 'target');
    git(dir, 'commit', '-q', '-m', 'target');
    symlinkSync('target', join(dir, 'link'));
    const toFolder = gitOf(dir);
    expect(toFolder.dirty).toBe(true);
    rmSync(join(dir, 'link'));
    symlinkSync('missing', join(dir, 'link'));
    const dangling = gitOf(dir);
    expect(dangling.dirty).toBe(true);
    expect(dangling.diffSha256).not.toBe(toFolder.diffSha256);
    rmSync(join(dir, 'link'));
    symlinkSync('elsewhere', join(dir, 'link'));
    expect(gitOf(dir).diffSha256).not.toBe(dangling.diffSha256);
  });

  it('does not stop at an untracked repository inside the tree, which git lists as a folder', () => {
    const dir = repo();
    const inner = join(dir, 'inner');
    mkdirSync(inner);
    git(inner, 'init', '-q');
    writeFileSync(join(inner, 'f.txt'), 'x\n');
    git(inner, 'add', '.');
    git(inner, 'commit', '-q', '-m', 'inner');
    const state = gitOf(dir);
    expect(state.dirty).toBe(true);
    expect(state.diffSha256).not.toBe(CLEAN_DIFF);
  });

  it('keeps a changed results file, once committed, out of both the tree’s state and its digest', () => {
    const dir = repo();
    mkdirSync(join(dir, RESULTS_FOLDER, 'abc'), { recursive: true });
    const kept = join(dir, RESULTS_FOLDER, 'abc', 'results.json');
    writeFileSync(kept, '{}\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'results');
    writeFileSync(kept, '{"changed":true}\n');
    expect(gitOf(dir).dirty).toBe(false);
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    const before = gitOf(dir);
    expect(before.dirty).toBe(true);
    writeFileSync(kept, '{"changed":"again"}\n');
    expect(gitOf(dir)).toEqual(before);
  });

  it('fails in a repository with no commit, so that a run is never made of a tree with no commit to name', () => {
    const dir = temp();
    git(dir, 'init', '-q');
    expect(() => {
      gitOf(dir);
    }).toThrow();
  });

  it('fails where there is no repository, so that a run is never made of a tree git does not know', () => {
    expect(() => {
      gitOf(temp());
    }).toThrow();
  });
});

/** A machine whose lock, folders and words are the test's own. */
function machine(workDir: string, lines: string[] = []): RealMachine {
  return new RealMachine({
    root: ROOT,
    workDir,
    env: {},
    say: (line) => {
      lines.push(line);
    },
    takeLock: () => Promise.resolve(() => Promise.resolve()),
  });
}

describe('the real machine, before the engine asks anything of the models', () => {
  it('makes no file and starts no server when it is built, its lock taken, stopped and closed', async () => {
    const workDir = join(temp(), 'machine');
    const m = machine(workDir);
    const release = await m.takeLock();
    await release();
    await m.stop();
    await m.close();
    expect(existsSync(workDir)).toBe(false);
  });

  it('gives the lock the caller gave, and the words to the one who reads them', async () => {
    const lines: string[] = [];
    const taken: string[] = [];
    const m = new RealMachine({
      root: ROOT,
      workDir: join(temp(), 'machine'),
      env: {},
      say: (line) => {
        lines.push(line);
      },
      takeLock: () => {
        taken.push('lock');
        return Promise.resolve(() => {
          taken.push('released');
          return Promise.resolve();
        });
      },
    });
    const release = await m.takeLock();
    expect(taken).toEqual(['lock']);
    await release();
    expect(taken).toEqual(['lock', 'released']);
    m.say('a line');
    expect(lines).toEqual(['a line']);
  });

  it('reads the catalogue entry of a model, with the window the run gives the loop', async () => {
    const entry = await machine(join(temp(), 'machine')).entry(GEMMA);
    expect(entry.id).toBe(GEMMA);
    expect(entry.serve.contextSize).toBe(GEMMA_WINDOW);
  });

  it('refuses a model the catalogue does not hold, rather than naming it served', async () => {
    await expect(machine(join(temp(), 'machine')).entry('no-such-model-q0')).rejects.toThrow('no-such-model-q0');
  });

  it('reports this machine’s memory in whole GiB, its clock, and whether a process is alive', () => {
    const m = machine(join(temp(), 'machine'));
    expect(m.memoryGiB()).toBe(Math.round(totalmem() / GIB));
    expect(Math.abs(m.now() - Date.now())).toBeLessThan(GIB);
    expect(m.isAlive(process.pid)).toBe(true);
  });
});

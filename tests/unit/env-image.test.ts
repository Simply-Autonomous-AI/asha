// A TeamPack `container` environment's image (src/daemon/python/env-image.ts; docs/plans/archive/nonneural-3d-modeler.md R4,
// R5): the lock read or refused naming its problem, and the installed environment's digest over the lock, its wheels'
// hashes and checks/ — a pack with no checks/ hashing `''`, and any other failure to read checks/ thrown as it is.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  checksDigestLine,
  envLock,
  envRepository,
  envSourceDigest,
  installedEnvDigest,
  installedLockSha256,
  wheelDownloadArgs,
} from '../../src/daemon/python/env-image.js';

/** A sha256's hex length. */
const SHA256_HEX = 64;
const HASH = 'b'.repeat(SHA256_HEX);
const LOCK = `manifold3d==3.5.4 \\\n  --hash=sha256:${HASH}\n`;
const WHEELS = [{ name: 'manifold3d', version: '3.5.4', hashes: [HASH] }];
const LOCK_PATH = 'python/csg/requirements.lock';
/** A lock that does not parse: a pin with no hash. */
const UNHASHED_LOCK = 'numpy==2.0.0\n';
const UNHASHED_PROBLEM = 'line 1 numpy carries no --hash=sha256: pin (R8)';

/** A pack folder holding `lock` at LOCK_PATH and the given files. */
async function pack(lock: string, files: Readonly<Record<string, string>> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-env-image-'));
  await mkdir(join(dir, 'python', 'csg'), { recursive: true });
  await writeFile(join(dir, LOCK_PATH), lock);
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(join(dir, path, '..'), { recursive: true });
      await writeFile(join(dir, path), text);
    }),
  );
  return dir;
}

/** What a rejection threw, for an exact comparison of its class and fields. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('envLock (the installer pack step (c))', () => {
  it('returns the lock’s wheels', () => {
    expect(envLock(LOCK)).toEqual({ wheels: WHEELS });
  });

  it('returns the lock’s refusal as its problem, and no wheels', () => {
    expect(envLock(UNHASHED_LOCK)).toStrictEqual({ problem: UNHASHED_PROBLEM });
  });

  it('returns no wheels for a lock that pins nothing (model-training-team Answered 33)', () => {
    expect(envLock('# nothing pinned\n')).toStrictEqual({ wheels: [] });
  });
});

describe('installedEnvDigest (R4)', () => {
  it('hashes the lock, its wheels and checks/ as the installer did', async () => {
    const dir = await pack(LOCK, { 'checks/spec.py': 'x', 'checks/sub/a.json': '{}' });
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    // checks/'s files sorted by path, each with its content's sha256.
    const checks = `spec.py\t${sha('x')}\nsub/a.json\t${sha('{}')}`;
    expect(
      checksDigestLine(
        new Map([
          ['sub/a.json', sha('{}')],
          ['spec.py', sha('x')],
        ]),
      ),
    ).toBe(checks);
    expect(await installedEnvDigest(dir, LOCK_PATH)).toBe(envSourceDigest(LOCK, WHEELS, checks));
  });

  it('hashes `` for a pack with no checks/ folder', async () => {
    const dir = await pack(LOCK);
    expect(await installedEnvDigest(dir, LOCK_PATH)).toBe(envSourceDigest(LOCK, WHEELS, ''));
  });

  it('refuses a lock that does not parse, naming the lock and its problem', async () => {
    const dir = await pack(UNHASHED_LOCK, { 'checks/spec.py': 'x' });
    const thrown = await rejection(installedEnvDigest(dir, LOCK_PATH));
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(`${LOCK_PATH} ${UNHASHED_PROBLEM}`);
  });

  it('throws any failure to read checks/ but its absence as it is', async () => {
    // checks/ is a file: hashDirectory's readdir fails ENOTDIR, which is not the missing folder a pack may have.
    const dir = await pack(LOCK, { checks: 'not a folder' });
    const thrown = await rejection(installedEnvDigest(dir, LOCK_PATH));
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as NodeJS.ErrnoException;
    expect({ code: error.code, syscall: error.syscall, path: error.path }).toEqual({
      code: 'ENOTDIR',
      syscall: 'scandir',
      path: join(dir, 'checks'),
    });
  });
});

describe('envRepository (R5)', () => {
  it('names the repository by its pack and its environment', () => {
    expect(envRepository('modeler_3d', 'csg')).toBe('asha-env-modeler_3d-csg');
  });
});

describe('installedLockSha256 (R7)', () => {
  it('is the sha256 of the lock’s text alone', async () => {
    const dir = await pack(LOCK, { 'checks/spec.py': 'x' });
    expect(await installedLockSha256(dir, LOCK_PATH)).toBe(createHash('sha256').update(LOCK).digest('hex'));
  });
});

describe('wheelDownloadArgs (R5)', () => {
  it.each([
    ['3.13', 'cp313'],
    ['3.14', 'cp314'],
  ] as const)('downloads every wheel by hash, binary only, for Python %s (abi %s)', (python, abi) => {
    expect(wheelDownloadArgs('/lock', '/wheels', python, 'aarch64')).toEqual([
      'download',
      '--require-hashes',
      '--no-deps',
      '--only-binary=:all:',
      '--platform=manylinux_2_28_aarch64',
      `--python-version=${python}`,
      '--implementation=cp',
      `--abi=${abi}`,
      '-r',
      '/lock',
      '-d',
      '/wheels',
    ]);
  });
});

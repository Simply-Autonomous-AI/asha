// A system error matched by its number (src/shared/errno.ts): opening a socket fails with an error Node names only on
// Linux, so `code === 'EOPNOTSUPP'` never matched on macOS; and no file under src/ or images/*/src/ compares an
// error's code with a name Node never gives (the modules-install fix's leftovers).

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { mkdtemp, open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { getSystemErrorName } from 'node:util';

import { describe, expect, it } from 'vitest';

import { hasErrno } from '../../src/shared/errno.js';
import { listenAt } from '../helpers/unix-socket.js';

/** The error opening a bound Unix socket gives. */
async function socketOpenError(): Promise<unknown> {
  const server = createServer();
  const path = join(await mkdtemp(join(tmpdir(), 'asha-errno-')), 's.sock');
  await listenAt(server, path);
  try {
    return await open(path, 'r').then(
      () => new Error('a socket opened'),
      (error: unknown) => error,
    );
  } finally {
    server.close();
  }
}

describe('hasErrno', () => {
  it("knows a socket's open error by its number on this platform, where macOS's has no name", async () => {
    const error = (await socketOpenError()) as NodeJS.ErrnoException;
    // The platform's own facts, each a literal: macOS gives EOPNOTSUPP (102), unnamed; Linux ENXIO (6), named.
    expect({ code: error.code, errno: error.errno }).toEqual(
      process.platform === 'darwin' ? { code: 'Unknown system error -102', errno: -102 } : { code: 'ENXIO', errno: -6 },
    );
    expect(hasErrno(error, 'ENXIO', 'EOPNOTSUPP')).toBe(true);
    expect(hasErrno(error, 'ENOENT', 'ENOTDIR')).toBe(false);
  });

  it('matches only the names given, and never an error without a system errno', () => {
    const enoent = Object.assign(new Error('ENOENT'), { errno: -constants.errno.ENOENT, code: 'ENOENT' });
    expect(hasErrno(enoent, 'ENOENT')).toBe(true);
    expect(hasErrno(enoent, 'ENOTDIR', 'ENXIO')).toBe(false);
    expect(hasErrno(enoent)).toBe(false);
    expect(hasErrno(new Error('no errno'), 'ENOENT')).toBe(false);
  });
});

/**
 * Every errno name a source compares an error with: a quoted name os.constants.errno knows, outside a hasErrno call,
 * which compares by number. Each that Node never gives as a `code` on this platform, `file: 'NAME'`.
 */
function unnamedErrnoNames(text: string): string[] {
  const outside = text.replace(/hasErrno\([^)]*\)/g, '');
  return [...outside.matchAll(/'(E[A-Z0-9]+)'/g)]
    .map((m) => m[1] as keyof typeof constants.errno)
    .filter((name) => name in constants.errno && getSystemErrorName(-constants.errno[name]) !== name);
}

describe('no source matches an error by a code Node never gives', () => {
  const root = resolve(import.meta.dirname, '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return files(join(dir, e.name));
      return e.name.endsWith('.ts') ? [join(dir, e.name)] : [];
    });

  it('src/ and images/*/src/ name only codes Node gives on this platform; any other is matched by number, with hasErrno', () => {
    const roots = [
      join(root, 'src'),
      ...readdirSync(join(root, 'images')).map((image) => join(root, 'images', image, 'src')),
    ].filter((dir) => existsSync(dir));
    const found = roots
      .flatMap(files)
      .flatMap((file) =>
        unnamedErrnoNames(readFileSync(file, 'utf8')).map((name) => `${relative(root, file)}: '${name}'`),
      );
    expect(found).toEqual([]);
  });

  it("finds attach.ts's EOPNOTSUPP as it was matched before hasErrno, and none in a hasErrno call", () => {
    // src/cli/attach.ts's refusalOf at c1284542; EOPNOTSUPP is unnamed on macOS and ENOTSUP's number on Linux.
    expect(
      unnamedErrnoNames(
        "  if (code === 'ENXIO' || code === 'EOPNOTSUPP' || code === 'ENODEV') return 'not a regular file';",
      ),
    ).toEqual(['EOPNOTSUPP']);
    expect(
      unnamedErrnoNames("  if (hasErrno(error, 'ENXIO', 'EOPNOTSUPP', 'ENODEV')) return 'not a regular file';"),
    ).toEqual([]);
  });
});

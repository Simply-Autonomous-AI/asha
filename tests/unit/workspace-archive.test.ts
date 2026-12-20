// The archive that carries a recipe's documents into an agent's /workspace
// (docs/plans/archive/collaborating-agents.md R2), read back by the host's own `tar`
// (bsdtar on macOS, GNU tar on Linux), an independent reader: a check that parsed it with our
// own code would prove nothing about what docker cp will make of it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { bundleArchive, workspaceArchive } from '../../src/daemon/container-runtime/archive.js';
import { present } from '../../src/shared/assert-present.js';
import { tarFlavour } from '../helpers/host-platform.js';

const OWNER = { uid: 1000, gid: 1000 };
const MTIME = Date.UTC(2026, 8, 29) / 1000;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'asha-archive-'));
});

/**
 * Runs the host's tar on the archive: `options`, then `-f <file>`, then `members`. Times shown in UTC, and in the C
 * locale, which fixes the listing's month name and date columns whatever the machine's own locale is.
 */
async function tar(archive: Buffer, options: string[], members: string[] = []): Promise<string> {
  const file = join(dir, 'a.tar');
  await writeFile(file, archive);
  return execFileSync('tar', [...options, '-f', file, ...members], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
  });
}

/** One row of `tar -tv --numeric-owner`, whichever flavour wrote it: bsdtar's `-rw-r--r--  0 1000 1000 25 Sep 29  2026 name`, GNU's `-rw-r--r-- 1000/1000 25 2026-09-29 00:00 name`. */
interface Row {
  readonly mode: string;
  readonly uid: string;
  readonly gid: string;
  readonly size: string;
  readonly name: string;
}

function row(line: string): Row {
  const f = line.split(/\s+/);
  const mode = present(f[0], "the listing row's mode");
  const name = present(f.at(-1), "the listing row's name");
  if (tarFlavour() === 'bsdtar') {
    return {
      mode,
      uid: present(f[2], "the listing row's owner-uid column"),
      gid: present(f[3], "the listing row's owner-gid column"),
      size: present(f[4], "the listing row's size column"),
      name,
    };
  }
  const [uid, gid] = present(f[1], "the listing row's owner column").split('/');
  return {
    mode,
    uid: present(uid, "the listing row's owner-uid column"),
    gid: present(gid, "the listing row's owner-gid column"),
    size: present(f[2], "the listing row's size column"),
    name,
  };
}

/** `Sep 29 00:00` as bsdtar writes the clock `MTIME` gives, and `2026-09-29 00:00` as GNU tar does. */
const STAMP = (): string => (tarFlavour() === 'bsdtar' ? 'Sep 29 00:00' : '2026-09-29 00:00');

describe('workspaceArchive', () => {
  const files = [
    { path: 'guidance.md', content: Buffer.from('1. Reply with the words.\n') },
    { path: 'flows/deep/steps.md', content: Buffer.from('ünïcode — ok\n'.repeat(60)) },
    { path: 'flows/other.md', content: Buffer.alloc(0) },
  ];

  it('lists every directory above a file before it, then the file, each owned by the agent user, 0755 and 0644', async () => {
    const listing = await tar(workspaceArchive(files, OWNER, MTIME), ['-tv', '--numeric-owner']);
    const rows = listing
      .trim()
      .split('\n')
      .map(row)
      .map((r) => ({ mode: r.mode, owner: `${r.uid}:${r.gid}`, size: r.size, name: r.name }));
    expect(rows).toEqual([
      { mode: '-rw-r--r--', owner: '1000:1000', size: '25', name: 'guidance.md' },
      { mode: 'drwxr-xr-x', owner: '1000:1000', size: '0', name: 'flows/' },
      { mode: 'drwxr-xr-x', owner: '1000:1000', size: '0', name: 'flows/deep/' },
      {
        mode: '-rw-r--r--',
        owner: '1000:1000',
        size: String(present(files[1], 'files[1]').content.byteLength),
        name: 'flows/deep/steps.md',
      },
      { mode: '-rw-r--r--', owner: '1000:1000', size: '0', name: 'flows/other.md' },
    ]);
  });

  it('carries each file byte for byte, and ends on a block boundary', async () => {
    const archive = workspaceArchive(files, OWNER, MTIME);
    expect(archive.byteLength % 512).toBe(0);
    for (const f of files) expect(Buffer.from(await tar(archive, ['-xO'], [f.path]), 'utf8')).toEqual(f.content);
  });

  it('dates every entry by the clock it is given', async () => {
    const listing = await tar(workspaceArchive(files.slice(0, 1), OWNER, MTIME), ['-tv', '--numeric-owner']);
    expect(listing).toContain(`${STAMP()} guidance.md`);
  });

  it('an empty set is an empty archive', async () => {
    expect(await tar(workspaceArchive([], OWNER, MTIME), ['-t'])).toBe('');
  });

  it('accepts a path of exactly 100 bytes, and carries it whole', async () => {
    const path = `${'x'.repeat(97)}.md`;
    expect(Buffer.byteLength(path)).toBe(100);
    const content = Buffer.from('at the limit\n');
    const archive = workspaceArchive([{ path, content }], OWNER, MTIME);
    expect(await tar(archive, ['-t'])).toBe(`${path}\n`);
    expect(Buffer.from(await tar(archive, ['-xO'], [path]), 'utf8')).toEqual(content);
  });

  // The last: 101 bytes in 98 characters, so a limit counted in characters would let it through.
  it.each([
    '/etc/passwd',
    '../escape.md',
    'a/../b.md',
    'a//b.md',
    './a.md',
    `${'x'.repeat(98)}.md`,
    `${'é'.repeat(3)}${'x'.repeat(92)}.md`,
  ])('refuses "%s": not a plain relative path of at most 100 bytes', (path) => {
    expect(() => workspaceArchive([{ path, content: Buffer.from('x') }], OWNER, MTIME)).toThrow(
      `workspace archive: "${path}" is not a plain relative path of at most 100 bytes`,
    );
  });
});

/** The whole stream of an async archive, as one buffer. */
async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

// docs/plans/archive/coding-agent.md R12: base.bundle reaches the folder member's /bundle as an archive of that one entry,
// root's at mode 0444, because root in the container holds no CHOWN and could not fix an owner.
describe('bundleArchive', () => {
  it('is one entry, base.bundle, owned by root at 0444, its bytes whole, ending on a block boundary', async () => {
    const bundle = join(dir, 'base.bundle');
    const content = Buffer.from('# v2 git bundle\n'.repeat(100));
    await writeFile(bundle, content);
    const archive = await collect(bundleArchive(bundle, MTIME));
    expect(archive.byteLength % 512).toBe(0);
    const rows = (await tar(archive, ['-tv', '--numeric-owner'])).trim().split('\n');
    expect(rows.map(row).map((r) => [r.mode, r.uid, r.gid, r.size, r.name])).toEqual([
      ['-r--r--r--', '0', '0', String(content.byteLength), 'base.bundle'],
    ]);
    expect(rows[0]).toContain(`${STAMP()} base.bundle`);
    expect(Buffer.from(await tar(archive, ['-xO'], ['base.bundle']), 'latin1')).toEqual(content);
  });

  it('carries an empty file as an entry of size 0', async () => {
    const bundle = join(dir, 'base.bundle');
    await writeFile(bundle, Buffer.alloc(0));
    expect(await tar(await collect(bundleArchive(bundle, MTIME)), ['-t'])).toBe('base.bundle\n');
  });

  it('refuses a link where the bundle should be, naming it, sending nothing', async () => {
    const target = join(dir, 'other');
    await writeFile(target, 'x');
    const bundle = join(dir, 'base.bundle');
    await symlink(target, bundle);
    const chunks: Uint8Array[] = [];
    await expect(async () => {
      for await (const chunk of bundleArchive(bundle, MTIME)) chunks.push(chunk);
    }).rejects.toThrow(`bundle archive: ${bundle} is not a regular file`);
    expect(chunks).toEqual([]);
  });

  it('refuses a bundle that shrinks while it is read, naming it', async () => {
    const bundle = join(dir, 'base.bundle');
    await writeFile(bundle, Buffer.alloc(4096, 1));
    const stream = bundleArchive(bundle, MTIME)[Symbol.asyncIterator]();
    // The header comes first, alone; the file is cut before its bytes are read.
    const first: IteratorResult<Uint8Array> = await stream.next();
    expect(first.done === true ? 'done' : first.value.byteLength).toBe(512);
    await truncate(bundle, 100);
    // The 100 bytes left are sent, then the end is refused, never padded into a well-formed archive.
    expect((await stream.next()).value).toEqual(Buffer.alloc(100, 1));
    await expect(stream.next()).rejects.toThrow(
      `bundle archive: ${bundle} changed while it was read (4096 bytes when opened)`,
    );
  });
});

// docs/plans/archive/coding-team.md step 7: one tar writer. The documents' and the bundle's archives write their headers with
// the shared writer (src/shared/tar-write.ts, Answered 36), and their bytes are those archive.ts's own header writer
// made before the move: each digest below was recorded from that writer at 2026-11-27's tree, before the change.
describe('the archives and the one tar writer', () => {
  const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
  const golden = [
    { path: 'guidance.md', content: Buffer.from('1. Reply with the words.\n') },
    { path: 'flows/deep/steps.md', content: Buffer.from('ünïcode — ok\n'.repeat(60)) },
    { path: 'flows/other.md', content: Buffer.alloc(0) },
    { path: 'a'.repeat(100), content: Buffer.alloc(512, 7) },
  ];

  it('writes no header of its own: archive.ts imports the shared writer and holds no ustar field', async () => {
    const source = await readFile(new URL('../../src/daemon/container-runtime/archive.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/function (?:header|ustarHeader|headerFor)\b/u);
    expect(source).not.toContain("'ustar\\0'");
    expect(source).toContain("from '../../shared/tar-write.js';");
  });

  it("writes the documents' archive byte for byte as before the move, for the agent user, uid 1001 and root", () => {
    expect(sha(workspaceArchive(golden, { uid: 1000, gid: 1000 }, 1_790_640_000))).toBe(
      'ab8ef67e3d8f396cecf5ead99b60baa6313899a7afe46480127eec562f2ae782',
    );
    expect(sha(workspaceArchive(golden, { uid: 1001, gid: 1001 }, 0))).toBe(
      '165c7cbe0b12bccc79e4719c65a2342eb2f5e0934bc3cfd72629793621bb7ce4',
    );
    // The largest time an 11-digit octal field holds.
    expect(sha(workspaceArchive(golden.slice(0, 2), { uid: 0, gid: 0 }, 0o77777777777))).toBe(
      'fff1980dbfd05054bd619b78d0ced988c98e88d385ffbb6e913eff3478ea6c82',
    );
  });

  it("writes the bundle's archive byte for byte as before the move", async () => {
    const bundle = join(dir, 'base.bundle');
    await writeFile(bundle, Buffer.alloc(1_500_000, 3));
    expect(sha(await collect(bundleArchive(bundle, 1_790_640_000)))).toBe(
      '03c5daa06a97df906c7875de569b9b8230c7dbb29fc597520c334c7756972101',
    );
  });
});

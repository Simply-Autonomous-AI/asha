// The state store's tar reader and writer (docs/plans/archive/agent-persistence.md R11, A9): a snapshot is read as it
// streams, only directories and regular files under the asset's root are accepted, bounds are counted as it goes,
// and what is stored is a normalised tar — owner 1000, modes 0755/0644/0755, no links, no specials — never extracted.
// Fixtures are real archives from the system tar (bsdtar), so the reader is proven against a real writer's output.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { chmod, link, lutimes, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  TarNormaliser,
  TarParser,
  padOf,
  readStoredEntries,
  tarDirectory,
  tarEntryHeader,
  tarFile,
  tarHardLink,
  TAR_BLOCK,
  type NormaliseResult,
  type TarHeader,
} from '../../src/daemon/state/tar.js';
import { nodeStateFs } from '../../src/daemon/state/fs.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { tarFlavour } from '../helpers/host-platform.js';

const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** The mtime every tree's entries are given (2026-10-20T10:00:00Z, in seconds): the normaliser keeps an entry's mtime. */
const MTIME = 1_792_490_400;

async function tree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-tar-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  await pinMtimes(dir);
  return dir;
}

/** Every entry under `dir`, a link itself rather than its target, given MTIME — again after a test adds one. */
async function pinMtimes(dir: string): Promise<void> {
  for (const path of await readdir(dir, { recursive: true })) await lutimes(join(dir, path), MTIME, MTIME);
}

/** `root` and everything under it, depth first, each directory's entries sorted: the order the archive is written in. */
function walkSorted(dir: string, path: string): string[] {
  const full = join(dir, path);
  if (!lstatSync(full).isDirectory()) return [path];
  return [
    path,
    ...readdirSync(full)
      .sort(byCodeUnit)
      .flatMap((name) => walkSorted(dir, `${path}/${name}`)),
  ];
}

/**
 * The system tar's archive of `root` under `dir`, in the given format, its entries in walkSorted's order (listed, not
 * recursed): bsdtar's flags on macOS, the same effect by GNU tar's elsewhere (gnutar is GNU's `gnu`; no extended
 * attributes or ACLs; `-n` is `--no-recursion`).
 */
function systemTar(dir: string, root: string, format: 'ustar' | 'pax' | 'gnutar' = 'ustar'): Buffer {
  const flags =
    tarFlavour() === 'bsdtar'
      ? ['--no-mac-metadata', '--no-xattrs', '--no-acls', `--format=${format}`, '-n']
      : ['--no-xattrs', '--no-acls', `--format=${format === 'gnutar' ? 'gnu' : format}`, '--no-recursion'];
  return execFileSync('tar', [...flags, '-cf', '-', '-C', dir, ...walkSorted(dir, root)]);
}

/** Feeds `archive` to a normaliser in chunks of `chunk` bytes; returns the result and the normalised bytes. */
async function normalise(
  archive: Buffer,
  root: string,
  bounds = { maxFiles: 100, maxBytes: 1 << 20, maxEntries: 200 },
  chunk = 777,
): Promise<{ result: NormaliseResult; out: Buffer; fed: number }> {
  const parts: Buffer[] = [];
  const n = new TarNormaliser({
    root,
    ...bounds,
    write: (b) => {
      parts.push(Buffer.from(b));
      return Promise.resolve();
    },
  });
  let fed = 0;
  for (let i = 0; i < archive.length; i += chunk) {
    fed += 1;
    const failure = await n.push(archive.subarray(i, i + chunk));
    if (failure !== undefined) return { result: failure, out: Buffer.concat(parts), fed };
  }
  // finish() is synchronous (NormaliseResult, not a Promise): no await needed.
  return { result: n.finish(), out: Buffer.concat(parts), fed };
}

/** A header field as a written tar block holds it: its bytes up to the first NUL. */
function headerField(h: Buffer, offset: number, length: number): string {
  const cut = h.subarray(offset, offset + length).indexOf(0);
  return h.subarray(offset, cut < 0 ? offset + length : offset + cut).toString('utf8');
}

/** One header of a tar as headers() parses it: its fields, its link field, and its data (a pax header's body). */
interface ParsedHeader {
  readonly name: string;
  readonly type: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: number;
  readonly mtime: number;
  /** The raw ustar link field (offset 157, 100 bytes), up to its first NUL. */
  readonly linkname: string;
  /** The entry's data as UTF-8: as much of its `size` bytes as the tar holds. */
  readonly data: string;
}

/** Parses the headers of a tar: name (prefix joined), type, uid, gid, mode, size, mtime, link field and data. */
function headers(tar: Buffer): ParsedHeader[] {
  const out: ParsedHeader[] = [];
  for (let at = 0; at + TAR_BLOCK <= tar.length;) {
    const h = tar.subarray(at, at + TAR_BLOCK);
    if (h.every((b) => b === 0)) break;
    const field = (o: number, l: number) =>
      h
        .subarray(o, o + l)
        .toString('utf8')
        // No trailing `$`: dotAll's `.*` already matches to the string's end greedily, so the anchor added nothing
        // (verified byte-for-byte); dropping it removes the one way this could ever retry a start position
        // (sonarjs/super-linear-regex).
        .replace(/\0.*/s, '');
    const octal = (o: number, l: number) => parseInt(field(o, l).trim() || '0', 8);
    const prefix = field(345, 155);
    const name = (prefix === '' ? '' : `${prefix}/`) + field(0, 100);
    const size = octal(124, 12);
    out.push({
      name,
      type: field(156, 1),
      uid: octal(108, 8),
      gid: octal(116, 8),
      mode: octal(100, 8),
      size,
      mtime: octal(136, 12),
      linkname: field(157, 100),
      data: tar.subarray(at + TAR_BLOCK, at + TAR_BLOCK + size).toString('utf8'),
    });
    at += TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return out;
}

/** A written entry whole: name, type, owner, mode (octal), size, mtime and data. */
type WrittenEntry = readonly [string, string, number, number, string, number, number, string];
const entryOf = (h: ParsedHeader): WrittenEntry => [
  h.name,
  h.type,
  h.uid,
  h.gid,
  h.mode.toString(8),
  h.size,
  h.mtime,
  h.data,
];

/** A normalise run's result, and everything its write received: each entry written, whole, and the tar's length. */
async function normalised(
  archive: Buffer,
  root: string,
  bounds?: { maxFiles: number; maxBytes: number; maxEntries: number },
  chunk?: number,
): Promise<{ result: NormaliseResult; written: WrittenEntry[]; length: number }> {
  const { result, out } = await normalise(archive, root, bounds, chunk);
  return { result, written: headers(out).map(entryOf), length: out.length };
}

/** What a run refused at its first entry wrote: nothing. */
const NOTHING = { written: [], length: 0 } as const;

/** One call TarParser makes on its reader: an entry's header, a chunk of its data (as latin1), its end, the archive's end. */
type ReaderCall = readonly ['entry', TarHeader] | readonly ['data', string] | readonly ['entryEnd'] | readonly ['end'];

/** Every call TarParser makes on its reader for a tar, in order: pax records and the ustar prefix applied. */
async function readerCalls(archive: Buffer): Promise<ReaderCall[]> {
  const calls: ReaderCall[] = [];
  const parser = new TarParser({
    entry: (header) => {
      calls.push(['entry', header]);
      return Promise.resolve(undefined);
    },
    data: (chunk) => {
      calls.push(['data', chunk.toString('latin1')]);
      return Promise.resolve();
    },
    entryEnd: () => {
      calls.push(['entryEnd']);
      return Promise.resolve(undefined);
    },
    end: () => {
      calls.push(['end']);
      return Promise.resolve();
    },
  });
  expect(await parser.push(archive)).toBeUndefined();
  expect(parser.finish()).toBeUndefined();
  return calls;
}

describe('TarNormaliser: what a snapshot may hold', () => {
  it('accepts directories and regular files under the root, normalising owner and modes, and keeps every byte', async () => {
    const dir = await tree({ 'memory/u1/facts.json': '{"a":1}\n', 'memory/u2/session.json': 'x'.repeat(1500) });
    await chmod(join(dir, 'memory/u1/facts.json'), 0o4755); // setuid and exec: normalised to 0755, the setuid bit gone
    const { result, out } = await normalise(systemTar(dir, 'memory'), 'memory');
    expect(result).toEqual({
      ok: true,
      files: 2,
      bytes: 8 + 1500,
      entries: [
        { name: 'memory', type: 'directory' },
        { name: 'memory/u1', type: 'directory' },
        { name: 'memory/u1/facts.json', type: 'file', size: 8, sha256: sha('{"a":1}\n'), executable: true },
        { name: 'memory/u2', type: 'directory' },
        { name: 'memory/u2/session.json', type: 'file', size: 1500, sha256: sha('x'.repeat(1500)) },
      ],
    });
    const h = headers(out);
    // Each entry's mtime kept: the tree's MTIME, in seconds.
    expect(h.map((e) => [e.name, e.type, e.uid, e.gid, e.mode.toString(8), e.size, e.mtime])).toEqual([
      ['memory/', '5', 1000, 1000, '755', 0, MTIME],
      ['memory/u1/', '5', 1000, 1000, '755', 0, MTIME],
      ['memory/u1/facts.json', '0', 1000, 1000, '755', 8, MTIME],
      ['memory/u2/', '5', 1000, 1000, '755', 0, MTIME],
      ['memory/u2/session.json', '0', 1000, 1000, '644', 1500, MTIME],
    ]);
    // 5 headers + facts.json's 1 data block + session.json's 3 + the 2 end blocks: 11, the exact length.
    expect(out).toHaveLength(11 * TAR_BLOCK);
    // The output is itself a tar the system tar reads, with the same bytes.
    const back = await mkdtemp(join(tmpdir(), 'asha-tar-back-'));
    execFileSync('tar', ['-xf', '-', '-C', back], { input: out });
    expect(await readFile(join(back, 'memory/u2/session.json'), 'utf8')).toBe('x'.repeat(1500));
    expect(await readFile(join(back, 'memory/u1/facts.json'), 'utf8')).toBe('{"a":1}\n');
    expect(out.length % TAR_BLOCK).toBe(0);
    // It ends with the two zero blocks of an archive's end.
    expect(out.subarray(-2 * TAR_BLOCK).every((b) => b === 0)).toBe(true);
  });

  // R11: directories 0755, files 0644 or 0755, no setuid, setgid or sticky bit — whatever bits the input carries, not
  // only those of a tree written at this Mac's umask (0644 files, 0755 directories).
  it('normalises every mode the system tar writes: a directory 0750, 0700, sticky 01777 or setgid 02775 to 0755; a file 0600 or 0466 to 0644, and 0777, 0710 or setgid 02755 to 0755', async () => {
    const dir = await tree({
      'memory/group/run.sh': 'r',
      'memory/group/setgid.sh': 's',
      'memory/private/key.json': 'k',
      'memory/shared/all.sh': 'a',
      'memory/shared/notes.txt': 'n',
    });
    const modes: [string, number][] = [
      ['memory', 0o750],
      ['memory/group', 0o2775],
      ['memory/group/run.sh', 0o710],
      ['memory/group/setgid.sh', 0o2755],
      ['memory/private', 0o700],
      ['memory/private/key.json', 0o600],
      ['memory/shared', 0o1777],
      ['memory/shared/all.sh', 0o777],
      ['memory/shared/notes.txt', 0o466],
    ];
    for (const [path, mode] of modes) await chmod(join(dir, path), mode);
    const archive = systemTar(dir, 'memory');
    // The input carries each mode as set, so the output's modes are the normaliser's doing.
    expect(headers(archive).map((h) => [h.name, h.mode.toString(8)])).toEqual([
      ['memory/', '750'],
      ['memory/group/', '2775'],
      ['memory/group/run.sh', '710'],
      ['memory/group/setgid.sh', '2755'],
      ['memory/private/', '700'],
      ['memory/private/key.json', '600'],
      ['memory/shared/', '1777'],
      ['memory/shared/all.sh', '777'],
      ['memory/shared/notes.txt', '466'],
    ]);
    const { result, out } = await normalise(archive, 'memory');
    expect(result).toEqual({
      ok: true,
      files: 5,
      bytes: 5,
      entries: [
        { name: 'memory', type: 'directory' },
        { name: 'memory/group', type: 'directory' },
        { name: 'memory/group/run.sh', type: 'file', size: 1, sha256: sha('r'), executable: true },
        { name: 'memory/group/setgid.sh', type: 'file', size: 1, sha256: sha('s'), executable: true },
        { name: 'memory/private', type: 'directory' },
        { name: 'memory/private/key.json', type: 'file', size: 1, sha256: sha('k') },
        { name: 'memory/shared', type: 'directory' },
        { name: 'memory/shared/all.sh', type: 'file', size: 1, sha256: sha('a'), executable: true },
        { name: 'memory/shared/notes.txt', type: 'file', size: 1, sha256: sha('n') },
      ],
    });
    // 9 headers, 5 data blocks and the 2 end blocks.
    expect([headers(out).map(entryOf), out.length]).toEqual([
      [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/group/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/group/run.sh', '0', 1000, 1000, '755', 1, MTIME, 'r'],
        ['memory/group/setgid.sh', '0', 1000, 1000, '755', 1, MTIME, 's'],
        ['memory/private/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/private/key.json', '0', 1000, 1000, '644', 1, MTIME, 'k'],
        ['memory/shared/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/shared/all.sh', '0', 1000, 1000, '755', 1, MTIME, 'a'],
        ['memory/shared/notes.txt', '0', 1000, 1000, '644', 1, MTIME, 'n'],
      ],
      16 * TAR_BLOCK,
    ]);
  });

  // The system tar writes the running user as the owner, so a run as uid 1000 would prove nothing of the owner: these
  // headers carry root's and nobody's, and every mode bit or none of the permission bits.
  it('normalises any owner and any mode bits a header carries: root-owned 07777 and nobody-owned 06000 entries become owner 1000 at 0755 or 0644', async () => {
    const archive = Buffer.concat([
      tarHeaderForTest('memory/', '5', 0, { mode: 0o7777, uid: 0, gid: 0 }),
      tarHeaderForTest('memory/all', '0', 1, { mode: 0o7777, uid: 0, gid: 0 }),
      Buffer.from('a'),
      Buffer.alloc(padOf(1)),
      tarHeaderForTest('memory/none', '0', 1, { mode: 0o6000, uid: 65534, gid: 65534 }),
      Buffer.from('b'),
      Buffer.alloc(padOf(1)),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect(headers(archive).map((h) => [h.name, h.uid, h.gid, h.mode.toString(8)])).toEqual([
      ['memory/', 0, 0, '7777'],
      ['memory/all', 0, 0, '7777'],
      ['memory/none', 65534, 65534, '6000'],
    ]);
    const run = await normalised(archive, 'memory');
    expect(run).toEqual({
      result: {
        ok: true,
        files: 2,
        bytes: 2,
        entries: [
          { name: 'memory', type: 'directory' },
          { name: 'memory/all', type: 'file', size: 1, sha256: sha('a'), executable: true },
          { name: 'memory/none', type: 'file', size: 1, sha256: sha('b') },
        ],
      },
      // A setuid and setgid file with no execute bit is 0644: only an execute bit makes 0755.
      written: [
        ['memory/', '5', 1000, 1000, '755', 0, 0, ''],
        ['memory/all', '0', 1000, 1000, '755', 1, 0, 'a'],
        ['memory/none', '0', 1000, 1000, '644', 1, 0, 'b'],
      ],
      length: 7 * TAR_BLOCK,
    });
  });

  it('reads the same archive the same way whatever the chunking: one byte at a time and all at once', async () => {
    const dir = await tree({ 'workspace/a.md': 'hello', 'workspace/d/b.md': 'b'.repeat(513) });
    const archive = systemTar(dir, 'workspace');
    const one = await normalise(archive, 'workspace', undefined, 1);
    const all = await normalise(archive, 'workspace', undefined, archive.length);
    // b.md's 513 bytes cross a block boundary: pinned so a reader that loses or misreads them the same way at both
    // chunkings — dropping them or hashing padding — cannot pass both. The whole result, whole headers, exact length.
    expect(all.result).toEqual({
      ok: true,
      files: 2,
      bytes: 5 + 513,
      entries: [
        { name: 'workspace', type: 'directory' },
        { name: 'workspace/a.md', type: 'file', size: 5, sha256: sha('hello') },
        { name: 'workspace/d', type: 'directory' },
        { name: 'workspace/d/b.md', type: 'file', size: 513, sha256: sha('b'.repeat(513)) },
      ],
    });
    expect(headers(all.out).map((e) => [e.name, e.type, e.uid, e.gid, e.mode.toString(8), e.size, e.mtime])).toEqual([
      ['workspace/', '5', 1000, 1000, '755', 0, MTIME],
      ['workspace/a.md', '0', 1000, 1000, '644', 5, MTIME],
      ['workspace/d/', '5', 1000, 1000, '755', 0, MTIME],
      ['workspace/d/b.md', '0', 1000, 1000, '644', 513, MTIME],
    ]);
    // b.md's 513 bytes take 2 blocks; the 4 headers, the data and the 2 end blocks make 9.
    expect(all.out).toHaveLength(9 * TAR_BLOCK);
    expect(one.result).toEqual(all.result);
    expect(one.out.equals(all.out)).toBe(true);
  });

  it("reads a pax archive's ustar-prefixed long names and a GNU tar's long names, and writes a long name with a ustar prefix, never truncated", async () => {
    // The tree holds two names over ustar's 100-byte name field: a directory whose full name with its trailing /
    // is 132 bytes — the prefix split keeps the trailing / on the name, as 70 bytes of prefix and 61 of name — and
    // a file of 139, split at its rightmost / as 131 of prefix and 'file.md'.
    const long = `workspace/${'d'.repeat(60)}/${'e'.repeat(60)}/file.md`;
    const dir = await tree({ [long]: 'deep' });
    expect(Buffer.byteLength(`workspace/${'d'.repeat(60)}/${'e'.repeat(60)}/`)).toBe(132);
    expect(Buffer.byteLength(long)).toBe(139);
    for (const format of ['pax', 'gnutar'] as const) {
      const { result, out } = await normalise(systemTar(dir, 'workspace', format), 'workspace');
      // The whole result: both directories and the file, in walkSorted's order, whatever the format.
      expect(result, format).toEqual({
        ok: true,
        files: 1,
        bytes: 4,
        entries: [
          { name: 'workspace', type: 'directory' },
          { name: `workspace/${'d'.repeat(60)}`, type: 'directory' },
          { name: `workspace/${'d'.repeat(60)}/${'e'.repeat(60)}`, type: 'directory' },
          { name: long, type: 'file', size: 4, sha256: sha('deep') },
        ],
      });
      // The written tar: every header whole — names, types, owner, modes, sizes — including the directory whose
      // 132-byte name is split by the prefix while keeping its trailing `/` on the name.
      expect(
        headers(out).map((e) => [e.name, e.type, e.uid, e.gid, e.mode.toString(8), e.size, e.mtime]),
        format,
      ).toEqual([
        ['workspace/', '5', 1000, 1000, '755', 0, MTIME],
        [`workspace/${'d'.repeat(60)}/`, '5', 1000, 1000, '755', 0, MTIME],
        [`workspace/${'d'.repeat(60)}/${'e'.repeat(60)}/`, '5', 1000, 1000, '755', 0, MTIME],
        [long, '0', 1000, 1000, '644', 4, MTIME],
      ]);
      // The 132-byte directory header's own raw fields — the written tar's third block: the prefix and
      // name fields hold the name whole.
      const dirHeader = out.subarray(2 * TAR_BLOCK, 3 * TAR_BLOCK);
      expect(headerField(dirHeader, 345, 155)).toBe(`workspace/${'d'.repeat(60)}`);
      expect(headerField(dirHeader, 0, 100)).toBe(`${'e'.repeat(60)}/`);
    }
  });

  it('refuses a name no ustar header can hold (a last part over 100 bytes) as invalid_entry, never truncating it', async () => {
    const long = `workspace/${'f'.repeat(120)}.md`;
    const dir = await tree({ [long]: 'x' });
    expect(await normalised(systemTar(dir, 'workspace', 'pax'), 'workspace')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: long,
        detail: 'the name cannot be held by a ustar header (at most 155 bytes of directories and 100 of name)',
      },
      // The root, written before the refused entry; the refused one has no header, truncated or otherwise.
      written: [['workspace/', '5', 1000, 1000, '755', 0, MTIME, '']],
      length: TAR_BLOCK,
    });
  });

  it.each([
    [
      'a symbolic link',
      async (d: string) => symlink('a.json', join(d, 'memory', 'link')),
      'memory/link',
      'a symbolic link',
    ],
    [
      'a hard link',
      async (d: string) => link(join(d, 'memory', 'a.json'), join(d, 'memory', 'hard')),
      'memory/hard',
      'a hard link',
    ],
    [
      'a FIFO',
      (d: string) => {
        execFileSync('mkfifo', [join(d, 'memory', 'fifo')]);
        return Promise.resolve();
      },
      'memory/fifo',
      'a FIFO',
    ],
  ])('refuses %s as invalid_entry, naming it, and writes no header for it', async (_what, plant, name, kind) => {
    const dir = await tree({ 'memory/a.json': '{}' });
    await plant(dir);
    await pinMtimes(dir);
    expect(await normalised(systemTar(dir, 'memory'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: name,
        detail: `${kind} is not a directory or a regular file`,
      },
      // memory/ and a.json, the entries before it, whole: the refused entry's header is not among them.
      written: [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/a.json', '0', 1000, 1000, '644', 2, MTIME, '{}'],
      ],
      length: 3 * TAR_BLOCK,
    });
  });

  it('refuses a device, a .. component, an absolute name and an entry outside the root, each naming it and writing nothing', async () => {
    const make = (name: string, type: string): Buffer =>
      Buffer.concat([tarHeaderForTest(name, type, 0), Buffer.alloc(2 * TAR_BLOCK)]);
    expect(await normalised(make('memory/dev', '3'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/dev',
        detail: 'a character device is not a directory or a regular file',
      },
      ...NOTHING,
    });
    expect(await normalised(make('memory/blk', '4'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/blk',
        detail: 'a block device is not a directory or a regular file',
      },
      ...NOTHING,
    });
    expect(await normalised(make('memory/../etc/passwd', '0'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/../etc/passwd',
        detail: 'the name has a "..", "." or empty part',
      },
      ...NOTHING,
    });
    expect(await normalised(make('/memory/x', '0'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: '/memory/x',
        detail: 'the name is absolute',
      },
      ...NOTHING,
    });
    expect(await normalised(make('workspace/x', '0'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'workspace/x',
        detail: 'the name is not under memory/',
      },
      ...NOTHING,
    });
    expect(await normalised(make('memoryx/y', '0'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memoryx/y',
        detail: 'the name is not under memory/',
      },
      ...NOTHING,
    });
  });

  it('refuses a "." component and an empty one exactly as it refuses "..", writing nothing', async () => {
    const make = (name: string): Buffer => Buffer.concat([tarHeaderForTest(name, '0', 0), Buffer.alloc(2 * TAR_BLOCK)]);
    expect(await normalised(make('memory/./x'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/./x',
        detail: 'the name has a "..", "." or empty part',
      },
      ...NOTHING,
    });
    expect(await normalised(make('memory//x'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory//x',
        detail: 'the name has a "..", "." or empty part',
      },
      ...NOTHING,
    });
  });

  it('refuses a header whose checksum does not match, as invalid_entry, writing nothing', async () => {
    const h = tarHeaderForTest('memory/x', '0', 0);
    h[0] = 'n'.charCodeAt(0); // changed after its checksum was computed
    expect(await normalised(Buffer.concat([h, Buffer.alloc(2 * TAR_BLOCK)]), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'nemory/x',
        detail: 'its header checksum does not match',
      },
      ...NOTHING,
    });
  });

  it('refuses a contiguous file and an unknown entry type through the same fallback as the named kinds, naming the type and writing nothing (R11)', async () => {
    const make = (name: string, type: string): Buffer =>
      Buffer.concat([tarHeaderForTest(name, type, 0), Buffer.alloc(2 * TAR_BLOCK)]);
    // A contiguous file is not a directory or a regular file, though it is a named kind.
    expect(await normalised(make('memory/contig', '7'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/contig',
        detail: 'a contiguous file is not a directory or a regular file',
      },
      ...NOTHING,
    });
    // Any type outside the kinds is refused too — a GNU sparse 'S', a volume 'V', a multivolume 'M' — not
    // silently accepted as a regular file.
    expect(await normalised(make('memory/sparse', 'S'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/sparse',
        detail: 'entry type "S" is not a directory or a regular file',
      },
      ...NOTHING,
    });
    expect(await normalised(make('memory/volume', 'V'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/volume',
        detail: 'entry type "V" is not a directory or a regular file',
      },
      ...NOTHING,
    });
  });

  it("refuses a directory entry with data and a regular file whose name ends in '/', writing nothing", async () => {
    // A type-5 entry claiming 1 byte of data: refused at its header, before its data.
    expect(
      await normalised(Buffer.concat([tarHeaderForTest('memory/d', '5', 1), Buffer.alloc(2 * TAR_BLOCK)]), 'memory'),
    ).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/d',
        detail: 'a directory entry with data',
      },
      ...NOTHING,
    });
    expect(
      await normalised(Buffer.concat([tarHeaderForTest('memory/x/', '0', 0), Buffer.alloc(2 * TAR_BLOCK)]), 'memory'),
    ).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/x/',
        detail: 'a regular file whose name ends in /',
      },
      ...NOTHING,
    });
  });

  it('refuses an archive that ends inside an entry or before its end marker', async () => {
    const dir = await tree({ 'memory/a.json': 'x'.repeat(2000) });
    const archive = systemTar(dir, 'memory');
    // memory/ (1 block), a.json's header (1) and its 2,000 bytes (4 blocks), then the end marker.
    expect(await normalised(archive.subarray(0, 3 * TAR_BLOCK), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/a.json',
        detail: 'the archive ends inside this entry',
      },
      // What arrived, written as it streamed: both headers and the first 512 of a.json's 2,000 bytes; no end marker.
      written: [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/a.json', '0', 1000, 1000, '644', 2000, MTIME, 'x'.repeat(512)],
      ],
      length: 3 * TAR_BLOCK,
    });
    expect(await normalised(archive.subarray(0, 6 * TAR_BLOCK), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: "(the archive's end)",
        detail: 'the archive ends before its end marker',
      },
      // Both entries whole, padded to the block, and no end marker: finish() writes none for an archive without one.
      written: [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/a.json', '0', 1000, 1000, '644', 2000, MTIME, 'x'.repeat(2000)],
      ],
      length: 6 * TAR_BLOCK,
    });
  });

  it('refuses data after the end marker, in the same push or a later one, and writes nothing after it', async () => {
    const endMarker = Buffer.alloc(2 * TAR_BLOCK);
    const good = Buffer.concat([tarEntryHeader('memory/a', 'file', 1, 0), Buffer.from('x'), Buffer.alloc(padOf(1))]);
    // A non-zero block after the end marker, fed in the same push…
    const trailing = Buffer.concat([good, endMarker, tarHeaderForTest('memory/after', '0', 0)]);
    const sameRun = await normalise(trailing, 'memory');
    expect(sameRun.result).toEqual({
      ok: false,
      reason: 'invalid_entry',
      entry: "(the archive's end)",
      detail: 'data follows the end marker',
    });
    // The good entry and the normaliser's own end marker; nothing of the junk.
    expect(headers(sameRun.out).map(entryOf)).toEqual([['memory/a', '0', 1000, 1000, '644', 1, 0, 'x']]);
    expect(sameRun.out).toEqual(Buffer.concat([good, endMarker]));
    // …and in a later push: the junk arrives only after the marker has been consumed.
    const parts: Buffer[] = [];
    const n = new TarNormaliser({
      root: 'memory',
      maxFiles: 10,
      maxBytes: 1 << 20,
      maxEntries: 10,
      write: (b) => {
        parts.push(Buffer.from(b));
        return Promise.resolve();
      },
    });
    expect(await n.push(Buffer.concat([good, endMarker]))).toBeUndefined();
    // The parser cannot know yet that the archive is over: the failure comes from the block after the marker,
    // returned by push, and finish() returns the same failure again.
    expect(await n.push(tarHeaderForTest('memory/after', '0', 0))).toEqual({
      ok: false,
      reason: 'invalid_entry',
      entry: "(the archive's end)",
      detail: 'data follows the end marker',
    });
    expect(n.finish()).toEqual({
      ok: false,
      reason: 'invalid_entry',
      entry: "(the archive's end)",
      detail: 'data follows the end marker',
    });
    // The good entry's bytes were written, then the normaliser's own end marker for the archive's end;
    // the junk after it was not.
    expect(Buffer.concat(parts)).toEqual(Buffer.concat([good, Buffer.alloc(2 * TAR_BLOCK)]));
  });

  it('refuses an extended header over 1 MiB, a malformed pax record set, a global path or size, a pax size that is not a number, a size field that is not octal, and an archive ending inside an extended header, writing nothing', async () => {
    // A pax record set ("x") whose declared body is over the 1 MiB the daemon buffers from an agent.
    const huge = tarHeaderForTest('memory/PaxHeaders/x', 'x', 1024 * 1024 + 1);
    expect(await normalised(Buffer.concat([huge, Buffer.alloc(2 * TAR_BLOCK)]), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/PaxHeaders/x',
        detail: 'an extended header over 1 MiB',
      },
      ...NOTHING,
    });
    // A pax record set whose records do not parse: a length with a digit, a record without a trailing newline,
    // a negative length, no '=' in a record, no space after the length.
    const x = (body: Buffer | string, pad = true): Buffer => {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      return Buffer.concat([
        tarHeaderForTest('memory/PaxHeaders/bad', 'x', b.length),
        b,
        Buffer.alloc(pad ? padOf(b.length) : 0),
        Buffer.alloc(2 * TAR_BLOCK),
      ]);
    };
    const badBodies = [
      '9 path=memory/a\n', // its declared length (9) is short of its real 16
      '16 path=memory/a', // no trailing newline
      '-3 path=x\n', // a length that is not a positive integer
      '16 pathXmemory/a\n', // no '=' in the record
      '16path=memory/a\n', // no space between length and record
      '0 x\n', // a length of 0
    ];
    for (const body of badBodies) {
      expect(await normalised(x(body), 'memory'), body).toEqual({
        result: {
          ok: false,
          reason: 'invalid_entry',
          entry: 'memory/PaxHeaders/bad',
          detail: 'a malformed pax extended header',
        },
        ...NOTHING,
      });
    }
    // A global pax header ("g") naming a path or a size would change every later entry: refused. (The records
    // parse, or the refusal would be the malformed one above.)
    const g = (records: string): Buffer =>
      Buffer.concat([
        tarHeaderForTest('memory/PaxHeaders/g', 'g', Buffer.byteLength(records)),
        Buffer.from(records, 'utf8'),
        Buffer.alloc(2 * TAR_BLOCK),
      ]);
    expect(await normalised(g('17 path=memory/x\n'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/PaxHeaders/g',
        detail: 'a global pax header naming a path or size',
      },
      ...NOTHING,
    });
    expect(await normalised(g('9 size=5\n'), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/PaxHeaders/g',
        detail: 'a global pax header naming a path or size',
      },
      ...NOTHING,
    });
    // A pax `size` that is not a number: the record set parses, the size does not; the failure names the next
    // entry, which the body's own ` path=` record gave.
    const nonNumeric = x('17 path=memory/a\n12 size=abc\n');
    expect(await normalised(nonNumeric, 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/a',
        detail: 'a pax size that is not a number',
      },
      ...NOTHING,
    });
    // A regular entry whose size field is not octal.
    const badSize = tarHeaderForTest('memory/x', '0', 0);
    badSize.write('9999999999', 124, 10, 'ascii'); // '9' is not an octal digit
    badSize.write('        ', 148, 8, 'ascii');
    let sum = 0;
    for (const b of badSize) sum += b;
    badSize.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    expect(await normalised(Buffer.concat([badSize, Buffer.alloc(2 * TAR_BLOCK)]), 'memory')).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/x',
        detail: 'its size field is not an octal number',
      },
      ...NOTHING,
    });
    // An archive that ends inside an extended header: its declared body never arrives.
    const cut = tarHeaderForTest('memory/PaxHeaders/x', 'x', 100);
    expect(await normalised(cut, 'memory', undefined, TAR_BLOCK)).toEqual({
      result: {
        ok: false,
        reason: 'invalid_entry',
        entry: 'memory/PaxHeaders/x',
        detail: 'the archive ends inside an extended header',
      },
      ...NOTHING,
    });
  });

  // A pax `size` record overrides the size field of the entry after it (Go's tar writer, behind docker cp's stream,
  // writes one for a size the octal field cannot hold); it counts against R6's bounds and keeps the parse aligned.
  it('applies a pax size record to the entry that follows it, and not to the entry after it', async () => {
    const records = '9 size=3\n';
    const archive = Buffer.concat([
      tarHeaderForTest('memory/PaxHeaders/a', 'x', Buffer.byteLength(records)),
      Buffer.from(records),
      Buffer.alloc(padOf(Buffer.byteLength(records))),
      // Its size field says 0; the record says 3.
      tarHeaderForTest('memory/a', '0', 0),
      Buffer.from('abc'),
      Buffer.alloc(padOf(3)),
      // The next entry's own size field holds again.
      tarHeaderForTest('memory/b', '0', 2),
      Buffer.from('de'),
      Buffer.alloc(padOf(2)),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect(await readerCalls(archive)).toEqual([
      ['entry', { name: 'memory/a', type: '0', size: 3, mode: 0o644, mtime: 0 }],
      ['data', 'abc'],
      ['entryEnd'],
      ['entry', { name: 'memory/b', type: '0', size: 2, mode: 0o644, mtime: 0 }],
      ['data', 'de'],
      ['entryEnd'],
      ['end'],
    ]);
    expect(await normalised(archive, 'memory')).toEqual({
      result: {
        ok: true,
        files: 2,
        bytes: 5,
        entries: [
          { name: 'memory/a', type: 'file', size: 3, sha256: sha('abc') },
          { name: 'memory/b', type: 'file', size: 2, sha256: sha('de') },
        ],
      },
      // Written with the size in its own ustar field: no pax header in the normalised tar.
      written: [
        ['memory/a', '0', 1000, 1000, '644', 3, 0, 'abc'],
        ['memory/b', '0', 1000, 1000, '644', 2, 0, 'de'],
      ],
      length: 6 * TAR_BLOCK,
    });
  });

  it('stops at the first entry over a bound, reading and writing no further: over_bound for bytes, and for files', async () => {
    const dir = await tree({ 'memory/a': 'x'.repeat(600), 'memory/b': 'y'.repeat(600), 'memory/c': 'z' });
    const archive = systemTar(dir, 'memory');
    const bytes = await normalise(archive, 'memory', { maxFiles: 10, maxBytes: 1000, maxEntries: 10 }, TAR_BLOCK);
    expect(bytes.result).toEqual({
      ok: false,
      reason: 'over_bound',
      entry: 'memory/b',
      detail: 'memory is over its bound of 1000 bytes',
    });
    // Stopped at b's header, the fifth block (memory/, a's header, a's two blocks, b's header): none of b's data was fed,
    // and what was written is memory/ and a, whole — b's header is not.
    expect([bytes.fed, headers(bytes.out).map(entryOf), bytes.out.length]).toEqual([
      5,
      [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/a', '0', 1000, 1000, '644', 600, MTIME, 'x'.repeat(600)],
      ],
      4 * TAR_BLOCK,
    ]);
    expect(await normalised(archive, 'memory', { maxFiles: 2, maxBytes: 10_000, maxEntries: 10 })).toEqual({
      result: {
        ok: false,
        reason: 'over_bound',
        entry: 'memory/c',
        detail: 'memory is over its bound of 2 files',
      },
      written: [
        ['memory/', '5', 1000, 1000, '755', 0, MTIME, ''],
        ['memory/a', '0', 1000, 1000, '644', 600, MTIME, 'x'.repeat(600)],
        ['memory/b', '0', 1000, 1000, '644', 600, MTIME, 'y'.repeat(600)],
      ],
      length: 7 * TAR_BLOCK,
    });
    // At the bounds exactly: accepted, every entry and count whole.
    expect((await normalise(archive, 'memory', { maxFiles: 3, maxBytes: 1201, maxEntries: 3 })).result).toEqual({
      ok: true,
      files: 3,
      bytes: 600 + 600 + 1,
      entries: [
        { name: 'memory', type: 'directory' },
        { name: 'memory/a', type: 'file', size: 600, sha256: sha('x'.repeat(600)) },
        { name: 'memory/b', type: 'file', size: 600, sha256: sha('y'.repeat(600)) },
        { name: 'memory/c', type: 'file', size: 1, sha256: sha('z') },
      ],
    });
  });

  it('counts every entry but the root against maxEntries, directories included: a directory-only snapshot over it fails over_bound at the entry over it (R6; R1-SECURITY-003)', async () => {
    const archive = Buffer.concat([
      tarDirectory('memory', 0),
      ...['d1', 'd2', 'd3', 'd4', 'd5'].map((d) => tarDirectory(`memory/${d}`, 0)),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    const over = await normalise(archive, 'memory', { maxFiles: 10, maxBytes: 1000, maxEntries: 3 }, TAR_BLOCK);
    expect(over.result).toEqual({
      ok: false,
      reason: 'over_bound',
      entry: 'memory/d4',
      detail: 'memory is over its bound of 3 entries',
    });
    // Stopped at d4's header, the fifth block: nothing after it was written (the root and d1–d3 only).
    expect([over.fed, over.out.length]).toEqual([5, 4 * TAR_BLOCK]);
    // A file counts too: two directories and a file over a bound of 2 fail at the file.
    const mixed = Buffer.concat([
      tarDirectory('memory', 0),
      tarDirectory('memory/a', 0),
      tarDirectory('memory/b', 0),
      tarFile('memory/b/f.json', Buffer.from('x'), 0),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect((await normalise(mixed, 'memory', { maxFiles: 10, maxBytes: 1000, maxEntries: 2 })).result).toEqual({
      ok: false,
      reason: 'over_bound',
      entry: 'memory/b/f.json',
      detail: 'memory is over its bound of 2 entries',
    });
    // At the bound exactly, the root not counted: accepted, entries whole.
    expect((await normalise(mixed, 'memory', { maxFiles: 10, maxBytes: 1000, maxEntries: 3 })).result).toEqual({
      ok: true,
      files: 1,
      bytes: 1,
      entries: [
        { name: 'memory', type: 'directory' },
        { name: 'memory/a', type: 'directory' },
        { name: 'memory/b', type: 'directory' },
        { name: 'memory/b/f.json', type: 'file', size: 1, sha256: sha('x') },
      ],
    });
  });

  // The parser passes data only after a skip or a regular file opened; data with neither would follow a header that
  // promised its bytes, so dropping it would store a corrupt tar (R2-DESIGN-040: it was dropped silently).
  it('data with no regular file open and nothing skipped, which the parser never passes, fails loudly and writes nothing', async () => {
    const writes: Buffer[] = [];
    const n = new TarNormaliser({
      root: 'memory',
      maxFiles: 10,
      maxBytes: 1 << 20,
      maxEntries: 10,
      write: (b) => {
        writes.push(Buffer.from(b));
        return Promise.resolve();
      },
    });

    await expect(n.data(Buffer.from('x'))).rejects.toThrow(
      new Error(
        "the regular file this data belongs to is missing (received undefined); the caller's invariant does not hold",
      ),
    );
    expect(writes).toEqual([]);
  });
});

describe('tar writing and reading back', () => {
  it('tarFile and tarDirectory write entries owned by 1000, with the mtime given, that readStoredEntries lists with their sha256', async () => {
    const out = Buffer.concat([
      tarDirectory('workspace/docs', 7),
      tarFile('workspace/docs/a.md', Buffer.from('abc'), 7),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect([headers(out).map(entryOf), out.length]).toEqual([
      [
        ['workspace/docs/', '5', 1000, 1000, '755', 0, 7, ''],
        ['workspace/docs/a.md', '0', 1000, 1000, '644', 3, 7, 'abc'],
      ],
      // Two headers, a.md's data block and the 2 end blocks.
      5 * TAR_BLOCK,
    ]);
    const dir = await mkdtemp(join(tmpdir(), 'asha-tar-stored-'));
    await writeFile(join(dir, 'w.tar'), out);
    const read = (file: string) => nodeStateFs.stream(file);
    expect(await readStoredEntries(join(dir, 'w.tar'), 'workspace', read)).toEqual([
      { name: 'workspace/docs', type: 'directory' },
      { name: 'workspace/docs/a.md', type: 'file', size: 3, sha256: sha('abc') },
    ]);
    // A stored tar that does not read back is a corrupt store: readStoredEntries throws, naming the file and
    // the failure — both its failure surfaces, an entry refused while streaming and a truncated archive.
    const badEntry = Buffer.concat([tarHeaderForTest('workspace/x', '2', 0), Buffer.alloc(2 * TAR_BLOCK)]);
    await writeFile(join(dir, 'link.tar'), badEntry);
    await expect(readStoredEntries(join(dir, 'link.tar'), 'workspace', read)).rejects.toThrow(
      new Error(
        `stored tar ${join(dir, 'link.tar')} does not read back: workspace/x: a symbolic link is not a directory or a regular file`,
      ),
    );
    await writeFile(join(dir, 'cut.tar'), Buffer.concat([tarDirectory('workspace/docs', 0)]));
    await expect(readStoredEntries(join(dir, 'cut.tar'), 'workspace', read)).rejects.toThrow(
      new Error(
        `stored tar ${join(dir, 'cut.tar')} does not read back: (the archive's end): the archive ends before its end marker`,
      ),
    );
  });

  // R11: a restore tar's names are written with a ustar prefix or refused, never truncated. tarFile and tarDirectory
  // build the entries R13 adds to a restored /workspace from recipe document paths (agents/persisted.ts).
  it('tarFile and tarDirectory split a name over 100 bytes by the ustar prefix, read back whole, and throw for a name no ustar header holds, never truncating it', async () => {
    // A directory of 131 bytes (132 with its trailing /) and a file of 139 under it, as the pax test's tree holds.
    const folder = `workspace/${'d'.repeat(60)}/${'e'.repeat(60)}`;
    const long = `${folder}/file.md`;
    const out = Buffer.concat([
      tarDirectory(folder, 7),
      tarFile(long, Buffer.from('deep'), 7),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect([headers(out).map(entryOf), out.length]).toEqual([
      [
        [`${folder}/`, '5', 1000, 1000, '755', 0, 7, ''],
        [long, '0', 1000, 1000, '644', 4, 7, 'deep'],
      ],
      5 * TAR_BLOCK,
    ]);
    // The file's own prefix and name fields: split at its rightmost /, no pax header.
    const fileHeader = out.subarray(TAR_BLOCK, 2 * TAR_BLOCK);
    expect([headerField(fileHeader, 345, 155), headerField(fileHeader, 0, 100)]).toEqual([folder, 'file.md']);
    const dir = await mkdtemp(join(tmpdir(), 'asha-tar-stored-'));
    await writeFile(join(dir, 'long.tar'), out);
    expect(await readStoredEntries(join(dir, 'long.tar'), 'workspace', (file) => nodeStateFs.stream(file))).toEqual([
      { name: folder, type: 'directory' },
      { name: long, type: 'file', size: 4, sha256: sha('deep') },
    ]);
    // A last part over 100 bytes, and directories over the prefix's 155 above a short one: no split holds either.
    const unsplittable = `workspace/${'f'.repeat(120)}.md`;
    const deep = `workspace/${'d'.repeat(160)}/x`;
    expect(() => tarFile(unsplittable, Buffer.from('x'), 7)).toThrow(
      new Error(`tarFile: "${unsplittable}" cannot be held by a ustar header`),
    );
    expect(() => tarFile(deep, Buffer.from('x'), 7)).toThrow(
      new Error(`tarFile: "${deep}" cannot be held by a ustar header`),
    );
    expect(() => tarDirectory(unsplittable, 7)).toThrow(
      new Error(`tarDirectory: "${unsplittable}" cannot be held by a ustar header`),
    );
    expect(() => tarDirectory(deep, 7)).toThrow(new Error(`tarDirectory: "${deep}" cannot be held by a ustar header`));
  });
});

/**
 * A bare ustar header, its checksum computed — for entry types the system tar cannot be made to write here (devices),
 * and for an owner and mode bits it cannot be made to write as the user running the test. By default 0644, owned by
 * 1000, mtime 0.
 */
function tarHeaderForTest(
  name: string,
  type: string,
  size: number,
  {
    mode = 0o644,
    uid = 1000,
    gid = 1000,
  }: { readonly mode?: number; readonly uid?: number; readonly gid?: number } = {},
): Buffer {
  const h = Buffer.alloc(TAR_BLOCK);
  h.write(name, 0, 100, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  h.write(`${uid.toString(8).padStart(7, '0')}\0`, 108, 8, 'ascii');
  h.write(`${gid.toString(8).padStart(7, '0')}\0`, 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

describe('long names and skipped entries (docs/plans/archive/agent-files.md R3a, R15)', () => {
  it("with longNames 'pax', a 255-byte name no ustar header holds is written with a pax header, and the system tar reads it back whole", async () => {
    // R13 caps a file name at 255 bytes: this one is at it, and its 287-byte path can be held by no ustar header.
    const long = `channel/upload-0123456789abcdef/${'é'.repeat(127)}x`;
    expect(Buffer.byteLength(long.split('/').at(-1) ?? '')).toBe(255);
    const dir = await tree({ [long]: 'attached' });
    const parts: Buffer[] = [];
    const n = new TarNormaliser({
      root: 'channel',
      maxFiles: 10,
      maxBytes: 1 << 20,
      maxEntries: 10,
      write: (b) => {
        parts.push(Buffer.from(b));
        return Promise.resolve();
      },
      longNames: 'pax',
    });
    expect(await n.push(systemTar(dir, 'channel', 'pax'))).toBeUndefined();
    // finish() is synchronous (NormaliseResult, not a Promise): no await needed.
    const result = n.finish();
    expect(result).toEqual({
      ok: true,
      files: 1,
      bytes: 8,
      entries: [
        { name: 'channel', type: 'directory' },
        { name: 'channel/upload-0123456789abcdef', type: 'directory' },
        { name: long, type: 'file', size: 8, sha256: sha('attached') },
      ],
    });
    // The captured tar: the two directories, then — immediately before the entry it names — a pax extended
    // header (type x), then the file. Every one owner 1000 at its normalised mode. The record: 3 digits counting
    // themselves + ` path=` + the 287-byte name + `\n` = 297. The file header's own ustar name field holds the
    // placeholder — the name's last 99 bytes, 49 of the é and the x — never a truncated middle.
    const out = Buffer.concat(parts);
    const hs = headers(out);
    expect(hs.map((h) => [h.name, h.type, h.uid, h.gid, h.mode.toString(8), h.size, h.mtime])).toEqual([
      ['channel/', '5', 1000, 1000, '755', 0, MTIME],
      ['channel/upload-0123456789abcdef/', '5', 1000, 1000, '755', 0, MTIME],
      [`PaxHeaders/${'é'.repeat(44)}`, 'x', 1000, 1000, '644', 297, MTIME],
      [`${'é'.repeat(49)}x`, '0', 1000, 1000, '644', 8, MTIME],
    ]);
    // The extended header's ustar name field holds a placeholder for readers that ignore records: at most 100
    // bytes, so never the name's 255-byte last part.
    const xHeader = present(hs[2], 'the pax extended header');
    expect(xHeader.name.startsWith('PaxHeaders/')).toBe(true);
    expect(Buffer.byteLength(xHeader.name.slice('PaxHeaders/'.length))).toBeLessThanOrEqual(100);
    expect(xHeader.name).not.toContain(long.split('/').at(-1) ?? '');
    // The record the whole point rests on: ` path=<the name>` — the x header is the output's third block, so its
    // padded body opens at the fourth.
    const xBody = out.subarray(3 * TAR_BLOCK, 3 * TAR_BLOCK + xHeader.size);
    expect(xBody.toString('utf8')).toBe(`297 path=${long}\n`);
    const back = await mkdtemp(join(tmpdir(), 'asha-tar-back-'));
    execFileSync('tar', ['-xf', '-', '-C', back], { input: out });
    expect(await readFile(join(back, long), 'utf8')).toBe('attached');
    // And it reads back through the normaliser itself, as a restore's check does — result and names whole.
    const again = new TarNormaliser({
      root: 'channel',
      maxFiles: 10,
      maxBytes: 1 << 20,
      maxEntries: 10,
      write: () => Promise.resolve(),
      longNames: 'pax',
    });
    await again.push(out);
    const reread = again.finish();
    expect(reread).toEqual(result);
    expect(reread.ok && reread.entries.map((e) => e.name)).toEqual([
      'channel',
      'channel/upload-0123456789abcdef',
      long,
    ]);
  });

  it('tarEntryHeader writes a 255-byte name in an upload folder as a pax path, every header owned by 1000 with its mode, size and mtime, and the system tar extracts it whole', async () => {
    // R13's maximum: a file name of exactly 255 bytes.
    const name = `channel/upload-0123456789abcdef/${'n'.repeat(251)}.txt`;
    expect(Buffer.byteLength(name.split('/').at(-1) ?? '')).toBe(255);
    const archive = Buffer.concat([
      tarEntryHeader('channel/upload-0123456789abcdef', 'directory', 0, 7),
      tarEntryHeader(name, 'file', 3, 7),
      Buffer.from('abc'),
      Buffer.alloc(padOf(3)),
      Buffer.alloc(1024),
    ]);
    // The directory; the pax header, its ustar name the placeholder's first 100 bytes and its body the one record (3
    // digits counting themselves, ` path=`, the 287-byte name and `\n`: 297); the file under its placeholder, the name's
    // last 99 bytes. Each at 0755 or 0644, owner 1000 and mtime 7, and the archive's exact length.
    expect([headers(archive).map(entryOf), archive.length]).toEqual([
      [
        ['channel/upload-0123456789abcdef/', '5', 1000, 1000, '755', 0, 7, ''],
        [`PaxHeaders/${'n'.repeat(89)}`, 'x', 1000, 1000, '644', 297, 7, `297 path=${name}\n`],
        [`${'n'.repeat(95)}.txt`, '0', 1000, 1000, '644', 3, 7, 'abc'],
      ],
      7 * TAR_BLOCK,
    ]);
    const back = await mkdtemp(join(tmpdir(), 'asha-tar-back-'));
    execFileSync('tar', ['-xf', '-', '-C', back], { input: archive });
    expect(await readFile(join(back, name), 'utf8')).toBe('abc');
  });

  it('skip leaves the entries it names out of the normalised tar and out of the counts', async () => {
    const dir = await tree({
      'channel/keep.txt': 'k',
      'channel/upload-aaaaaaaaaaaaaaaa/drop.txt': 'drop',
      'channel/upload-bbbbbbbbbbbbbbbb/keep2.txt': 'k2',
    });
    const parts: Buffer[] = [];
    const skip = (name: string) =>
      name === 'channel/upload-aaaaaaaaaaaaaaaa' || name.startsWith('channel/upload-aaaaaaaaaaaaaaaa/');
    const n = new TarNormaliser({
      root: 'channel',
      maxFiles: 2,
      maxBytes: 3,
      maxEntries: 4,
      write: (b) => {
        parts.push(Buffer.from(b));
        return Promise.resolve();
      },
      skip,
    });
    expect(await n.push(systemTar(dir, 'channel'))).toBeUndefined();
    // finish() is synchronous (NormaliseResult, not a Promise): no await needed.
    const result = n.finish();
    expect(result).toEqual({
      ok: true,
      files: 2,
      bytes: 3,
      entries: [
        { name: 'channel', type: 'directory' },
        { name: 'channel/keep.txt', type: 'file', size: 1, sha256: sha('k') },
        { name: 'channel/upload-bbbbbbbbbbbbbbbb', type: 'directory' },
        { name: 'channel/upload-bbbbbbbbbbbbbbbb/keep2.txt', type: 'file', size: 2, sha256: sha('k2') },
      ],
    });
    // The captured tar's exact headers: the skipped entries absent — not merely their names not containing
    // 'upload-aaaa' — and the kept ones whole.
    expect(
      headers(Buffer.concat(parts)).map((h) => [h.name, h.type, h.uid, h.gid, h.mode.toString(8), h.size, h.mtime]),
    ).toEqual([
      ['channel/', '5', 1000, 1000, '755', 0, MTIME],
      ['channel/keep.txt', '0', 1000, 1000, '644', 1, MTIME],
      ['channel/upload-bbbbbbbbbbbbbbbb/', '5', 1000, 1000, '755', 0, MTIME],
      ['channel/upload-bbbbbbbbbbbbbbbb/keep2.txt', '0', 1000, 1000, '644', 2, MTIME],
    ]);
  });

  it('after a failure nothing more is written: a further push returns the same failure and adds no bytes', async () => {
    // A symlink entry, refused; the normaliser stops feeding its parser at the first failure.
    const refused = Buffer.concat([tarHeaderForTest('channel/x', '2', 0), Buffer.alloc(2 * TAR_BLOCK)]);
    const parts: Buffer[] = [];
    const n = new TarNormaliser({
      root: 'channel',
      maxFiles: 10,
      maxBytes: 1 << 20,
      maxEntries: 10,
      write: (b) => {
        parts.push(Buffer.from(b));
        return Promise.resolve();
      },
      longNames: 'pax',
    });
    const failure = await n.push(refused);
    expect(failure).toEqual({
      ok: false,
      reason: 'invalid_entry',
      entry: 'channel/x',
      detail: 'a symbolic link is not a directory or a regular file',
    });
    // The failure, whole, every time: an entry and the end marker after it change nothing.
    const more = Buffer.concat([
      tarEntryHeader('channel/after', 'file', 3, 0),
      Buffer.from('abc'),
      Buffer.alloc(padOf(3)),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect(await n.push(more)).toEqual(failure);
    expect(await n.push(Buffer.alloc(TAR_BLOCK))).toEqual(failure);
    // finish() returns the same failure, not a fresh one, and nothing was written.
    expect(n.finish()).toEqual(failure);
    expect(parts).toHaveLength(0);
  });
});

describe('hard-link entries (a plugin write-back moved into place; the s2 review R1-DESIGN-003)', () => {
  /** The body of an entry's pax extended header, or undefined when it has none. */
  function paxBody(entry: Buffer): string | undefined {
    if (entry[156] !== 'x'.charCodeAt(0)) return undefined;
    const size = parseInt(entry.subarray(124, 136).toString('latin1').replace(/\0.*/s, '').trim(), 8);
    return entry.subarray(TAR_BLOCK, TAR_BLOCK + size).toString('utf8');
  }

  const folder = 'channel/plugin-0123456789abcdef';
  const P = 'p'.repeat(60);
  const D = 'd'.repeat(200);
  // [the name in place, the staged name it links to]: a short one; a name of 88 bytes, whose staged target (112
  // bytes) is past ustar's 100-byte link field; a name the ustar prefix splits; a path over 255 bytes, which only a
  // pax record holds, name and target alike.
  const links: (readonly [string, string])[] = [
    ['channel/a', `${folder}/a`],
    [`channel/${'n'.repeat(80)}`, `${folder}/${'n'.repeat(80)}`],
    [`channel/${P}/${'q'.repeat(90)}`, `${folder}/${P}/${'q'.repeat(90)}`],
    [`channel/${D}/${'f'.repeat(60)}`, `${folder}/${D}/${'f'.repeat(60)}`],
  ];
  // A link whose pax records sit at a pax length's digit boundary: a name of 989 bytes, whose record (` path=`, the
  // name, `\n`: 996 bytes) is 999 with its three digits; a target of 986, whose record's 997 bytes take four digits,
  // and so count 1001 — 1000 would not count its own fourth digit. Not extracted by the system tar below: the
  // path is past macOS's 1,024-byte PATH_MAX.
  const S = 's'.repeat(200);
  const boundary = [
    `channel/${S}/${S}/${S}/${S}/${'u'.repeat(177)}`,
    `${folder}/${S}/${S}/${S}/${S}/${'t'.repeat(150)}`,
  ] as const;

  it('tarHardLink writes a link entry — type 1, 0644, owner 1000, the mtime given — splitting a long name by the ustar prefix, with a pax record only for a name or a target ustar cannot hold; TarParser reads each back whole', async () => {
    const all = [...links, boundary];
    const archive = Buffer.concat([...all.map(([name, target]) => tarHardLink(name, target, 7)), Buffer.alloc(1024)]);
    // Each entry's header, then its end — no data, every size is 0 — and the archive's end, once.
    expect(await readerCalls(archive)).toEqual([
      ...all.flatMap(([name, target]) => [
        ['entry', { name, type: '1', size: 0, mode: 0o644, mtime: 7, linkname: target }],
        ['entryEnd'],
      ]),
      ['end'],
    ]);
    expect(all.map(([name, target]) => paxBody(tarHardLink(name, target, 7)))).toEqual([
      undefined,
      `126 linkpath=${folder}/${'n'.repeat(80)}\n`,
      `197 linkpath=${folder}/${P}/${'q'.repeat(90)}\n`,
      `279 path=channel/${D}/${'f'.repeat(60)}\n307 linkpath=${folder}/${D}/${'f'.repeat(60)}\n`,
      `999 path=channel/${S}/${S}/${S}/${S}/${'u'.repeat(177)}\n1001 linkpath=${folder}/${S}/${S}/${S}/${S}/${'t'.repeat(150)}\n`,
    ]);
    // Every link's own final ustar header, as a reader that ignores pax records sees it: owner 1000, type 1, 0644,
    // size 0, the mtime given — and its ustar name and link fields. The name is the real one where ustar holds it (the
    // third split by the prefix), else the placeholder: the last segment's last 99 bytes at most, never a truncated
    // middle. The link field is the target only where it fits (links[0]); where a pax linkpath carries the target it
    // is blank, so such a reader links nothing rather than something else.
    expect(
      all
        .map(([name, target]) => present(headers(tarHardLink(name, target, 7)).at(-1), 'the link header'))
        .map((h) => [h.name, h.type, h.uid, h.gid, h.mode.toString(8), h.size, h.mtime, h.linkname]),
    ).toEqual([
      ['channel/a', '1', 1000, 1000, '644', 0, 7, `${folder}/a`],
      [`channel/${'n'.repeat(80)}`, '1', 1000, 1000, '644', 0, 7, ''],
      [`channel/${P}/${'q'.repeat(90)}`, '1', 1000, 1000, '644', 0, 7, ''],
      ['f'.repeat(60), '1', 1000, 1000, '644', 0, 7, ''],
      ['u'.repeat(99), '1', 1000, 1000, '644', 0, 7, ''],
    ]);
    // The prefixed name's own ustar header: its prefix field and name field hold it whole, no pax path.
    const [prefixed, prefixedTarget] = present(links[2], 'the prefixed link');
    const prefixedHeader = tarHardLink(prefixed, prefixedTarget, 7).subarray(-TAR_BLOCK);
    expect([headerField(prefixedHeader, 345, 155), headerField(prefixedHeader, 0, 100)]).toEqual([
      `channel/${P}`,
      'q'.repeat(90),
    ]);
  });

  it('the system tar extracts each as a second name of its target: one file, the same inode', async () => {
    const back = await mkdtemp(join(tmpdir(), 'asha-tar-link-'));
    const dirs = ['channel', `channel/${P}`, `channel/${D}`, folder, `${folder}/${P}`, `${folder}/${D}`];
    const archive = Buffer.concat([
      ...dirs.map((d) => tarEntryHeader(d, 'directory', 0, 7)),
      ...links.flatMap(([, target]) => [
        tarEntryHeader(target, 'file', 3, 7),
        Buffer.from('abc'),
        Buffer.alloc(padOf(3)),
      ]),
      ...links.map(([name, target]) => tarHardLink(name, target, 7)),
      Buffer.alloc(1024),
    ]);
    execFileSync('tar', ['-xf', '-', '-C', back], { input: archive });
    for (const [name, target] of links) {
      const placed = lstatSync(join(back, name));
      expect([placed.ino, placed.nlink, await readFile(join(back, name), 'utf8')]).toEqual([
        lstatSync(join(back, target)).ino,
        2,
        'abc',
      ]);
    }
  });
});

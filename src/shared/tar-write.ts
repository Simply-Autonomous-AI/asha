// The harness's one tar writer (docs/plans/archive/agent-persistence.md R11; docs/plans/archive/coding-team.md Answered 36): normalised
// ustar headers — every entry owned by uid and gid 1000, directories 0755, files 0644 or 0755, names over 100 bytes in
// a ustar prefix, a pax extended header where a name or a link's target cannot be held by ustar — and whole entries.
// It is here, in src/shared, so that the daemon (src/daemon/state/tar.ts, whose reader and normaliser use it) and an
// agent image, which may import only src/shared and src/agent-sdk (the coding team's director packing its record, R21),
// write tars with the same code. It imports nothing but src/shared. Written here rather than with a dependency
// (PRINCIPLES §7), like the documents' archive.

import { present } from './assert-present.js';

/** A tar block: every header and every entry's padded data is a whole number of them. */
export const TAR_BLOCK = 512;

/** Who owns every restored entry: the user every agent image runs as (debt D34 records the assumption). */
export const STATE_OWNER = { uid: 1000, gid: 1000 } as const;

/**
 * A normalised ustar header: owner 1000, mode 0755 (a directory or an executable) or 0644, `mtime` in seconds.
 * A directory's name gets its trailing `/`. A name over 100 bytes is split into a prefix of at most 155 bytes and
 * a name of at most 100 at a `/`; when it cannot be, undefined — or, with `pax`, a pax extended header naming it
 * followed by the header with a placeholder name. Never truncated.
 */
export function headerFor(
  name: string,
  kind: 'directory' | 'file' | 'executable',
  size: number,
  mtime: number,
  pax = false,
): Buffer | undefined {
  const full = kind === 'directory' ? `${name}/` : name;
  let prefix = '';
  let rest = full;
  if (Buffer.byteLength(full) > 100) {
    const split = splitUstar(full);
    if (split === undefined) {
      if (!pax) return undefined;
      return Buffer.concat([
        paxHeader([paxRecord('path', full)], full, mtime),
        ustarHeader(
          placeholder(full),
          '',
          kind === 'directory' ? '5' : '0',
          kind === 'file' ? 0o644 : 0o755,
          size,
          mtime,
        ),
      ]);
    }
    [prefix, rest] = split;
  }
  return ustarHeader(rest, prefix, kind === 'directory' ? '5' : '0', kind === 'file' ? 0o644 : 0o755, size, mtime);
}

/** One pax record, `<length> <key>=<value>\n`, its length counting itself. */
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length)
    length = String(length).length + Buffer.byteLength(body);
  return Buffer.from(`${length.toString()}${body}`, 'utf8');
}

/** A ustar-safe stand-in for a name a pax header carries: its last characters, whole, at most 100 bytes (ASCII-safe readers show it). */
function placeholder(full: string): string {
  const chars = Array.from(present(full.replace(/\/$/, '').split('/').at(-1), 'last path segment'));
  while (Buffer.byteLength(chars.join('')) > 99) chars.shift();
  return chars.join('') + (full.endsWith('/') ? '/' : '');
}

/** Who owns an entry: a uid and a gid. */
export interface TarOwner {
  readonly uid: number;
  readonly gid: number;
}

/** One 512-byte ustar header, owner 1000 unless `owner` is given, checksum computed. */
function ustarHeader(
  name: string,
  prefix: string,
  type: string,
  mode: number,
  size: number,
  mtime: number,
  owner: TarOwner = STATE_OWNER,
): Buffer {
  const h = Buffer.alloc(TAR_BLOCK);
  const num = (value: number, offset: number, length: number): void => {
    h.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
  };
  h.write(name, 0, 100, 'utf8');
  num(mode, 100, 8);
  num(owner.uid, 108, 8);
  num(owner.gid, 116, 8);
  num(size, 124, 12);
  num(Math.max(0, Math.min(mtime, 0o77777777777)), 136, 12);
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

/**
 * A normalised header for a directory or a regular file (owner 1000, 0755 or 0644), a pax extended header first
 * when its name cannot be held by ustar: the channel file space's archives (agent-files R3a), whose names may be 255
 * bytes in an upload's folder. The file's data and padding (`padOf`) follow it.
 */
export function tarEntryHeader(name: string, kind: 'directory' | 'file', size: number, mtime: number): Buffer {
  return present(headerFor(name, kind, size, mtime, true), 'pax tar header');
}

/**
 * A hard-link entry (type `1`, owner 1000, mode 0644, `mtime` in seconds): `name` made a second name of `target`, an
 * existing regular file, both named from the extraction root. `docker cp` extracts it as `os.Link` — one file, no
 * byte copied — after removing a file at `name` (a folder there fails the copy), and applies the entry's owner, mode
 * and mtime to that one file (probe evals/probes/plugin-write-back-2026-10-22): a plugin call's staged write moved
 * into place (the s2 review's R1-DESIGN-003), so the caller gives the staged file's own mtime. A name over 100 bytes
 * is split by the ustar prefix; a name no ustar header holds, or a target over the link field's 100 bytes, goes in a
 * pax extended header (`path`, `linkpath`) before it, the ustar fields then holding a placeholder name and no target.
 */
export function tarHardLink(name: string, target: string, mtime: number): Buffer {
  const split = Buffer.byteLength(name) > 100 ? splitUstar(name) : (['', name] as const);
  const longTarget = Buffer.byteLength(target) > 100;
  const records = [
    ...(split === undefined ? [paxRecord('path', name)] : []),
    ...(longTarget ? [paxRecord('linkpath', target)] : []),
  ];
  const [prefix, rest] = split ?? ['', placeholder(name)];
  const h = ustarHeader(rest, prefix, '1', 0o644, 0, mtime);
  // The linkname field (157, 100), which ustarHeader leaves blank: the target, unless a pax record carries it — then
  // blank, so a reader that ignores the record links nothing rather than something else. Checksum recomputed.
  if (!longTarget) {
    h.write(target, 157, 100, 'utf8');
    h.write('        ', 148, 8, 'ascii');
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  }
  return records.length === 0 ? h : Buffer.concat([paxHeader(records, name, mtime), h]);
}

/**
 * A symbolic-link entry (type `2`), as {@link tarHardLink} shapes a hard link: emitted only so a reader whose entry
 * rules refuse links (a plugin call's write-back, R32) sees the link as itself and refuses it by name.
 */
export function tarSymlink(name: string, target: string, mtime: number): Buffer {
  const split = Buffer.byteLength(name) > 100 ? splitUstar(name) : (['', name] as const);
  const longTarget = Buffer.byteLength(target) > 100;
  const records = [
    ...(split === undefined ? [paxRecord('path', name)] : []),
    ...(longTarget ? [paxRecord('linkpath', target)] : []),
  ];
  const [prefix, rest] = split ?? ['', placeholder(name)];
  const h = ustarHeader(rest, prefix, '2', 0o644, 0, mtime);
  if (!longTarget) {
    h.write(target, 157, 100, 'utf8');
    h.write('        ', 148, 8, 'ascii');
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  }
  return records.length === 0 ? h : Buffer.concat([paxHeader(records, name, mtime), h]);
}

/** A pax extended header (type `x`) holding `records`, its body padded to the block (helper of headerFor, tarHardLink). */
function paxHeader(records: readonly Buffer[], full: string, mtime: number): Buffer {
  const body = Buffer.concat(records);
  return Buffer.concat([
    ustarHeader(`PaxHeaders/${placeholder(full)}`, '', 'x', 0o644, body.byteLength, mtime),
    body,
    Buffer.alloc(padOf(body.byteLength)),
  ]);
}

/**
 * One plain ustar header with the owner and mode the caller gives (a directory `5`, a regular file `0`), its name of at
 * most 100 bytes held whole in the name field, with no prefix and no pax header: the documents' archive, owned by the
 * user an agent's image runs as, and base.bundle's, root's at 0444 (src/daemon/container-runtime/archive.ts, which
 * checks the name first). A longer name throws, since it would be cut.
 */
export function ownedTarHeader(
  name: string,
  type: '0' | '5',
  mode: number,
  size: number,
  mtime: number,
  owner: TarOwner,
): Buffer {
  if (Buffer.byteLength(name) > 100) throw new Error(`ownedTarHeader: "${name}" is over 100 bytes`);
  return ustarHeader(name, '', type, mode, size, mtime, owner);
}

/** The zero bytes after `size` bytes of data, to the block. */
export const padOf = (size: number): number => (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;

/** Splits a name at the last `/` that leaves a prefix of at most 155 bytes and a name of at most 100. */
function splitUstar(full: string): [string, string] | undefined {
  // A directory's trailing / stays with its name: the split is at a / before it.
  for (let i = full.length - 2; i > 0; i -= 1) {
    if (full[i] !== '/') continue;
    const prefix = full.slice(0, i);
    const rest = full.slice(i + 1);
    if (Buffer.byteLength(rest) > 100) return undefined;
    if (Buffer.byteLength(prefix) <= 155) return [prefix, rest];
  }
  return undefined;
}

/** A normalised directory entry (owner 1000, 0755), for the documents R13 adds to a restored /workspace. */
export function tarDirectory(name: string, mtime: number): Buffer {
  const h = headerFor(name, 'directory', 0, mtime);
  if (h === undefined) throw new Error(`tarDirectory: "${name}" cannot be held by a ustar header`);
  return h;
}

/** A normalised regular file entry (owner 1000, 0644) with its data, padded to the block. */
export function tarFile(name: string, content: Uint8Array, mtime: number): Buffer {
  const h = headerFor(name, 'file', content.byteLength, mtime);
  if (h === undefined) throw new Error(`tarFile: "${name}" cannot be held by a ustar header`);
  return Buffer.concat([h, Buffer.from(content), Buffer.alloc(padOf(content.byteLength))]);
}

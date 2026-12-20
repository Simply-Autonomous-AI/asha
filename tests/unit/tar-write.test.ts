// The harness's one tar writer, in src/shared (docs/plans/archive/coding-team.md Answered 36): an agent image, which may import
// only src/shared and src/agent-sdk, writes its tars with the code the daemon's reader and normaliser use.

import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { TarParser, type TarHeader, type TarReader } from '../../src/daemon/state/tar.js';
import * as daemonTar from '../../src/daemon/state/tar.js';
import { ownedTarHeader, tarDirectory, tarFile, TAR_BLOCK } from '../../src/shared/tar-write.js';
import * as sharedTar from '../../src/shared/tar-write.js';

const read = (path: string): Promise<string> => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');

/** A header writer's function: "function ustarHeader(" matches, "ustarHeader(" alone does not. */
const WRITER_FUNCTION = /function (?:ustarHeader|headerFor|paxHeader|paxRecord)\b/u;
/** The writers re-exported by the daemon's tar.ts. */
const WRITERS = ['tarFile', 'tarDirectory', 'tarEntryHeader', 'tarHardLink', 'tarSymlink', 'padOf'] as const;
/** The entries' modification time, in seconds. */
const MTIME = 7;
const TASK = 'sum([]) must be 0';

/**
 * Every module a file imports or re-exports, by its specifier: the text between the quotes after the last ` from ` of
 * each statement that begins `import ` or `export ` (a statement over several lines ends on its ` from '…';` line).
 */
function imports(source: string): readonly string[] {
  const marker = " from '";
  return source
    .split('\n')
    .filter((line) => line.includes(marker) && line.trimEnd().endsWith("';"))
    .map((line) => line.slice(line.lastIndexOf(marker) + marker.length, line.lastIndexOf("'")));
}

describe('the tar writer in src/shared', () => {
  it('imports nothing but src/shared', async () => {
    expect(imports(await read('src/shared/tar-write.ts'))).toEqual(['./assert-present.js']);
  });

  it("is the daemon's: src/daemon/state/tar.ts writes no header of its own and re-exports the shared writer", async () => {
    const source = await read('src/daemon/state/tar.ts');
    expect(source).not.toMatch(WRITER_FUNCTION);
    expect(source).not.toContain("'ustar\\0'");
    expect(imports(source)).toContain('../../shared/tar-write.js');
    expect(WRITERS.map((name) => daemonTar[name] === sharedTar[name])).toEqual(WRITERS.map(() => true));
  });

  it("writes what the daemon's reader reads back, entry for entry", async () => {
    const headers: TarHeader[] = [];
    const data: string[] = [];
    const reader: TarReader = {
      entry: (header) => {
        headers.push(header);
        return Promise.resolve(undefined);
      },
      data: (chunk) => {
        data.push(chunk.toString('utf8'));
        return Promise.resolve();
      },
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    };
    const parser = new TarParser(reader);
    const tar = Buffer.concat([
      tarDirectory('record', MTIME),
      tarFile('record/task.txt', Buffer.from(TASK), MTIME),
      Buffer.alloc(2 * TAR_BLOCK),
    ]);
    expect(await parser.push(tar)).toBeUndefined();
    expect(parser.finish()).toBeUndefined();
    expect(headers.map((h) => [h.name, h.type, h.size, h.mode, h.mtime])).toEqual([
      ['record/', '5', 0, 0o755, MTIME],
      ['record/task.txt', '0', 17, 0o644, MTIME],
    ]);
    expect(data.join('')).toBe(TASK);
  });

  it('writes an owned header with the owner and mode given, and refuses a name it would cut', () => {
    const h = ownedTarHeader('base.bundle', '0', 0o444, 9, MTIME, { uid: 0, gid: 0 });
    expect(h.byteLength).toBe(TAR_BLOCK);
    expect([h.toString('ascii', 100, 108), h.toString('ascii', 108, 116), h.toString('ascii', 124, 136)]).toEqual([
      '0000444\0',
      '0000000\0',
      '00000000011\0',
    ]);
    expect(
      ownedTarHeader('x'.repeat(100), '5', 0o755, 0, MTIME, { uid: 1001, gid: 1001 }).toString('ascii', 0, 100),
    ).toBe('x'.repeat(100));
    expect(() => ownedTarHeader('x'.repeat(101), '0', 0o644, 0, MTIME, { uid: 0, gid: 0 })).toThrow(
      `ownedTarHeader: "${'x'.repeat(101)}" is over 100 bytes`,
    );
  });
});

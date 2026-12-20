// The listing of a channel's file space (docs/plans/archive/film-crew.md R32b; src/daemon/container-runtime/list-space.ts):
// - LIST_SPACE_SCRIPT has the sha256 the plan records for it (that it is the plan's script byte for byte is the
//   internal tests/unit/list-space-plan.test.ts's);
// - the script itself, run by a real node over a fake `fs` it preloads — no container, no disk — lists a fixture tree in
//   code-unit order with a newline name whole, pages by the name after which it starts, skips and counts an entry
//   that vanishes under it (a name whose lstat fails ENOENT or ENOTDIR, a folder whose readdir fails ENOENT, a folder
//   that is a link when it is checked again), counts a name that is not UTF-8 with its bytes and never lists it, and
//   ends on any other error;
// - parseListingPage reads a page back, and says what is wrong with anything that is not one.
// What colima itself does with the script is tests/agents/files.test.ts's, on the studio.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  LIST_CAPTURE_BYTES,
  LIST_PAGE_ENTRIES,
  LIST_SPACE_SCRIPT,
  parseListingPage,
} from '../../src/daemon/container-runtime/list-space.js';
import { present } from '../../src/shared/assert-present.js';

/** One node of the fake tree: what `lstat` says of it, and — for a folder — the names `readdir` gives, as bytes. */
interface Node {
  readonly type: 'file' | 'dir' | 'link' | 'fifo';
  readonly size: number;
  readonly mtimeMs: number;
  readonly names?: readonly Buffer[];
}

/** What the n-th call on a path does in place of answering from the tree: fail with an errno, or answer as another node. */
type Act = { readonly error: string } | { readonly node: Node } | null;
const errno = (code: string): Act => ({ error: code });

/** A path's key in the fake tree: its bytes, one character a byte, so a name that is not UTF-8 is a key too. */
const key = (path: Buffer): string => path.toString('latin1');

const dir = (mtimeMs: number, ...names: (string | Buffer)[]): Node => ({
  type: 'dir',
  size: 4096,
  mtimeMs,
  names: names.map((n) => (typeof n === 'string' ? Buffer.from(n) : n)),
});
const file = (size: number, mtimeMs: number): Node => ({ type: 'file', size, mtimeMs });

/**
 * The fake `fs`, preloaded into the node that runs the script (`node --require`): it replaces the three calls the
 * script makes — readdirSync, lstatSync, statfsSync — on the `node:fs` module the script then requires, answering from
 * the tree and the scripted acts the test wrote to the file FAKE_FS names. A readdir asked for anything but names as
 * bytes, one folder at a time, fails loudly: `recursive` throws for real when a folder goes mid-walk.
 */
const PRELOAD = `
const fs = require('node:fs');
const spec = JSON.parse(fs.readFileSync(process.env.FAKE_FS, 'utf8'));
const calls = { lstat: {}, readdir: {} };
const key = (path) => Buffer.from(path).toString('latin1');
const fail = (code) => Object.assign(new Error(code + ': scripted'), { code });
const act = (which, path) => {
  const n = calls[which][path] ?? 0;
  calls[which][path] = n + 1;
  return (spec[which][path] ?? [])[n] ?? null;
};
const stats = (node) => ({
  size: node.size,
  mtimeMs: node.mtimeMs,
  isFile: () => node.type === 'file',
  isDirectory: () => node.type === 'dir',
  isSymbolicLink: () => node.type === 'link',
});
fs.readdirSync = (path, options) => {
  if (JSON.stringify(options) !== '{"encoding":"buffer"}') throw new Error('readdirSync options ' + JSON.stringify(options));
  const scripted = act('readdir', key(path));
  if (scripted !== null) throw fail(scripted.error);
  const node = spec.tree[key(path)];
  if (node === undefined) throw fail('ENOENT');
  if (node.names === undefined) throw fail('ENOTDIR');
  return node.names.map((name) => Buffer.from(name, 'latin1'));
};
fs.lstatSync = (path) => {
  const scripted = act('lstat', key(path));
  if (scripted !== null && scripted.error !== undefined) throw fail(scripted.error);
  const node = scripted === null ? spec.tree[key(path)] : scripted.node;
  if (node === undefined) throw fail('ENOENT');
  return stats(node);
};
fs.statfsSync = (path) => {
  if (path !== spec.root) throw new Error('statfsSync ' + String(path));
  return { bavail: 7680048, bsize: 4096, blocks: 51459497 };
};
`;

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'asha-list-space-'));
  await writeFile(join(scratch, 'fake-fs.cjs'), PRELOAD);
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

let specs = 0;

/**
 * Runs LIST_SPACE_SCRIPT exactly as the daemon's one-shot does — `node -e <script> -- <root> <after> <page>`, a real
 * node, the host's — over the fake `fs` above: `tree` by path, and `lstat` and `readdir`, by path, scripting what
 * the n-th call on that path does. Returns the exit code, what the script printed split at its NULs, and its
 * standard error. (A child node, not a `vm` context: the tree's lint refuses code run from a string in this process.)
 */
function run(
  tree: Readonly<Record<string, Node>>,
  args: readonly string[] = ['/channel'],
  scripted: {
    readonly lstat?: Readonly<Record<string, readonly Act[]>>;
    readonly readdir?: Readonly<Record<string, readonly Act[]>>;
  } = {},
): { readonly code: number; readonly lines: string[]; readonly stderr: string } {
  specs += 1;
  const specFile = join(scratch, `spec-${String(specs)}.json`);
  const plain = (node: Node) => ({ ...node, ...(node.names === undefined ? {} : { names: node.names.map(key) }) });
  writeFileSync(
    specFile,
    JSON.stringify({
      root: args[0] ?? null,
      tree: Object.fromEntries(Object.entries(tree).map(([path, node]) => [path, plain(node)])),
      lstat: Object.fromEntries(
        Object.entries(scripted.lstat ?? {}).map(([path, acts]) => [
          path,
          acts.map((a) => (a !== null && 'node' in a ? { node: plain(a.node) } : a)),
        ]),
      ),
      readdir: scripted.readdir ?? {},
    }),
  );
  const child = spawnSync(
    process.execPath,
    ['--require', join(scratch, 'fake-fs.cjs'), '-e', LIST_SPACE_SCRIPT, '--', ...args],
    { env: { FAKE_FS: specFile }, encoding: 'utf8', timeout: 30_000 },
  );
  const printed = child.stdout;
  // Whatever it printed ends with a NUL: every line is NUL-terminated.
  expect(printed === '' || printed.endsWith('\0')).toBe(true);
  return {
    code: present(child.status, 'the exit code'),
    lines: printed.split('\0').slice(0, -1),
    stderr: child.stderr,
  };
}

/** A run that must exit 0: what it printed. */
function listed(...given: Parameters<typeof run>): string[] {
  const ran = run(...given);
  expect([ran.code, ran.stderr]).toEqual([0, '']);
  return ran.lines;
}

/** The last four lines every page ends with on the fake disk: 7,680,048 free blocks of 4,096 bytes, of 51,459,497. */
const tail = (vanished: number, unnamed: string, last: 'more' | 'end'): string[] => [
  `vanished ${String(vanished)}`,
  `unnamed ${unnamed}`,
  'free 31457476608 210778099712',
  last,
];

/**
 * The fixture tree: a folder with a file with a space in its name, a name with a newline, a link, a FIFO, the two
 * names that are options of node's own when they are not after `--`, and a temp file as write_file leaves one.
 */
const TREE: Readonly<Record<string, Node>> = {
  '/channel': dir(1, 'out', 'b.txt', 'a\nb.txt', '-draft.txt', '--require=', 'link', 'pipe', '.asha-0123456789ab.tmp'),
  '/channel/out': dir(1_794_821_865_009.8357, 'in side.txt', 'Z.txt'),
  '/channel/out/in side.txt': file(12, 1_794_821_865_009.8357),
  '/channel/out/Z.txt': file(3, 5),
  '/channel/b.txt': file(4_006, 1_794_821_865_700.25),
  '/channel/a\nb.txt': file(1, 2),
  '/channel/-draft.txt': file(7, 3),
  '/channel/--require=': dir(4, 'channel'),
  '/channel/--require=/channel': dir(4, 'x.cjs'),
  '/channel/--require=/channel/x.cjs': file(40, 4),
  '/channel/link': { type: 'link', size: 9, mtimeMs: 6 },
  '/channel/pipe': { type: 'fifo', size: 0, mtimeMs: 7 },
  '/channel/.asha-0123456789ab.tmp': file(500, 8),
};

/** Every entry of {@link TREE} as the script prints it, in code-unit order of its name. */
const LISTED = [
  'dir 4096 4 --require=',
  'dir 4096 4 --require=/channel',
  'file 40 4 --require=/channel/x.cjs',
  'file 7 3 -draft.txt',
  'file 500 8 .asha-0123456789ab.tmp',
  'file 1 2 a\nb.txt',
  'file 4006 1794821865700.25 b.txt',
  'link 9 6 link',
  'dir 4096 1794821865009.8357 out',
  'file 3 5 out/Z.txt',
  'file 12 1794821865009.8357 out/in side.txt',
  'other 0 7 pipe',
];

describe("LIST_SPACE_SCRIPT is the plan's script (film-crew R32b)", () => {
  // That it is the plan's code block byte for byte, and the plan records this hash, reads the plan's text: the internal
  // tests/unit/list-space-plan.test.ts (the published tree holds no plan; docs/plans/archive/oss-release.md R12).
  it('has the sha256 the plan records for it', () => {
    expect(createHash('sha256').update(LIST_SPACE_SCRIPT).digest('hex')).toBe(
      '3f9cbde08ef6c92a48aff026a55602247fe04638f09a46f5221632c3937a766a',
    );
  });

  it('a page is 10,000 entries, and its capture 10,000 × 4,200 bytes', () => {
    expect([LIST_PAGE_ENTRIES, LIST_CAPTURE_BYTES]).toEqual([10_000, 42_000_000]);
  });
});

describe('the script over a fake fs (film-crew R32b)', () => {
  it('lists every entry once, of every kind, in code-unit order of its name, a newline in a name whole, with its size and its mtimeMs at full precision', () => {
    expect(listed(TREE)).toEqual([...LISTED, ...tail(0, '0 0', 'end')]);
    // An empty space is its four last lines alone.
    expect(listed({ '/channel': dir(1) })).toEqual(tail(0, '0 0', 'end'));
  });

  it('gives at most `page` entries after the name `after`, then more or end: pages of 1 reach the end with every entry once, through the two names that begin with a dash', () => {
    expect(listed(TREE, ['/channel', '', '5'])).toEqual([...LISTED.slice(0, 5), ...tail(0, '0 0', 'more')]);
    expect(listed(TREE, ['/channel', '.asha-0123456789ab.tmp', '5'])).toEqual([
      ...LISTED.slice(5, 10),
      ...tail(0, '0 0', 'more'),
    ]);
    expect(listed(TREE, ['/channel', 'out/Z.txt', '5'])).toEqual([...LISTED.slice(10), ...tail(0, '0 0', 'end')]);
    // Exactly the entries left is the end, not more.
    expect(listed(TREE, ['/channel', 'out/Z.txt', '2']).at(-1)).toBe('end');
    const seen: string[] = [];
    let after = '';
    for (let calls = 0; calls < 20; calls += 1) {
      const page = listed(TREE, ['/channel', after, '1']);
      if (page.length === 5) seen.push(present(page[0], 'the one entry of a page of 1'));
      if (page.at(-1) === 'end') break;
      after = present(page[0], 'the one entry').split(' ').slice(3).join(' ');
    }
    expect(seen).toEqual(LISTED);
  });

  it('skips and counts an entry that vanishes under the walk: a name whose lstat fails ENOENT or ENOTDIR, a folder whose readdir fails ENOENT or ENOTDIR, and a folder that is a link when it is checked again', () => {
    const without = (...gone: string[]) => LISTED.filter((line) => !gone.some((name) => line.endsWith(` ${name}`)));
    // A temp file renamed away between the folder's read and its own lstat; a name under a folder swapped for a file.
    expect(
      listed(TREE, ['/channel'], {
        lstat: { '/channel/.asha-0123456789ab.tmp': [errno('ENOENT')], '/channel/out/Z.txt': [errno('ENOTDIR')] },
      }),
    ).toEqual([...without('.asha-0123456789ab.tmp', 'out/Z.txt'), ...tail(2, '0 0', 'end')]);
    // A folder gone after it was listed as one: itself listed, nothing below it, counted once.
    expect(listed(TREE, ['/channel'], { readdir: { '/channel/out': [errno('ENOENT')] } })).toEqual([
      ...without('out/Z.txt', 'out/in side.txt'),
      ...tail(1, '0 0', 'end'),
    ]);
    expect(listed(TREE, ['/channel'], { readdir: { '/channel/--require=': [errno('ENOTDIR')] } })).toEqual([
      ...without('--require=/channel', '--require=/channel/x.cjs'),
      ...tail(1, '0 0', 'end'),
    ]);
    // A folder swapped for a link after its entries were read: checked again, not followed further, counted.
    expect(
      listed(TREE, ['/channel'], {
        lstat: { '/channel/out': [null, { node: { type: 'link', size: 3, mtimeMs: 9 } }] },
      }),
    ).toEqual([...without('out/Z.txt', 'out/in side.txt'), ...tail(1, '0 0', 'end')]);
  });

  it('counts a name that is not UTF-8, with its bytes when it is a regular file and everything below it when it is a folder, and lists none of them', () => {
    const bad = Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x62, 0x69, 0x6e]);
    const badDir = Buffer.from([0xfe, 0x64]);
    const tree: Record<string, Node> = {
      '/channel': { ...dir(1), names: [Buffer.from('ok.txt'), bad, badDir] },
      '/channel/ok.txt': file(10, 1),
      [key(Buffer.concat([Buffer.from('/channel/'), bad]))]: file(700, 1),
      [key(Buffer.concat([Buffer.from('/channel/'), badDir]))]: dir(1, 'inner.txt', 'sub'),
      [key(Buffer.concat([Buffer.from('/channel/'), badDir, Buffer.from('/inner.txt')]))]: file(30, 1),
      [key(Buffer.concat([Buffer.from('/channel/'), badDir, Buffer.from('/sub')]))]: dir(1),
    };
    // Four unnamed: the file (700 bytes), the folder, and the file (30) and the folder below it.
    expect(listed(tree)).toEqual(['file 10 1 ok.txt', ...tail(0, '4 730', 'end')]);
  });

  it('ends non-zero on any other error, with it on its standard error and nothing listed: EACCES on a name, ELOOP on a folder, and a usage that names no page', () => {
    const ended = (...given: Parameters<typeof run>): [number, string[], string] => {
      const ran = run(...given);
      // node's own report of the uncaught error: its message line is the one asserted.
      const said = present(/^(?:Error: )?((?:EACCES|ELOOP|usage)[^\n]*)$/m.exec(ran.stderr)?.[1], ran.stderr);
      return [ran.code, ran.lines, said];
    };
    expect([
      ended(TREE, ['/channel'], { lstat: { '/channel/b.txt': [errno('EACCES')] } }),
      ended(TREE, ['/channel'], { readdir: { '/channel/out': [errno('ELOOP')] } }),
      ended(TREE, ['/channel', '', '0']),
      ended(TREE, ['/channel', '', 'ten']),
      ended(TREE, []),
    ]).toEqual([
      [1, [], 'EACCES: scripted'],
      [1, [], 'ELOOP: scripted'],
      [1, [], 'usage: -- <root> <after> <page>'],
      [1, [], 'usage: -- <root> <after> <page>'],
      [1, [], 'usage: -- <root> <after> <page>'],
    ]);
  });
});

describe('parseListingPage (film-crew R32b)', () => {
  const page = (...lines: string[]): string => lines.map((line) => `${line}\0`).join('');

  it('reads a page the script printed: each entry with its kind, size, mtimeMs and name, and the walk’s figures', () => {
    expect(parseListingPage(page(...LISTED.slice(4, 8), ...tail(3, '2 730', 'more')))).toEqual({
      entries: [
        { kind: 'file', size: 500, mtimeMs: 8, name: '.asha-0123456789ab.tmp' },
        { kind: 'file', size: 1, mtimeMs: 2, name: 'a\nb.txt' },
        { kind: 'file', size: 4_006, mtimeMs: 1_794_821_865_700.25, name: 'b.txt' },
        { kind: 'link', size: 9, mtimeMs: 6, name: 'link' },
      ],
      vanished: 3,
      unnamed: 2,
      unnamedBytes: 730,
      free: 31_457_476_608,
      volumeBytes: 210_778_099_712,
      more: true,
    });
    expect(parseListingPage(page(...tail(0, '0 0', 'end')))).toEqual({
      entries: [],
      vanished: 0,
      unnamed: 0,
      unnamedBytes: 0,
      free: 31_457_476_608,
      volumeBytes: 210_778_099_712,
      more: false,
    });
    // A name may itself read as one of the last lines, or hold spaces: it is the rest of its own line, and the
    // page's own last lines are still the last four.
    expect(parseListingPage(page('file 1 2 end', 'dir 4096 3 free 1 2', ...tail(7, '2 9', 'more')))).toEqual({
      entries: [
        { kind: 'file', size: 1, mtimeMs: 2, name: 'end' },
        { kind: 'dir', size: 4096, mtimeMs: 3, name: 'free 1 2' },
      ],
      vanished: 7,
      unnamed: 2,
      unnamedBytes: 9,
      free: 31_457_476_608,
      volumeBytes: 210_778_099_712,
      more: true,
    });
  });

  it('says what is wrong with anything that is not a page', () => {
    expect({
      empty: parseListingPage(''),
      cut: parseListingPage(page(...LISTED.slice(0, 2), ...tail(0, '0 0', 'end')).slice(0, -1)),
      short: parseListingPage(page('vanished 0', 'unnamed 0 0', 'end')),
      noEnd: parseListingPage(page('vanished 0', 'unnamed 0 0', 'free 1 2', 'done')),
      noFree: parseListingPage(page('file 1 2 a', 'vanished 0', 'unnamed 0 0', 'end')),
      noEntry: parseListingPage(page('socket 1 2 a', ...tail(0, '0 0', 'end'))),
      noName: parseListingPage(page('file 1 2 ', ...tail(0, '0 0', 'end'))),
    }).toEqual({
      empty: { problem: 'the listing has 0 lines, not its four last' },
      cut: { problem: 'the listing does not end with a NUL: it was cut short' },
      short: { problem: 'the listing has 3 lines, not its four last' },
      noEnd: {
        problem:
          'the listing does not end vanished, unnamed, free, then more or end: "vanished 0 | unnamed 0 0 | free 1 2 | done"',
      },
      noFree: {
        problem:
          'the listing does not end vanished, unnamed, free, then more or end: "file 1 2 a | vanished 0 | unnamed 0 0 | end"',
      },
      noEntry: { problem: 'the listing holds a line that is no entry: "socket 1 2 a"' },
      noName: { problem: 'the listing holds a line that is no entry: "file 1 2 "' },
    });
  });
});

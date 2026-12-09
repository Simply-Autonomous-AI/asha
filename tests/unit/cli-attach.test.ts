// Which words of an interactive line attach a file, and how the CLI reads one (docs/plans/archive/agent-files.md R1, R2,
// A1, A2): the tokenizer, the candidate rule (the owner's answer to question 3), the forms tried, `~/`, the 10-file
// bound, and the read's refusals — the deny list, links, hard links, FIFOs, sockets, size, a file or a folder changed
// under the read, and a path no file can have — and a defect thrown as it is.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// The read's file-system calls go through this seam. A hook keyed `<call> <path>` in `before` or `after` runs once,
// just before or just after that call of that path: a file changed between two steps of the read, or, when the hook
// throws, the call failing. The calls: `open`, `stat`, `lstat`, `realpath`, and (`after` only) `fstat`, the stat of a
// descriptor `open` returned. `opened` records each descriptor `open` returned, with the path and flags it was opened
// with, to show how many opens there were, how, and that each was closed. Every call is the real one.
const seam = vi.hoisted(() => ({
  before: new Map<string, () => Promise<void>>(),
  after: new Map<string, () => Promise<void>>(),
  opened: [] as { readonly path: string; readonly flags: unknown; readonly handle: { readonly fd: number } }[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const run = async (hooks: Map<string, () => Promise<void>>, key: string): Promise<void> => {
    const hook = hooks.get(key);
    if (hook === undefined) return;
    hooks.delete(key);
    await hook();
  };
  const hooked = <F>(name: string, call: F): F =>
    (async (path: unknown, ...rest: unknown[]) => {
      await run(seam.before, `${name} ${String(path)}`);
      const result = await (call as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
      await run(seam.after, `${name} ${String(path)}`);
      return result;
    }) as unknown as F;
  const open: typeof real.open = async (path, flags, mode) => {
    await run(seam.before, `open ${String(path)}`);
    const handle = await real.open(path, flags, mode);
    seam.opened.push({ path: String(path), flags, handle });
    const fstat = handle.stat.bind(handle);
    handle.stat = (async (options?: { bigint?: boolean }) => {
      const stats = await fstat(options);
      await run(seam.after, `fstat ${String(path)}`);
      return stats;
    }) as typeof handle.stat;
    return handle;
  };
  return {
    ...real,
    open,
    stat: hooked('stat', real.stat),
    lstat: hooked('lstat', real.lstat),
    realpath: hooked('realpath', real.realpath),
  };
});

afterEach(() => {
  // A hook a test armed and the read never reached would prove nothing; cleared first, so one test's leftover fails it
  // alone.
  const unreached = [...seam.before.keys(), ...seam.after.keys()];
  seam.before.clear();
  seam.after.clear();
  seam.opened.length = 0;
  expect(unreached).toEqual([]);
});

import {
  expandHome,
  isCandidate,
  lineAttachments,
  lineWords,
  readAttachment,
  triedForms,
  type PathContext,
} from '../../src/cli/attach.js';
import { listenAt } from '../helpers/unix-socket.js';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** Each descriptor the seam's open returned, by its path and flags, with its fd: -1 once it is closed. */
const opened = () => seam.opened.map(({ path, flags, handle }) => [path, flags, handle.fd]);
/**
 * R2's open: read-only, with O_NONBLOCK so a FIFO never blocks, and O_NOFOLLOW so a link put in the file's place is
 * refused, not followed (the cleanup review's R2-SECURITY-009). Named by node's constants: their values differ by
 * platform.
 */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/**
 * One entry of what a line gives, in its order: a file attached — what it is shown as (the form of the word that named
 * it), its resolved path, its name, size and sha256 — or a word warned about, with its rule.
 */
type Seen =
  | {
      readonly attach: string;
      readonly resolved: string;
      readonly name: string;
      readonly size: number;
      readonly sha256: string;
    }
  | { readonly warn: string; readonly rule: string };
/** The entry a fixture file holding `content` attaches as. */
const attached = (shown: string, resolved: string, name: string, content: string): Seen => ({
  attach: shown,
  resolved,
  name,
  size: Buffer.byteLength(content),
  sha256: sha(content),
});
/** The entry a word that will not attach is warned with. */
const warned = (shown: string, rule: string): Seen => ({ warn: shown, rule });
/** An error no rule names: a defect, which must be thrown as it is. */
const eio = (call: string) => Object.assign(new Error(`EIO: i/o error, ${call}`), { code: 'EIO' });

/** A fixture tree: `tmp/` standing in for /tmp, a fake home, a fake ASHA_HOME, and a working folder. */
async function fixtures() {
  // Resolved once (macOS's tmpdir is under a /var link to /private/var): the attached paths are resolved ones.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-attach-')));
  const tmp = join(base, 'tmp');
  const home = join(base, 'home');
  const cwd = join(base, 'work');
  const ashaHome = join(home, '.simplyautonomous', 'harness');
  for (const d of [tmp, home, cwd, join(cwd, 'sub'), ashaHome, join(tmp, 'dir')]) await mkdir(d, { recursive: true });
  await writeFile(join(tmp, 'a.txt'), 'A\n');
  await writeFile(join(tmp, 'a b.txt'), 'AB\n');
  await writeFile(join(home, 'x'), 'X\n');
  await writeFile(join(cwd, 'package.json'), '{}\n');
  await writeFile(join(cwd, 'notes'), 'n\n');
  await writeFile(join(cwd, 'sub', 'n.txt'), 'sub n\n');
  const context: PathContext = { cwd, home, ashaHome };
  /** Everything a line gives, in order (Seen), each file it attached closed. */
  const attach = async (line: string): Promise<Seen[]> => {
    const result = await lineAttachments(line, context);
    for (const r of result) if (r.kind === 'attach') await r.file.close();
    return result.map((r) =>
      r.kind === 'attach'
        ? {
            attach: r.file.shown,
            resolved: r.file.resolved,
            name: r.file.name,
            size: r.file.size,
            sha256: r.file.sha256,
          }
        : { warn: r.shown, rule: r.rule },
    );
  };
  return { base, tmp, home, cwd, ashaHome, context, attach };
}

describe('the tokenizer (R1 rules 1–3, A1)', () => {
  it('splits on unescaped spaces and tabs; a backslash makes the next character literal; one at the end is literal', () => {
    expect(lineWords('Summarise /tmp/a\\ b.txt and /tmp/a.txt')).toEqual([
      'Summarise',
      '/tmp/a b.txt',
      'and',
      '/tmp/a.txt',
    ]);
    expect(lineWords('a\tb  c')).toEqual(['a', 'b', 'c']);
    expect(lineWords('ends in \\')).toEqual(['ends', 'in', '\\']);
  });

  it('a quote begins a word and closes before a word end: its characters are literal and the quotes removed', () => {
    expect(lineWords("'/tmp/a b.txt'")).toEqual(['/tmp/a b.txt']);
    expect(lineWords('"/tmp/a b.txt", please')).toEqual(['/tmp/a b.txt,', 'please']);
  });

  it("don't and What's stay ordinary words and swallow nothing; an unclosed quote is literal", () => {
    expect(lineWords("don't open /tmp/a.txt")).toEqual(["don't", 'open', '/tmp/a.txt']);
    expect(lineWords("What's in /tmp/a.txt?")).toEqual(["What's", 'in', '/tmp/a.txt?']);
    expect(lineWords("'tis /tmp/a.txt")).toEqual(["'tis", '/tmp/a.txt']);
    // A quote in a word's middle never opens: else don't would swallow everything up to users' (a quote at a word's end).
    expect(lineWords("don't send /tmp/a.txt to the users' list")).toEqual([
      "don't",
      'send',
      '/tmp/a.txt',
      'to',
      'the',
      "users'",
      'list',
    ]);
  });

  it('a word is a candidate only if it contains / or starts with ~/ (rule 6)', () => {
    expect(['package.json', 'notes', 'hello', '~root'].map(isCandidate)).toEqual([false, false, false, false]);
    expect(['./package.json', 'sub/notes.txt', '~/x', '/tmp/a.txt', '(./package.json).'].map(isCandidate)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('tries the word as it is, then trailing .,;:!?)]}\'" and leading ([{\'" removed; ~/ expands on the form tried', () => {
    expect(triedForms('(see')).toEqual(['(see', 'see']);
    expect(triedForms('/tmp/a.txt).')).toEqual(['/tmp/a.txt).', '/tmp/a.txt']);
    expect(triedForms('/tmp/a.txt')).toEqual(['/tmp/a.txt']);
    expect(expandHome('~/x', '/h')).toBe('/h/x');
    expect(expandHome('~root/x', '/h')).toBe('~root/x');
    expect(expandHome('$HOME/x', '/h')).toBe('$HOME/x');
  });
});

describe('which words attach (R1 rules 4–7, A1)', () => {
  it("Summarise <a\\ b> and <a> attaches both; What's in <a>? attaches it; (see <a>). attaches it; a quoted path attaches", async () => {
    const f = await fixtures();
    const a = attached(`${f.tmp}/a.txt`, join(f.tmp, 'a.txt'), 'a.txt', 'A\n');
    const ab = attached(`${f.tmp}/a b.txt`, join(f.tmp, 'a b.txt'), 'a b.txt', 'AB\n');
    expect(await f.attach(`Summarise ${f.tmp}/a\\ b.txt and ${f.tmp}/a.txt`)).toEqual([ab, a]);
    expect(await f.attach(`What's in ${f.tmp}/a.txt?`)).toEqual([a]);
    expect(await f.attach(`(see ${f.tmp}/a.txt).`)).toEqual([a]);
    expect(await f.attach(`'${f.tmp}/a b.txt'`)).toEqual([ab]);
  });

  it("don't and What's attach nothing; a file named twice attaches once; a directory or a missing path stays text, said nothing about", async () => {
    const f = await fixtures();
    const a = attached(`${f.tmp}/a.txt`, join(f.tmp, 'a.txt'), 'a.txt', 'A\n');
    expect(await f.attach("don't What's")).toEqual([]);
    expect(await f.attach(`don't send ${f.tmp}/a.txt to the users' list`)).toEqual([a]);
    expect(await f.attach(`${f.tmp}/a.txt ${f.tmp}/a.txt`)).toEqual([a]);
    expect(await f.attach(`${f.tmp}/dir ${f.tmp}/missing.txt and/or`)).toEqual([]);
  });

  it('~/x attaches, and so does (~/x), each shown as ~/x; ~root/x, $HOME/x and a glob do not', async () => {
    const f = await fixtures();
    const x = attached('~/x', join(f.home, 'x'), 'x', 'X\n');
    expect(await f.attach('~/x')).toEqual([x]);
    expect(await f.attach('(~/x)')).toEqual([x]);
    expect(await f.attach(`~root/x $HOME/x ${f.tmp}/*.txt`)).toEqual([]);
  });

  it('11 fixture files: the first 10 attach and the 11th says ⚠ more than 10 files', async () => {
    const f = await fixtures();
    for (let i = 0; i < 11; i++) await writeFile(join(f.tmp, `f${String(i)}.txt`), String(i));
    expect(await f.attach(Array.from({ length: 11 }, (_, i) => `${f.tmp}/f${String(i)}.txt`).join(' '))).toEqual([
      ...Array.from({ length: 10 }, (_, i) =>
        attached(`${f.tmp}/f${String(i)}.txt`, join(f.tmp, `f${String(i)}.txt`), `f${String(i)}.txt`, String(i)),
      ),
      warned(`${f.tmp}/f10.txt`, 'more than 10 files'),
    ]);
  });

  it('bare names never attach, whatever folder asha runs in; ./name, sub/name and (./name). do, each shown as typed', async () => {
    const f = await fixtures();
    const pkg = attached('./package.json', join(f.cwd, 'package.json'), 'package.json', '{}\n');
    expect(await f.attach('update package.json to the new version')).toEqual([]);
    expect(await f.attach('summarise notes')).toEqual([]);
    expect(await f.attach('update ./package.json')).toEqual([pkg]);
    expect(await f.attach('see sub/n.txt')).toEqual([
      attached('sub/n.txt', join(f.cwd, 'sub', 'n.txt'), 'n.txt', 'sub n\n'),
    ]);
    expect(await f.attach('(./package.json).')).toEqual([pkg]);
  });
});

describe('reading a file to attach (R2, A2)', () => {
  it('reads its size and sha256, and sends exactly its bytes from offset 0 through the same descriptor: another file renamed over its path is not sent', async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'a.txt');
    const read = await readAttachment(path, '/tmp/a.txt', f.context);
    if (!read.ok) throw new Error(read.rule);
    // The path now names another file; the descriptor still holds the one hashed. Read again by its path, the bytes
    // sent would be this file's.
    await writeFile(join(f.tmp, 'other.txt'), 'OTHER\n');
    await rename(join(f.tmp, 'other.txt'), path);
    const parts: Buffer[] = [];
    for await (const chunk of read.file.bytes()) parts.push(Buffer.from(chunk));
    await read.file.close();
    const { shown, resolved, name, size, sha256 } = read.file;
    expect({ shown, resolved, name, size, sha256, sent: Buffer.concat(parts).toString(), opened: opened() }).toEqual({
      shown: '/tmp/a.txt',
      resolved: path,
      name: 'a.txt',
      size: 2,
      sha256: sha('A\n'),
      sent: 'A\n',
      opened: [[path, READ_FLAGS, -1]],
    });
  });

  // Every entry of the deny list is ASCII, and NFC maps only two characters to ASCII that toLowerCase does not:
  // U+037E to ';' and U+1FEF to '`', which no entry holds. So no fixture's match can depend on NFC, and none is here.
  it('a name that arrives decomposed, as macOS paths do, is attached under its NFC name (R13); its path stays as it is on disk', async () => {
    const f = await fixtures();
    // 'café.txt' spelt decomposed (NFD): e, then U+0301 COMBINING ACUTE ACCENT.
    const path = join(f.tmp, 'cafe\u0301.txt');
    await writeFile(path, 'C\n');
    const read = await readAttachment(path, path, f.context);
    if (!read.ok) throw new Error(read.rule);
    await read.file.close();
    const { shown, resolved, name, size, sha256 } = read.file;
    expect({ shown, resolved, name, size, sha256 }).toEqual({
      shown: path,
      resolved: path,
      name: 'caf\u00e9.txt',
      size: 2,
      sha256: sha('C\n'),
    });
  });

  it("refuses A2's credential fixtures, one of each kind of deny-list entry, by the resolved path, case-folded", async () => {
    const f = await fixtures();
    // Each upper-case spelling is the only one in its folder: realpath returns it as spelt on every filesystem, so the
    // comparison's case folding, not a case-insensitive filesystem, must match it.
    const files = [
      '.ssh/id_ed25519',
      '.env',
      '.git-credentials',
      'credentials.toml',
      'x.kdbx',
      'Library/Application Support/Microsoft Edge/Default/Cookies',
      'upper/.ENV',
      'UP/.SSH/config',
      'LIBRARY/KEYCHAINS/login.keychain-db',
      'id_ed25519',
    ];
    for (const rel of files) {
      await mkdir(join(f.home, rel, '..'), { recursive: true });
      await writeFile(join(f.home, rel), 'secret');
    }
    await writeFile(join(f.ashaHome, 'daemon.json'), '{}');
    await symlink(join(f.home, '.env'), join(f.home, 'innocent.txt'));
    await link(join(f.home, 'id_ed25519'), join(f.home, 'notes.txt'));
    const rules: Record<string, string> = {};
    for (const rel of [...files, 'innocent.txt', 'notes.txt']) {
      const read = await readAttachment(join(f.home, rel), rel, f.context);
      rules[rel] = read.ok ? 'ATTACHED' : read.rule;
    }
    rules['ASHA_HOME/daemon.json'] = ((r) => (r.ok ? 'ATTACHED' : r.rule))(
      await readAttachment(join(f.ashaHome, 'daemon.json'), 'daemon.json', f.context),
    );
    expect(rules).toEqual({
      '.ssh/id_ed25519': 'on the credential deny list (a path component .ssh)',
      '.env': 'on the credential deny list (a file named .env)',
      '.git-credentials': 'on the credential deny list (a file named .git-credentials)',
      'credentials.toml': 'on the credential deny list (a file named credentials.*)',
      'x.kdbx': 'on the credential deny list (a file named *.kdbx)',
      'Library/Application Support/Microsoft Edge/Default/Cookies':
        'on the credential deny list (the path Library/Application Support/Microsoft Edge)',
      'upper/.ENV': 'on the credential deny list (a file named .env)',
      'UP/.SSH/config': 'on the credential deny list (a path component .ssh)',
      'LIBRARY/KEYCHAINS/login.keychain-db': 'on the credential deny list (the path Library/Keychains)',
      id_ed25519: 'on the credential deny list (a file named id_ed25519)',
      'innocent.txt': 'on the credential deny list (a file named .env)',
      'notes.txt': 'has more than one name (a hard link)',
      'ASHA_HOME/daemon.json': 'on the credential deny list (anything under ASHA_HOME)',
    });
  });

  it('refuses a missing path, a directory, a FIFO (without blocking) and a socket, and takes a 25,000,001-byte file (2026-12-07: no largest size)', async () => {
    const f = await fixtures();
    execFileSync('mkfifo', [join(f.tmp, 'fifo')]);
    const server = createServer();
    const socketPath = join(f.tmp, 's.sock');
    await listenAt(server, socketPath);
    const big = Buffer.alloc(25_000_001, 7);
    await writeFile(join(f.tmp, 'big'), big);
    const rule = async (p: string) => ((r) => (r.ok ? 'ATTACHED' : r.rule))(await readAttachment(p, p, f.context));
    try {
      expect(await rule(join(f.tmp, 'missing'))).toBe('no such file');
      expect(await rule(join(f.tmp, 'dir'))).toBe('a directory, not a file');
      expect(await rule(join(f.tmp, 'fifo'))).toBe('not a regular file');
      expect(await rule(socketPath)).toBe('not a regular file');
      const read = await readAttachment(join(f.tmp, 'big'), 'big', f.context);
      if (!read.ok) throw new Error(read.rule);
      try {
        // Hashed to its end in 1 MiB chunks and sent whole from offset 0: its size, its digest, its bytes.
        const sent: Buffer[] = [];
        for await (const chunk of read.file.bytes()) sent.push(Buffer.from(chunk));
        expect([read.file.name, read.file.size, read.file.sha256, sha(Buffer.concat(sent))]).toEqual([
          'big',
          25_000_001,
          sha(big),
          sha(big),
        ]);
      } finally {
        await read.file.close();
      }
    } finally {
      server.close();
    }
  });

  it('refuses a file swapped for a socket after its stat as not a regular file: the open fails with an error macOS gives only by number', async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'swapped.txt');
    await writeFile(path, 'x');
    const server = createServer();
    seam.before.set(`open ${path}`, async () => {
      await rm(path);
      await listenAt(server, path);
    });
    try {
      expect(await readAttachment(path, path, f.context)).toEqual({ ok: false, rule: 'not a regular file' });
    } finally {
      server.close();
    }
  });

  it('a line naming a FIFO, ~/.env and a regular file attaches only the regular file, and warns the other two with their rules, in order; the FIFO never blocks', async () => {
    const f = await fixtures();
    execFileSync('mkfifo', [join(f.tmp, 'fifo')]);
    await writeFile(join(f.home, '.env'), 'secret');
    expect(await f.attach(`${f.tmp}/fifo ~/.env ${f.tmp}/a.txt`)).toEqual([
      warned(`${f.tmp}/fifo`, 'not a regular file'),
      warned('~/.env', 'on the credential deny list (a file named .env)'),
      attached(`${f.tmp}/a.txt`, join(f.tmp, 'a.txt'), 'a.txt', 'A\n'),
    ]);
  });
});

describe('the read refuses a file that changes under it (R2; cleanup review round 2: R2-SECURITY-009, R2-COVERAGE-001)', () => {
  /** A harmless file to name, and the credential a swap would put in its place. */
  async function swapFixtures() {
    const f = await fixtures();
    const key = join(f.home, '.ssh', 'id_ed25519');
    await mkdir(join(f.home, '.ssh'));
    await writeFile(key, 'SECRET-KEY');
    const path = join(f.tmp, 'notes.txt');
    await writeFile(path, 'harmless');
    return { ...f, key, path };
  }

  it('a file swapped for a link to a credential after the deny check is refused by the lstat walk, never opened', async () => {
    const f = await swapFixtures();
    seam.after.set(`realpath ${f.path}`, async () => {
      await rm(f.path);
      await symlink(f.key, f.path);
    });
    expect(await readAttachment(f.path, 'notes.txt', f.context)).toEqual({
      ok: false,
      rule: 'changed while it was being opened',
    });
    expect(opened()).toEqual([]);
  });

  it('a folder on its path swapped for a link after the deny check is refused by the lstat walk, never opened', async () => {
    const f = await fixtures();
    for (const dir of ['proj', 'elsewhere']) {
      await mkdir(join(f.tmp, dir));
      await writeFile(join(f.tmp, dir, 'notes.txt'), dir);
    }
    const path = join(f.tmp, 'proj', 'notes.txt');
    seam.after.set(`realpath ${path}`, async () => {
      await rename(join(f.tmp, 'proj'), join(f.tmp, 'proj-was'));
      await symlink(join(f.tmp, 'elsewhere'), join(f.tmp, 'proj'));
    });
    expect(await readAttachment(path, 'proj/notes.txt', f.context)).toEqual({
      ok: false,
      rule: 'changed while it was being opened',
    });
    expect(opened()).toEqual([]);
  });

  it('a file swapped for a link after the walk is refused by the open itself (O_NOFOLLOW): the link is not followed', async () => {
    const f = await swapFixtures();
    // The link leads nowhere: followed, the open would fail as no such file.
    seam.before.set(`open ${f.path}`, async () => {
      await rm(f.path);
      await symlink(join(f.tmp, 'nowhere'), f.path);
    });
    expect(await readAttachment(f.path, 'notes.txt', f.context)).toEqual({
      ok: false,
      rule: 'changed while it was being opened',
    });
    expect(opened()).toEqual([]);
  });

  it('a file replaced by another between the walk and the open is refused (not the device and inode walked), its descriptor closed', async () => {
    const f = await swapFixtures();
    seam.before.set(`open ${f.path}`, async () => {
      await writeFile(join(f.tmp, 'other.txt'), 'other');
      await rename(join(f.tmp, 'other.txt'), f.path);
    });
    expect(await readAttachment(f.path, 'notes.txt', f.context)).toEqual({
      ok: false,
      rule: 'changed while it was being opened',
    });
    expect(opened()).toEqual([[f.path, READ_FLAGS, -1]]);
  });

  it('a file swapped for a FIFO between the walk and the open is refused as not a regular file, its descriptor closed', async () => {
    const f = await swapFixtures();
    seam.before.set(`open ${f.path}`, async () => {
      await rm(f.path);
      execFileSync('mkfifo', [f.path]);
    });
    expect(await readAttachment(f.path, 'notes.txt', f.context)).toEqual({ ok: false, rule: 'not a regular file' });
    expect(opened()).toEqual([[f.path, READ_FLAGS, -1]]);
  });

  it('a file removed after it was resolved is refused as no such file, never opened', async () => {
    const f = await swapFixtures();
    seam.after.set(`realpath ${f.path}`, () => rm(f.path));
    expect(await readAttachment(f.path, 'notes.txt', f.context)).toEqual({ ok: false, rule: 'no such file' });
    expect(opened()).toEqual([]);
  });

  it('a file grown past 25,000,000 bytes after its fstat is hashed to its end, its size the bytes read (2026-12-07: no largest size)', async () => {
    const f = await swapFixtures();
    const before = await readFile(f.path);
    const grown = Buffer.alloc(25_000_000, 7);
    seam.after.set(`fstat ${f.path}`, () => appendFile(f.path, grown));
    const read = await readAttachment(f.path, 'notes.txt', f.context);
    if (!read.ok) throw new Error(read.rule);
    await read.file.close();
    expect([read.file.size, read.file.sha256]).toEqual([
      before.length + 25_000_000,
      createHash('sha256')
        .update(Buffer.concat([before, grown]))
        .digest('hex'),
    ]);
    expect(opened()).toEqual([[f.path, READ_FLAGS, -1]]);
  });

  it("a file cut short after it was read sends only the bytes still there, then ends (the daemon's sha256 check refuses it)", async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'six.txt');
    await writeFile(path, 'ABCDEF');
    const read = await readAttachment(path, 'six.txt', f.context);
    if (!read.ok) throw new Error(read.rule);
    await truncate(path, 3);
    const parts: Buffer[] = [];
    for await (const chunk of read.file.bytes()) parts.push(Buffer.from(chunk));
    await read.file.close();
    expect({ size: read.file.size, sha256: read.file.sha256, sent: Buffer.concat(parts).toString() }).toEqual({
      size: 6,
      sha256: sha('ABCDEF'),
      sent: 'ABC',
    });
  });
});

describe('a path the user named is refused, never thrown (R2; cleanup review round 2: R2-DESIGN-028, R2-COVERAGE-001)', () => {
  it('a path past the length limit, as a file= value may name one, is refused as too long', async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'a'.repeat(300), 'b.txt');
    expect(await readAttachment(path, path, f.context)).toEqual({
      ok: false,
      rule: 'the path is too long (ENAMETOOLONG)',
    });
  });

  it('a file its user may not read is refused as cannot be read (EACCES), never opened', async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'locked.txt');
    await writeFile(path, 'locked');
    await chmod(path, 0o000);
    try {
      expect(await readAttachment(path, path, f.context)).toEqual({ ok: false, rule: 'cannot be read (EACCES)' });
      expect(opened()).toEqual([]);
    } finally {
      await chmod(path, 0o644);
    }
  });

  it('two links naming each other are refused as a link that does not resolve', async () => {
    const f = await fixtures();
    await symlink(join(f.tmp, 'loop-b'), join(f.tmp, 'loop-a'));
    await symlink(join(f.tmp, 'loop-a'), join(f.tmp, 'loop-b'));
    const path = join(f.tmp, 'loop-a');
    expect(await readAttachment(path, path, f.context)).toEqual({ ok: false, rule: 'a link that does not resolve' });
  });

  it('a file whose name holds a control character is refused by the name rule, never resolved', async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'bell\u0007.txt');
    await writeFile(path, 'ding');
    // Resolving it would run this hook, which the afterEach check then finds gone.
    const resolved = () => Promise.reject(new Error('resolved a file its name refuses'));
    seam.before.set(`realpath ${path}`, resolved);
    expect(await readAttachment(path, path, f.context)).toEqual({
      ok: false,
      rule: 'the name is "." or "..", or holds "/", NUL or another control character',
    });
    expect([...seam.before.keys()]).toEqual([`realpath ${path}`]);
    seam.before.clear();
  });

  it('an ASHA_HOME not made yet holds nothing to protect: a file elsewhere attaches', async () => {
    const f = await fixtures();
    const read = await readAttachment(join(f.tmp, 'a.txt'), '/tmp/a.txt', {
      ...f.context,
      ashaHome: join(f.home, 'not-made'),
    });
    if (!read.ok) throw new Error(read.rule);
    await read.file.close();
    expect([read.file.resolved, read.file.size, read.file.sha256]).toEqual([join(f.tmp, 'a.txt'), 2, sha('A\n')]);
  });

  it("any other error is a defect, thrown as it is: the file's realpath failing, and ASHA_HOME's", async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'a.txt');
    const ofFile = eio('realpath');
    seam.before.set(`realpath ${path}`, () => Promise.reject(ofFile));
    await expect(readAttachment(path, path, f.context)).rejects.toBe(ofFile);
    const ofHome = eio('realpath');
    seam.before.set(`realpath ${f.ashaHome}`, () => Promise.reject(ofHome));
    await expect(readAttachment(path, path, f.context)).rejects.toBe(ofHome);
    expect(opened()).toEqual([]);
  });
});

describe("a line's words that name nothing, or a file it cannot read (R1 rule 7, R2; cleanup review round 2: R2-DESIGN-028, R2-COVERAGE-001)", () => {
  it('a word holding a NUL, one past the length limit, one under a file and a link loop name nothing: each stays text, said nothing about', async () => {
    const f = await fixtures();
    await symlink(join(f.tmp, 'loop-b'), join(f.tmp, 'loop-a'));
    await symlink(join(f.tmp, 'loop-a'), join(f.tmp, 'loop-b'));
    const words = ['x/\u0000y', `${f.tmp}/${'a'.repeat(300)}/b`, `${f.tmp}/a.txt/x`, `${f.tmp}/loop-a`];
    expect(await f.attach(`see ${f.tmp}/a.txt and ${words.join(' ')}`)).toEqual([
      attached(`${f.tmp}/a.txt`, join(f.tmp, 'a.txt'), 'a.txt', 'A\n'),
    ]);
  });

  it('a word naming a file in a folder its user may not search warns cannot be read (EACCES)', async () => {
    const f = await fixtures();
    await mkdir(join(f.tmp, 'locked'));
    await writeFile(join(f.tmp, 'locked', 'f.txt'), 'f');
    await chmod(join(f.tmp, 'locked'), 0o000);
    try {
      expect(await f.attach(`see ${f.tmp}/locked/f.txt`)).toEqual([
        warned(`${f.tmp}/locked/f.txt`, 'cannot be read (EACCES)'),
      ]);
    } finally {
      await chmod(join(f.tmp, 'locked'), 0o755);
    }
  });

  it("a file removed between its word's stat and its resolution warns no such file, never opened", async () => {
    const f = await fixtures();
    const path = join(f.tmp, 'a.txt');
    seam.before.set(`realpath ${path}`, () => rm(path));
    expect(await f.attach(`see ${path}`)).toEqual([warned(path, 'no such file')]);
    expect(opened()).toEqual([]);
  });

  it('any other error is a defect, thrown as it is, and the files the line had opened are closed', async () => {
    const f = await fixtures();
    execFileSync('mkfifo', [join(f.tmp, 'fifo')]);
    await writeFile(join(f.tmp, 'b.txt'), 'B');
    const error = eio('stat');
    seam.before.set(`stat ${join(f.tmp, 'b.txt')}`, () => Promise.reject(error));
    await expect(lineAttachments(`${f.tmp}/a.txt ${f.tmp}/fifo ${f.tmp}/b.txt`, f.context)).rejects.toBe(error);
    expect(opened()).toEqual([[join(f.tmp, 'a.txt'), READ_FLAGS, -1]]);
  });
});

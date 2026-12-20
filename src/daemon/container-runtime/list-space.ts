// The one script that lists a channel's file space (docs/plans/archive/film-crew.md R32b), and the reader of what it prints.
//
// A space is measured by listing it, page by page, never by copying it. The script runs as root in a one-shot of the
// holder's image on the space's volume (ContainerRuntime.listSpace), invoked exactly as
// `node -e <LIST_SPACE_SCRIPT> -- /channel <after> <page>`: every argument after the `--`, so no name an agent chose is
// ever read as an option of node's own. It walks the space itself, one readdirSync a folder with names as bytes, skips
// and counts an entry that vanishes under it, counts a name that is not UTF-8 and never lists it, and prints metadata
// only — never a file's content.

/**
 * The script, exactly as docs/plans/archive/film-crew.md R32b words it (its sha256 is the plan's, asserted by
 * tests/unit/list-space.test.ts): one line a line, so a change to it is a change to one of these.
 */
export const LIST_SPACE_SCRIPT = [
  "const fs = require('node:fs');",
  "const [root, after = '', pageArg = '10000'] = process.argv.slice(1);",
  'const page = Number(pageArg);',
  "if (root === undefined || !Number.isInteger(page) || page < 1) throw new Error('usage: -- <root> <after> <page>');",
  "const utf8 = new TextDecoder('utf-8', { fatal: true });",
  "const gone = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';",
  "const kind = (s) => (s.isFile() ? 'file' : s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'link' : 'other');",
  'const lines = [];',
  'let vanished = 0, unnamed = 0, unnamedBytes = 0;',
  'const walk = (dir, rel, named) => {',
  '  let names;',
  '  try {',
  "    names = fs.readdirSync(dir, { encoding: 'buffer' });",
  '    if (!fs.lstatSync(dir).isDirectory()) { vanished += 1; return; }',
  '  } catch (e) { if (gone(e)) { vanished += 1; return; } throw e; }',
  '  for (const raw of names) {',
  "    const path = Buffer.concat([dir, Buffer.from('/'), raw]);",
  '    let stats;',
  '    try { stats = fs.lstatSync(path); } catch (e) { if (gone(e)) { vanished += 1; continue; } throw e; }',
  '    let name;',
  "    try { name = named ? (rel === '' ? '' : rel + '/') + utf8.decode(raw) : undefined; } catch { name = undefined; }",
  '    if (name === undefined) { unnamed += 1; if (stats.isFile()) unnamedBytes += stats.size; }',
  '    else lines.push([name, `${kind(stats)} ${String(stats.size)} ${String(stats.mtimeMs)} ${name}`]);',
  "    if (stats.isDirectory()) walk(path, name ?? '', name !== undefined);",
  '  }',
  '};',
  "walk(Buffer.from(root), '', true);",
  'lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));',
  'const rest = lines.filter(([name]) => name > after);',
  'const out = rest.slice(0, page).map(([, line]) => line);',
  'const volume = fs.statfsSync(root);',
  'out.push(`vanished ${String(vanished)}`, `unnamed ${String(unnamed)} ${String(unnamedBytes)}`,',
  "  `free ${String(volume.bavail * volume.bsize)} ${String(volume.blocks * volume.bsize)}`, rest.length > page ? 'more' : 'end');",
  "process.stdout.write(out.map((line) => `${line}\\0`).join(''));",
  '',
].join('\n');

/** The most entries one call lists (R32b): a page. */
export const LIST_PAGE_ENTRIES = 10_000;
/**
 * The most bytes of one page the daemon keeps (R32b): 10,000 entries at 4,200 bytes each, a name of up to 4,096 bytes
 * with its type, size and time. A page over it fails the listing, as a failed measure does.
 */
export const LIST_CAPTURE_BYTES = LIST_PAGE_ENTRIES * 4_200;

/** What the listing calls an entry: a regular file, a folder, a symbolic link, or anything else (a FIFO, a device). */
export type ListedKind = 'file' | 'dir' | 'link' | 'other';

/** One listed entry: its path below the space's root, its kind, its size in bytes and its `mtimeMs` at full precision. */
export interface ListedEntry {
  readonly kind: ListedKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly name: string;
}

/** One page as the script printed it: its entries, in code-unit order, and the walk's own figures. */
export interface ListingPage {
  readonly entries: readonly ListedEntry[];
  /** Entries that went while this walk read the space: skipped, and counted. */
  readonly vanished: number;
  /** Entries whose name is not UTF-8, of the whole space as this walk saw it: counted, never listed. */
  readonly unnamed: number;
  /** The bytes of the regular files among them. */
  readonly unnamedBytes: number;
  /** Free bytes and size of the disk the space is on — colima's one data disk, which every space and image shares. */
  readonly free: number;
  readonly volumeBytes: number;
  /** Whether entries remain after this page's last name. */
  readonly more: boolean;
}

const ENTRY_LINE = /^(file|dir|link|other) (\d+) (-?\d+(?:\.\d+)?(?:e[+-]?\d+)?) ([\s\S]+)$/;
const VANISHED_LINE = /^vanished (\d+)$/;
const UNNAMED_LINE = /^unnamed (\d+) (\d+)$/;
const FREE_LINE = /^free (\d+) (\d+)$/;
/** The four lines that end a page, after its entries: `vanished`, `unnamed`, `free`, then `more` or `end`. */
const TRAILER_LINES = 4;

/**
 * Reads one page of the script's output (R32b): NUL-terminated lines, `<type> <size> <mtimeMs> <name>` for each entry
 * — a name may hold spaces and newlines, never a NUL — then `vanished <n>`, `unnamed <n> <bytes>`,
 * `free <bytes> <volumeBytes>` and `more` or `end`. Anything else is not a page: its problem is answered, as data.
 */
export function parseListingPage(stdout: string): ListingPage | { readonly problem: string } {
  const lines = stdout.split('\0');
  if (lines.pop() !== '') return { problem: 'the listing does not end with a NUL: it was cut short' };
  if (lines.length < TRAILER_LINES)
    return { problem: `the listing has ${String(lines.length)} lines, not its four last` };
  const [vanishedLine, unnamedLine, freeLine, last] = lines.splice(-TRAILER_LINES) as [string, string, string, string];
  const vanished = VANISHED_LINE.exec(vanishedLine);
  const unnamed = UNNAMED_LINE.exec(unnamedLine);
  const free = FREE_LINE.exec(freeLine);
  if (vanished === null || unnamed === null || free === null || (last !== 'more' && last !== 'end'))
    return {
      problem: `the listing does not end vanished, unnamed, free, then more or end: ${JSON.stringify([vanishedLine, unnamedLine, freeLine, last].join(' | ').slice(0, 200))}`,
    };
  const entries: ListedEntry[] = [];
  for (const line of lines) {
    const entry = ENTRY_LINE.exec(line);
    if (entry === null)
      return { problem: `the listing holds a line that is no entry: ${JSON.stringify(line.slice(0, 200))}` };
    entries.push({
      kind: entry[1] as ListedKind,
      size: Number(entry[2]),
      mtimeMs: Number(entry[3]),
      name: entry[4] as string,
    });
  }
  return {
    entries,
    vanished: Number(vanished[1]),
    unnamed: Number(unnamed[1]),
    unnamedBytes: Number(unnamed[2]),
    free: Number(free[1]),
    volumeBytes: Number(free[2]),
    more: last === 'more',
  };
}

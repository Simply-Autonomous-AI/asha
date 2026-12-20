// The coding team's run record (docs/plans/archive/coding-team.md R21, A21's module half): the record's archive, out of the
// director's container through copyOut as one regular-file entry, read as a stream and refused whole unless every
// entry is a regular file or a folder with an anchored name, there are at most 10,000 entries and the sizes counted as
// they are read stay within 64 MiB; written with exclusive create under a run-unique temporary folder and renamed to
// record/ only once the whole archive has been read; report.html drawn there deterministically, every character of
// text it did not write escaped; and the runs' folders kept as R21 says. The director's pack of its record by the
// harness's one tar writer, read back by the daemon, and the team's reply's text (Answered 37).

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TEAM_RUNS_FOLDER } from '../../src/daemon/repo/copy-in.js';
import {
  keptBundles,
  keptResultsLine,
  pruneRecords,
  RECORD_FOLDER,
  RECORD_MAX_BYTES,
  RECORD_MAX_ENTRIES,
  RECORDS_KEPT,
  RecordRefused,
  renderReport,
  REPORT_FILE,
  REPORT_MAX_BYTES,
  takeRecord,
} from '../../src/daemon/repo/record.js';
import { packRecord } from '../../images/coding-team-director/src/record.js';
import { WorkspaceVolumes } from '../../src/daemon/workspace/volumes.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { drawing } from '../helpers/fakes.js';
import { harness, persistenceRoot } from '../helpers/persistence.js';
import { RECORD_LAYOUT, teamReplyText, type TeamReply } from '../../src/shared/coding-team-record.js';
import { RECORD_ARCHIVE } from '../../src/shared/repo.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

const MIB = 1024 * 1024;
/** A case that writes 10,000 folders or 64 MiB to the disk. */
const LARGE_MS = 60_000;

/** One ustar header, written field by field so a test can declare any name, type or size. */
function header(name: string, type: string, size: number, linkname = ''): Buffer {
  const h = Buffer.alloc(512);
  const octal = (value: number, offset: number, length: number): void => {
    h.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
  };
  h.write(name, 0, 100, 'utf8');
  octal(type === '5' ? 0o755 : 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

interface Spec {
  readonly name: string;
  readonly type?: string;
  readonly content?: Buffer;
  /** The size the header declares, when it is not the content's. */
  readonly declared?: number;
  readonly linkname?: string;
}

/** A tar of `entries`, each padded to the block, and its end marker. */
function tar(entries: readonly Spec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const content = e.content ?? Buffer.alloc(0);
    blocks.push(header(e.name, e.type ?? '0', e.declared ?? content.length, e.linkname));
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** The record's tar as copyOut hands it: one regular-file entry holding it. */
const outer = (record: Buffer, name = 'record.tar'): Buffer => tar([{ name, content: record }]);

async function* chunked(buffer: Buffer, size = 65_536): AsyncIterable<Uint8Array> {
  for (let at = 0; at < buffer.length; at += size) {
    await Promise.resolve();
    yield buffer.subarray(at, at + size);
  }
}

/** A run's folder under a fresh coding-team-runs/, holding base.bundle's sibling file so nothing else is assumed. */
function runFolder(): { readonly runs: string; readonly run: string } {
  const runs = mkdtempSync(join(tmpdir(), 'asha-coding-team-runs-'));
  const run = join(runs, 'run-1');
  mkdirSync(run);
  return { runs, run };
}

const FIELDS = { team: 'coding_team', run: '0123456789abcdef', delivery: 'run-1' };

/** The fixed set of files A21 names: a finding's text and a command's output each hold `<script>`. */
const FILES: Readonly<Record<string, string>> = {
  'task.md': 'Add an exported clamp(x, lo, hi).\n',
  'profile.json': '{"languages":["javascript"]}\n',
  'commands/001-test.json': '{"exit":1,"output":"<script>alert(1)</script> & \\"quoted\\" \'single\'"}\n',
  'round-1/code-review.json': '{"findings":[{"title":"<script>x</script>","line":3}]}\n',
  'round-1/verdicts.json': '[{"finding":"R1-STATIC-001","verdict":"confirmed"}]\n',
};

function recordTar(files: Readonly<Record<string, string>> = FILES): Buffer {
  return tar([
    { name: 'commands/', type: '5' },
    ...Object.entries(files).map(([name, text]) => ({ name, content: Buffer.from(text) })),
  ]);
}

/** Every path under `dir`, folders with a trailing slash, sorted. */
function listing(dir: string): readonly string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((d) => {
      const path = join(d.parentPath, d.name).slice(dir.length + 1);
      return d.isDirectory() ? `${path}/` : path;
    })
    .sort(byCodeUnit);
}

describe('the record (R21)', () => {
  it('takes every file of the record into record/, byte for byte, and draws report.html there, escaped', async () => {
    const { run } = runFolder();
    const logger = new RecordingLogger();
    const dir = await takeRecord({ archive: chunked(outer(recordTar()), 700), runDir: run, logger, ...FIELDS });
    expect(dir).toBe(join(run, RECORD_FOLDER));
    expect(listing(run)).toEqual([
      'record/',
      'record/commands/',
      'record/commands/001-test.json',
      'record/profile.json',
      'record/report.html',
      'record/round-1/',
      'record/round-1/code-review.json',
      'record/round-1/verdicts.json',
      'record/task.md',
    ]);
    for (const [name, text] of Object.entries(FILES)) expect(readFileSync(join(dir, name), 'utf8')).toBe(text);
    expect(readFileSync(join(dir, REPORT_FILE), 'utf8')).toBe(
      [
        '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Coding team run record</title>\n</head>\n<body>\n<h1>Coding team run record</h1>\n<ul>\n',
        '<li>commands/001-test.json</li>\n<li>profile.json</li>\n<li>round-1/code-review.json</li>\n<li>round-1/verdicts.json</li>\n<li>task.md</li>\n</ul>\n',
        '<h2>commands/001-test.json</h2>\n<pre>{&quot;exit&quot;:1,&quot;output&quot;:&quot;&lt;script&gt;alert(1)&lt;/script&gt; &amp; \\&quot;quoted\\&quot; &#39;single&#39;&quot;}\n</pre>\n',
        '<h2>profile.json</h2>\n<pre>{&quot;languages&quot;:[&quot;javascript&quot;]}\n</pre>\n',
        '<h2>round-1/code-review.json</h2>\n<pre>{&quot;findings&quot;:[{&quot;title&quot;:&quot;&lt;script&gt;x&lt;/script&gt;&quot;,&quot;line&quot;:3}]}\n</pre>\n',
        '<h2>round-1/verdicts.json</h2>\n<pre>[{&quot;finding&quot;:&quot;R1-STATIC-001&quot;,&quot;verdict&quot;:&quot;confirmed&quot;}]\n</pre>\n',
        '<h2>task.md</h2>\n<pre>Add an exported clamp(x, lo, hi).\n</pre>\n',
        '</body>\n</html>\n',
      ].join(''),
    );
    expect(logger.entries).toEqual([]);
  });

  it('draws a byte-identical report.html on two renders of the same files, whatever their times', async () => {
    const { run } = runFolder();
    const dir = await takeRecord({
      archive: chunked(outer(recordTar())),
      runDir: run,
      logger: new RecordingLogger(),
      ...FIELDS,
    });
    const first = readFileSync(join(dir, REPORT_FILE));
    utimesSync(join(dir, 'task.md'), new Date(1_000_000), new Date(1_000_000));
    expect(await renderReport(dir)).toEqual(first);
    expect(await renderReport(dir)).toEqual(first);
  });

  it('shows a control or format character, bidi controls among them, as visible text, and any other character outside the printable range as a numeric reference', async () => {
    const { run } = runFolder();
    const dir = await takeRecord({
      archive: chunked(outer(recordTar({ 'out.txt': 'a\u0007b\u202Ec\u200Bd\u00e9\u{1F600}\n\tz' }))),
      runDir: run,
      logger: new RecordingLogger(),
      ...FIELDS,
    });
    expect(readFileSync(join(dir, REPORT_FILE), 'utf8')).toContain(
      '<pre>a<mark>U+0007</mark>b<mark>U+202E</mark>c<mark>U+200B</mark>d&#xe9;&#x1f600;\n\tz</pre>',
    );
  });

  it(
    "bounds report.html at twice the record's 64 MiB, however far escaping grows the text, and says where it stops",
    async () => {
      expect(REPORT_MAX_BYTES).toBe(2 * RECORD_MAX_BYTES);
      const dir = mkdtempSync(join(tmpdir(), 'ct-report-'));
      // 17 MiB of bytes that are not UTF-8: each is drawn as &#xfffd;, eight bytes, 136 MiB in all.
      writeFileSync(join(dir, 'output.txt'), Buffer.alloc(17 * MIB, 0xff));
      const report = await renderReport(dir);
      const tail =
        "</pre>\n<p><strong>The report stops here: it is bounded at 134217728 bytes, twice the record's. Every file of the record is whole in this folder.</strong></p>\n</body>\n</html>\n";
      expect(report.length).toBeLessThanOrEqual(REPORT_MAX_BYTES);
      const head =
        '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Coding team run record</title>\n</head>\n<body>\n<h1>Coding team run record</h1>\n<ul>\n<li>output.txt</li>\n</ul>\n<h2>output.txt</h2>\n<pre>';
      // Every whole reference that fits below the bound less the end's bytes, and not one more.
      const shown = Math.floor((REPORT_MAX_BYTES - head.length - tail.length) / 8);
      const expected = Buffer.concat([Buffer.from(head), Buffer.alloc(shown * 8, '&#xfffd;'), Buffer.from(tail)]);
      // Buffer.equals, not toEqual: a diff of 128 MiB would not fit the worker's heap.
      expect([report.length, report.equals(expected)]).toEqual([expected.length, true]);
      expect((await renderReport(dir)).equals(report)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
    },
    LARGE_MS,
  );

  it('takes a file whose folders have no entries of their own', async () => {
    const { run } = runFolder();
    const dir = await takeRecord({
      archive: chunked(outer(tar([{ name: 'a/b/c.json', content: Buffer.from('{}') }]))),
      runDir: run,
      logger: new RecordingLogger(),
      ...FIELDS,
    });
    expect(readFileSync(join(dir, 'a/b/c.json'), 'utf8')).toBe('{}');
  });

  const hostile: readonly [string, Buffer, string, string?][] = [
    [
      '../x',
      outer(tar([{ name: '../x', content: Buffer.from('x') }])),
      'the record holds an entry named "../x", which its names rule refuses',
    ],
    [
      '/etc/x',
      outer(tar([{ name: '/etc/x', content: Buffer.from('x') }])),
      'the record holds an entry named "/etc/x", which its names rule refuses',
    ],
    [
      '.hidden',
      outer(tar([{ name: '.hidden', content: Buffer.from('x') }])),
      'the record holds an entry named ".hidden", which its names rule refuses',
    ],
    [
      'a component beginning with .',
      outer(tar([{ name: 'a/.git/config', content: Buffer.from('x') }])),
      'the record holds an entry named "a/.git/config", which its names rule refuses',
    ],
    [
      'an upper-case name',
      outer(tar([{ name: 'Task.md', content: Buffer.from('x') }])),
      'the record holds an entry named "Task.md", which its names rule refuses',
    ],
    [
      'a symbolic link',
      outer(tar([{ name: 'link', type: '2', linkname: '/director' }])),
      'the record holds "link", a symbolic link, not a regular file or a folder',
    ],
    [
      'a hard link',
      outer(
        tar([
          { name: 'a.txt', content: Buffer.from('a') },
          { name: 'b.txt', type: '1', linkname: 'a.txt' },
        ]),
      ),
      'the record holds "b.txt", a hard link, not a regular file or a folder',
    ],
    [
      'a FIFO',
      outer(tar([{ name: 'fifo', type: '6' }])),
      'the record holds "fifo", a FIFO, not a regular file or a folder',
    ],
    [
      '10,001 entries',
      outer(tar(Array.from({ length: RECORD_MAX_ENTRIES + 1 }, (_, i) => ({ name: `f${String(i)}`, type: '5' })))),
      'the record holds more than 10,000 entries',
    ],
    [
      'an entry declaring 65 MiB inside 1 MiB of transfer',
      outer(tar([{ name: 'big.txt', content: Buffer.alloc(MIB, 0x61), declared: 65 * MIB }])),
      'the record is larger than 64 MiB',
      `${String(65 * MIB)} bytes declared`,
    ],
    [
      'a name appearing twice',
      outer(
        tar([
          { name: 'a.txt', content: Buffer.from('a') },
          { name: 'a.txt', content: Buffer.from('b') },
        ]),
      ),
      'the record holds "a.txt" twice',
    ],
    [
      'a file under a name a file holds',
      outer(
        tar([
          { name: 'a', content: Buffer.from('a') },
          { name: 'a/b', content: Buffer.from('b') },
        ]),
      ),
      'the record holds "a/b" under a name that is not a folder',
    ],
    [
      'a report.html of its own',
      outer(tar([{ name: 'report.html', content: Buffer.from('<p>') }])),
      'the record holds "report.html", the name of the report the daemon draws',
    ],
    [
      'an archive of two entries',
      tar([
        { name: 'record.tar', content: recordTar() },
        { name: 'second.tar', content: recordTar() },
      ]),
      'the record must come out as one regular file',
      'second.tar',
    ],
    [
      'an archive whose one entry is a folder',
      tar([{ name: 'record/', type: '5' }]),
      'the record must come out as one regular file',
      'record/',
    ],
    [
      'a record whose own tar is cut short',
      outer(recordTar().subarray(0, 1024)),
      'the record is not well formed: the archive ends inside this entry',
      'at "task.md"',
    ],
    [
      'a record whose tar has no end marker',
      outer(recordTar().subarray(0, recordTar().length - 1024)),
      'the record is not well formed: the archive ends before its end marker',
      'at "(the archive\'s end)"',
    ],
    [
      'an empty stream',
      Buffer.alloc(0),
      'the record is not well formed: the archive ends before its end marker',
      'at "(the archive\'s end)"',
    ],
    ['an archive of no entry', tar([]), 'the record must come out as one regular file', 'the archive holds no entry'],
  ];

  it.each(hostile)(
    'refuses %s whole, logged repo.copy_out_refused, with nothing written outside the temporary folder',
    async (_, archive, reason, detail = '') => {
      const { run } = runFolder();
      writeFileSync(join(run, 'result.bundle'), 'kept');
      const logger = new RecordingLogger();
      const taking = takeRecord({ archive: chunked(archive), runDir: run, logger, ...FIELDS });
      await expect(taking).rejects.toThrow(RecordRefused);
      await expect(taking).rejects.toMatchObject({ reason });
      expect(listing(run)).toEqual(['result.bundle']);
      expect(logger.entries).toEqual([
        {
          level: 'warn',
          event: 'repo.copy_out_refused',
          fields: { ...FIELDS, reason, detail },
        },
      ]);
    },
    LARGE_MS,
  );

  it(
    'refuses an archive of 64 MiB plus one byte, and takes one of 64 MiB less its headers',
    async () => {
      const over = runFolder();
      const logger = new RecordingLogger();
      const big = Buffer.alloc(RECORD_MAX_BYTES + 1);
      await expect(
        takeRecord({ archive: chunked(outer(big)), runDir: over.run, logger, ...FIELDS }),
      ).rejects.toMatchObject({ reason: 'the record is larger than 64 MiB' });
      expect(listing(over.run)).toEqual([]);
      expect(logger.events('warn')).toEqual(['repo.copy_out_refused']);

      const at = runFolder();
      const inner = tar([{ name: 'output.txt', content: Buffer.alloc(RECORD_MAX_BYTES - 1536, 0x61) }]);
      expect(inner).toHaveLength(RECORD_MAX_BYTES);
      const dir = await takeRecord({ archive: chunked(outer(inner)), runDir: at.run, logger, ...FIELDS });
      expect(readFileSync(join(dir, 'output.txt'))).toHaveLength(RECORD_MAX_BYTES - 1536);
      // The run's temporary folder is removed when the run ends (run-temp.ts); these two hold 64 MiB, so go now.
      for (const runs of [over.runs, at.runs]) rmSync(runs, { recursive: true, force: true });
    },
    LARGE_MS,
  );

  it('throws, and leaves record/ as it was, when the run already has a record', async () => {
    const { run } = runFolder();
    mkdirSync(join(run, RECORD_FOLDER));
    writeFileSync(join(run, RECORD_FOLDER, 'task.md'), 'first');
    await expect(
      takeRecord({ archive: chunked(outer(recordTar())), runDir: run, logger: new RecordingLogger(), ...FIELDS }),
    ).rejects.toThrow(`${join(run, RECORD_FOLDER)} exists: a run has one record`);
    expect(listing(run)).toEqual(['record/', 'record/task.md']);
  });
});

describe("the runs' folders (R21's retention)", () => {
  /** A finished run's folder, holding a record and, when `bundle`, result.bundle of `bytes`; its mtime `at` seconds. */
  function finished(runs: string, name: string, at: number, bundle = 0): string {
    const dir = join(runs, name);
    mkdirSync(join(dir, RECORD_FOLDER), { recursive: true });
    writeFileSync(join(dir, RECORD_FOLDER, 'task.md'), 'task');
    if (bundle > 0) writeFileSync(join(dir, 'result.bundle'), Buffer.alloc(bundle));
    utimesSync(dir, at, at);
    return dir;
  }

  it('keeps the 20 newest records holding no result.bundle, every one holding it, and a running one', async () => {
    expect(RECORDS_KEPT).toBe(20);
    const runs = mkdtempSync(join(tmpdir(), 'asha-coding-team-runs-'));
    for (let i = 0; i < 21; i += 1) finished(runs, `run-${String(i).padStart(2, '0')}`, 1_000 + i);
    finished(runs, 'run-bundle', 10, 300);
    mkdirSync(join(runs, 'run-running'));
    writeFileSync(join(runs, 'run-running', 'base.bundle'), 'base');
    utimesSync(join(runs, 'run-running'), 1, 1);
    writeFileSync(join(runs, 'stray-file'), '');
    expect(await pruneRecords(runs)).toEqual([join(runs, 'run-00')]);
    expect(existsSync(join(runs, 'run-00'))).toBe(false);
    expect(existsSync(join(runs, 'run-01'))).toBe(true);
    expect(existsSync(join(runs, 'run-bundle', 'result.bundle'))).toBe(true);
    expect(existsSync(join(runs, 'run-running', 'base.bundle'))).toBe(true);
    expect(existsSync(join(runs, 'stray-file'))).toBe(true);
  });

  it('breaks a tie in time by name, the later name the newer', async () => {
    const runs = mkdtempSync(join(tmpdir(), 'asha-coding-team-runs-'));
    for (const name of ['a', 'b', 'c']) finished(runs, name, 5_000);
    expect(await pruneRecords(runs, 2)).toEqual([join(runs, 'a')]);
  });

  it("counts the records holding result.bundle and every regular file's size under them, for the launch's line", async () => {
    const runs = mkdtempSync(join(tmpdir(), 'asha-coding-team-runs-'));
    finished(runs, 'plain', 1);
    finished(runs, 'one', 2, 300);
    finished(runs, 'two', 3, 1_000);
    expect(await keptBundles(runs)).toEqual({ count: 2, bytes: 300 + 4 + 1_000 + 4 });
  });

  it('reads a folder not yet made as no records', async () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'asha-coding-team-runs-')), 'coding-team-runs');
    expect(await pruneRecords(missing)).toEqual([]);
    expect(await keptBundles(missing)).toEqual({ count: 0, bytes: 0 });
  });
});

/** A director's record folder holding `files`, each path relative to it. */
function directorRecord(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'asha-director-record-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** The layout's files of a run with no install (Answered 37). */
const LAID_OUT: Readonly<Record<string, string>> = {
  [RECORD_LAYOUT.task]: 'sum([]) must be 0\n',
  [RECORD_LAYOUT.result]: 'accepted: converged\n',
  [RECORD_LAYOUT.profile]: '{"languages":["javascript"]}\n',
  [RECORD_LAYOUT.manifest]: '{"entries":[],"sha256":"x","bytes":0}\n',
  'commands/001-test.json': '{"exit":0}\n',
  'commands/001-test.out': '# pass 3\n',
  'rules/1.txt': 'Every exported function has a JSDoc comment.\n',
  'rules/index.json': '[{"n":1,"path":"AGENTS.md"}]\n',
};

describe("the director's pack (R21, Answered 37)", () => {
  it('packs its record as one tar at /result/record.tar that the daemon takes whole, file for file', async () => {
    expect(RECORD_ARCHIVE).toBe('/result/record.tar');
    const dir = directorRecord(LAID_OUT);
    const archive = join(mkdtempSync(join(tmpdir(), 'asha-director-result-')), 'record.tar');
    await packRecord(dir, archive);
    expect(statSync(archive).mode & 0o777).toBe(0o400);
    const { run } = runFolder();
    const logger = new RecordingLogger();
    const taken = await takeRecord({ archive: chunked(outer(readFileSync(archive))), runDir: run, logger, ...FIELDS });
    expect(listing(taken)).toEqual([
      'commands/',
      'commands/001-test.json',
      'commands/001-test.out',
      'install/',
      'install/manifest.json',
      'profile.json',
      REPORT_FILE,
      'result.txt',
      'rules/',
      'rules/1.txt',
      'rules/index.json',
      'task.txt',
    ]);
    for (const [name, text] of Object.entries(LAID_OUT)) expect(readFileSync(join(taken, name), 'utf8')).toBe(text);
    expect(logger.entries).toEqual([]);
  });

  it("packs the same record to the same bytes, whatever its files' times", async () => {
    const dir = directorRecord(LAID_OUT);
    const out = mkdtempSync(join(tmpdir(), 'asha-director-result-'));
    await packRecord(dir, join(out, 'a.tar'));
    utimesSync(join(dir, RECORD_LAYOUT.task), 1, 1);
    await packRecord(dir, join(out, 'b.tar'));
    expect(readFileSync(join(out, 'b.tar')).equals(readFileSync(join(out, 'a.tar')))).toBe(true);
  });

  it('never writes over an archive that exists', async () => {
    const dir = directorRecord(LAID_OUT);
    const archive = join(mkdtempSync(join(tmpdir(), 'asha-director-result-')), 'record.tar');
    writeFileSync(archive, 'earlier');
    await expect(packRecord(dir, archive)).rejects.toThrow(/EEXIST/u);
    expect(readFileSync(archive, 'utf8')).toBe('earlier');
  });

  it.each([
    [
      'a name its rule refuses',
      { 'rules/AGENTS.md': 'x' },
      'the director\'s record holds "rules/AGENTS.md", which R21\'s names rule refuses',
    ],
    [
      'a name beginning with a dot',
      { '.hidden': 'x' },
      'the director\'s record holds ".hidden", which R21\'s names rule refuses',
    ],
  ])('throws, writing nothing, for %s', async (_case, files, message) => {
    const dir = directorRecord({ ...LAID_OUT, ...files });
    const archive = join(mkdtempSync(join(tmpdir(), 'asha-director-result-')), 'record.tar');
    await expect(packRecord(dir, archive)).rejects.toThrow(message);
    expect(existsSync(archive)).toBe(false);
  });

  it('throws, writing nothing, for a symbolic link in the record', async () => {
    const dir = directorRecord(LAID_OUT);
    symlinkSync('/director', join(dir, 'link'));
    const archive = join(mkdtempSync(join(tmpdir(), 'asha-director-result-')), 'record.tar');
    await expect(packRecord(dir, archive)).rejects.toThrow(
      'the director\'s record holds "link", which is no regular file or folder',
    );
    expect(existsSync(archive)).toBe(false);
  });

  it(
    'throws, writing nothing, for a record whose tar would pass 64 MiB, and packs one whose tar is 64 MiB exactly',
    async () => {
      const dir = directorRecord({});
      // One file's header, its bytes and the end's two blocks: the tar is the daemon's bound exactly.
      const atBound = RECORD_MAX_BYTES - 512 - 1024;
      writeFileSync(join(dir, 'big.out'), '');
      truncateSync(join(dir, 'big.out'), atBound + 1);
      const out = mkdtempSync(join(tmpdir(), 'asha-director-result-'));
      await expect(packRecord(dir, join(out, 'over.tar'))).rejects.toThrow(
        `the director's record packs to ${String(RECORD_MAX_BYTES + 512)} bytes of tar, more than 64 MiB`,
      );
      expect(existsSync(join(out, 'over.tar'))).toBe(false);
      truncateSync(join(dir, 'big.out'), atBound);
      await packRecord(dir, join(out, 'at.tar'));
      expect(statSync(join(out, 'at.tar')).size).toBe(RECORD_MAX_BYTES);
    },
    LARGE_MS,
  );

  it(
    'throws, writing nothing, for a record of more than 10,000 entries',
    async () => {
      const dir = directorRecord({});
      for (let i = 0; i < RECORD_MAX_ENTRIES; i += 1) mkdirSync(join(dir, `d${String(i)}`));
      const out = mkdtempSync(join(tmpdir(), 'asha-director-result-'));
      await packRecord(dir, join(out, 'at.tar'));
      mkdirSync(join(dir, 'one-more'));
      await expect(packRecord(dir, join(out, 'over.tar'))).rejects.toThrow(
        "the director's record holds 10001 entries, more than 10,000",
      );
      expect(existsSync(join(out, 'over.tar'))).toBe(false);
    },
    LARGE_MS,
  );
});

const REPLY: TeamReply = {
  result: 'accepted: converged with 1 lows listed',
  commits: [
    { sha: '1111111', subject: 'tester: tests for the task' },
    { sha: '2222222', subject: 'coder: the change' },
  ],
  outcome: { kind: 'fast-forwarded', base: 'aaaaaaa', tip: '2222222', commits: 2 },
  findings: [
    { severity: 'medium', file: 'src/index.js', line: 12, title: 'sum has no JSDoc comment' },
    { severity: 'low', file: 'test/index.test.js', line: null, title: 'a test name is vague' },
    { severity: 'low', file: '', line: null, title: 'the review found the coverage report hard to read' },
  ],
  record: '/home/u/.asha/coding-team-runs/0123456789abcdef/record',
};

describe("the team's reply (R21, Answered 37)", () => {
  it('carries the result line, the commits, the fast-forward, every listed finding with its file and line, and the report', () => {
    expect(teamReplyText(REPLY)).toBe(
      [
        'accepted: converged with 1 lows listed',
        '',
        'Commits made:',
        '- 1111111 tester: tests for the task',
        '- 2222222 coder: the change',
        '',
        'Fast-forwarded the branch from aaaaaaa to 2222222 (2 commits).',
        'Review these commits before you run anything in the folder; `git reset --keep aaaaaaa` undoes them.',
        '',
        'Findings listed:',
        '- medium src/index.js:12: sum has no JSDoc comment',
        '- low test/index.test.js: a test name is vague',
        '- low the review as a whole: the review found the coverage report hard to read',
        '',
        'The report: /home/u/.asha/coding-team-runs/0123456789abcdef/record/report.html',
      ].join('\n'),
    );
  });

  it("says a kept result's run folder is the user's to delete, after its flagged paths and next step", () => {
    const text = teamReplyText({
      ...REPLY,
      result: 'not accepted: blocked: coder: the task contradicts itself',
      outcome: {
        kind: 'kept',
        reason: 'not accepted: blocked: coder: the task contradicts itself',
        bundle: '/home/u/.asha/coding-team-runs/0123456789abcdef/result.bundle',
        nextStep: 'git pull --ff-only /home/u/.asha/coding-team-runs/0123456789abcdef/result.bundle main',
        flagged: [{ path: 'AGENTS.md', reason: 'a repository rule file the profile names' }],
      },
      findings: [],
    });
    expect(text).toBe(
      [
        'not accepted: blocked: coder: the task contradicts itself',
        '',
        'Commits made:',
        '- 1111111 tester: tests for the task',
        '- 2222222 coder: the change',
        '',
        'Read these before you apply it: another program may run them:',
        '- AGENTS.md: a repository rule file the profile names',
        '',
        'Kept outside the repository: not accepted: blocked: coder: the task contradicts itself.',
        'The result: /home/u/.asha/coding-team-runs/0123456789abcdef/result.bundle',
        'Next step: git pull --ff-only /home/u/.asha/coding-team-runs/0123456789abcdef/result.bundle main',
        "This run's folder, /home/u/.asha/coding-team-runs/0123456789abcdef, holds the result: it is yours to delete; asha never deletes it.",
        '',
        'Findings listed: none.',
        '',
        'The report: /home/u/.asha/coding-team-runs/0123456789abcdef/record/report.html',
      ].join('\n'),
    );
  });

  it("carries the copy-out's refusal line alone when the daemon refused the copy-out and kept no record", () => {
    expect(
      teamReplyText({
        result: 'not accepted: copy-out refused: the result holds installed package files',
        commits: [],
        outcome: null,
        findings: [],
        record: null,
      }),
    ).toBe(
      [
        'not accepted: copy-out refused: the result holds installed package files',
        '',
        'Commits made: none.',
        '',
        'Findings listed: none.',
      ].join('\n'),
    );
  });
});

// R21's launch line, A21's last clause: a launch of a workspace team says how many records hold result.bundle and
// their total size, as the `kept_results` phase, which the CLI prints on stderr with or without --verbose.
describe("the launch's line of the records holding result.bundle (R21, A21)", { timeout: 30_000 }, () => {
  const lead = JSON.stringify({ ...FIXTURE_RECIPE, id: 'lead', messageTimeoutMs: 120_000 });
  const TEAMS = {
    'teams/coders/team.json': JSON.stringify({
      id: 'coders',
      description: 'Codes in a workspace.',
      entry: 'lead',
      workspace: { path: '/repo' },
      members: [{ name: 'lead', recipe: 'lead.json', workspace: 'read-write' }],
    }),
    'teams/coders/lead.json': lead,
    'teams/plain/team.json': JSON.stringify({
      id: 'plain',
      description: 'No workspace.',
      entry: 'lead',
      members: [{ name: 'lead', recipe: 'lead.json' }],
    }),
    'teams/plain/lead.json': lead,
  };

  it('says the count and the total size in bytes and MiB, and none when no record holds one', () => {
    expect(keptResultsLine('/h/coding-team-runs', { count: 2, bytes: 3 * 2 ** 20 + 2 ** 19 })).toBe(
      "2 records under /h/coding-team-runs hold a result.bundle, 3670016 bytes (3.5 MiB) in all; delete a record's folder to free its space",
    );
    expect(keptResultsLine('/h/coding-team-runs', { count: 1, bytes: 12 })).toBe(
      "1 record under /h/coding-team-runs holds a result.bundle, 12 bytes (0.0 MiB) in all; delete a record's folder to free its space",
    );
    expect(keptResultsLine('/h/coding-team-runs', { count: 0, bytes: 0 })).toBe(
      'no record under /h/coding-team-runs holds a result.bundle',
    );
  });

  it("prints the line at a workspace team's launch, before its first member, and none for a team with no workspace", async () => {
    const h = await harness({
      root: await persistenceRoot(TEAMS),
      workspaces: (runtime, logger) =>
        new WorkspaceVolumes({
          runtime,
          logger,
          homeId: 'abcd1234',
          random: drawing('0123456789abcdef', 'f'.repeat(16)),
        }),
    });
    try {
      const runs = join(h.home, TEAM_RUNS_FOLDER);
      for (const [name, bytes] of [
        ['a', 100],
        ['b', 0],
        ['c', 200],
      ] as const) {
        mkdirSync(join(runs, name, RECORD_FOLDER), { recursive: true });
        writeFileSync(join(runs, name, RECORD_FOLDER, 'task.md'), 'task');
        if (bytes > 0) writeFileSync(join(runs, name, 'result.bundle'), Buffer.alloc(bytes));
      }
      const line = keptResultsLine(runs, { count: 2, bytes: 100 + 4 + 200 + 4 });
      await h.supervisor.launchTeam('coders', h.main, h.teamSink);
      const kept = h.reports.filter((r) => r.startsWith('phase kept_results '));
      expect(kept).toEqual([`phase kept_results ${line}`]);
      expect(h.reports.indexOf(kept[0] ?? '')).toBeLessThan(h.reports.findIndex((r) => r.startsWith('member ')));
      await h.supervisor.stopChannel('main', 'cli', () => undefined);
      h.reports.length = 0;
      await h.supervisor.launchTeam('plain', h.main, h.teamSink);
      expect(h.reports.filter((r) => r.startsWith('phase kept_results '))).toEqual([]);
    } finally {
      await h.supervisor.stopAll('the test is over');
    }
  });
});

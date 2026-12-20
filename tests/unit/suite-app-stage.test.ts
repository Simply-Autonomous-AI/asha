// The stage suite's stub team (the web repository's plan stage-e2e.md, R12; step 3), without a daemon: the pack
// modules/suite_app_stage as the repo's own parser reads it, its job script run by the host's Python 3.14 with its
// sleep counted rather than waited, the member's turn (images/suite-app-stage/src/stage.ts) over fakes, every call
// compared whole and in order; the placement over modules/image_generation in a copy of the tree
// (tools/stage-e2e/place-stub.mts) is in the internal twin, tests/unit/suite-app-stage-tree.test.ts. The relay's
// integration test that runs the stub through a real daemon, tests/integration/cloud-relay-paths.test.ts, is internal
// too: the public export leaves it out with the pack (debt D355).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import type { AgentJobs, JobView } from '../../src/agent-sdk/jobs.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { lockLicencesProblem, parseLock } from '../../src/shared/python-lock.js';
import {
  EDIT_COMMAND,
  EDIT_WAITS,
  EDITED_FILE,
  JOB_WAIT_MS,
  STAGE_PICTURE,
  STAGE_PICTURE_FILE,
  STAGE_TEXT,
  STAGE_TEXT_FILE,
  packOf,
  stageTurn,
  type StageTurn,
} from '../../images/suite-app-stage/src/stage.js';
import { hostPython314 } from '../helpers/host-platform.js';
import { noisePng, pngChunk } from '../helpers/real-png.js';
import { STAGE_PLACED_ID, STAGE_STUB_ID } from '../helpers/stage-stub.js';

const run = promisify(execFile);
const REPO = join(import.meta.dirname, '..', '..');
/**
 * The stub's id and the pack it stands in for, whose commands the member's turn is granted (tools/stage-e2e/place-stub.mts,
 * which the public export leaves out with the pack: its internal twin, suite-app-stage-tree.test.ts, places it and
 * asserts these ids equal its own).
 */
const STUB_ID = STAGE_STUB_ID;
const PLACED_ID = STAGE_PLACED_ID;
const PACK_DIR = join(REPO, 'modules', STUB_ID);
const JOB_PY = join(PACK_DIR, 'python', 'jobs', 'job.py');
const ID = '5c0ffee15ba5e000';
/** The repo's own Python coverage recorder, and where this file's job runs append what they reached. */
const COVER = join(REPO, 'tests', 'unit', 'fixtures', 'py-cover.py');
const COVER_DATA = join(mkdtempSync(join(tmpdir(), 'asha-suite-app-stage-cover-')), 'job.jsonl');
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const json = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Every file under `dir`, relative to it, in code-unit order. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort(byCodeUnit);
}

/** The job's settings, ok and fail alike: no GPU, not resumable, the least room. */
const JOB = { gpu: false, resumable: false, diskGiB: 0, floorGiB: 1, peakGiB: 0.5 };
/** The edit's: a gibibyte of disk for its copy of the picture. */
const EDIT_JOB = { ...JOB, diskGiB: 1 };
/** The edit's arguments, as the real pack's `edit` names its picture and instruction (modules/image_generation). */
const EDIT_ARGUMENTS = {
  image: {
    type: 'path',
    mode: 'read',
    recursive: false,
    description: 'The image to edit: a PNG or JPEG the user attached, /channel/upload-<16 hex>/<name>',
  },
  instruction: {
    type: 'string',
    pattern: '^[^-][\\s\\S]{0,1999}$',
    description: 'What to change, 1 to 2,000 characters, as the person typed it',
  },
  out: {
    type: 'path',
    mode: 'write',
    recursive: false,
    description: "The folder edited.png goes in: /channel/edit-<the first 16 hex of the image's sha256>",
  },
};

describe('modules/suite_app_stage: the pack (R12)', () => {
  it('parses as one job-only host environment with three jobs, ok, fail and edit, and no app; its files map is exactly its files', async () => {
    const manifest = parseModuleManifest(await json(join(PACK_DIR, 'module.json')), 'module.json', STUB_ID);
    if (manifest.kind !== 'TeamPack') throw new Error(`${STUB_ID} is a ${manifest.kind}`);
    expect(manifest.python).toEqual([
      {
        id: 'jobs',
        mode: 'host',
        python: '3.14',
        lock: 'python/jobs/requirements.lock',
        licences: 'python/jobs/licences.json',
        job: { entry: 'python/jobs/job.py' },
      },
    ]);
    expect(manifest.commands.map((c) => [c.name, c.env, c.timeoutMs, c.job, c.arguments, c.required])).toEqual([
      ['ok', 'jobs', 60_000, JOB, {}, []],
      ['fail', 'jobs', 60_000, JOB, {}, []],
      ['edit', 'jobs', 120_000, EDIT_JOB, EDIT_ARGUMENTS, ['image', 'instruction', 'out']],
    ]);
    expect([manifest.app, manifest.hosts, manifest.secrets]).toEqual([undefined, [], []]);
    // The pack's files as git has them, tracked or new but never ignored, so a stray __pycache__ another process left
    // there is not read as the pack's (the short unit-test review of c7f0edae9, R1-REL-001); each difference named.
    const listed = (
      await run('git', ['-C', PACK_DIR, 'ls-files', '--cached', '--others', '--exclude-standard', '--full-name'], {
        timeout: 30_000,
      })
    ).stdout
      .split('\n')
      .filter((path) => path !== '')
      .map((path) => relative(join('modules', STUB_ID), path));
    const onDisk = [...new Set(listed)].filter((path) => path !== 'module.json').sort(byCodeUnit);
    const named = Object.keys(manifest.files);
    expect({
      unlisted: onDisk.filter((path) => !named.includes(path)),
      missing: named.filter((path) => !onDisk.includes(path)),
      order: named,
    }).toEqual({ unlisted: [], missing: [], order: onDisk });
    const hashes = await Promise.all(onDisk.map(async (path) => sha256(await readFile(join(PACK_DIR, path)))));
    expect(Object.values(manifest.files)).toEqual(hashes);
  });

  it('pins nothing: its lock holds no package and its licences none', async () => {
    const lock = await readFile(join(PACK_DIR, 'python', 'jobs', 'requirements.lock'), 'utf8');
    const licences: unknown = JSON.parse(await readFile(join(PACK_DIR, 'python', 'jobs', 'licences.json'), 'utf8'));
    expect([parseLock(lock), licences, lockLicencesProblem([], licences)]).toEqual([
      { distributions: [] },
      [],
      undefined,
    ]);
  });

  it('is one member, stage, on the test-only scripted image, granted ok, fail and edit, naming no model (stage-e2e G3)', async () => {
    // Whole, but for each description's words (R1-ASR-002): the timeouts the edit's waits rely on are held too.
    const { description: teamWords, ...team } = await json(join(PACK_DIR, 'team.json'));
    expect([typeof teamWords, team]).toEqual([
      'string',
      {
        id: STUB_ID,
        entry: 'stage',
        persist: ['files'],
        evict: 'oldest',
        members: [{ name: 'stage', recipe: 'stage.json' }],
      },
    ]);
    const { description: recipeWords, ...recipe } = await json(join(PACK_DIR, 'stage.json'));
    expect([typeof recipeWords, recipe]).toEqual([
      'string',
      {
        id: 'stage',
        image: 'suite-app-stage',
        prompt: "you run the stage stub's turn exactly as your image's script does — no model call.",
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 4_565_000,
        chat: { temperature: 0 },
        tools: ['reply_with_files'],
        modules: ['suite_app_stage/ok', 'suite_app_stage/fail', 'suite_app_stage/edit'],
      },
    ]);
    expect(await json(join(REPO, 'images', 'suite-app-stage', 'image.json'))).toEqual({ tools: [], scripted: true });
  });
});

/**
 * Runs job.py as R17 runs it, in a fresh job folder, with time.sleep counted and not waited; `prepare` fills the folder
 * first, as the daemon's start writes args.json and copies the read set into in/.
 */
async function runJob(
  command: 'ok' | 'fail' | 'edit',
  prepare: (dir: string) => Promise<void> = () => Promise.resolve(),
): Promise<{ dir: string; code: number; stderr: string[]; sleeps: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-suite-app-stage-'));
  made.push(dir);
  await prepare(dir);
  // Under the repo's own coverage recorder (tests/unit/fixtures/py-cover.py; the short unit-test review of c7f0edae9,
  // R1-COV-001): each run appends what it reached in job.py to COVER_DATA, which the block's afterAll reports.
  const script = [
    'import importlib.util, json, sys',
    `cover_spec = importlib.util.spec_from_file_location("py_cover", ${JSON.stringify(COVER)})`,
    'cover = importlib.util.module_from_spec(cover_spec); cover_spec.loader.exec_module(cover)',
    `with cover.recording({${JSON.stringify(JOB_PY)}: ${JSON.stringify(COVER_DATA)}}):`,
    `    spec = importlib.util.spec_from_file_location("job", ${JSON.stringify(JOB_PY)})`,
    '    job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)',
    '    sleeps = []',
    '    job.time.sleep = sleeps.append',
    '    code = job.main(sys.argv[1:])',
    'print(json.dumps({"code": code, "sleeps": sleeps}))',
  ].join('\n');
  const { stdout, stderr } = await run(
    hostPython314(),
    ['-I', '-B', '-c', script, '--job', ID, '--command', command, '--dir', dir, '--attempt', '1'],
    { timeout: 30_000 },
  );
  const { code, sleeps } = JSON.parse(stdout) as { code: number; sleeps: number[] };
  return { dir, code, stderr: stderr.trimEnd().split('\n'), sleeps };
}

const STEP_LINES = ['jobs server: step 1/3', 'jobs server: step 2/3', 'jobs server: step 3/3'];

const INSTRUCTION = 'make the sky green';
/** A PNG of 40 by 24 pixels of noise: its edit is 2 by 1 (a sixteenth, rounded down). */
const PICTURE = noisePng(40, 24, 0x5eed);
/** A JPEG's structure as the edit reads it: SOI, a JFIF APP0, a baseline frame header of 640 by 480, a scan, EOI. */
const JPEG = Buffer.concat([
  Buffer.from('ffd8', 'hex'),
  Buffer.from('ffe000104a46494600010100000100010000', 'hex'),
  Buffer.from('ffc0001108', 'hex'),
  Buffer.from([0x01, 0xe0, 0x02, 0x80]),
  Buffer.from('03012200021101031101', 'hex'),
  Buffer.from('ffda000c03010002110311003f00', 'hex'),
  Buffer.from('d2cf20', 'hex'),
  Buffer.from('ffd9', 'hex'),
]);

/** An edit's job folder: args.json naming the picture in in/ and the folder out/edit, as the daemon's start maps them. */
function editFolder(picture: Buffer, name = 'stage.png'): (dir: string) => Promise<void> {
  return async (dir) => {
    const image = join(dir, 'in', 'channel', 'upload-0123456789abcdef', name);
    await mkdir(join(dir, 'in', 'channel', 'upload-0123456789abcdef'), { recursive: true });
    await writeFile(image, picture);
    await writeFile(
      join(dir, 'args.json'),
      JSON.stringify({ image, instruction: INSTRUCTION, out: join(dir, 'out', 'edit') }),
    );
  };
}

/** An edited picture as the tests compare it: its chunks' types, its IHDR's data and its rows, in hex. */
const editedParts = (png: Buffer): [string[], string, string] => {
  const parts = pngParts(png);
  return [parts.types, parts.header.toString('hex'), parts.rows.toString('hex')];
};

/** A PNG's chunks by type, and its image data inflated. */
function pngParts(png: Buffer): { readonly types: string[]; readonly header: Buffer; readonly rows: Buffer } {
  const types: string[] = [];
  const data: Buffer[] = [];
  let header: Buffer = Buffer.alloc(0);
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    types.push(type);
    if (type === 'IHDR') header = body;
    if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  return { types, header, rows: inflateSync(Buffer.concat(data)) };
}

/** What py-cover.py's report says of job.py under the runs recorded in COVER_DATA. */
interface Coverage {
  readonly lines: { readonly total: number; readonly covered: number; readonly missing: readonly number[] };
  readonly branches: { readonly total: number; readonly covered: number; readonly missing: readonly string[] };
}

/** A test or a describe of this file, as vitest gives it to a hook: whether each test passed. */
interface Ran {
  readonly type: string;
  readonly result?: { readonly state: string };
  readonly tasks?: readonly Ran[];
}
const testsOf = (block: Ran): readonly Ran[] =>
  (block.tasks ?? []).flatMap((task) => (task.type === 'suite' ? testsOf(task) : [task]));

describe('job.py, run as R17 runs it (S10, S13)', () => {
  // job.py's line and branch coverage over every run of this block (R1-COV-001, R1-COV-003), held to the reviews' bar
  // (95 % of lines, 75 % of branches: sdlc/README.md) when every test of the block ran and passed: a filtered or failed
  // run reaches less of it and says nothing of the bar. The block, read from any one test: its describe's parent.
  let block: Ran | undefined;
  afterEach(({ task }) => {
    block = task.suite?.suite ?? block;
  });
  afterAll(async () => {
    const whole = block !== undefined && testsOf(block).every((test) => test.result?.state === 'pass');
    const measured = whole
      ? (JSON.parse(
          (await run(hostPython314(), ['-I', '-B', COVER, 'report', COVER_DATA, JOB_PY], { timeout: 30_000 })).stdout,
        ) as Coverage)
      : undefined;
    rmSync(join(COVER_DATA, '..'), { recursive: true, force: true });
    if (measured === undefined) return;
    expect({
      lines: measured.lines.covered / measured.lines.total >= 0.95,
      branches: measured.branches.covered / measured.branches.total >= 0.75,
      measured,
    }).toEqual({ lines: true, branches: true, measured });
  });

  describe("the pack's job (S10)", () => {
    it('ok counts three steps a second apart, writes out/result.json and exits 0', async () => {
      const job = await runJob('ok');
      expect([job.code, job.sleeps, job.stderr]).toEqual([0, [1, 1, 1], STEP_LINES]);
      expect(await readdir(join(job.dir, 'out'))).toEqual(['result.json']);
      expect(await readFile(join(job.dir, 'out', 'result.json'), 'utf8')).toBe(
        '{"attempt": 1, "command": "ok", "steps": 3}\n',
      );
    });

    it('fail counts the same three steps, says why, writes nothing and exits 1', async () => {
      const job = await runJob('fail');
      expect([job.code, job.sleeps, job.stderr]).toEqual([
        1,
        [1, 1, 1],
        [...STEP_LINES, `job ${ID}: fails on purpose after step 3`],
      ]);
      expect(await readdir(job.dir)).toEqual([]);
    });
  });

  describe("the pack's edit job (S13)", () => {
    it('checks a whole PNG, writes edited.png a sixteenth its size in the colour of its sha256 and the instruction, and says both in out/result.json', async () => {
      const job = await runJob('edit', editFolder(PICTURE));
      expect([job.code, job.sleeps, job.stderr]).toEqual([0, [1, 1, 1], STEP_LINES]);
      expect((await filesUnder(join(job.dir, 'out'))).sort(byCodeUnit)).toEqual(['edit/edited.png', 'result.json']);
      const edited = await readFile(join(job.dir, 'out', 'edit', 'edited.png'));
      // The colour pinned (R1-SEM-003): the first three bytes of sha256("<the picture's sha256>\nmake the sky green").
      expect([
        sha256(PICTURE),
        createHash('sha256')
          .update(`${sha256(PICTURE)}\n${INSTRUCTION}`)
          .digest('hex')
          .slice(0, 6),
      ]).toEqual(['dfe79653a4c044e7e910cf1f18783a2d54763b1c0c328558e90dded82b94b64d', 'd5c69f']);
      expect(editedParts(edited)).toEqual([
        ['IHDR', 'IDAT', 'IEND'],
        '0000000200000001' + '0802000000',
        `00${'d5c69f'.repeat(2)}`,
      ]);
      expect(await json(join(job.dir, 'out', 'result.json'))).toEqual({
        attempt: 1,
        command: 'edit',
        input: { format: 'png', width: 40, height: 24, size: PICTURE.length, sha256: sha256(PICTURE) },
        output: { name: 'edited.png', width: 2, height: 1, size: edited.length, sha256: sha256(edited) },
        steps: 3,
      });
    });

    it('passes over fill bytes before a JPEG marker and markers that stand alone (TEM, RST0) before its frame header', async () => {
      const job = await runJob(
        'edit',
        editFolder(Buffer.from(`ffd8ffff01ffd0ffffc000110801e0028003012200021101031101ffd9`, 'hex'), 'mine.jpg'),
      );
      expect([job.code, job.sleeps, job.stderr]).toEqual([0, [1, 1, 1], STEP_LINES]);
      expect((await json(join(job.dir, 'out', 'result.json')))['input']).toEqual({
        format: 'jpeg',
        width: 640,
        height: 480,
        size: 29,
        sha256: sha256(Buffer.from(`ffd8ffff01ffd0ffffc000110801e0028003012200021101031101ffd9`, 'hex')),
      });
    });

    it("reads a JPEG's size from its frame header, and edits it at least 1 by 1 where a sixteenth is less", async () => {
      const tiny = noisePng(15, 17, 7);
      const [jpeg, small] = [
        await runJob('edit', editFolder(JPEG, 'mine.jpg')),
        await runJob('edit', editFolder(tiny)),
      ];
      // Each run whole (R1-ASR-001): its exit, steps and lines, its picture and its result.
      expect([jpeg.code, jpeg.sleeps, jpeg.stderr, small.code, small.sleeps, small.stderr]).toEqual([
        0,
        [1, 1, 1],
        STEP_LINES,
        0,
        [1, 1, 1],
        STEP_LINES,
      ]);
      const [jpegEdited, smallEdited] = [
        await readFile(join(jpeg.dir, 'out', 'edit', 'edited.png')),
        await readFile(join(small.dir, 'out', 'edit', 'edited.png')),
      ];
      // 640 by 480 edits to 40 by 30 in colour cb364a; 15 by 17 to 1 by 1 (a sixteenth is less) in da67b1.
      expect([editedParts(jpegEdited), editedParts(smallEdited)]).toEqual([
        [['IHDR', 'IDAT', 'IEND'], '000000280000001e' + '0802000000', `00${'cb364a'.repeat(40)}`.repeat(30)],
        [['IHDR', 'IDAT', 'IEND'], '0000000100000001' + '0802000000', '00da67b1'],
      ]);
      expect([
        await json(join(jpeg.dir, 'out', 'result.json')),
        await json(join(small.dir, 'out', 'result.json')),
      ]).toEqual([
        {
          attempt: 1,
          command: 'edit',
          input: {
            format: 'jpeg',
            width: 640,
            height: 480,
            size: 58,
            sha256: '3fce1c611efbbcfdbd4af15d2dcb46c4a50f9589b82d08e0f2a3721f1ff3146c',
          },
          output: { name: 'edited.png', width: 40, height: 30, size: jpegEdited.length, sha256: sha256(jpegEdited) },
          steps: 3,
        },
        {
          attempt: 1,
          command: 'edit',
          input: {
            format: 'png',
            width: 15,
            height: 17,
            size: 850,
            sha256: '8da6ea21537ef966f32af09e754a7a183586ad1864eee110b4906a8a287637a0',
          },
          output: { name: 'edited.png', width: 1, height: 1, size: smallEdited.length, sha256: sha256(smallEdited) },
          steps: 3,
        },
      ]);
    });

    /** PICTURE with one byte of its image data changed, so its IDAT chunk's CRC no longer holds. */
    const corrupted = Buffer.from(PICTURE);
    /** A byte of the IDAT chunk's data: past the signature, the IHDR chunk and the IDAT chunk's head. */
    const IDAT_BYTE = 8 + 25 + 8 + 2;
    corrupted.writeUInt8(corrupted.readUInt8(IDAT_BYTE) ^ 0xff, IDAT_BYTE);
    const truncated = PICTURE.subarray(0, PICTURE.length - 12);
    /** A PNG signature and filler, as the stage suite's picture was before S13: no chunk at all. */
    const filler = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 7)]);
    /** A PNG whose IDAT is a whole zlib stream of one row too few. */
    const short = Buffer.concat([
      PICTURE.subarray(0, 8 + 25),
      pngChunk('IDAT', deflateRows(23, 40)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    /** PICTURE's 40 by 24 IDAT, and the chunks around it, to build a PNG wrong in one place. */
    const SIGNATURE = PICTURE.subarray(0, 8);
    const IHDR = PICTURE.subarray(8, 8 + 25);
    const IDAT = pngChunk('IDAT', deflateRows(24, 40));
    const IEND = pngChunk('IEND', Buffer.alloc(0));
    /** An IHDR of 40 by 24 with its last five bytes (depth, colour, compression, filter, interlace) as given. */
    const ihdr = (width: number, height: number, tail: readonly number[]): Buffer => {
      const data = Buffer.alloc(13);
      data.writeUInt32BE(width, 0);
      data.writeUInt32BE(height, 4);
      data.set(tail, 8);
      return pngChunk('IHDR', data);
    };
    const png = (...chunks: Buffer[]): Buffer => Buffer.concat([SIGNATURE, ...chunks]);
    /** A JPEG of the given segments between SOI and EOI. */
    const jpeg = (...segments: string[]): Buffer => Buffer.from(['ffd8', ...segments, 'ffd9'].join(''), 'hex');
    const SOF0 = 'ffc0001108' + '01e00280' + '03012200021101031101';
    const SOS = 'ffda000c03010002110311003f00d2cf20';
    const cases: readonly (readonly [string, Buffer, string])[] = [
      ['text', Buffer.from('not a picture\n'), 'not a PNG or a JPEG'],
      ['a broken CRC', corrupted, 'the IDAT chunk fails its CRC'],
      ['no IEND', truncated, "the image ends inside a chunk's head"],
      ['filler after a signature', filler, 'the image ends inside the \x07\x07\x07\x07 chunk'],
      ['a row short', short, 'the image data inflates to 2783 bytes, not the 2904 of its rows'],
      ['a first chunk that is not IHDR', png(IDAT, IHDR, IEND), 'the first chunk is IDAT, not IHDR'],
      [
        'an IHDR of 12 bytes',
        png(pngChunk('IHDR', IHDR.subarray(8, 20)), IDAT, IEND),
        'the IHDR chunk holds 12 bytes, not 13',
      ],
      ['a width of 0', png(ihdr(0, 24, [8, 2, 0, 0, 0]), IDAT, IEND), 'IHDR names a size of 0x24'],
      ['colour type 5', png(ihdr(40, 24, [8, 5, 0, 0, 0]), IDAT, IEND), 'IHDR names colour type 5'],
      ['bit depth 3', png(ihdr(40, 24, [3, 2, 0, 0, 0]), IDAT, IEND), 'IHDR names bit depth 3 for colour type 2'],
      ['interlace method 99', png(ihdr(40, 24, [8, 2, 0, 0, 99]), IDAT, IEND), 'IHDR names interlace method 99'],
      ['bytes after IEND', Buffer.concat([PICTURE, Buffer.from('x')]), 'bytes follow the IEND chunk'],
      [
        'an image data stream cut short',
        // Its Adler-32 trailer cut off: the stream never ends.
        png(IHDR, pngChunk('IDAT', deflateRows(24, 40).subarray(0, -4)), IEND),
        "the image data's stream does not end",
      ],
      [
        'bytes after the image data stream',
        png(IHDR, pngChunk('IDAT', Buffer.concat([deflateRows(24, 40), Buffer.from('junk')])), IEND),
        "bytes follow the image data's stream",
      ],
      ['a JPEG with no EOI', JPEG.subarray(0, JPEG.length - 2), 'the JPEG does not end with EOI'],
      ['a JPEG segment with no 0xFF', jpeg('00e0'), 'a JPEG segment does not start with 0xFF'],
      ['a JPEG segment of length 1', jpeg('ffe00001'), "a JPEG segment's length is 1"],
      ['a JPEG scan before its frame header', jpeg(SOS, SOF0), "the JPEG's scan comes before any frame header"],
      [
        'a JPEG of height 0',
        jpeg('ffc0001108' + '00000280' + '03012200021101031101', SOS),
        "the JPEG's frame header names 640x0",
      ],
    ];
    it.each(cases)('refuses %s, saying why, before any step, writing nothing', async (_, bytes, why) => {
      const job = await runJob('edit', editFolder(bytes));
      expect([job.code, job.sleeps, job.stderr]).toEqual([1, [], [`job ${ID}: edit refused: ${why}`]]);
      expect(await readdir(job.dir)).toEqual(['args.json', 'in']);
    });
  });
});

/** `rows` rows of `width` RGB pixels, each filtered None and zero, deflated. */
function deflateRows(rows: number, width: number): Buffer {
  return deflateSync(Buffer.alloc(rows * (1 + width * 3)));
}

/** A job's view as `wait` answers it at its end. */
function ended(id: string, command: string, state: JobView['state']): JobView {
  return {
    id,
    module: PLACED_ID,
    command,
    state,
    attempt: 1,
    progress: { step: 3, of: 3, at: '2026-12-05T06:00:03.000Z' },
    startedAt: '2026-12-05T06:00:00.000Z',
    endedAt: '2026-12-05T06:00:03.100Z',
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  };
}

/** The picture an edit's message carries, its sha256, and the edit's view at its end as job.py's result says it. */
const UPLOAD_SHA = 'cd'.repeat(32);
const UPLOAD_PATH = '/channel/upload-0123456789abcdef/stage.png';
/** What the collect left in the edit's folder: the job's edited.png. */
const EDITED_BYTES = Buffer.from('the edited picture');
const EDITED_SHA = sha256(EDITED_BYTES);
const RETURNED_EDIT = `edit-${'cd'.repeat(8)}.png`;
const EDIT_OUT = `/channel/edit-${'cd'.repeat(8)}`;
const EDIT_RESULT = {
  attempt: 1,
  command: 'edit',
  input: { format: 'png', width: 2580, height: 2580, size: 20_000_000, sha256: UPLOAD_SHA },
  output: { name: 'edited.png', width: 161, height: 161, size: 1_234, sha256: EDITED_SHA },
  steps: 3,
};
const editEnded = (overrides: Partial<JobView> = {}): JobView => ({
  ...ended('job-edit', EDIT_COMMAND, 'succeeded'),
  result: EDIT_RESULT,
  ...overrides,
});

/** A turn over fakes, recording every call in order. */
function fakeTurn(
  overrides: {
    start?: AgentJobs['start'];
    replyWithFiles?: StageTurn['replyWithFiles'];
    edit?: readonly JobView[];
    collect?: AgentJobs['collect'];
    edited?: Buffer;
  } = {},
): {
  turn: StageTurn;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const edits = [...(overrides.edit ?? [editEnded()])];
  const turn: StageTurn = {
    pack: PLACED_ID,
    jobs: {
      start: (request) => {
        calls.push(['start', request]);
        return overrides.start === undefined
          ? Promise.resolve({ ok: true, job: `job-${request.command}` })
          : overrides.start(request);
      },
      wait: (id, waitMs) => {
        calls.push(['wait', id, waitMs]);
        if (id === 'job-edit')
          return Promise.resolve(edits.length > 1 ? (edits.shift() as JobView) : (edits[0] as JobView));
        return Promise.resolve(ended(id, id === 'job-ok' ? 'ok' : 'fail', id === 'job-ok' ? 'succeeded' : 'failed'));
      },
      cancel: (id) => {
        calls.push(['cancel', id]);
        return Promise.resolve(editEnded({ state: 'cancelled', result: null }));
      },
      collect: (id) => {
        calls.push(['collect', id]);
        return overrides.collect === undefined
          ? Promise.resolve({ ok: true, paths: [EDIT_OUT] })
          : overrides.collect(id);
      },
    },
    writeFile: (name, bytes) => {
      calls.push(['write', name, sha256(bytes)]);
      return Promise.resolve();
    },
    readFile: (path) => {
      calls.push(['read', path]);
      return Promise.resolve(overrides.edited ?? EDITED_BYTES);
    },
    reply: (text) => {
      calls.push(['reply', text]);
      return Promise.resolve();
    },
    replyWithFiles: (text, files) => {
      calls.push(['files', text, files]);
      return overrides.replyWithFiles === undefined
        ? Promise.resolve({ ok: true })
        : overrides.replyWithFiles(text, files);
    },
  };
  return { turn, calls };
}

const WRITES = [
  ['write', STAGE_TEXT_FILE, sha256(STAGE_TEXT)],
  ['write', STAGE_PICTURE_FILE, sha256(STAGE_PICTURE)],
];
const RETURNED = ['files', 'stage files', ['/channel/stage.txt', '/channel/stage.png']];

/** The stage turn's calls whole, after any edit: its files, its five outputs (the first `first`), its two jobs. */
const stageCalls = (first: string): unknown[][] => [
  ...WRITES,
  ['reply', first],
  ['reply', 'stage 2 of 5'],
  ['reply', 'stage 3 of 5'],
  ['reply', 'stage 4 of 5'],
  ['reply', 'stage 5 of 5'],
  RETURNED,
  ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
  ['start', { module: PLACED_ID, command: 'fail', arguments: {} }],
  ['wait', 'job-ok', JOB_WAIT_MS],
  ['wait', 'job-fail', JOB_WAIT_MS],
  ['reply', 'jobs ok succeeded, fail failed'],
];

describe("the member's turn (S5, S6, S9, S10)", () => {
  it('writes its two files, streams five outputs naming the upload, returns the files, and replies how each job ended', async () => {
    const { turn, calls } = fakeTurn();
    await stageTurn(turn, {
      text: 'hello',
      attachments: [{ path: '/channel/upload-0123456789abcdef/in.txt', sha256: 'ab'.repeat(32) }],
    });
    expect(calls).toEqual([
      ...WRITES,
      ['reply', `stage 1 of 5; attached /channel/upload-0123456789abcdef/in.txt ${'ab'.repeat(32)}`],
      ['reply', 'stage 2 of 5'],
      ['reply', 'stage 3 of 5'],
      ['reply', 'stage 4 of 5'],
      ['reply', 'stage 5 of 5'],
      RETURNED,
      ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
      ['start', { module: PLACED_ID, command: 'fail', arguments: {} }],
      ['wait', 'job-ok', JOB_WAIT_MS],
      ['wait', 'job-fail', JOB_WAIT_MS],
      ['reply', 'jobs ok succeeded, fail failed'],
    ]);
    expect([JOB_WAIT_MS, STAGE_TEXT_FILE, STAGE_PICTURE_FILE, STAGE_PICTURE.subarray(1, 4).toString('latin1')]).toEqual(
      [60_000, 'stage.txt', 'stage.png', 'PNG'],
    );
  });

  it('without an upload, the first output is its place alone', async () => {
    const { turn, calls } = fakeTurn();
    await stageTurn(turn, { text: 'hello', attachments: [] });
    expect(calls).toEqual(stageCalls('stage 1 of 5'));
  });

  it('a refused reply with files ends the turn, saying why, before any job', async () => {
    const { turn, calls } = fakeTurn({ replyWithFiles: () => Promise.resolve({ ok: false, reason: 'file_refused' }) });
    await stageTurn(turn, { text: 'hello', attachments: [] });
    expect(calls.slice(-2)).toEqual([RETURNED, ['reply', 'refused files file_refused']]);
  });

  it('a refused start ends the turn, saying why, with no wait', async () => {
    const { turn, calls } = fakeTurn({
      start: () => Promise.resolve({ ok: false, reason: 'module_forbidden', detail: 'not granted' }),
    });
    await stageTurn(turn, { text: 'hello', attachments: [] });
    expect(calls.slice(-2)).toEqual([
      ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
      ['reply', 'refused start module_forbidden: not granted'],
    ]);
  });
});

/** The edit's first calls: started on the picture, waited for, collected, and its picture replied with. */
const EDIT_CALLS = [
  [
    'start',
    {
      module: PLACED_ID,
      command: EDIT_COMMAND,
      arguments: { image: UPLOAD_PATH, instruction: INSTRUCTION, out: EDIT_OUT },
    },
  ],
  ['wait', 'job-edit', JOB_WAIT_MS],
  ['collect', 'job-edit'],
  ['read', `${EDIT_OUT}/${EDITED_FILE}`],
  ['write', RETURNED_EDIT, EDITED_SHA],
  [
    'files',
    [
      'Read as: an edit of your upload stage.png.',
      `edited ${UPLOAD_PATH} ${UPLOAD_SHA} png 2580x2580 into ${RETURNED_EDIT} 161x161 ${EDITED_SHA}`,
    ].join('\n'),
    [`/channel/${RETURNED_EDIT}`],
  ],
];
const EDIT_MESSAGE = { text: INSTRUCTION, attachments: [{ path: UPLOAD_PATH, sha256: UPLOAD_SHA }] };

describe('the picture the member draws for words alone (stage-e2e S8)', () => {
  const WORDS = 'Draw a red kite over the sea';
  const NAME = `image-${sha256(WORDS).slice(0, 16)}.png`;
  /** As a decoder reads it: the size, and the colour of every pixel. */
  const pixels = (png: Buffer): unknown[] => {
    const length = png.readUInt32BE(33);
    const rows = inflateSync(png.subarray(41, 41 + length));
    const colours = new Set(
      Array.from({ length: 48 }, (_row, y) =>
        Array.from({ length: 64 }, (_pixel, x) =>
          rows.subarray(y * 193 + 1 + x * 3, y * 193 + 4 + x * 3).toString('hex'),
        ),
      ).flat(),
    );
    return [png.subarray(0, 8).toString('hex'), png.readUInt32BE(16), png.readUInt32BE(20), rows.length, [...colours]];
  };

  it('returns a 64 by 48 picture of the words first, as the reply the page takes for the result, then runs the stage turn', async () => {
    const { turn, calls } = fakeTurn();
    const written: Buffer[] = [];
    const drawing: StageTurn = {
      ...turn,
      writeFile: (name, bytes) => {
        written.push(bytes);
        return turn.writeFile(name, bytes);
      },
    };
    await stageTurn(drawing, { text: WORDS, attachments: [] });
    const png = present(written[0], 'the drawn picture');
    expect(calls).toEqual([
      ['write', NAME, sha256(png)],
      ['files', `Read as: a new image.\ndrew ${NAME} 64x48 ${sha256(png)}`, [`/channel/${NAME}`]],
      ...stageCalls('stage 1 of 5'),
    ]);
    expect(pixels(png)).toEqual(['89504e470d0a1a0a', 64, 48, 9_264, [sha256(WORDS).slice(0, 6)]]);
    expect(crc32(png.subarray(12, 29))).toBe(png.readUInt32BE(29));
  });

  it('draws for no other words, and for none beside a file', async () => {
    for (const message of [
      { text: 'stage run: hello', attachments: [] },
      { text: 'Drawn already', attachments: [] },
      { text: WORDS, attachments: [{ path: '/channel/upload-0123456789abcdef/in.txt', sha256: 'ab'.repeat(32) }] },
    ]) {
      const { turn, calls } = fakeTurn();
      await stageTurn(turn, message);
      expect(calls[0]).toEqual(WRITES[0]);
    }
  });

  it('a refused reply with the picture ends the turn, saying why', async () => {
    const { turn, calls } = fakeTurn({ replyWithFiles: () => Promise.resolve({ ok: false, reason: 'file_refused' }) });
    await stageTurn(turn, { text: WORDS, attachments: [] });
    expect(calls.map((call) => call[0])).toEqual(['write', 'files', 'reply']);
    expect(calls.at(-1)).toEqual(['reply', 'refused draw files file_refused']);
  });
});

describe("the member's edit of an uploaded picture (S13)", () => {
  it('starts the edit on the picture with the words, waits, collects, replies with edited.png read as an edit of the upload, then runs the stage turn', async () => {
    const { turn, calls } = fakeTurn();
    await stageTurn(turn, EDIT_MESSAGE);
    expect(calls.slice(0, EDIT_CALLS.length)).toEqual(EDIT_CALLS);
    expect(calls.slice(EDIT_CALLS.length)).toEqual([
      ...WRITES,
      ['reply', `stage 1 of 5; attached ${UPLOAD_PATH} ${UPLOAD_SHA}`],
      ['reply', 'stage 2 of 5'],
      ['reply', 'stage 3 of 5'],
      ['reply', 'stage 4 of 5'],
      ['reply', 'stage 5 of 5'],
      RETURNED,
      ['start', { module: PLACED_ID, command: 'ok', arguments: {} }],
      ['start', { module: PLACED_ID, command: 'fail', arguments: {} }],
      ['wait', 'job-ok', JOB_WAIT_MS],
      ['wait', 'job-fail', JOB_WAIT_MS],
      ['reply', 'jobs ok succeeded, fail failed'],
    ]);
  });

  it('takes a JPEG by its name in any case, and the first picture of several files', async () => {
    const { turn, calls } = fakeTurn();
    const jpeg = '/channel/upload-0123456789abcdef/Mine.JPEG';
    await stageTurn(turn, {
      text: INSTRUCTION,
      attachments: [
        { path: '/channel/upload-0123456789abcdef/notes.txt', sha256: 'ab'.repeat(32) },
        { path: jpeg, sha256: UPLOAD_SHA },
        { path: UPLOAD_PATH, sha256: 'ab'.repeat(32) },
      ],
    });
    // Every call whole (R1-MCK-001): the edit of the JPEG alone, then the stream naming all three files.
    expect(calls).toEqual([
      [
        'start',
        {
          module: PLACED_ID,
          command: EDIT_COMMAND,
          arguments: { image: jpeg, instruction: INSTRUCTION, out: EDIT_OUT },
        },
      ],
      ...EDIT_CALLS.slice(1, -1),
      [
        'files',
        [
          'Read as: an edit of your upload Mine.JPEG.',
          `edited ${jpeg} ${UPLOAD_SHA} png 2580x2580 into ${RETURNED_EDIT} 161x161 ${EDITED_SHA}`,
        ].join('\n'),
        [`/channel/${RETURNED_EDIT}`],
      ],
      ...stageCalls(
        `stage 1 of 5; attached /channel/upload-0123456789abcdef/notes.txt ${'ab'.repeat(32)}, ${jpeg} ${UPLOAD_SHA}, ${UPLOAD_PATH} ${'ab'.repeat(32)}`,
      ),
    ]);
  });

  it(`waits again while the job is starting or running, at most ${String(EDIT_WAITS)} times`, async () => {
    const running = editEnded({ state: 'running', result: null });
    const late = fakeTurn({ edit: [editEnded({ state: 'starting', result: null }), running, editEnded()] });
    await stageTurn(late.turn, EDIT_MESSAGE);
    expect(late.calls).toEqual([
      EDIT_CALLS[0],
      ['wait', 'job-edit', JOB_WAIT_MS],
      ['wait', 'job-edit', JOB_WAIT_MS],
      ...EDIT_CALLS.slice(1),
      ...stageCalls(`stage 1 of 5; attached ${UPLOAD_PATH} ${UPLOAD_SHA}`),
    ]);
    const stuck = fakeTurn({ edit: [running] });
    await stageTurn(stuck.turn, EDIT_MESSAGE);
    expect(stuck.calls).toEqual([
      EDIT_CALLS[0],
      ...Array.from({ length: EDIT_WAITS }, () => ['wait', 'job-edit', JOB_WAIT_MS]),
      ['cancel', 'job-edit'],
      ['reply', 'refused edit wait still running after 5 waits of 60000 ms; cancelled, cancelled'],
    ]);
  });

  it('a refused wait says why and ends the turn: no cancel, no collect, no stage turn', async () => {
    const refusal = { ok: false as const, reason: 'job_unknown', detail: 'no such job' };
    const { turn, calls } = fakeTurn();
    const waits: unknown[][] = [];
    const refusing: StageTurn = {
      ...turn,
      jobs: {
        ...turn.jobs,
        wait: (id, waitMs) => {
          waits.push(['wait', id, waitMs]);
          return Promise.resolve(refusal);
        },
      },
    };
    await stageTurn(refusing, EDIT_MESSAGE);
    expect([calls, waits]).toEqual([
      [EDIT_CALLS[0], ['reply', 'refused edit wait job_unknown: no such job']],
      [['wait', 'job-edit', JOB_WAIT_MS]],
    ]);
  });

  it('a failed edit says why and ends the turn: no collect, no files, no stage turn', async () => {
    const failure = { exitCode: 1, signal: null, stderrTail: 'edit refused', reason: 'exited 1' };
    const { turn, calls } = fakeTurn({ edit: [editEnded({ state: 'failed', result: null, failure })] });
    await stageTurn(turn, EDIT_MESSAGE);
    expect(calls).toEqual([EDIT_CALLS[0], EDIT_CALLS[1], ['reply', 'edit failed: exited 1']]);
  });

  it("refuses a result whose input is not the channel's file, before the collect", async () => {
    const other = { ...EDIT_RESULT, input: { ...EDIT_RESULT.input, sha256: 'ab'.repeat(32) } };
    const { turn, calls } = fakeTurn({ edit: [editEnded({ result: other })] });
    await stageTurn(turn, EDIT_MESSAGE);
    expect(calls.slice(2)).toEqual([
      ['reply', `refused edit the job read ${'ab'.repeat(32)}, not the channel's ${UPLOAD_SHA}`],
    ]);
  });

  it("a refused start or collect, a collected picture that is not the job's, or a refused reply with files ends the turn, saying why", async () => {
    const start = fakeTurn({
      start: () =>
        Promise.resolve({ ok: false, reason: 'invalid_arguments', detail: 'argument instruction is required' }),
    });
    await stageTurn(start.turn, EDIT_MESSAGE);
    const collect = fakeTurn({
      collect: () => Promise.resolve({ ok: false, reason: 'job_unwritable', detail: 'out exists' }),
    });
    await stageTurn(collect.turn, EDIT_MESSAGE);
    const files = fakeTurn({ replyWithFiles: () => Promise.resolve({ ok: false, reason: 'file_refused' }) });
    await stageTurn(files.turn, EDIT_MESSAGE);
    const other = fakeTurn({ edited: Buffer.from('another picture') });
    await stageTurn(other.turn, EDIT_MESSAGE);
    expect([start.calls.slice(1), collect.calls.slice(3), other.calls.slice(4), files.calls.slice(6)]).toEqual([
      [['reply', 'refused edit start invalid_arguments: argument instruction is required']],
      [['reply', 'refused edit collect job_unwritable: out exists']],
      [['reply', `refused edit the collected edited.png is ${sha256('another picture')}, not the job's ${EDITED_SHA}`]],
      [['reply', 'refused edit files file_refused']],
    ]);
  });

  it('throws, naming the field, when the result is not as job.py writes it, having started and waited only', async () => {
    const shapeless = fakeTurn({ edit: [editEnded({ result: { ...EDIT_RESULT, output: { width: 1 } } })] });
    await expect(stageTurn(shapeless.turn, EDIT_MESSAGE)).rejects.toThrow(
      new Error(`the edit's result's output is not {format, width, height, sha256}: {"width":1}`),
    );
    const noInput = Object.fromEntries(Object.entries(EDIT_RESULT).filter(([key]) => key !== 'input'));
    const inputless = fakeTurn({ edit: [editEnded({ result: noInput })] });
    await expect(stageTurn(inputless.turn, EDIT_MESSAGE)).rejects.toThrow(new Error("the edit's result has no input"));
    const empty = fakeTurn({ edit: [editEnded({ result: null })] });
    await expect(stageTurn(empty.turn, EDIT_MESSAGE)).rejects.toThrow(new Error("the edit's result has no input"));
    expect([shapeless.calls, inputless.calls, empty.calls]).toEqual([
      EDIT_CALLS.slice(0, 2),
      EDIT_CALLS.slice(0, 2),
      EDIT_CALLS.slice(0, 2),
    ]);
  });
});

describe('the pack a member was granted (packOf)', () => {
  it('reads it from the <pack>__ok tool, under either name', () => {
    expect([
      packOf([{ name: 'suite_app_stage__fail' }, { name: 'suite_app_stage__ok' }]),
      packOf([{ name: 'image_generation__ok' }]),
    ]).toEqual(['suite_app_stage', 'image_generation']);
  });

  it('throws, naming the tools, when none is <pack>__ok', () => {
    expect(() => packOf([{ name: 'image_generation__generate' }])).toThrow(
      new Error('no granted tool ends __ok: image_generation__generate'),
    );
    expect(() => packOf([])).toThrow(new Error('no granted tool ends __ok: none'));
  });
});

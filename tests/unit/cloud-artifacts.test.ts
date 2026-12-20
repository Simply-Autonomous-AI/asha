// Cloud Connect 4's uploader against a fake cloud and a fake S3 (the web plan cloud-connect-artifacts.md, R3–R8,
// R29, R31, R35, R37, R39; A2, A4, A5, A16): the five conditions, the files agreement pinned by its sha256, every
// returned file asked for, `exists`, the grant match, the `PUT` to the stage bucket only, its bounds by the fake
// clock, the tries, the `429`s, two at once, the abort within 5 s of off, the 0600 record, and a session's `list` and
// `reupload` with their limits.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import {
  addressProblem,
  type ArtifactCloud,
  type DoneAnswer,
  type ObjectPut,
  type Presigned,
  type PutOutcome,
  type UploadAnswer,
  type UploadRequest,
} from '../../src/daemon/cloud/artifacts-cloud.js';
import { fileInfoOk, readFileRequest, whyFor } from '../../src/daemon/cloud/artifacts-frames.js';
import { ArtifactRecordFile, type ArtifactRecord, type RecordStore } from '../../src/daemon/cloud/artifacts-record.js';
import {
  FILES_AGREEMENT_NUMBER,
  filesAgreementText,
  storageState,
  type StorageInputs,
} from '../../src/daemon/cloud/artifacts-settings.js';
import {
  FileGone,
  Uploader,
  cleanName,
  declaredType,
  sizeLimit,
  type RemoveAnswer,
} from '../../src/daemon/cloud/artifacts.js';
import type { RelayedMessage } from '../../src/daemon/cloud/channel-content.js';
import { type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { Grant } from '../../src/daemon/cloud/relay-api.js';
import { FRAME_KINDS, kindOf, registryProblems } from '../../src/daemon/cloud/relay-frames.js';
import type { ThumbnailInput, ThumbnailResult } from '../../src/daemon/cloud/thumbnail.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => !each.cancelled && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    due.run();
    await settle();
    await this.advance(until - this.at);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A beta bucket's host name as the mint names it: the stage, a 12-digit account (AWS's documentation example, not the
 * company's) and the region.
 */
/**
 * The uploader's fake clock settles in real time at each timer, so the 500 MB and 5 GB bounds take 2 s and 4 s alone, and
 * vitest's 5 s default failed the 5 GB one on a loaded Mac. The slowest seen, in three runs of the two files with the load at
 * 30 to 35 (2026-11-29): 20.0 s, this file's 5 GB bound (cloud-relay's slowest, 21.3 s). The owner's rule is 2 to 3 times the
 * slowest: 60 s is 2.8.
 */
const FAKE_CLOCK_TEST_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: FAKE_CLOCK_TEST_TIMEOUT_MS });
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
/** The same shape in another account: what the old pin accepted. */
const OTHER_ACCOUNT_BUCKET = 'sa-beta-data-999999999999.s3.us-west-2.amazonaws.com';
const GRANT: Grant = { cal: 'b'.repeat(40), role: 'operator', userName: 'Bea' };
const GRANT_USER = `c${'b'.repeat(31)}`;
const AGREED_CHANNELS: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'alice',
};
const ON: StorageInputs = {
  stageArtifacts: true,
  stageChannels: true,
  channels: AGREED_CHANNELS,
  artifacts: {
    hostId: 'h',
    on: true,
    agreement: { number: FILES_AGREEMENT_NUMBER, at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  },
};

function address(key: string): Presigned {
  return {
    url: `https://${BUCKET}/connect/acct/hosts/h/artifacts/${key}?X-Amz-Signature=secret-sig`,
    headers: { 'content-length': '3', 'x-amz-checksum-sha256': 'abc', 'if-none-match': '*' },
  };
}

/** A fake of the two routes: scripted answers, then a grant and a `stored`, with every call recorded. */
class FakeCloud implements ArtifactCloud {
  readonly uploads: UploadRequest[] = [];
  readonly dones: { id: string; who: string; gaveUp: boolean }[] = [];
  readonly uploadAnswers: UploadAnswer[] = [];
  readonly doneAnswers: DoneAnswer[] = [];

  upload(request: UploadRequest): Promise<UploadAnswer> {
    this.uploads.push(request);
    const scripted = this.uploadAnswers.shift();
    if (scripted !== undefined) return Promise.resolve(scripted);
    return Promise.resolve({
      kind: 'granted',
      file: address(`${request.id}-${String(this.uploads.length)}`),
      thumb: request.thumbSize > 0 ? address(`${request.id}.thumb`) : null,
    });
  }

  done(id: string, who: string, gaveUp: boolean): Promise<DoneAnswer> {
    this.dones.push({ id, who, gaveUp });
    return Promise.resolve(this.doneAnswers.shift() ?? { kind: 'stored', thumb: false });
  }
}

type PutMode = 'ok' | 'hang' | 'trickle' | 'precondition' | 'lost' | 'failed';

/** A fake S3: each `PUT`'s address, headers and bytes; scripted ways to end, `ok` once the queue is empty. */
class FakeS3 implements ObjectPut {
  readonly puts: { url: string; headers: Readonly<Record<string, string>>; bytes: Buffer }[] = [];
  readonly modes: PutMode[] = [];
  aborted = 0;

  constructor(private readonly clock: FakeClock) {}

  async put(
    target: Presigned,
    body: () => AsyncIterable<Uint8Array>,
    progress: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<PutOutcome> {
    const mode = this.modes.shift() ?? 'ok';
    const entry = { url: target.url, headers: target.headers, bytes: Buffer.alloc(0) };
    this.puts.push(entry);
    if (mode === 'hang' || mode === 'trickle') {
      if (mode === 'trickle') {
        const tick = (): void => {
          if (signal.aborted) return;
          progress(1);
          this.clock.schedule(tick, 59_000);
        };
        this.clock.schedule(tick, 59_000);
      }
      return new Promise<PutOutcome>((resolve) => {
        signal.addEventListener('abort', () => {
          this.aborted += 1;
          resolve({ kind: 'failed', detail: 'aborted' });
        });
      });
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of body()) chunks.push(chunk);
    entry.bytes = Buffer.concat(chunks);
    progress(entry.bytes.length);
    if (mode === 'precondition') return { kind: 'precondition' };
    if (mode === 'lost') return { kind: 'lost' };
    if (mode === 'failed') return { kind: 'failed', detail: 'S3 answered 500' };
    return { kind: 'ok' };
  }
}

class MemoryRecords implements RecordStore {
  saved: ArtifactRecord[] = [];
  load(): Promise<ArtifactRecord[]> {
    return Promise.resolve([...this.saved]);
  }
  save(_hostId: string, records: readonly ArtifactRecord[]): Promise<void> {
    this.saved = [...records];
    return Promise.resolve();
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
/** The daemon's returned files in the fake volume, by id: `f-other` is there but never returned. */
const BYTES: Readonly<Record<string, Buffer>> = {
  'f-1': Buffer.from('abc'),
  'f-2': Buffer.from('defg'),
  'f-3': Buffer.from('hij'),
  'f-png': PNG,
  'f-other': Buffer.from('never returned'),
};
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function world(options: { thumb?: Buffer; records?: RecordStore } = {}) {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const cloud = new FakeCloud();
  const s3 = new FakeS3(clock);
  const files = new Map<string, Buffer>(Object.entries(BYTES));
  const reads: string[] = [];
  const announced: { user: string; body: Readonly<Record<string, unknown>> }[] = [];
  const thumbs: ThumbnailInput[] = [];
  const records = options.records ?? new MemoryRecords();
  let counter = 0;
  const w = {
    clock,
    logger,
    cloud,
    s3,
    files,
    reads,
    announced,
    thumbs,
    records,
    inputs: ON,
    grants: [] as Grant[],
    /** The bucket host the mint named in the last relay token, or undefined while none is held. */
    bucket: BUCKET as string | undefined,
    uploader: undefined as unknown as Uploader,
    /** Each daemon delete asked, by file id (files-delete-rename R11). */
    removes: [] as string[],
    /** What the daemon answers a delete: by default every file id it names, the one asked. */
    removeAnswer: (fileId: string): Promise<RemoveAnswer> => Promise.resolve({ kind: 'deleted', ids: [fileId] }),
    /** Each daemon file id a list asked whether the daemon still holds (files-tab-redesign Q8). */
    heads: [] as string[],
    /** What every HEAD rejects with, when set. */
    headError: undefined as Error | undefined,
    /** Each forget the reads were told: the deleted file ids, then the sha256s whose thumbnails go. */
    forgot: [] as [string[], string[]][],
    /** The relay's forget, as it hands it to each request: recorded. */
    forget: (ids: readonly string[], sha256s: readonly string[]): void => {
      w.forgot.push([[...ids], [...sha256s]]);
    },
  };
  w.uploader = new Uploader({
    clock,
    logger,
    random: (size) => {
      counter += 1;
      return Buffer.alloc(size, counter);
    },
    cloud,
    put: s3,
    bucket: () => w.bucket,
    inputs: () => Promise.resolve(w.inputs),
    grants: () => w.grants,
    read: (fileId) => {
      reads.push(fileId);
      const bytes = files.get(fileId);
      return (async function* () {
        if (bytes === undefined) throw new FileGone();
        yield await Promise.resolve(bytes);
      })();
    },
    held: (fileId) => {
      w.heads.push(fileId);
      return w.headError === undefined ? Promise.resolve(files.has(fileId)) : Promise.reject(w.headError);
    },
    thumbnail: (input): Promise<ThumbnailResult> => {
      thumbs.push(input);
      return Promise.resolve(
        options.thumb === undefined ? { kind: 'none', code: 'not_image_type' } : { kind: 'made', jpeg: options.thumb },
      );
    },
    records,
    hostId: () => Promise.resolve('h'),
    announce: (user, body) => announced.push({ user, body }),
    remove: (fileId) => {
      w.removes.push(fileId);
      return w.removeAnswer(fileId);
    },
  });
  return w;
}

function reply(user: string | null, id = 'r-1'): RelayedMessage {
  return { message: {}, conversation: user === null ? null : 'm-1', user, id, asks: false };
}

function returned(fileId: string, name = 'out.txt', size?: number): Record<string, unknown> {
  const bytes = BYTES[fileId] ?? Buffer.alloc(0);
  return { id: fileId, name, size: size ?? bytes.length, sha256: sha(bytes) };
}

const idOf = (n: number): string => Buffer.alloc(16, n).toString('hex');

describe('the files agreement and the five conditions (R3, A2)', () => {
  it('pins the text to its number by sha256, and says 7 days and readable', () => {
    expect(FILES_AGREEMENT_NUMBER).toBe(1);
    expect(createHash('sha256').update(filesAgreementText()).digest('hex')).toBe(
      '87418fb224fad2b67317580ac1d5e675de8d36f31fec99c682bc77327affa2f8',
    );
    expect(filesAgreementText()).toContain('7 days');
    expect(filesAgreementText()).toContain('readable');
  });

  it.each([
    ['the stage setting', { ...ON, stageArtifacts: false }, 'stage'],
    ["the stage's channels", { ...ON, stageChannels: false }, 'channels'],
    ['the channel mode', { ...ON, channels: { ...AGREED_CHANNELS, mode: 'off' as const } }, 'mode'],
    ['the files agreement', { ...ON, artifacts: { hostId: 'h', on: true, agreement: null } }, 'not_agreed'],
    [
      'an agreement for an older text',
      { ...ON, artifacts: { hostId: 'h', on: true, agreement: { number: 0, at: 'x', how: 'flag' as const } } },
      'not_agreed',
    ],
    ['the switch', { ...ON, artifacts: { hostId: 'h', on: false, agreement: ON.artifacts?.agreement ?? null } }, 'off'],
  ])('with %s false, storage is off and no upload is asked for', async (_name, inputs, why) => {
    expect(storageState(inputs)).toEqual({ on: false, why });
    const w = world();
    w.inputs = inputs;
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads).toEqual([]);
    expect(w.reads).toEqual([]);
    w.uploader.stop();
  });

  it('with all five, storage is on', () => {
    expect(storageState(ON)).toEqual({ on: true });
  });
});

describe('what is asked for and sent (R4, R5, R37, A2)', () => {
  it('asks with the contract fields, sends the bytes returned to the address given, and calls done', async () => {
    const w = world();
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1', 'a/b\\c\u0007.txt')]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads).toEqual([
      {
        id: idOf(2),
        size: 3,
        sha256: sha(Buffer.from('abc')),
        name: 'abc.txt',
        type: 'text/plain',
        channel: 'chat',
        who: 'owner',
        thumbSize: 0,
        thumbSha256: null,
      },
    ]);
    expect(w.s3.puts.map((each) => each.bytes.toString())).toEqual(['abc']);
    expect(w.s3.puts[0]?.headers).toEqual(address('x').headers);
    expect(w.cloud.dones).toEqual([{ id: idOf(2), who: 'owner', gaveUp: false }]);
    expect(w.announced).toEqual([
      {
        user: 'alice',
        body: {
          k: 'file_info',
          form: 'stored',
          message: 'r-1',
          file: 'f-1',
          id: idOf(2),
          sha256: sha(Buffer.from('abc')),
          thumb: false,
        },
      },
    ]);
    w.uploader.stop();
  });

  it('asks again for a file the record says is stored, and on a grant uploads it under a new id', async () => {
    const w = world();
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    await w.uploader.returned('chat', reply('alice', 'r-2'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads.map((each) => each.id)).toEqual([idOf(2), idOf(4)]);
    expect(w.s3.puts).toHaveLength(2);
    w.uploader.stop();
  });

  it('on exists sends nothing to S3 and points the message at the id the cloud named', async () => {
    const w = world();
    w.cloud.uploadAnswers.push({ kind: 'exists', id: 'e'.repeat(32), leavesAt: '2026-12-01T00:00:00.000Z' });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.s3.puts).toEqual([]);
    expect(w.cloud.dones).toEqual([]);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored', id: 'e'.repeat(32), message: 'r-1' });
    expect(w.records instanceof MemoryRecords ? w.records.saved[0]?.stored : null).toBe('e'.repeat(32));
    w.uploader.stop();
  });

  it('never reads a file in the volume that was not returned', async () => {
    const w = world();
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1'), returned('f-2')]);
    await w.clock.advance(1_000);
    expect([...new Set(w.reads)].sort((a, b) => a.localeCompare(b))).toEqual(['f-1', 'f-2']);
    w.uploader.stop();
  });

  it('does not upload a file over the limit for its type, and does upload a video between the two limits', async () => {
    expect(sizeLimit('video/mp4')).toBe(5_368_709_120);
    expect(sizeLimit('image/png')).toBe(524_288_000);
    const w = world();
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [
      returned('f-1', 'big.png', 524_288_001),
      returned('f-2', 'clip.mp4', 524_288_001),
    ]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads.map((each) => [each.name, each.type])).toEqual([['clip.mp4', 'video/mp4']]);
    expect(w.announced[0]?.body).toEqual({
      k: 'file_info',
      form: 'refused',
      message: 'r-1',
      file: 'f-1',
      why: 'too_large',
    });
    w.uploader.stop();
  });

  it("sends who as owner for an owner's reply and as the grant's cal for a shared person's; none without a grant", async () => {
    const w = world();
    w.grants = [GRANT];
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.uploader.returned('chat', reply(GRANT_USER, 'r-2'), [returned('f-2')]);
    await w.uploader.returned('chat', reply(`c${'d'.repeat(31)}`, 'r-3'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads.map((each) => each.who)).toEqual(['owner', GRANT.cal]);
    w.uploader.stop();
  });

  it('declares a type from the extension, and cleans a name to 255 bytes with no control, / or \\', () => {
    expect(declaredType('A.PNG')).toBe('image/png');
    expect(declaredType('x.exe')).toBe('application/octet-stream');
    expect(cleanName('a\u0000/b\\c\u009fd')).toBe('abcd');
    expect(Buffer.byteLength(cleanName('é'.repeat(200)), 'utf8')).toBe(254);
    expect(cleanName('/\\')).toBe('file');
  });

  it('drops bidi overrides and isolates and lone surrogates from a name, the characters the cloud refuses (security review L3)', () => {
    const bidi = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
    expect(bidi.map((code) => cleanName(`invoice${String.fromCodePoint(code)}fdp.exe`))).toEqual(
      bidi.map(() => 'invoicefdp.exe'),
    );
    expect(cleanName('x\ud800.png')).toBe('x.png');
    expect(cleanName('x\udc00.png')).toBe('x.png');
    expect(cleanName('x\ude00\ud83d.png')).toBe('x.png');
    expect(cleanName('\u202e\ud800')).toBe('file');
    expect(cleanName('chart 😀.png')).toBe('chart 😀.png');
    expect(cleanName('שלום.png')).toBe('שלום.png');
  });

  it('keeps a record of each file with its fields, in a file only the daemon can read (mode 0600)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-artifacts-'));
    const file = new ArtifactRecordFile(dir);
    const w = world({ records: file });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    await w.uploader.settled();
    expect((await stat(file.file)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(file.file, 'utf8')) as { hostId: string; records: unknown[] };
    expect(saved).toEqual({
      hostId: 'h',
      records: [
        {
          rid: idOf(1),
          fileId: 'f-1',
          stored: idOf(2),
          name: 'out.txt',
          type: 'text/plain',
          size: 3,
          sha256: sha(Buffer.from('abc')),
          channel: 'chat',
          conversation: 'm-1',
          user: 'alice',
          at: '2026-11-28T12:00:00.000Z',
          storedAt: '2026-11-28T12:00:00.000Z',
          outcome: 'stored',
        },
      ],
    });
    await expect(file.load('another host')).resolves.toEqual([]);
    w.uploader.stop();
  });

  it('makes the thumbnail first and sends its size, SHA-256 and bytes to its own address', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 9]);
    const w = world({ thumb: jpeg });
    w.cloud.doneAnswers.push({ kind: 'stored', thumb: true });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-png', 'p.png')]);
    await w.clock.advance(1_000);
    expect(w.thumbs.map((each) => [each.type, each.size])).toEqual([['image/png', PNG.length]]);
    // The maker is given the file as a stream from the daemon's file-serving function, a fresh read at each open, never
    // the file held whole by the uploader (the owner, 2026-12-07: no size limit).
    const readsBefore = w.reads.length;
    const streamed: Uint8Array[] = [];
    for await (const chunk of w.thumbs[0]?.open() ?? []) streamed.push(chunk);
    expect([Buffer.concat(streamed), w.reads.slice(readsBefore)]).toEqual([PNG, ['f-png']]);
    expect(w.cloud.uploads[0]).toMatchObject({ thumbSize: 4, thumbSha256: sha(jpeg) });
    expect(w.s3.puts.map((each) => each.bytes)).toEqual([PNG, jpeg]);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored', thumb: true });
    w.uploader.stop();
  });
});

describe("the stage bucket's host pin (R5, D280: the exact host the mint named; the public export holds no account id)", () => {
  const hostOf = (stage: string, account = '123456789012', region = 'us-west-2'): string =>
    `sa-${stage}-data-${account}.s3.${region}.amazonaws.com`;
  const urlOf = (host: string): string => `https://${host}/connect/a/hosts/h/artifacts/k?X-Amz-Signature=s`;

  it('accepts an address on the pinned host and on no other', () => {
    expect(addressProblem(urlOf(BUCKET), BUCKET)).toBeUndefined();
  });

  it('refuses a bucket of the same shape in another account, naming the host it was given', () => {
    expect(addressProblem(urlOf(OTHER_ACCOUNT_BUCKET), BUCKET)).toEqual({
      code: 'not_bucket',
      host: OTHER_ACCOUNT_BUCKET,
    });
  });

  it("refuses the other stage's bucket of the same account", () => {
    expect(addressProblem(urlOf(hostOf('prod')), hostOf('beta'))).toMatchObject({ code: 'not_bucket' });
    expect(addressProblem(urlOf(hostOf('beta')), hostOf('prod'))).toMatchObject({ code: 'not_bucket' });
  });

  it.each([
    ['an account of 11 digits', hostOf('beta', '12345678901')],
    ['an account of 13 digits', hostOf('beta', '1234567890123')],
    ['an account with a letter', hostOf('beta', '12345678901a')],
    ['another region', hostOf('beta', '123456789012', 'us-east-1')],
    ['a host before the name', `x.${BUCKET}`],
    ['a host after the name', `${BUCKET}.evil.example`],
    ['a path-style address', 's3.us-west-2.amazonaws.com'],
    ['another bucket family', 'sa-beta-logs-123456789012.s3.us-west-2.amazonaws.com'],
    ['no account at all', 'sa-beta-data-.s3.us-west-2.amazonaws.com'],
    ['the name with a trailing dot', `${BUCKET}.`],
  ])('refuses %s', (_why, host) => {
    expect(addressProblem(urlOf(host), BUCKET)).toEqual({ code: 'not_bucket', host });
  });

  it('refuses a name with a port, with credentials, over http, and a string that is no address', () => {
    expect(addressProblem(`https://${BUCKET}:8443/k`, BUCKET)).toEqual({ code: 'not_bucket', host: BUCKET });
    expect(addressProblem(`https://user:pw@${BUCKET}/k`, BUCKET)).toEqual({ code: 'not_bucket', host: BUCKET });
    expect(addressProblem(`http://${BUCKET}/k`, BUCKET)).toEqual({ code: 'not_https', host: BUCKET });
    expect(addressProblem('not an address', BUCKET)).toEqual({ code: 'not_an_address', host: undefined });
  });

  it("cuts a host it names at 253 characters, a DNS name's longest, and never names the path or the signature", () => {
    const long = `${'a'.repeat(300)}.evil.example`;
    const problem = addressProblem(urlOf(long), BUCKET);
    expect(problem?.host).toBe(long.slice(0, 253));
    expect(JSON.stringify(problem)).not.toContain('X-Amz-Signature');
  });

  it("sends nothing to another account's bucket of the same shape, and logs both hosts, never the address", async () => {
    const w = world();
    const elsewhere = { url: `https://${OTHER_ACCOUNT_BUCKET}/k?X-Amz-Signature=secret-sig`, headers: {} };
    for (let i = 0; i < 4; i += 1) w.cloud.uploadAnswers.push({ kind: 'granted', file: elsewhere, thumb: null });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(5_000 + 30_000 + 120_000 + 1_000);
    expect(w.s3.puts).toEqual([]);
    expect(w.uploader.counts.get('file_not_bucket')).toBe(4);
    expect(w.cloud.dones).toEqual([{ id: idOf(2), who: 'owner', gaveUp: true }]);
    const refusals = w.logger.entries.filter((each) => each.event === 'cloud.artifact_try_failed');
    expect(refusals).toHaveLength(4);
    for (const each of refusals)
      expect(each.fields).toEqual({
        id: idOf(2),
        size: 3,
        code: 'file_not_bucket',
        host: OTHER_ACCOUNT_BUCKET,
        bucket: BUCKET,
      });
    expect(JSON.stringify(w.logger.entries)).not.toContain('secret-sig');
    w.uploader.stop();
  });

  it("refuses the thumbnail's address in another account's bucket, storing the file without it, and names both hosts", async () => {
    const w = world({ thumb: Buffer.from([0xff, 0xd8, 0xff]) });
    w.cloud.uploadAnswers.push({
      kind: 'granted',
      file: address('f'),
      thumb: { url: `https://${OTHER_ACCOUNT_BUCKET}/t?X-Amz-Signature=secret-sig`, headers: {} },
    });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-png', 'p.png')]);
    await w.clock.advance(1_000);
    expect(w.s3.puts.map((each) => each.url)).toEqual([address('f').url]);
    expect(w.uploader.counts.get('thumb_not_bucket')).toBe(1);
    expect(w.logger.entries.find((each) => each.event === 'cloud.artifact_thumb_refused')?.fields).toMatchObject({
      code: 'not_bucket',
      host: OTHER_ACCOUNT_BUCKET,
      bucket: BUCKET,
    });
    w.uploader.stop();
  });

  it('sends nothing while no relay token has named a bucket, retrying, then gives up, saying why', async () => {
    const w = world();
    w.bucket = undefined;
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(5_000 + 30_000 + 120_000 + 1_000);
    expect(w.s3.puts).toEqual([]);
    expect(w.uploader.counts.get('file_no_bucket')).toBe(4);
    expect(w.logger.entries.find((each) => each.event === 'cloud.artifact_try_failed')?.fields).toMatchObject({
      code: 'file_no_bucket',
      why: 'no relay token has named the stage bucket yet, or the mint named none',
    });
    w.uploader.stop();
  });

  it('follows the mint: a bucket named later is the one an address must be on', async () => {
    const w = world();
    w.bucket = undefined;
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.uploader.counts.get('file_no_bucket')).toBe(1);
    w.bucket = BUCKET;
    await w.clock.advance(5_000);
    expect(w.s3.puts).toHaveLength(1);
    w.uploader.stop();
  });
});

describe('bounds, tries and 429s (R5, R6, R8, R35, A4)', () => {
  it('refuses a file address on another host name, retries with a new address, then gives up with gave_up', async () => {
    const w = world();
    const elsewhere = { url: 'https://evil.example/k', headers: {} };
    for (let i = 0; i < 4; i += 1) w.cloud.uploadAnswers.push({ kind: 'granted', file: elsewhere, thumb: null });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(5_000 + 30_000 + 120_000 + 1_000);
    expect(w.s3.puts).toEqual([]);
    expect(w.cloud.uploads.map((each) => each.id)).toEqual([idOf(2), idOf(2), idOf(2), idOf(2)]);
    expect(w.cloud.dones).toEqual([{ id: idOf(2), who: 'owner', gaveUp: true }]);
    expect(w.announced[0]?.body).toMatchObject({ form: 'refused', why: 'failed' });
    w.uploader.stop();
  });

  it('refuses an http address and a thumbnail address elsewhere, storing the file without the thumbnail', async () => {
    const w = world({ thumb: Buffer.from([0xff, 0xd8, 0xff]) });
    w.cloud.uploadAnswers.push(
      { kind: 'granted', file: { url: `http://${BUCKET}/k`, headers: {} }, thumb: null },
      { kind: 'granted', file: address('f'), thumb: { url: `https://${BUCKET}.evil.example/t`, headers: {} } },
    );
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-png', 'p.png')]);
    await w.clock.advance(6_000);
    expect(w.s3.puts.map((each) => each.url)).toEqual([address('f').url]);
    expect(w.uploader.counts.get('file_not_https')).toBe(1);
    expect(w.uploader.counts.get('thumb_not_bucket')).toBe(1);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored' });
    w.uploader.stop();
  });

  it.each([
    ['500 MB', 524_288_000, 'clip.mp4', 60],
    ['5 GB', 5_368_709_120, 'clip.mp4', 522],
  ])(
    'abandons a PUT of %s at its bound by the fake clock, though it keeps making progress',
    async (_n, size, name, minutes) => {
      const w = world();
      w.s3.modes.push('trickle', 'hang', 'hang', 'hang');
      await w.uploader.start();
      await w.uploader.returned('chat', reply('alice'), [returned('f-2', name, size)]);
      await w.clock.advance(minutes * 60_000 - 1_000);
      expect(w.s3.aborted).toBe(0);
      await w.clock.advance(1_000);
      expect(w.s3.aborted).toBe(1);
      w.uploader.stop();
    },
  );

  it('abandons a PUT after 60 s without progress', async () => {
    const w = world();
    w.s3.modes.push('hang');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(59_000);
    expect(w.s3.aborted).toBe(0);
    await w.clock.advance(1_000);
    expect(w.s3.aborted).toBe(1);
    expect(w.logger.entries.find((each) => each.event === 'cloud.artifact_try_failed')?.fields).toMatchObject({
      code: 'put_failed',
      why: 'the PUT made no progress for 60 s',
    });
    w.uploader.stop();
  });

  it('retries a failed PUT after 5, 30 and 120 s, each with a new address under the same id, then gives up', async () => {
    const w = world();
    w.s3.modes.push('failed', 'failed', 'failed', 'failed');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.s3.puts).toHaveLength(1);
    await w.clock.advance(5_000);
    expect(w.s3.puts).toHaveLength(2);
    await w.clock.advance(30_000);
    expect(w.s3.puts).toHaveLength(3);
    await w.clock.advance(118_000);
    expect(w.s3.puts).toHaveLength(3);
    await w.clock.advance(1_000);
    expect(new Set(w.s3.puts.map((each) => each.url)).size).toBe(4);
    expect(new Set(w.cloud.uploads.map((each) => each.id))).toEqual(new Set([idOf(2)]));
    expect(w.cloud.dones).toEqual([{ id: idOf(2), who: 'owner', gaveUp: true }]);
    expect(w.announced.map((each) => each.body['why'])).toEqual(['failed']);
    expect(w.logger.entries.find((each) => each.event === 'cloud.artifact_upload')?.fields).toEqual({
      id: idOf(2),
      size: 3,
      outcome: 'failed',
    });
    // Each failed try says why, and the file given up is an error of its own (§11): nothing else records the loss.
    const tried = { code: 'put_failed', why: 'S3 answered 500' };
    expect(
      w.logger.entries
        .filter((each) => each.level !== 'info')
        .map(({ level, event, fields }) => [level, event, fields['code'], fields['why'], fields['error']]),
    ).toEqual([
      ...Array.from({ length: 4 }, () => ['warn', 'cloud.artifact_try_failed', tried.code, tried.why, undefined]),
      ['error', 'cloud.artifact_upload_failed', undefined, undefined, new Error('put_failed: S3 answered 500')],
    ]);
    w.uploader.stop();
  });

  it.each(['precondition', 'lost'] as const)(
    'follows a PUT that ends %s with done: stored is a success, anything else a failed try',
    async (mode) => {
      const w = world();
      w.s3.modes.push(mode, mode);
      w.cloud.doneAnswers.push({ kind: 'refused', code: 'missing' }, { kind: 'stored', thumb: false });
      await w.uploader.start();
      await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
      await w.clock.advance(1_000);
      expect(w.cloud.dones).toEqual([{ id: idOf(2), who: 'owner', gaveUp: false }]);
      await w.clock.advance(5_000);
      expect(w.cloud.dones).toHaveLength(2);
      expect(w.announced[0]?.body).toMatchObject({ form: 'stored', id: idOf(2) });
      w.uploader.stop();
    },
  );

  it('waits out a 429 for its retry-after, or 5 s without one, uses no try, and reports busy after 5 in a row', async () => {
    const w = world();
    w.cloud.uploadAnswers.push(
      { kind: 'slow', retryAfterSeconds: 30 },
      { kind: 'slow', retryAfterSeconds: undefined },
      { kind: 'slow', retryAfterSeconds: 1 },
      { kind: 'slow', retryAfterSeconds: 1 },
      { kind: 'slow', retryAfterSeconds: 1 },
    );
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(29_000);
    expect(w.cloud.uploads).toHaveLength(1);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads).toHaveLength(2);
    await w.clock.advance(4_000);
    expect(w.cloud.uploads).toHaveLength(2);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads).toHaveLength(3);
    await w.clock.advance(10_000);
    expect(w.cloud.uploads).toHaveLength(5);
    expect(w.s3.puts).toEqual([]);
    expect(w.announced.map((each) => each.body['why'])).toEqual(['busy']);
    w.uploader.stop();
  });

  it('a 429 between failed tries does not count as one', async () => {
    const w = world();
    w.s3.modes.push('failed', 'failed', 'failed');
    w.cloud.uploadAnswers.push(
      { kind: 'granted', file: address('1'), thumb: null },
      { kind: 'slow', retryAfterSeconds: 1 },
    );
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(5_000 + 1_000 + 30_000 + 120_000 + 1_000);
    expect(w.s3.puts).toHaveLength(4);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored' });
    w.uploader.stop();
  });

  it('runs two uploads at once: a third waits for one of them', async () => {
    const w = world();
    w.s3.modes.push('hang', 'hang');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1'), returned('f-2'), returned('f-3')]);
    const ids = (): number => new Set(w.cloud.uploads.map((each) => each.id)).size;
    await w.clock.advance(1_000);
    expect(ids()).toBe(2);
    // The first two are abandoned at 60 s without progress and stored at their second try, 5 s later.
    await w.clock.advance(63_000);
    expect(ids()).toBe(2);
    await w.clock.advance(2_000);
    expect(ids()).toBe(3);
    w.uploader.stop();
  });

  it('aborts an upload in flight within 5 s of file storage going off, and records it off', async () => {
    const w = world();
    w.s3.modes.push('trickle');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.clock.advance(5_000);
    expect(w.s3.aborted).toBe(1);
    expect(w.announced.map((each) => each.body['why'])).toEqual(['off']);
    expect(w.records instanceof MemoryRecords ? w.records.saved[0]?.outcome : '').toBe('off');
    w.uploader.stop();
  });

  it('logs no name and no address', async () => {
    const w = world();
    w.s3.modes.push('failed');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1', 'secret-name.txt')]);
    await w.clock.advance(10_000);
    const text = JSON.stringify(w.logger.entries);
    expect(text).not.toContain('secret-name');
    expect(text).not.toContain('X-Amz-Signature');
    expect(text).not.toContain(BUCKET);
    w.uploader.stop();
  });
});

describe("a session's list and reupload (R7, R29, R31, R39, A5)", () => {
  const owner = { sid: 'so', role: 'owner' as const, cal: 'a'.repeat(40) };
  const bea = { sid: 'sb', role: 'operator' as const, cal: GRANT.cal };

  async function stored(): Promise<ReturnType<typeof world>> {
    const w = world();
    w.grants = [GRANT];
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.uploader.returned('chat', reply(GRANT_USER, 'r-2'), [returned('f-2')]);
    await w.clock.advance(1_000);
    return w;
  }

  async function ask(w: ReturnType<typeof world>, viewer: typeof owner | typeof bea, request: unknown, room = true) {
    const answers: Readonly<Record<string, unknown>>[] = [];
    const read = readFileRequest(request as Record<string, unknown>);
    if (read === undefined) throw new Error('not a file_req');
    await w.uploader.request(viewer, read, room, (body) => answers.push(body), w.forget);
    await w.clock.advance(1_000);
    return answers;
  }

  it("lists only the session's own files; another user's list and reupload get the answer for an unknown file", async () => {
    const w = await stored();
    const ownList = await ask(w, owner, { k: 'file_req', id: 1, form: 'list', page: 0 });
    expect(ownList).toHaveLength(1);
    expect((ownList[0]?.['entries'] as { rid: string }[]).map((each) => each.rid)).toEqual([idOf(1)]);
    const beaList = await ask(w, bea, { k: 'file_req', id: 2, form: 'list', page: 0 });
    expect((beaList[0]?.['entries'] as { rid: string }[]).map((each) => each.rid)).toEqual([idOf(3)]);
    const uploads = w.cloud.uploads.length;
    await expect(ask(w, bea, { k: 'file_req', id: 3, form: 'reupload', rid: idOf(1) })).resolves.toEqual([
      { why: 'unknown' },
    ]);
    await expect(ask(w, owner, { k: 'file_req', id: 4, form: 'reupload', rid: idOf(9) })).resolves.toEqual([
      { why: 'unknown' },
    ]);
    expect(w.cloud.uploads).toHaveLength(uploads);
    w.uploader.stop();
  });

  it('copies a file back under a new id, gone when its bytes differ or are not held', async () => {
    const w = await stored();
    await expect(ask(w, owner, { k: 'file_req', id: 1, form: 'reupload', rid: idOf(1) })).resolves.toEqual([
      { form: 'reupload', stored: idOf(5) },
    ]);
    expect(w.cloud.uploads.at(-1)).toMatchObject({ id: idOf(5), who: 'owner', name: 'out.txt' });
    w.files.set('f-1', Buffer.from('changed'));
    await expect(ask(w, owner, { k: 'file_req', id: 2, form: 'reupload', rid: idOf(1) })).resolves.toEqual([
      { why: 'gone' },
    ]);
    w.files.delete('f-1');
    await expect(ask(w, owner, { k: 'file_req', id: 3, form: 'reupload', rid: idOf(1) })).resolves.toEqual([
      { why: 'gone' },
    ]);
    w.uploader.stop();
  });

  it('answers busy past 6 copies a minute from one session', async () => {
    const w = await stored();
    const whys: unknown[] = [];
    for (let id = 0; id < 7; id += 1)
      whys.push((await ask(w, owner, { k: 'file_req', id, form: 'reupload', rid: idOf(1) }))[0]?.['why']);
    expect(whys).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'busy']);
    w.uploader.stop();
  });

  it('answers a list busy without the room for a page', async () => {
    const w = await stored();
    await expect(ask(w, owner, { k: 'file_req', id: 1, form: 'list', page: 0 }, false)).resolves.toEqual([
      { why: 'busy' },
    ]);
    w.uploader.stop();
  });

  it("records a file returned with storage off, 'off' and never uploaded, and lists it on the server (applications R121)", async () => {
    const w = world();
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.uploader.start();
    await w.uploader.returned('app-image-generation', reply('alice'), [
      returned('f-png', 'b1.png'),
      returned('f-1', 'b1.json'),
    ]);
    await w.clock.advance(1_000);
    expect([w.cloud.uploads, w.reads, w.announced]).toEqual([[], [], []]);
    await expect(ask(w, owner, { k: 'file_req', id: 1, form: 'list', page: 0 })).resolves.toEqual([
      {
        form: 'list',
        entries: [
          {
            rid: idOf(2),
            stored: null,
            name: 'b1.json',
            type: 'application/json',
            size: 3,
            sha256: sha(BYTES['f-1'] as Buffer),
            channel: 'app-image-generation',
            at: '2026-11-28T12:00:00.000Z',
            state: 'server',
          },
          {
            rid: idOf(1),
            stored: null,
            name: 'b1.png',
            type: 'image/png',
            size: PNG.length,
            sha256: sha(PNG),
            channel: 'app-image-generation',
            at: '2026-11-28T12:00:00.000Z',
            state: 'server',
          },
        ],
        more: false,
      },
    ]);
    // A copy back needs storage on: it is answered `off`, and nothing is read or sent.
    await expect(ask(w, owner, { k: 'file_req', id: 2, form: 'reupload', rid: idOf(1) })).resolves.toEqual([
      { why: 'off' },
    ]);
    expect([w.cloud.uploads, w.reads]).toEqual([[], []]);
    w.uploader.stop();
  });

  // The owner, 2026-12-07, on Prod: "If the file is gone then I shouldn't see it in the file list or in the thumbnails
  // list." files-tab-redesign R4, Q8: a record the daemon no longer holds is listed `gone`; a stored one stays `stored`.
  it('lists a record whose file the daemon no longer holds as gone, asking once; a held one server, a stored one stored', async () => {
    const w = world();
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1'), returned('f-2'), returned('f-3')]);
    await w.clock.advance(1_000);
    // The daemon lost f-2 (before 0f88c1bcd, a restart removed a team's files).
    w.files.delete('f-2');
    const states = async (id: number) =>
      (
        (await ask(w, owner, { k: 'file_req', id, form: 'list', page: 0 }))[0]?.['entries'] as Record<string, unknown>[]
      ).map((each) => [each['rid'], each['state']]);
    await expect(states(1)).resolves.toEqual([
      [idOf(3), 'server'],
      [idOf(2), 'gone'],
      [idOf(1), 'server'],
    ]);
    expect([...w.heads].sort((a, b) => a.localeCompare(b))).toEqual(['f-1', 'f-2', 'f-3']);
    // A file gone stays gone, even were the id held again, and is not asked again; a held one is asked each list.
    w.files.set('f-2', BYTES['f-2'] as Buffer);
    w.files.delete('f-3');
    w.heads.length = 0;
    await expect(states(2)).resolves.toEqual([
      [idOf(3), 'gone'],
      [idOf(2), 'gone'],
      [idOf(1), 'server'],
    ]);
    expect([...w.heads].sort((a, b) => a.localeCompare(b))).toEqual(['f-1', 'f-3']);
    // No byte was read for any list.
    expect(w.reads).toEqual([]);
    w.uploader.stop();
  });

  it('lists a stored record stored without asking the daemon, held or not: its online copy is the file (cloud-connect-artifacts R17)', async () => {
    const w = await stored();
    w.files.delete('f-1');
    w.heads.length = 0;
    const listed = (await ask(w, owner, { k: 'file_req', id: 1, form: 'list', page: 0 }))[0]?.['entries'] as Record<
      string,
      unknown
    >[];
    expect(listed.map((each) => [each['rid'], each['stored'], each['state']])).toEqual([[idOf(1), idOf(2), 'stored']]);
    expect(w.heads).toEqual([]);
    w.uploader.stop();
  });

  it("a HEAD that fails is the list request's failure, never an answer of server or gone", async () => {
    const w = world();
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    await w.clock.advance(1_000);
    w.headError = new Error('the HEAD timed out');
    const answers: unknown[] = [];
    const read = readFileRequest({ k: 'file_req', id: 1, form: 'list', page: 0 });
    if (read === undefined) throw new Error('not a file_req');
    await expect(w.uploader.request(owner, read, true, (body) => answers.push(body), w.forget)).rejects.toThrow(
      'the HEAD timed out',
    );
    expect(answers).toEqual([]);
    w.uploader.stop();
  });

  it("recalls a channel's history: each returned file no record names, once, at its message's time; nothing else (R121)", async () => {
    const w = world();
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1')]);
    const history = [
      {
        type: 'message',
        at: '2026-12-05T13:00:00.000Z',
        conversation: 'k-1',
        user: 'alice',
        files: [returned('f-1'), returned('f-png', 'b1.png')],
      },
      { type: 'tool_done', at: '2026-12-05T13:00:01.000Z', files: [returned('f-2')] },
      { type: 'message', at: 'yesterday', user: 'alice', files: [returned('f-3')] },
      {
        type: 'message',
        at: '2026-12-05T13:00:02.000Z',
        conversation: 'k-2',
        user: GRANT_USER,
        files: [returned('f-2', 'b2.png')],
      },
    ];
    await w.uploader.recall('app-image-generation', history);
    await w.uploader.recall('app-image-generation', history);
    await w.clock.advance(1_000);
    const listed = (await ask(w, owner, { k: 'file_req', id: 1, form: 'list', page: 0 }))[0]?.['entries'] as Record<
      string,
      unknown
    >[];
    expect(listed.map((each) => [each['rid'], each['name'], each['channel'], each['at'], each['state']])).toEqual([
      [idOf(2), 'b1.png', 'app-image-generation', '2026-12-05T13:00:00.000Z', 'server'],
      [idOf(1), 'out.txt', 'chat', '2026-11-28T12:00:00.000Z', 'server'],
    ]);
    expect(w.cloud.uploads).toEqual([]);
    w.uploader.stop();
  });

  it('finds a record by its id only for a session that may see its user, with its declared type (R121, R124)', async () => {
    const w = world();
    w.grants = [GRANT];
    w.inputs = { ...ON, artifacts: { hostId: 'h', on: false, agreement: null } };
    await w.uploader.start();
    await w.uploader.returned('app-image-generation', reply('alice'), [returned('f-png', 'b1.png')]);
    await w.uploader.returned('chat', reply(GRANT_USER, 'r-2'), [returned('f-2')]);
    await expect(w.uploader.find(owner, idOf(1))).resolves.toEqual({
      fileId: 'f-png',
      size: PNG.length,
      sha256: sha(PNG),
      user: 'alice',
      type: 'image/png',
    });
    await expect(
      Promise.all([w.uploader.find(bea, idOf(1)), w.uploader.find(owner, idOf(2)), w.uploader.find(owner, idOf(9))]),
    ).resolves.toEqual([undefined, undefined, undefined]);
    await expect(w.uploader.find(bea, idOf(2))).resolves.toEqual({
      fileId: 'f-2',
      size: 4,
      sha256: sha(BYTES['f-2'] as Buffer),
      user: GRANT_USER,
      type: 'text/plain',
    });
    w.uploader.stop();
  });

  it('names an account limit account_limit to a session that is not the owner, and nothing else differently', () => {
    expect(['over_quota', 'upload_limit', 'stage_limit', 'not_agreed'].map((why) => whyFor('operator', why))).toEqual([
      'account_limit',
      'account_limit',
      'stage_limit',
      'not_agreed',
    ]);
    expect(['over_quota', 'upload_limit', 'stage_limit', 'not_agreed'].map((why) => whyFor('owner', why))).toEqual([
      'over_quota',
      'upload_limit',
      'stage_limit',
      'not_agreed',
    ]);
  });

  it('registers file_req and file_info with their rates and sizes, and the registry still holds', () => {
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
    expect(kindOf('file_req')).toEqual({
      kind: 'file_req',
      direction: 'tab>host',
      burst: 1,
      everySeconds: 1,
      maxBytes: 1_024,
      whenFull: 'drop-oldest',
      roles: ['owner', 'operator'],
    });
    expect(kindOf('file_info')).toEqual({
      kind: 'file_info',
      direction: 'host>tab',
      burst: 1,
      everySeconds: 1,
      maxBytes: 61_440,
      whenFull: 'close',
      roles: null,
    });
    expect(fileInfoOk({ k: 'file_info', id: 1, why: 'busy' })).toBe(true);
    expect(fileInfoOk({ k: 'file_info', id: 1, why: 'busy', extra: 1 })).toBe(false);
    expect(readFileRequest({ k: 'file_req', id: 1, form: 'list', page: 0, more: 1 })).toBeUndefined();
  });

  it('reads delete and rename by their exact keys, and checks their answers and the refusal invalid (files-delete-rename R9, A1)', () => {
    const rid = 'b'.repeat(32);
    expect(readFileRequest({ k: 'file_req', id: 7, form: 'delete', rid })).toEqual({ id: 7, form: 'delete', rid });
    expect(readFileRequest({ k: 'file_req', id: 8, form: 'rename', rid, name: 'cat.png' })).toEqual({
      id: 8,
      form: 'rename',
      rid,
      name: 'cat.png',
    });
    // A name R12 refuses is read: the uploader answers it `invalid` rather than the relay dropping it.
    expect(readFileRequest({ k: 'file_req', id: 8, form: 'rename', rid, name: ' a/b' })).toEqual({
      id: 8,
      form: 'rename',
      rid,
      name: ' a/b',
    });
    // 255 bytes of UTF-8 is the most: 85 three-byte characters.
    expect(readFileRequest({ k: 'file_req', id: 8, form: 'rename', rid, name: '\u20ac'.repeat(85) })).toEqual({
      id: 8,
      form: 'rename',
      rid,
      name: '\u20ac'.repeat(85),
    });
    for (const request of [
      { k: 'file_req', id: 7, form: 'delete', rid, extra: 1 },
      { k: 'file_req', id: 7, form: 'delete', rid: 'b'.repeat(31) },
      { k: 'file_req', id: 7, form: 'delete', rid: 'B'.repeat(32) },
      { k: 'file_req', id: 7, form: 'delete', rid, name: 'a.png' },
      { k: 'file_req', id: 7, form: 'delete' },
      { k: 'file_req', id: 8, form: 'rename', rid, name: 'a.png', extra: 1 },
      { k: 'file_req', id: 8, form: 'rename', rid: 'b'.repeat(31), name: 'a.png' },
      { k: 'file_req', id: 8, form: 'rename', rid, name: '' },
      { k: 'file_req', id: 8, form: 'rename', rid, name: 'a'.repeat(256) },
      { k: 'file_req', id: 8, form: 'rename', rid, name: '\u20ac'.repeat(85) + 'a' },
      { k: 'file_req', id: 8, form: 'rename', rid, name: 3 },
      { k: 'file_req', id: 8, form: 'rename', rid },
      { k: 'file_req', id: -1, form: 'delete', rid },
    ])
      expect(readFileRequest(request)).toBeUndefined();
    const stored = 'c'.repeat(32);
    for (const body of [
      { k: 'file_info', id: 7, form: 'delete', stored: null },
      { k: 'file_info', id: 7, form: 'delete', stored },
      { k: 'file_info', id: 8, form: 'rename', name: 'a.png' },
      { k: 'file_info', id: 8, why: 'invalid' },
    ]) {
      expect(fileInfoOk(body)).toBe(true);
      expect(fileInfoOk({ ...body, extra: 1 })).toBe(false);
    }
    for (const body of [
      { k: 'file_info', id: 7, form: 'delete' },
      { k: 'file_info', id: 7, form: 'delete', stored: 'c'.repeat(31) },
      { k: 'file_info', id: 7, form: 'delete', stored: 1 },
      { k: 'file_info', id: 8, form: 'rename', name: 1 },
      { k: 'file_info', id: 8, form: 'rename' },
      { k: 'file_info', id: 8, why: 'nope' },
    ])
      expect(fileInfoOk(body)).toBe(false);
  });
});

describe('the owner deletes and renames a record (docs/plans/archive/files-delete-rename.md R11 to R13; A3 to A5)', () => {
  const owner = { sid: 'so', role: 'owner' as const, cal: 'a'.repeat(40) };
  const OFF: StorageInputs = { ...ON, stageArtifacts: false };
  const A = idOf(1);
  const B = idOf(2);

  /** Two records kept without an upload, storage off: A (`f-1`, b1.png) and B (`f-2`, b2.png). */
  async function kept(): Promise<ReturnType<typeof world>> {
    const w = world();
    w.inputs = OFF;
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1', 'b1.png'), returned('f-2', 'b2.png')]);
    await w.uploader.settled();
    return w;
  }

  async function ask(w: ReturnType<typeof world>, request: Record<string, unknown>) {
    const answers: Readonly<Record<string, unknown>>[] = [];
    const read = readFileRequest({ k: 'file_req', id: 1, ...request });
    if (read === undefined) throw new Error('not a file_req');
    await w.uploader.request(owner, read, true, (body) => answers.push(body), w.forget);
    await w.uploader.settled();
    return answers;
  }
  const listed = async (w: ReturnType<typeof world>) =>
    ((await ask(w, { form: 'list', page: 0 }))[0]?.['entries'] as { rid: string; name: string }[]).map((e) => [
      e.rid,
      e.name,
    ]);
  const saved = (w: ReturnType<typeof world>) => (w.records as MemoryRecords).saved;

  it('a record deleted: the daemon asked once with its file id, every record of a file id it names marked deleted and saved, none listed, found or copied again', async () => {
    const w = await kept();
    w.removeAnswer = () => Promise.resolve({ kind: 'deleted', ids: ['f-1', 'f-2'] });
    const before = saved(w);
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ form: 'delete', stored: null }]);
    expect(w.removes).toEqual(['f-1']);
    expect(saved(w)).toEqual(before.map((record) => ({ ...record, deleted: true })));
    expect(await listed(w)).toEqual([]);
    expect(await w.uploader.find(owner, A)).toBeUndefined();
    expect(await ask(w, { form: 'reupload', rid: A })).toEqual([{ why: 'unknown' }]);
    expect(await ask(w, { form: 'rename', rid: A, name: 'cat.png' })).toEqual([{ why: 'unknown' }]);
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ why: 'unknown' }]);
    expect(w.removes).toEqual(['f-1']);
    expect(w.forgot).toEqual([
      [
        ['f-1', 'f-2'],
        [sha(BYTES['f-1'] as Buffer), sha(BYTES['f-2'] as Buffer)],
      ],
    ]);
    expect(w.logger.entries.filter((e) => e.event === 'cloud.file_managed')).toEqual([
      { level: 'info', event: 'cloud.file_managed', fields: { operation: 'delete', size: 3, outcome: 'deleted' } },
    ]);
    w.uploader.stop();
  });

  it("answers the record's online copy in stored, and aborts a running upload of it", async () => {
    const w = world();
    w.s3.modes.push('hang');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('alice'), [returned('f-1', 'b1.png')]);
    await w.clock.advance(1_000);
    expect(w.s3.aborted).toBe(0);
    const answers = await ask(w, { form: 'delete', rid: A });
    await w.clock.advance(1_000);
    expect(answers).toEqual([{ form: 'delete', stored: null }]);
    expect(w.s3.aborted).toBe(1);
    expect(saved(w).map((r) => [r.rid, r.deleted])).toEqual([[A, true]]);
    const stored = world();
    await stored.uploader.start();
    await stored.uploader.returned('chat', reply('alice'), [returned('f-1', 'b1.png')]);
    await stored.clock.advance(1_000);
    const copy = saved(stored)[0]?.stored;
    expect(copy).toBe(idOf(2));
    expect(await ask(stored, { form: 'delete', rid: A })).toEqual([{ form: 'delete', stored: copy }]);
    w.uploader.stop();
    stored.uploader.stop();
  });

  it('a 404 marks the record alone and answers as a delete; busy and failed leave every record as it was', async () => {
    const w = await kept();
    const before = saved(w);
    w.removeAnswer = () => Promise.resolve({ kind: 'busy' });
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ why: 'busy' }]);
    w.removeAnswer = () => Promise.resolve({ kind: 'failed', why: 'the daemon answered 500' });
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ why: 'failed' }]);
    w.removeAnswer = () => Promise.reject(new Error('the call passed its bound'));
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ why: 'failed' }]);
    expect(saved(w)).toEqual(before);
    w.removeAnswer = () => Promise.resolve({ kind: 'gone' });
    expect(await ask(w, { form: 'delete', rid: A })).toEqual([{ form: 'delete', stored: null }]);
    expect(saved(w).map((r) => [r.rid, r.deleted])).toEqual([
      [A, true],
      [B, undefined],
    ]);
    expect(await listed(w)).toEqual([[B, 'b2.png']]);
    // B still holds its own sha256, which is not A's: A's is forgotten.
    expect(w.forgot).toEqual([[['f-1'], [sha(BYTES['f-1'] as Buffer)]]]);
    expect(w.logger.entries.filter((e) => e.event === 'cloud.file_managed').map((e) => e.fields['outcome'])).toEqual([
      'busy',
      'failed',
      'failed',
      'deleted',
    ]);
    expect(w.logger.entries.filter((e) => e.event === 'cloud.file_manage_failed')).toEqual([
      {
        level: 'error',
        event: 'cloud.file_manage_failed',
        fields: { operation: 'delete', error: new Error('the daemon answered 500') },
      },
      {
        level: 'error',
        event: 'cloud.file_manage_failed',
        fields: { operation: 'delete', error: new Error('the call passed its bound') },
      },
    ]);
    w.uploader.stop();
  });

  it('runs one at a time in arrival order, 20 waiting at most: the twenty-second while one runs is busy', async () => {
    const w = await kept();
    let release: () => void = () => undefined;
    w.removeAnswer = (fileId) =>
      new Promise((resolve) => {
        release = () => {
          resolve({ kind: 'deleted', ids: [fileId] });
        };
      });
    const answers: [number, Readonly<Record<string, unknown>>][] = [];
    const asked = Array.from({ length: 21 }, (_, i) => {
      const read = readFileRequest({ k: 'file_req', id: i, form: 'rename', rid: B, name: `n${String(i)}.png` });
      if (read === undefined) throw new Error('not a file_req');
      return read;
    });
    const first = readFileRequest({ k: 'file_req', id: 99, form: 'delete', rid: A });
    if (first === undefined) throw new Error('not a file_req');
    const running = w.uploader.request(owner, first, true, (body) => answers.push([99, body]), w.forget);
    await Promise.resolve();
    const waiting = asked
      .slice(0, 20)
      .map((read) => w.uploader.request(owner, read, true, (body) => answers.push([read.id, body]), w.forget));
    // The twenty-second: one running and twenty waiting. Bounded, so a cap that queues it fails here, never hangs
    // (the short review UT-L4).
    const extra = w.uploader.request(
      owner,
      present(asked[20], 'the 22nd'),
      true,
      (body) => answers.push([20, body]),
      w.forget,
    );
    await Promise.race([extra, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    expect(answers).toEqual([[20, { why: 'busy' }]]);
    release();
    await Promise.all([running, ...waiting]);
    expect(answers.map(([id]) => id)).toEqual([20, 99, ...Array.from({ length: 20 }, (_, i) => i)]);
    expect(answers.at(-1)).toEqual([19, { form: 'rename', name: 'n19.png' }]);
    w.uploader.stop();
  });

  it('a record renamed: only its name changes, the daemon is never asked; every name R12 refuses is invalid', async () => {
    const w = await kept();
    const before = saved(w);
    expect(await ask(w, { form: 'rename', rid: A, name: 'cat.png' })).toEqual([{ form: 'rename', name: 'cat.png' }]);
    expect(saved(w)).toEqual([{ ...present(before[0], 'A'), name: 'cat.png' }, before[1]]);
    expect(await listed(w)).toEqual([
      [B, 'b2.png'],
      [A, 'cat.png'],
    ]);
    // `.cat.png` and a name not in NFC are refused by fileNameProblem alone (the short review UT-M1).
    for (const name of [
      'cat.jpg',
      'cat',
      ' cat.png',
      'cat.png ',
      'a\\b.png',
      '.png',
      'ca\u202Et.png',
      'ca\u0007t.png',
      '.cat.png',
      'cafe\u0301.png',
    ])
      expect(await ask(w, { form: 'rename', rid: A, name }), JSON.stringify(name)).toEqual([{ why: 'invalid' }]);
    // Only a name's length is the frame reader's (A1): a slash reaches the uploader, which refuses it.
    expect(await ask(w, { form: 'rename', rid: A, name: 'a/b.png' })).toEqual([{ why: 'invalid' }]);
    // A name of 256 bytes is dropped by the frame's reader (A1); handed to the uploader as it stands, it is invalid too.
    const long: string[] = [];
    await w.uploader.request(
      owner,
      { id: 3, form: 'rename', rid: A, name: `${'a'.repeat(252)}.png` },
      true,
      (body) => long.push(JSON.stringify(body)),
      w.forget,
    );
    expect(long).toEqual(['{"why":"invalid"}']);
    expect(saved(w)[0]?.name).toBe('cat.png');
    expect(await ask(w, { form: 'rename', rid: A, name: 'CAT.PNG' })).toEqual([{ form: 'rename', name: 'CAT.PNG' }]);
    // Two records may hold one name.
    expect(await ask(w, { form: 'rename', rid: B, name: 'CAT.PNG' })).toEqual([{ form: 'rename', name: 'CAT.PNG' }]);
    expect(w.removes).toEqual([]);
    expect(w.forgot).toEqual([]);
    expect(saved(w).map((each) => ({ ...each, name: '' }))).toEqual(before.map((each) => ({ ...each, name: '' })));
    w.uploader.stop();
  });

  it("takes exactly the shared vectors' accepted names and answers each refused one invalid (R12; the website's A14 checks the same list)", async () => {
    const { names } = (
      JSON.parse(
        readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'app-read-vectors.json'), 'utf8'),
      ) as {
        readonly manage: {
          readonly names: { readonly current: string; readonly accepted: string[]; readonly refused: string[] };
        };
      }
    ).manage;
    const w = await kept();
    expect(saved(w)[0]?.name).toBe(names.current);
    const answered = async (name: string) => {
      const answers: Readonly<Record<string, unknown>>[] = [];
      await w.uploader.request(
        owner,
        { id: 1, form: 'rename', rid: A, name },
        true,
        (body) => answers.push(body),
        w.forget,
      );
      await w.uploader.settled();
      return answers;
    };
    for (const name of names.accepted)
      expect(await answered(name), JSON.stringify(name)).toEqual([{ form: 'rename', name }]);
    for (const name of names.refused) expect(await answered(name), JSON.stringify(name)).toEqual([{ why: 'invalid' }]);
    expect(saved(w)[0]?.name).toBe(names.accepted.at(-1));
    w.uploader.stop();
  });

  it("a deleted file is never recorded again: not from a channel's history, not from a live reply", async () => {
    const w = await kept();
    await ask(w, { form: 'delete', rid: A });
    const count = saved(w).length;
    await w.uploader.recall('chat', [
      {
        type: 'message',
        files: [returned('f-1', 'b1.png')],
        conversation: 'm-1',
        user: 'alice',
        at: '2026-12-06T00:00:00Z',
      },
    ]);
    w.inputs = ON;
    await w.clock.advance(2_000);
    await w.uploader.returned('chat', reply('alice'), [returned('f-1', 'b1.png')]);
    await w.uploader.settled();
    expect(saved(w)).toHaveLength(count);
    expect(await listed(w)).toEqual([[B, 'b2.png']]);
    expect(w.cloud.uploads).toEqual([]);
    w.uploader.stop();
  });
});

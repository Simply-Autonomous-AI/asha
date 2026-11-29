// Cloud Connect 4's uploader against a fake cloud and a fake S3 (the web plan cloud-connect-artifacts.md, R3–R8,
// R29, R31, R35, R37, R39; A2, A4, A5, A16): the five conditions, the files agreement pinned by its sha256, every
// returned file asked for, `exists`, the grant match, the `PUT` to the stage bucket only, its bounds by the fake
// clock, the tries, the `429`s, two at once, the abort within 5 s of off, the 0600 record, and a session's `list` and
// `reupload` with their limits.

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  addressProblem,
  bucketHostPattern,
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
import { FileGone, Uploader, cleanName, declaredType, sizeLimit } from '../../src/daemon/cloud/artifacts.js';
import type { RelayedMessage } from '../../src/daemon/cloud/channel-content.js';
import { AGREEMENT_NUMBER, type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { Grant } from '../../src/daemon/cloud/relay-api.js';
import { FRAME_KINDS, kindOf, registryProblems } from '../../src/daemon/cloud/relay-frames.js';
import type { ThumbnailInput, ThumbnailResult } from '../../src/daemon/cloud/thumbnail.js';
import { RecordingLogger } from '../helpers/fakes.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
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

/** A beta bucket's host name: the stage, a 12-digit account (AWS's documentation example, not the company's) and the region. */
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const GRANT: Grant = { cal: 'b'.repeat(40), role: 'operator', userName: 'Bea' };
const GRANT_USER = `c${'b'.repeat(31)}`;
const AGREED_CHANNELS: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: AGREEMENT_NUMBER, at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'andrew',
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
    stage: 'beta' as 'beta' | 'prod' | undefined,
    uploader: undefined as unknown as Uploader,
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
    bucket: () => (w.stage === undefined ? undefined : bucketHostPattern(w.stage)),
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
    thumbnail: (input): Promise<ThumbnailResult> => {
      thumbs.push(input);
      return Promise.resolve(
        options.thumb === undefined ? { kind: 'none', code: 'not_image_type' } : { kind: 'made', jpeg: options.thumb },
      );
    },
    records,
    hostId: () => Promise.resolve('h'),
    announce: (user, body) => announced.push({ user, body }),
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1', 'a/b\\c\u0007.txt')]);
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
        user: 'andrew',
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
    await w.clock.advance(1_000);
    await w.uploader.returned('chat', reply('andrew', 'r-2'), [returned('f-1')]);
    await w.clock.advance(1_000);
    expect(w.cloud.uploads.map((each) => each.id)).toEqual([idOf(2), idOf(4)]);
    expect(w.s3.puts).toHaveLength(2);
    w.uploader.stop();
  });

  it('on exists sends nothing to S3 and points the message at the id the cloud named', async () => {
    const w = world();
    w.cloud.uploadAnswers.push({ kind: 'exists', id: 'e'.repeat(32), leavesAt: '2026-12-01T00:00:00.000Z' });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1'), returned('f-2')]);
    await w.clock.advance(1_000);
    expect([...new Set(w.reads)].sort((a, b) => a.localeCompare(b))).toEqual(['f-1', 'f-2']);
    w.uploader.stop();
  });

  it('does not upload a file over the limit for its type, and does upload a video between the two limits', async () => {
    expect(sizeLimit('video/mp4')).toBe(5_368_709_120);
    expect(sizeLimit('image/png')).toBe(524_288_000);
    const w = world();
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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

  it('keeps a record of each file with its fields, in a file only the daemon can read (mode 0600)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-artifacts-'));
    const file = new ArtifactRecordFile(dir);
    const w = world({ records: file });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
          user: 'andrew',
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-png', 'p.png')]);
    await w.clock.advance(1_000);
    expect(w.thumbs.map((each) => [each.type, each.size])).toEqual([['image/png', PNG.length]]);
    expect(w.cloud.uploads[0]).toMatchObject({ thumbSize: 4, thumbSha256: sha(jpeg) });
    expect(w.s3.puts.map((each) => each.bytes)).toEqual([PNG, jpeg]);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored', thumb: true });
    w.uploader.stop();
  });
});

describe("the stage bucket's host-name pin (R5; the public export holds no account id)", () => {
  const ACCOUNT = '123456789012';
  const hostOf = (stage: string, account = ACCOUNT, region = 'us-west-2'): string =>
    `sa-${stage}-data-${account}.s3.${region}.amazonaws.com`;
  const urlOf = (host: string): string => `https://${host}/connect/a/hosts/h/artifacts/k?X-Amz-Signature=s`;

  it.each(['beta', 'prod'] as const)(
    "accepts only %s's own bucket name, with any 12-digit account, in us-west-2",
    (stage) => {
      expect(addressProblem(urlOf(hostOf(stage)), bucketHostPattern(stage))).toBeUndefined();
      expect(addressProblem(urlOf(hostOf(stage, '999999999999')), bucketHostPattern(stage))).toBeUndefined();
    },
  );

  it("refuses the other stage's bucket, whichever stage the relay token names", () => {
    expect(addressProblem(urlOf(hostOf('prod')), bucketHostPattern('beta'))).toBe('not_bucket');
    expect(addressProblem(urlOf(hostOf('beta')), bucketHostPattern('prod'))).toBe('not_bucket');
  });

  it.each([
    ['an account of 11 digits', hostOf('beta', '12345678901')],
    ['an account of 13 digits', hostOf('beta', '1234567890123')],
    ['an account with a letter', hostOf('beta', '12345678901a')],
    ['another region', hostOf('beta', ACCOUNT, 'us-east-1')],
    ['a host before the name', `x.${hostOf('beta')}`],
    ['a host after the name', `${hostOf('beta')}.evil.example`],
    ['a path-style address', 's3.us-west-2.amazonaws.com'],
    ['another bucket family', `sa-beta-logs-${ACCOUNT}.s3.us-west-2.amazonaws.com`],
    ['no account at all', 'sa-beta-data-.s3.us-west-2.amazonaws.com'],
  ])('refuses %s', (_why, host) => {
    expect(addressProblem(urlOf(host), bucketHostPattern('beta'))).toBe('not_bucket');
  });

  it('refuses a name with a port, with credentials, over http, and a string that is no address', () => {
    const pattern = bucketHostPattern('beta');
    expect(addressProblem(`https://${hostOf('beta')}:8443/k`, pattern)).toBe('not_bucket');
    expect(addressProblem(`https://user:pw@${hostOf('beta')}/k`, pattern)).toBe('not_bucket');
    expect(addressProblem(`http://${hostOf('beta')}/k`, pattern)).toBe('not_https');
    expect(addressProblem('not an address', pattern)).toBe('not_an_address');
  });
});

describe('bounds, tries and 429s (R5, R6, R8, R35, A4)', () => {
  it('refuses a file address on another host name, retries with a new address, then gives up with gave_up', async () => {
    const w = world();
    const elsewhere = { url: 'https://evil.example/k', headers: {} };
    for (let i = 0; i < 4; i += 1) w.cloud.uploadAnswers.push({ kind: 'granted', file: elsewhere, thumb: null });
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-png', 'p.png')]);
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
      await w.uploader.returned('chat', reply('andrew'), [returned('f-2', name, size)]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
    await w.clock.advance(59_000);
    expect(w.s3.aborted).toBe(0);
    await w.clock.advance(1_000);
    expect(w.s3.aborted).toBe(1);
    w.uploader.stop();
  });

  it('retries a failed PUT after 5, 30 and 120 s, each with a new address under the same id, then gives up', async () => {
    const w = world();
    w.s3.modes.push('failed', 'failed', 'failed', 'failed');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    w.uploader.stop();
  });

  it.each(['precondition', 'lost'] as const)(
    'follows a PUT that ends %s with done: stored is a success, anything else a failed try',
    async (mode) => {
      const w = world();
      w.s3.modes.push(mode, mode);
      w.cloud.doneAnswers.push({ kind: 'refused', code: 'missing' }, { kind: 'stored', thumb: false });
      await w.uploader.start();
      await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
    await w.clock.advance(5_000 + 1_000 + 30_000 + 120_000 + 1_000);
    expect(w.s3.puts).toHaveLength(4);
    expect(w.announced[0]?.body).toMatchObject({ form: 'stored' });
    w.uploader.stop();
  });

  it('runs two uploads at once: a third waits for one of them', async () => {
    const w = world();
    w.s3.modes.push('hang', 'hang');
    await w.uploader.start();
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1'), returned('f-2'), returned('f-3')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1', 'secret-name.txt')]);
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
    await w.uploader.returned('chat', reply('andrew'), [returned('f-1')]);
    await w.uploader.returned('chat', reply(GRANT_USER, 'r-2'), [returned('f-2')]);
    await w.clock.advance(1_000);
    return w;
  }

  async function ask(w: ReturnType<typeof world>, viewer: typeof owner | typeof bea, request: unknown, room = true) {
    const answers: Readonly<Record<string, unknown>>[] = [];
    const read = readFileRequest(request as Record<string, unknown>);
    if (read === undefined) throw new Error('not a file_req');
    await w.uploader.request(viewer, read, room, (body) => answers.push(body));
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
      roles: ['owner'],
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
});

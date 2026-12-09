// A direct upload on the host (the web repository's plan direct-uploads.md, R3 to R5, R14, R15, R25; A2), against an
// injected daemon, fetch route, GET and the world's test clock: a `check` answered `go` holding no spool file, or each
// refusal R4 names (busy, not-ready, failed with the channels off, the disk's free and needed space); a `ready` fetched,
// opened, checked and posted to the daemon once as its exact plaintext, the done route told, the spool emptied and the
// key overwritten; a `ready` from a session that reconnected joining the fetch, and one after it answered the same id,
// with one fetch and one post in all and the id spent once; and the upload's lines holding its size, part count and
// outcome, never its name or key. Every case over real sockets and the clock's retries is the integration test's
// (tests/integration/cloud-upload-fetch.test.ts, A7).

import { describe, expect, it } from 'vitest';

import { DirectUploads, readUpS3, type UpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import type { UploadsControl } from '../../src/daemon/cloud/app-uploads.js';
import type { AppAnswer } from '../../src/daemon/cloud/app-requests.js';
import type {
  DoneAnswer,
  FetchAnswer,
  GetOutcome,
  ObjectGet,
  UploadsCloud,
} from '../../src/daemon/cloud/uploads-cloud.js';
import type { Spool, SpoolFile } from '../../src/daemon/cloud/spool.js';
import type { AppState, AppsResponse } from '../../src/shared/protocol.js';
import { world, type World } from '../helpers/channel-relay-world.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { pngOf, sealObject, sha256Of } from '../helpers/upload-seal.js';

const APP = 'image-generation';
const DAEMON_ID = '0123456789abcdef0123456789abcdef';
const S3_ID = 'fedcba9876543210fedcba9876543210';
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const URL_ON_BUCKET = `https://${BUCKET}/uploads/sub/host/${S3_ID}?X-Amz-Signature=abc`;
const KEY = Buffer.alloc(32, 0x37);
const UID = 'u7Kq2Zr9';
const NAME = 'family-photo.png';
const PART_BYTES = 8_388_608;

/** The daemon over loopback: one application in `state`, and each call and posted file kept. */
class FakeControl implements UploadsControl {
  readonly calls: string[] = [];
  readonly bytes: Buffer[] = [];
  state: AppState = 'ready';

  apps(boundMs: number): Promise<AppsResponse> {
    this.calls.push(`apps ${String(boundMs)}`);
    return Promise.resolve({
      contract: { major: 1, minor: 0 },
      capabilities: [],
      version: '0.2.9',
      build: 'b',
      apps: [
        {
          slug: APP,
          title: 'Image Generation',
          summary: 's',
          version: '0.1.0',
          bundle: 'b'.repeat(64),
          contract: { major: 1, minMinor: 0 },
          teams: ['image_generation'],
          state: this.state,
        },
      ],
    });
  }

  space(channel: string, boundMs: number): Promise<{ readonly ok: true }> {
    this.calls.push(`space ${channel} ${String(boundMs)}`);
    return Promise.resolve({ ok: true });
  }

  async upload(
    channel: string,
    user: string,
    file: {
      readonly name: string;
      readonly size: number;
      readonly sha256: string;
      readonly bytes: () => AsyncIterable<Uint8Array>;
    },
    boundMs: number,
  ): Promise<{ readonly ok: true; readonly upload: string }> {
    this.calls.push(`upload ${channel} ${user} ${file.name} ${String(file.size)} ${file.sha256} ${String(boundMs)}`);
    const chunks: Buffer[] = [];
    for await (const chunk of file.bytes()) chunks.push(Buffer.from(chunk));
    this.bytes.push(Buffer.concat(chunks));
    return { ok: true, upload: DAEMON_ID };
  }
}

/**
 * The fetch and done routes: each call kept with the clock's time since the rig began; the fetch grants the bucket's
 * address for `object`'s bytes, or the next of `fetchAnswers`; done answers the next of `doneAnswers`, else ok.
 */
class FakeCloud implements UploadsCloud {
  readonly calls: string[] = [];
  readonly fetchAnswers: FetchAnswer[] = [];
  readonly doneAnswers: DoneAnswer[] = [];
  fetchAnswer: FetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: 0 };

  constructor(private readonly since: () => number) {}

  fetch(upload: string, received: number): Promise<FetchAnswer> {
    this.calls.push(`fetch ${upload} ${String(received)} @${String(this.since())}`);
    return Promise.resolve(this.fetchAnswers.shift() ?? this.fetchAnswer);
  }

  done(upload: string): Promise<DoneAnswer> {
    this.calls.push(`done ${upload} @${String(this.since())}`);
    return Promise.resolve(this.doneAnswers.shift() ?? { kind: 'ok' });
  }
}

/** How the next GET goes: the object whole, or `after` bytes then a drop, or a hang until the caller's abort. */
type GetPlan =
  | { readonly kind: 'whole' }
  | { readonly kind: 'drop'; readonly after: number }
  | { readonly kind: 'hang' }
  /** A drop `ms` on the clock after the GET began, no byte given. */
  | { readonly kind: 'late'; readonly ms: number };

/** The GET: the object from the byte asked, in chunks of 64 KiB, after `gate` opens, each by the next of `plans`. */
class FakeGet implements ObjectGet {
  readonly calls: string[] = [];
  readonly plans: GetPlan[] = [];
  object: Buffer = Buffer.alloc(0);
  gate: Promise<void> = Promise.resolve();
  schedule: (run: () => void, ms: number) => () => void = () => () => undefined;

  async get(url: string, from: number, sink: (chunk: Buffer) => void, signal: AbortSignal): Promise<GetOutcome> {
    this.calls.push(`get ${new URL(url).host} ${String(from)}`);
    await this.gate;
    const plan = this.plans.shift() ?? { kind: 'whole' };
    if (plan.kind === 'hang')
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          resolve({ kind: 'dropped', detail: 'the fetch was ended' });
        });
      });
    if (plan.kind === 'late')
      return new Promise((resolve) => {
        this.schedule(() => {
          resolve({ kind: 'dropped', detail: 'no byte for 60 s' });
        }, plan.ms);
      });
    const end = plan.kind === 'drop' ? from + plan.after : this.object.length;
    try {
      for (let at = from; at < end; at += 65_536) sink(this.object.subarray(at, Math.min(at + 65_536, end)));
    } catch (error) {
      return { kind: 'stopped', error };
    }
    return plan.kind === 'drop' ? { kind: 'dropped', detail: 'the stream ended early' } : { kind: 'complete' };
  }
}

/** What the rig's spool does wrong: its `room` or `create` throws, or its file's `append` or `discard` does. */
type SpoolFault = 'room' | 'create' | 'append' | 'discard' | undefined;

/** The world's memory spool, with `fault` thrown where the rig asks. */
function faultySpool(w: World, fault: () => SpoolFault): Spool {
  const fail = (where: SpoolFault): void => {
    if (fault() === where) throw new Error(`EIO: the spool's ${String(where)} failed`);
  };
  return {
    room: (size) => {
      fail('room');
      return w.spool.room(size);
    },
    create: (size) => {
      fail('create');
      const made = w.spool.create(size);
      if (!made.ok) return made;
      const file = made.file;
      const wrapped: SpoolFile = {
        get written() {
          return file.written;
        },
        append: (bytes) => {
          fail('append');
          file.append(bytes);
        },
        read: (at, length) => file.read(at, length),
        stream: () => file.stream(),
        discard: () => {
          file.discard();
          fail('discard');
        },
      };
      return { ok: true, file: wrapped };
    },
  };
}

interface Rig {
  readonly up: DirectUploads;
  readonly control: FakeControl;
  readonly cloud: FakeCloud;
  readonly get: FakeGet;
  readonly logger: RecordingLogger;
  readonly answers: Record<string, unknown>[];
  readonly w: World;
  bucket: string | undefined;
  upPartOpen: boolean;
  relayOn: boolean;
  fault: SpoolFault;
  /** The session's answer callback throws, once the rig sets this. */
  answerThrows: boolean;
  send: (value: Record<string, unknown>, sid?: string, role?: 'owner' | 'operator') => Promise<UpS3>;
}

function rig(): Rig {
  const w = world();
  const control = new FakeControl();
  const began = w.clock.at;
  const cloud = new FakeCloud(() => w.clock.at - began);
  const get = new FakeGet();
  get.schedule = w.clock.schedule;
  const logger = new RecordingLogger();
  const answers: Record<string, unknown>[] = [];
  const r: Rig = {
    up: undefined as unknown as DirectUploads,
    control,
    cloud,
    get,
    logger,
    answers,
    w,
    bucket: BUCKET,
    upPartOpen: false,
    relayOn: true,
    fault: undefined,
    answerThrows: false,
    send: async (value, sid = 's1', role = 'owner') => {
      const frame = readUpS3(value);
      if (frame === undefined) throw new Error(`the frame did not read: ${JSON.stringify(value)}`);
      r.up.frame(
        { sid, cal: `cal-${sid}`, role, user: 'local-user', relayOn: r.relayOn },
        frame,
        (answer: AppAnswer) => {
          answers.push({ sid, ...answer });
          if (r.answerThrows) throw new Error('the session could not take the answer');
        },
      );
      await w.clock.advance(0);
      return frame;
    },
  };
  Object.assign(r, {
    up: new DirectUploads({
      logger,
      schedule: w.clock.schedule,
      control,
      spool: faultySpool(w, () => r.fault),
      cloud,
      get,
      bucket: () => r.bucket,
      upPartOpen: () => r.upPartOpen,
    }),
  });
  return r;
}

const check = (uid = UID, size = 200_000): Record<string, unknown> => ({
  k: 'up_s3',
  uid,
  form: 'check',
  app: APP,
  name: NAME,
  size,
  sha256: 'a'.repeat(64),
});

/** A `ready` for `plain`, and the rig's GET and fetch route set to serve its object. */
function readyFor(r: Rig, plain: Buffer, sha256 = sha256Of(plain)): Record<string, unknown> {
  r.get.object = sealObject(KEY, UID, plain, PART_BYTES);
  r.cloud.fetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: r.get.object.length };
  return {
    k: 'up_s3',
    uid: UID,
    form: 'ready',
    upload: S3_ID,
    key: KEY.toString('base64'),
    app: APP,
    name: NAME,
    size: plain.length,
    sha256,
    partBytes: PART_BYTES,
  };
}

/** Lets the fetch's promise chains and the memory spool's stream run until `done` holds: at most 10,000 turns. */
async function turnsUntil(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 10_000; turn += 1) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('the condition did not hold within 10,000 turns');
}

describe('a check (R4; A2)', () => {
  it('answers go after the application is read ready, holding no spool file', async () => {
    const r = rig();
    await r.send(check());
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, go: true }]);
    expect([r.control.calls, r.w.spooled(), r.cloud.calls]).toEqual([['apps 3000'], 0, []]);
  });

  it('answers busy while the session has an up_part open, or another check', async () => {
    const r = rig();
    r.upPartOpen = true;
    await r.send(check());
    r.upPartOpen = false;
    await r.send(check('first'));
    await r.send(check('second'));
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'busy', detail: 'another image is being uploaded' },
      { sid: 's1', rid: 'first', ok: true, go: true },
      { sid: 's1', rid: 'second', ok: false, reason: 'busy', detail: 'another image is being uploaded' },
    ]);
  });

  it('frees the slot at a cancel of its uid and at the session end, and not at a cancel of another', async () => {
    const r = rig();
    await r.send(check('first'));
    await r.send({ k: 'up_s3', uid: 'other', form: 'cancel' });
    await r.send(check('second'));
    await r.send({ k: 'up_s3', uid: 'first', form: 'cancel' });
    await r.send(check('second'));
    r.up.closed('s1');
    await r.send(check('third'));
    expect(r.answers.map((each) => `${String(each['rid'])} ${String(each['ok'])}`)).toEqual([
      'first true',
      'second false',
      'second true',
      'third true',
    ]);
  });

  it('answers not-ready with the application state, and failed with the channels off or the direct path off', async () => {
    const r = rig();
    r.control.state = 'files changed';
    await r.send(check());
    r.relayOn = false;
    await r.send(check());
    r.relayOn = true;
    r.bucket = undefined;
    await r.send(check());
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'not-ready', detail: 'files changed' },
      { sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'relay is not on' },
      { sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'direct uploads are not on for this server' },
    ]);
    expect(r.w.spooled()).toBe(0);
  });

  it("refuses, in R81's words, an image the disk cannot hold with a gigabyte to spare, holding no file", async () => {
    const r = rig();
    r.w.diskFree = 1_073_741_824 + 200_000_000 - 1;
    await r.send(check(UID, 200_000_000));
    expect(r.answers).toEqual([
      {
        sid: 's1',
        rid: UID,
        ok: false,
        reason: 'failed',
        detail:
          "the server's disk has 1.27 GB free, and taking this 200.0 MB image needs 1.27 GB: free some space on it and try again",
      },
    ]);
    expect([r.w.spooled(), r.control.calls]).toEqual([0, []]);
    expect(r.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'cloud.app_upload_s3',
      fields: { cal: 'cal-s1', app: APP, size: 200_000_000, parts: 24, outcome: 'disk-full' },
    });
  });
});

describe('a ready (R5, R14, R15)', () => {
  it('fetches, opens and posts the exact plaintext once, answers the daemon id, tells done, and frees the spool and key', async () => {
    const r = rig();
    const plain = pngOf(200_000);
    await r.send(check());
    const ready = await r.send(readyFor(r, plain));
    await turnsUntil(() => r.answers.length === 2 && r.cloud.calls.length === 2);
    expect(r.answers[1]).toEqual({ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME });
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`]);
    expect(r.get.calls).toEqual([`get ${BUCKET} 0`]);
    expect(r.control.calls).toEqual([
      'apps 3000',
      'apps 3000',
      'space app-image-generation 30000',
      `upload app-image-generation local-user ${NAME} 200000 ${sha256Of(plain)} 30000`,
    ]);
    expect(r.control.bytes).toEqual([plain]);
    expect([r.w.spooled(), r.up.fetching()]).toEqual([0, 0]);
    // R15: the key is overwritten at the outcome.
    expect(ready.form === 'ready' && ready.key.equals(Buffer.alloc(32))).toBe(true);
    expect(r.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_upload_s3',
        fields: { cal: 'cal-s1', app: APP, size: 200_000, parts: 1, outcome: 'ok' },
      },
    ]);
    const logged = JSON.stringify(r.logger.entries);
    expect([logged.includes(NAME), logged.includes(KEY.toString('base64')), logged.includes(S3_ID)]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('answers mismatch for a wrong sha256, posts nothing, and still tells done', async () => {
    const r = rig();
    await r.send(readyFor(r, pngOf(1_000), 'b'.repeat(64)));
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect([r.control.bytes, r.cloud.calls.at(-1), r.w.spooled()]).toEqual([[], `done ${S3_ID} @0`, 0]);
  });

  it('answers not-an-image for a GIF once its first part opens, posts nothing, and tells done', async () => {
    const r = rig();
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(994, 1)]);
    await r.send(readyFor(r, gif));
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect(r.answers).toEqual([
      {
        sid: 's1',
        rid: UID,
        ok: false,
        reason: 'not-an-image',
        detail: 'only a PNG, JPEG or WebP image can be attached',
      },
    ]);
    expect([r.control.bytes, r.cloud.calls, r.w.spooled()]).toEqual([
      [],
      [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`],
      0,
    ]);
  });

  it('answers gone at a 404 of the fetch route and fetch-failed at its fetch_limit, each telling done', async () => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    r.cloud.fetchAnswer = { kind: 'gone' };
    await r.send(ready);
    await turnsUntil(() => r.cloud.calls.length === 2);
    const second = rig();
    const again = { ...readyFor(second, pngOf(1_000)), key: KEY.toString('base64') };
    second.cloud.fetchAnswer = { kind: 'limit' };
    await second.send(again);
    await turnsUntil(() => second.cloud.calls.length === 2);
    expect([r.answers, second.answers]).toEqual([
      [{ sid: 's1', rid: UID, ok: false, reason: 'gone', detail: 'the upload is no longer held' }],
      [{ sid: 's1', rid: UID, ok: false, reason: 'fetch-failed', detail: 'the server could not fetch the image' }],
    ]);
    expect([r.cloud.calls, second.cloud.calls, r.get.calls, second.get.calls]).toEqual([
      [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`],
      [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`],
      [],
      [],
    ]);
  });
});

describe('one action an upload (R25)', () => {
  it('joins a ready from a new session to the fetch, answers a later one the same id, and lets the id be spent once', async () => {
    const r = rig();
    let open = (): void => undefined;
    r.get.gate = new Promise((resolve) => {
      open = resolve;
    });
    const plain = pngOf(5_000);
    await r.send(readyFor(r, plain));
    await turnsUntil(() => r.get.calls.length === 1);
    // The tab reconnected: a new session sends the same ready while the first fetch runs.
    await r.send({ ...readyFor(r, plain) }, 's2');
    r.up.closed('s1');
    open();
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 2);
    await r.send({ ...readyFor(r, plain) }, 's3');
    expect(r.answers).toEqual([
      { sid: 's2', rid: UID, ok: true, upload: DAEMON_ID, name: NAME },
      { sid: 's3', rid: UID, ok: true, upload: DAEMON_ID, name: NAME },
    ]);
    expect([r.cloud.calls, r.get.calls.length, r.control.bytes.length]).toEqual([
      [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`],
      1,
      1,
    ]);
    expect([r.up.spend('s1', DAEMON_ID), r.up.spend('s2', 'f'.repeat(32))]).toEqual([false, false]);
    expect([r.up.spend('s2', DAEMON_ID), r.up.spend('s3', DAEMON_ID), r.up.spend('s2', DAEMON_ID)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('answers busy to a ready of another upload while the session has a fetch running', async () => {
    const r = rig();
    r.get.gate = new Promise(() => undefined);
    await r.send(readyFor(r, pngOf(1_000)));
    await r.send({ ...readyFor(r, pngOf(1_000)), upload: '1'.repeat(32), uid: 'other' });
    expect(r.answers).toEqual([
      { sid: 's1', rid: 'other', ok: false, reason: 'busy', detail: 'another image is being uploaded' },
    ]);
    expect(r.up.fetching()).toBe(1);
  });
});

const MISMATCH = {
  sid: 's1',
  rid: UID,
  ok: false,
  reason: 'mismatch',
  detail: 'the image did not arrive as it was sent',
};
const FETCH_FAILED = {
  sid: 's1',
  rid: UID,
  ok: false,
  reason: 'fetch-failed',
  detail: 'the server could not fetch the image',
};
/** Two parts of 8 MiB rule: a PNG one byte over a part. */
const TWO_PARTS = pngOf(PART_BYTES + 1);
const SEALED_PART = PART_BYTES + 16;

describe('an object that does not open whole (R5, R14; short review R1-T-01)', () => {
  it.each([
    [
      "part 2's tag changed",
      (object: Buffer): Buffer => {
        const changed = Buffer.from(object);
        changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
        return changed;
      },
    ],
    ['the object one byte short', (object: Buffer): Buffer => object.subarray(0, object.length - 1)],
    ['a byte past its end', (object: Buffer): Buffer => Buffer.concat([object, Buffer.from([0])])],
  ])(
    'answers mismatch for a valid PNG part 1 then %s: nothing posted, the spool empty, done told',
    async (_, change) => {
      const r = rig();
      const value = readyFor(r, TWO_PARTS);
      // The fetch route grants the object's bytes as the page named them; the GET serves the changed object.
      r.get.object = change(r.get.object);
      const ready = await r.send(value);
      await turnsUntil(() => r.cloud.calls.length === 2);
      expect(r.answers).toEqual([MISMATCH]);
      expect([r.control.calls, r.control.bytes, r.cloud.calls, r.w.spooled()]).toEqual([
        ['apps 3000'],
        [],
        [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`],
        0,
      ]);
      expect(ready.form === 'ready' && ready.key.equals(Buffer.alloc(32))).toBe(true);
      expect(r.logger.entries).toEqual([
        {
          level: 'info',
          event: 'cloud.app_upload_s3',
          fields: { cal: 'cal-s1', app: APP, size: PART_BYTES + 1, parts: 2, outcome: 'mismatch' },
        },
      ]);
    },
  );

  it('answers mismatch when the fetch route grants other bytes than the object has, asking for no GET', async () => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    r.cloud.fetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: r.get.object.length + 1 };
    await r.send(ready);
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect([r.answers, r.get.calls]).toEqual([[MISMATCH], []]);
  });
});

describe("the fetch's retries and bounds (R12; short review R1-COV-02)", () => {
  it('resumes each drop from the byte held after 5, 30 and 120 s, and answers the fourth fetch-failed', async () => {
    const r = rig();
    r.get.plans.push(
      { kind: 'drop', after: SEALED_PART },
      { kind: 'drop', after: 10 },
      { kind: 'drop', after: 0 },
      { kind: 'drop', after: 0 },
    );
    await r.send(readyFor(r, TWO_PARTS));
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(4_999);
    expect(r.cloud.calls).toHaveLength(1);
    await r.w.clock.advance(1);
    await r.w.clock.advance(30_000);
    await r.w.clock.advance(120_000);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 5);
    const held = SEALED_PART + 10;
    expect(r.cloud.calls).toEqual([
      `fetch ${S3_ID} 0 @0`,
      `fetch ${S3_ID} ${String(SEALED_PART)} @5000`,
      `fetch ${S3_ID} ${String(held)} @35000`,
      `fetch ${S3_ID} ${String(held)} @155000`,
      `done ${S3_ID} @155000`,
    ]);
    expect(r.get.calls).toEqual([
      `get ${BUCKET} 0`,
      `get ${BUCKET} ${String(SEALED_PART)}`,
      `get ${BUCKET} ${String(held)}`,
      `get ${BUCKET} ${String(held)}`,
    ]);
    expect([r.answers, r.control.bytes, r.w.spooled()]).toEqual([[FETCH_FAILED], [], 0]);
    expect(r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3_retry')).toEqual([
      {
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'fetch', tries: 1, detail: 'the stream ended early' },
      },
      {
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'fetch', tries: 2, detail: 'the stream ended early' },
      },
      {
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'fetch', tries: 3, detail: 'the stream ended early' },
      },
      {
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'fetch', tries: 4, detail: 'the stream ended early', last: true },
      },
    ]);
  });

  it('retries a fetch route that failed as a drop, then takes the object', async () => {
    const r = rig();
    r.cloud.fetchAnswers.push({ kind: 'failed', detail: 'no answer within 30 s' });
    const plain = pngOf(1_000);
    await r.send(readyFor(r, plain));
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(5_000);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 3);
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} 0 @0`, `fetch ${S3_ID} 0 @5000`, `done ${S3_ID} @5000`]);
    expect(r.control.bytes).toEqual([plain]);
  });

  it('ends a GET still running at the whole bound, 600 s for an object under 10 MiB, as fetch-failed', async () => {
    const r = rig();
    r.get.plans.push({ kind: 'hang' });
    await r.send(readyFor(r, pngOf(1_000)));
    await r.w.clock.advance(599_999);
    expect(r.answers).toEqual([]);
    await r.w.clock.advance(1);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 2);
    expect([r.answers, r.cloud.calls]).toEqual([[FETCH_FAILED], [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @600000`]]);
    expect(r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3_retry')).toEqual([
      {
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'fetch', tries: 1, detail: 'the fetch passed its bound', last: true },
      },
    ]);
  });

  it('ends the fetch when the whole bound passes during a retry wait, asking for no further address', async () => {
    const r = rig();
    r.get.plans.push({ kind: 'late', ms: 598_000 });
    await r.send(readyFor(r, pngOf(1_000)));
    await r.w.clock.advance(598_000);
    await r.w.clock.advance(2_000);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 2);
    expect([r.answers, r.cloud.calls]).toEqual([[FETCH_FAILED], [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @600000`]]);
  });

  it('takes an object whose every byte arrived before its stream dropped, asking for no address past its end (short review R1-C-03)', async () => {
    const r = rig();
    const plain = pngOf(1_000);
    const ready = readyFor(r, plain);
    r.get.plans.push({ kind: 'drop', after: r.get.object.length });
    await r.send(ready);
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(5_000);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 2);
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
    expect([r.cloud.calls, r.get.calls, r.control.bytes]).toEqual([
      [`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @5000`],
      [`get ${BUCKET} 0`],
      [plain],
    ]);
  });
});

describe('the bucket pin (R11; short review R1-COV-02)', () => {
  it.each([
    [
      'an address on another host',
      `https://evil.example.com/uploads/sub/host/${S3_ID}?X-Amz-Signature=abc`,
      BUCKET,
      { code: 'not_bucket', host: 'evil.example.com', pinned: BUCKET },
    ],
    ['no bucket pinned any more', URL_ON_BUCKET, undefined, { code: 'no_bucket', host: null, pinned: null }],
  ])('refuses %s before any GET, logging the hosts and no path', async (_, url, pinned, fields) => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    r.cloud.fetchAnswer = { kind: 'granted', url, bytes: r.get.object.length };
    // The pin is read when the address comes, after the ready began its fetch.
    r.cloud.fetch = (upload, received) => {
      r.bucket = pinned;
      r.cloud.calls.push(`fetch ${upload} ${String(received)}`);
      return Promise.resolve({ kind: 'granted', url, bytes: r.get.object.length });
    };
    await r.send(ready);
    await turnsUntil(() => r.answers.length === 1 && r.cloud.calls.length === 2);
    expect([r.answers, r.get.calls]).toEqual([[FETCH_FAILED], []]);
    const refused = r.logger.entries.find((each) => each.event === 'cloud.app_upload_s3_refused');
    const { error, ...rest } = refused?.fields ?? {};
    expect([refused?.level, rest, (error as Error).message]).toEqual([
      'error',
      fields,
      `the fetch route gave an address the host does not take (${fields.code})`,
    ]);
    expect(JSON.stringify(r.logger.entries).includes('/uploads/')).toBe(false);
  });
});

describe('the done route (R12, R13; short review R1-COV-02)', () => {
  it('tells done again after 5, 30 and 120 s while it fails, then logs the failure once', async () => {
    const r = rig();
    r.cloud.doneAnswers.push(
      ...Array.from(
        { length: 4 },
        (_, index) => ({ kind: 'failed', detail: `the done route answered ${String(500 + index)}` }) as const,
      ),
    );
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.cloud.calls.length === 2);
    await r.w.clock.advance(5_000);
    await r.w.clock.advance(30_000);
    await r.w.clock.advance(120_000);
    await turnsUntil(() => r.cloud.calls.length === 5);
    expect(r.cloud.calls).toEqual([
      `fetch ${S3_ID} 0 @0`,
      `done ${S3_ID} @0`,
      `done ${S3_ID} @5000`,
      `done ${S3_ID} @35000`,
      `done ${S3_ID} @155000`,
    ]);
    const lines = r.logger.entries.filter((each) => each.event !== 'cloud.app_upload_s3');
    expect(lines.slice(0, 3)).toEqual(
      [1, 2, 3].map((tries) => ({
        level: 'warn',
        event: 'cloud.app_upload_s3_retry',
        fields: { step: 'done', tries, detail: `the done route answered ${String(499 + tries)}` },
      })),
    );
    expect(
      lines
        .slice(3)
        .map((each) => [each.level, each.event, each.fields['step'], (each.fields['error'] as Error).message]),
    ).toEqual([['error', 'cloud.app_upload_s3_failed', 'done', 'the done route answered 503']]);
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
  });

  it('still tells done when the session cannot take the answer, logging it (short review R1-C-09)', async () => {
    const r = rig();
    r.answerThrows = true;
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} 0 @0`, `done ${S3_ID} @0`]);
    const failed = r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3_failed');
    expect(failed.map((each) => [each.level, each.fields['step'], (each.fields['error'] as Error).message])).toEqual([
      ['error', 'answer', 'the session could not take the answer'],
    ]);
  });
});

describe("the spool's failures (R4, R5; short review R1-C-01, R1-COV-02)", () => {
  it("answers a check whose spool cannot be read failed, logging it, as up_part's path does", async () => {
    const r = rig();
    r.fault = 'room';
    await r.send(check());
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'the server could not make room to take the image' },
    ]);
    expect(
      r.logger.entries.map((each) => [each.level, each.event, each.fields['step'] ?? each.fields['outcome']]),
    ).toEqual([
      ['error', 'cloud.app_upload_s3_failed', 'spool'],
      ['info', 'cloud.app_upload_s3', 'failed'],
    ]);
    expect([r.control.calls, r.w.spooled()]).toEqual([[], 0]);
  });

  it('answers failed when a part cannot be written, logging the write, and tells done', async () => {
    const r = rig();
    r.fault = 'append';
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'the server could not write the image to its disk' },
    ]);
    const failed = r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3_failed');
    expect(failed.map((each) => [each.fields['step'], (each.fields['error'] as Error).message])).toEqual([
      ['write', "EIO: the spool's append failed"],
    ]);
    expect([r.control.bytes, r.w.spooled()]).toEqual([[], 0]);
  });

  it('answers failed when the spool file cannot be made, and logs a discard that fails without changing the answer', async () => {
    const made = rig();
    made.fault = 'create';
    await made.send(readyFor(made, pngOf(1_000)));
    await turnsUntil(() => made.cloud.calls.length === 1);
    const discarded = rig();
    discarded.fault = 'discard';
    const plain = pngOf(1_000);
    await discarded.send(readyFor(discarded, plain));
    await turnsUntil(() => discarded.cloud.calls.length === 2);
    expect([made.answers, made.cloud.calls, made.get.calls]).toEqual([
      [{ sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'the server could not take the image' }],
      [`done ${S3_ID} @0`],
      [],
    ]);
    expect(discarded.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
    expect(
      [...made.logger.entries, ...discarded.logger.entries]
        .filter((each) => each.event === 'cloud.app_upload_s3_failed')
        .map((each) => [each.fields['step'], (each.fields['error'] as Error).message]),
    ).toEqual([
      ['fetch', "EIO: the spool's create failed"],
      ['discard', "EIO: the spool's discard failed"],
    ]);
  });

  it('answers the disk refusal at a ready when the disk filled after the check, and tells done', async () => {
    const r = rig();
    await r.send(check());
    r.w.diskFree = 1_073_741_824;
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.cloud.calls.length === 1);
    expect(r.answers.at(-1)).toEqual({
      sid: 's1',
      rid: UID,
      ok: false,
      reason: 'failed',
      detail:
        "the server's disk has 1.07 GB free, and taking this 0.0 MB image needs 1.07 GB: free some space on it and try again",
    });
    expect([r.cloud.calls, r.get.calls]).toEqual([[`done ${S3_ID} @0`], []]);
  });
});

describe('a ready refused or answered without a fetch (R4, R25)', () => {
  it('answers not-ready when the application files changed while its bytes came, posting nothing, and tells done', async () => {
    const r = rig();
    r.control.state = 'files changed';
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.cloud.calls.length === 2);
    expect([r.answers, r.control.bytes]).toEqual([
      [{ sid: 's1', rid: UID, ok: false, reason: 'not-ready', detail: 'files changed' }],
      [],
    ]);
  });

  it("drops an operator's frame with a line, answering nothing", async () => {
    const r = rig();
    await r.send(check(), 's1', 'operator');
    expect([r.answers, r.logger.entries]).toEqual([
      [],
      [{ level: 'warn', event: 'cloud.app_upload_dropped', fields: { reason: 'role-may-not-send', cal: 'cal-s1' } }],
    ]);
  });

  it('overwrites the key of a ready refused before any fetch at once', async () => {
    const r = rig();
    r.relayOn = false;
    const ready = await r.send(readyFor(r, pngOf(1_000)));
    expect([
      r.answers[0]?.['reason'],
      ready.form === 'ready' && ready.key.equals(Buffer.alloc(32)),
      r.cloud.calls,
    ]).toEqual(['failed', true, []]);
  });
});

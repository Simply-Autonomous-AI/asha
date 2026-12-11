// A direct upload on the host (the web repository's plan direct-uploads.md as amended 2026-12-09, `amend-sdk`; R4,
// R5, R11, R12, R14, R15, R25), against an injected daemon, fetch route, GET and the world's test clock: the three
// forms of `up_s3` read exactly, the `ready` with no `key` or `partBytes`; a `check` answered `go` holding no spool
// file, or each refusal R4 names; a `ready` fetched whole, checked and posted to the daemon once as its exact bytes, the
// spool emptied and no other cloud call made; a failed GET asked again whole after 5, 30 and 120 s, each try on a new
// address into a new spool file and logged with its try, time and outcome; a `ready` from a session that reconnected
// joining the fetch, and one after it answered the same id, with one fetch and one post in all and the id spent once;
// and no line holding the name or an address. Every case over real sockets is the integration test's
// (tests/integration/cloud-upload-fetch.test.ts).

import { describe, expect, it } from 'vitest';

import { DirectUploads, fetchBoundMs, readUpS3, type UpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import type { UploadsControl } from '../../src/daemon/cloud/app-uploads.js';
import type { AppAnswer } from '../../src/daemon/cloud/app-requests.js';
import type { FetchAnswer, GetOutcome, ObjectGet, UploadsCloud } from '../../src/daemon/cloud/uploads-cloud.js';
import type { Spool, SpoolFile } from '../../src/daemon/cloud/spool.js';
import type { AppState, AppsResponse } from '../../src/shared/protocol.js';
import { world, type World } from '../helpers/channel-relay-world.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { pngOf, sha256Of } from '../helpers/upload-image.js';

const APP = 'image-generation';
const DAEMON_ID = '0123456789abcdef0123456789abcdef';
const S3_ID = 'fedcba9876543210fedcba9876543210';
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const URL_ON_BUCKET = `https://${BUCKET}/connect/sub/hosts/host/uploads/${S3_ID}?X-Amz-Signature=abc`;
const UID = 'u7Kq2Zr9';
const NAME = 'family-photo.png';

/**
 * The daemon over loopback: one application in `state` (or `slug`), and each call and posted file kept; `fault` makes a
 * call throw, and `spaceAnswer` and `uploadAnswer` are what the space and the upload routes answer.
 */
class FakeControl implements UploadsControl {
  readonly calls: string[] = [];
  readonly bytes: Buffer[] = [];
  state: AppState = 'ready';
  slug = APP;
  fault: 'apps' | 'space' | 'upload' | undefined;
  spaceAnswer: { readonly ok: true } | { readonly ok: false; readonly reason: string } = { ok: true };
  uploadAnswer: { readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string } = {
    ok: true,
    upload: DAEMON_ID,
  };

  apps(boundMs: number): Promise<AppsResponse> {
    this.calls.push(`apps ${String(boundMs)}`);
    if (this.fault === 'apps') return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:7777'));
    return Promise.resolve({
      contract: { major: 1, minor: 0 },
      capabilities: [],
      version: '0.2.9',
      build: 'b',
      apps: [
        {
          slug: this.slug,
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

  space(
    channel: string,
    boundMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    this.calls.push(`space ${channel} ${String(boundMs)}`);
    if (this.fault === 'space') return Promise.reject(new Error('the space route answered no event within 30 s'));
    return Promise.resolve(this.spaceAnswer);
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
  ): Promise<{ readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string }> {
    this.calls.push(`upload ${channel} ${user} ${file.name} ${String(file.size)} ${file.sha256} ${String(boundMs)}`);
    if (this.fault === 'upload') throw new Error('the upload route closed the connection');
    const chunks: Buffer[] = [];
    for await (const chunk of file.bytes()) chunks.push(Buffer.from(chunk));
    if (this.uploadAnswer.ok) this.bytes.push(Buffer.concat(chunks));
    return this.uploadAnswer;
  }
}

/**
 * The fetch route: each call kept with the clock's time since the rig began; it grants the bucket's address for
 * `object`'s bytes, or the next of `fetchAnswers`. There is no other route: the host never deletes the object.
 */
class FakeCloud implements UploadsCloud {
  readonly calls: string[] = [];
  readonly fetchAnswers: FetchAnswer[] = [];
  fetchAnswer: FetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: 0 };

  constructor(private readonly since: () => number) {}

  fetch(upload: string): Promise<FetchAnswer> {
    this.calls.push(`fetch ${upload} @${String(this.since())}`);
    return Promise.resolve(this.fetchAnswers.shift() ?? this.fetchAnswer);
  }
}

/** How the next GET goes: the object whole, or `after` bytes then a drop, or a hang until the caller's abort. */
type GetPlan =
  | { readonly kind: 'whole' }
  | { readonly kind: 'drop'; readonly after: number }
  | { readonly kind: 'hang' }
  /** A drop `ms` on the clock after the GET began, no byte given. */
  | { readonly kind: 'late'; readonly ms: number };

/** The GET: the whole object, in chunks of 64 KiB, after `gate` opens, each by the next of `plans`. */
class FakeGet implements ObjectGet {
  readonly calls: string[] = [];
  readonly plans: GetPlan[] = [];
  /** The bytes the sink took without throwing, over every GET. */
  taken = 0;
  object: Buffer = Buffer.alloc(0);
  gate: Promise<void> = Promise.resolve();
  schedule: (run: () => void, ms: number) => () => void = () => () => undefined;

  async get(url: string, sink: (chunk: Buffer) => void, signal: AbortSignal): Promise<GetOutcome> {
    this.calls.push(`get ${new URL(url).host}`);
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
    const end = plan.kind === 'drop' ? plan.after : this.object.length;
    try {
      for (let at = 0; at < end; at += 65_536) {
        const chunk = this.object.subarray(at, Math.min(at + 65_536, end));
        sink(chunk);
        this.taken += chunk.length;
      }
    } catch (error) {
      return { kind: 'stopped', error };
    }
    return plan.kind === 'drop' ? { kind: 'dropped', detail: 'the stream ended early' } : { kind: 'complete' };
  }
}

/** What the rig's spool does wrong: its `room` or `create` throws, or its file's `append` or `discard` does. */
type SpoolFault = 'room' | 'create' | 'append' | 'discard' | undefined;

/** The world's memory spool, with `fault` thrown where the rig asks, and each file it made counted in `made`. */
function faultySpool(w: World, fault: () => SpoolFault, made: { count: number }): Spool {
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
      const created = w.spool.create(size);
      if (!created.ok) return created;
      made.count += 1;
      const file = created.file;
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
  /** The spool files made so far. */
  readonly made: { count: number };
  relayOn: boolean;
  fault: SpoolFault;
  /** The session's answer callback throws, once the rig sets this. */
  answerThrows: boolean;
  /** What the session's queue says of each answer: true while the session is there to take it. */
  taken: boolean;
  /** Every log line but the answers' own `cloud.upload_answered`, pinned apart. */
  lines: () => RecordingLogger['entries'];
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
    made: { count: 0 },
    relayOn: true,
    fault: undefined,
    answerThrows: false,
    taken: true,
    lines: () => logger.entries.filter((each) => each.event !== 'cloud.upload_answered'),
    send: async (value, sid = 's1', role = 'owner') => {
      const frame = readUpS3(value);
      if (frame === undefined) throw new Error(`the frame did not read: ${JSON.stringify(value)}`);
      r.up.frame(
        { sid, cal: `cal-${sid}`, role, user: 'local-user', relayOn: r.relayOn },
        frame,
        (answer: AppAnswer) => {
          answers.push({ sid, ...answer });
          if (r.answerThrows) throw new Error('the session could not take the answer');
          return r.taken;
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
      elapsed: w.clock.elapsed,
      control,
      spool: faultySpool(w, () => r.fault, r.made),
      cloud,
      get,
      bucket: () => r.bucket,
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

/** A `ready` for `file`, and the rig's GET and fetch route set to serve it as its object. */
function readyFor(r: Rig, file: Buffer, sha256 = sha256Of(file)): Record<string, unknown> {
  r.get.object = file;
  r.cloud.fetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: file.length };
  return { k: 'up_s3', uid: UID, form: 'ready', upload: S3_ID, app: APP, name: NAME, size: file.length, sha256 };
}

/** The upload's line, as `run` writes it. */
function line(size: number, ms: number, outcome: string): unknown {
  return { level: 'info', event: 'cloud.app_upload_s3', fields: { cal: 'cal-s1', app: APP, size, ms, outcome } };
}

/** One try's line, as `tries` writes it. */
function tryLine(size: number, attempt: number, ms: number, outcome: string, detail?: string): unknown {
  return {
    level: outcome === 'ok' ? 'info' : 'warn',
    event: 'cloud.app_upload_s3_fetch',
    fields: {
      cal: 'cal-s1',
      app: APP,
      size,
      try: attempt,
      ms,
      outcome,
      ...(detail === undefined ? {} : { detail }),
    },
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

describe('the three forms of up_s3 (amend-sdk, step 5)', () => {
  const ready = {
    k: 'up_s3',
    uid: UID,
    form: 'ready',
    upload: S3_ID,
    app: APP,
    name: NAME,
    size: 5_368_709_120,
    sha256: 'a'.repeat(64),
  };

  it('reads a ready of exactly its eight keys, at the largest size one PUT takes', () => {
    expect(readUpS3(ready)).toEqual({
      form: 'ready',
      uid: UID,
      s3Upload: S3_ID,
      head: { app: APP, name: NAME, size: 5_368_709_120, sha256: 'a'.repeat(64) },
    });
    expect(readUpS3({ k: 'up_s3', uid: UID, form: 'cancel' })).toEqual({ form: 'cancel', uid: UID });
    expect(readUpS3(check(UID, 1))).toEqual({
      form: 'check',
      uid: UID,
      head: { app: APP, name: NAME, size: 1, sha256: 'a'.repeat(64) },
    });
  });

  it.each([
    ['a key, as the encrypted form sent it', { ...ready, key: Buffer.alloc(32).toString('base64') }],
    ['a part size', { ...ready, partBytes: 8_388_608 }],
    ['a size one byte past one PUT', { ...ready, size: 5_368_709_121 }],
    ['a size of 0', { ...ready, size: 0 }],
    ['an upper-case upload id', { ...ready, upload: S3_ID.toUpperCase() }],
    ['no upload id', { k: 'up_s3', uid: UID, form: 'ready', app: APP, name: NAME, size: 1, sha256: 'a'.repeat(64) }],
    ['a check one byte past one PUT', check(UID, 5_368_709_121)],
  ])('reads nothing of %s', (_, value) => {
    expect(readUpS3(value)).toBeUndefined();
  });
});

describe('a check (R4)', () => {
  it('answers go after the application is read ready, holding no spool file', async () => {
    const r = rig();
    await r.send(check());
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, go: true }]);
    expect([r.control.calls, r.w.spooled(), r.cloud.calls, r.made.count]).toEqual([['apps 3000'], 0, [], 0]);
  });

  it('answers busy to a second check while the session holds one', async () => {
    const r = rig();
    await r.send(check('first'));
    await r.send(check('second'));
    expect(r.answers).toEqual([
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
    expect(r.lines()).toEqual([
      line(200_000, 0, 'not-ready'),
      line(200_000, 0, 'relay-off'),
      line(200_000, 0, 'direct-off'),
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
    expect(r.lines()).toEqual([line(200_000_000, 0, 'disk-full')]);
  });
});

describe('a ready (R5, R14, R15)', () => {
  it('fetches the whole object once, posts its exact bytes, answers the daemon id, and frees the spool', async () => {
    const r = rig();
    const file = pngOf(200_000);
    await r.send(check());
    await r.send(readyFor(r, file));
    await turnsUntil(() => r.answers.length === 2);
    expect(r.answers[1]).toEqual({ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME });
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} @0`]);
    expect(r.get.calls).toEqual([`get ${BUCKET}`]);
    expect(r.control.calls).toEqual([
      'apps 3000',
      'apps 3000',
      'space app-image-generation 30000',
      `upload app-image-generation local-user ${NAME} 200000 ${sha256Of(file)} 30000`,
    ]);
    expect(r.control.bytes).toEqual([file]);
    expect([r.w.spooled(), r.up.fetching(), r.made.count]).toEqual([0, 0, 1]);
    expect(r.lines()).toEqual([tryLine(200_000, 1, 0, 'ok'), line(200_000, 0, 'ok')]);
    const logged = JSON.stringify(r.logger.entries);
    expect([logged.includes(NAME), logged.includes(S3_ID), logged.includes('/uploads/')]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('answers mismatch for a wrong sha256, posting nothing', async () => {
    const r = rig();
    await r.send(readyFor(r, pngOf(1_000), 'b'.repeat(64)));
    await turnsUntil(() => r.answers.length === 1);
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect([r.control.bytes, r.cloud.calls, r.w.spooled()]).toEqual([[], [`fetch ${S3_ID} @0`], 0]);
    expect(r.lines()).toEqual([tryLine(1_000, 1, 0, 'mismatch'), line(1_000, 0, 'mismatch')]);
  });

  it('answers not-an-image for a GIF at its first 12 bytes, writing none of it', async () => {
    const r = rig();
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(994, 1)]);
    await r.send(readyFor(r, gif));
    await turnsUntil(() => r.answers.length === 1);
    expect(r.answers).toEqual([
      {
        sid: 's1',
        rid: UID,
        ok: false,
        reason: 'not-an-image',
        detail: 'only a PNG, JPEG or WebP image can be attached',
      },
    ]);
    expect([r.control.bytes, r.cloud.calls, r.w.spooled()]).toEqual([[], [`fetch ${S3_ID} @0`], 0]);
  });

  it('answers not-an-image for an object shorter than 12 bytes that is no image, and takes a 3-byte JPEG start', async () => {
    const r = rig();
    await r.send(readyFor(r, Buffer.from('GIF89')));
    await turnsUntil(() => r.answers.length === 1);
    const jpeg = rig();
    const tiny = Buffer.from('ffd8ffe000', 'hex');
    await jpeg.send(readyFor(jpeg, tiny));
    await turnsUntil(() => jpeg.answers.length === 1);
    expect([r.answers[0]?.['reason'], jpeg.answers[0], jpeg.control.bytes]).toEqual([
      'not-an-image',
      { sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME },
      [tiny],
    ]);
  });

  it('answers gone at a 404 of the fetch route and fetch-failed at its fetch_limit', async () => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    r.cloud.fetchAnswer = { kind: 'gone' };
    await r.send(ready);
    await turnsUntil(() => r.answers.length === 1);
    const second = rig();
    const again = readyFor(second, pngOf(1_000));
    second.cloud.fetchAnswer = { kind: 'limit' };
    await second.send(again);
    await turnsUntil(() => second.answers.length === 1);
    expect([r.answers, second.answers]).toEqual([
      [{ sid: 's1', rid: UID, ok: false, reason: 'gone', detail: 'the upload is no longer held' }],
      [{ sid: 's1', rid: UID, ok: false, reason: 'fetch-failed', detail: 'the server could not fetch the image' }],
    ]);
    expect([r.cloud.calls, second.cloud.calls, r.get.calls, second.get.calls]).toEqual([
      [`fetch ${S3_ID} @0`],
      [`fetch ${S3_ID} @0`],
      [],
      [],
    ]);
    expect([r.w.spooled(), second.w.spooled()]).toEqual([0, 0]);
  });
});

describe('one action an upload (R25)', () => {
  it('joins a ready from a new session to the fetch, answers a later one the same id, and lets the id be spent once', async () => {
    const r = rig();
    let open = (): void => undefined;
    r.get.gate = new Promise((resolve) => {
      open = resolve;
    });
    const file = pngOf(5_000);
    await r.send(readyFor(r, file));
    await turnsUntil(() => r.get.calls.length === 1);
    // The tab reconnected: a new session sends the same ready while the first fetch runs.
    await r.send({ ...readyFor(r, file) }, 's2');
    r.up.closed('s1');
    open();
    await turnsUntil(() => r.answers.length === 1);
    await r.send({ ...readyFor(r, file) }, 's3');
    expect(r.answers).toEqual([
      { sid: 's2', rid: UID, ok: true, upload: DAEMON_ID, name: NAME },
      { sid: 's3', rid: UID, ok: true, upload: DAEMON_ID, name: NAME },
    ]);
    expect([r.cloud.calls, r.get.calls.length, r.control.bytes.length]).toEqual([[`fetch ${S3_ID} @0`], 1, 1]);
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

describe('an object that is not the file the page named (R5, R14)', () => {
  it.each([
    [
      'its last byte changed',
      (object: Buffer): Buffer => {
        const changed = Buffer.from(object);
        changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
        return changed;
      },
    ],
    ['one byte short', (object: Buffer): Buffer => object.subarray(0, object.length - 1)],
    ['a byte past its end', (object: Buffer): Buffer => Buffer.concat([object, Buffer.from([0])])],
  ])('answers mismatch for a PNG with %s: nothing posted, the spool empty', async (_, change) => {
    const r = rig();
    const value = readyFor(r, pngOf(100_000));
    // The fetch route grants the bytes the page signed for; the GET serves the changed object.
    r.get.object = change(r.get.object);
    await r.send(value);
    await turnsUntil(() => r.answers.length === 1);
    expect(r.answers).toEqual([MISMATCH]);
    // The application is read only once the bytes are in and checked: a mismatch asks the daemon nothing.
    expect([r.control.calls, r.control.bytes, r.cloud.calls, r.w.spooled()]).toEqual([
      [],
      [],
      [`fetch ${S3_ID} @0`],
      0,
    ]);
    expect(r.lines()).toEqual([tryLine(100_000, 1, 0, 'mismatch'), line(100_000, 0, 'mismatch')]);
  });

  it('stops the GET at the first chunk past the size the page named, writing none of it', async () => {
    const r = rig();
    const value = readyFor(r, pngOf(200_000));
    r.get.object = pngOf(300_000);
    await r.send(value);
    await turnsUntil(() => r.answers.length === 1);
    expect([r.answers, r.get.taken, r.w.spooled()]).toEqual([[MISMATCH], 196_608, 0]);
  });

  it('answers mismatch when the fetch route grants other bytes than the page named, asking for no GET', async () => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    r.cloud.fetchAnswer = { kind: 'granted', url: URL_ON_BUCKET, bytes: 1_001 };
    await r.send(ready);
    await turnsUntil(() => r.answers.length === 1);
    expect([r.answers, r.get.calls]).toEqual([[MISMATCH], []]);
  });
});

describe("the fetch's retries and bounds (R12)", () => {
  it('asks again whole after 5, 30 and 120 s, each on a new address into a new spool file, and answers the fourth fetch-failed', async () => {
    const r = rig();
    r.get.plans.push(
      { kind: 'drop', after: 70_000 },
      { kind: 'drop', after: 10 },
      { kind: 'drop', after: 0 },
      { kind: 'drop', after: 0 },
    );
    await r.send(readyFor(r, pngOf(100_000)));
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(4_999);
    expect(r.cloud.calls).toHaveLength(1);
    await r.w.clock.advance(1);
    await r.w.clock.advance(30_000);
    await r.w.clock.advance(120_000);
    await turnsUntil(() => r.answers.length === 1);
    expect(r.cloud.calls).toEqual([
      `fetch ${S3_ID} @0`,
      `fetch ${S3_ID} @5000`,
      `fetch ${S3_ID} @35000`,
      `fetch ${S3_ID} @155000`,
    ]);
    expect(r.get.calls).toEqual([`get ${BUCKET}`, `get ${BUCKET}`, `get ${BUCKET}`, `get ${BUCKET}`]);
    expect([r.answers, r.control.bytes, r.w.spooled(), r.made.count]).toEqual([[FETCH_FAILED], [], 0, 4]);
    expect(r.lines()).toEqual([
      tryLine(100_000, 1, 0, 'dropped', 'the stream ended early'),
      tryLine(100_000, 2, 0, 'dropped', 'the stream ended early'),
      tryLine(100_000, 3, 0, 'dropped', 'the stream ended early'),
      tryLine(100_000, 4, 0, 'dropped', 'the stream ended early'),
      line(100_000, 155_000, 'fetch-failed'),
    ]);
  });

  it('takes the file whole from byte 0 on the try after a drop, its exact bytes posted once', async () => {
    const r = rig();
    const file = pngOf(200_000);
    r.get.plans.push({ kind: 'drop', after: 131_072 });
    await r.send(readyFor(r, file));
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(5_000);
    await turnsUntil(() => r.answers.length === 1);
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
    expect([r.cloud.calls, r.control.bytes, r.made.count, r.w.spooled()]).toEqual([
      [`fetch ${S3_ID} @0`, `fetch ${S3_ID} @5000`],
      [file],
      2,
      0,
    ]);
    expect(r.lines()).toEqual([
      tryLine(200_000, 1, 0, 'dropped', 'the stream ended early'),
      tryLine(200_000, 2, 0, 'ok'),
      line(200_000, 5_000, 'ok'),
    ]);
  });

  it('retries a fetch route that failed as a drop, then takes the object', async () => {
    const r = rig();
    r.cloud.fetchAnswers.push({ kind: 'failed', detail: 'no answer within 30 s' });
    const file = pngOf(1_000);
    await r.send(readyFor(r, file));
    await turnsUntil(() => r.cloud.calls.length === 1);
    await r.w.clock.advance(5_000);
    await turnsUntil(() => r.answers.length === 1);
    expect(r.answers).toEqual([{ sid: 's1', rid: UID, ok: true, upload: DAEMON_ID, name: NAME }]);
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} @0`, `fetch ${S3_ID} @5000`]);
    expect(r.control.bytes).toEqual([file]);
    expect(r.lines()[0]).toEqual(tryLine(1_000, 1, 0, 'dropped', 'no answer within 30 s'));
  });

  it('ends a GET still running at the whole bound, 600 s for a file under 10 MiB, as fetch-failed', async () => {
    const r = rig();
    r.get.plans.push({ kind: 'hang' });
    await r.send(readyFor(r, pngOf(1_000)));
    await r.w.clock.advance(599_999);
    expect(r.answers).toEqual([]);
    await r.w.clock.advance(1);
    await turnsUntil(() => r.answers.length === 1);
    expect([r.answers, r.cloud.calls]).toEqual([[FETCH_FAILED], [`fetch ${S3_ID} @0`]]);
    expect(r.lines()).toEqual([
      tryLine(1_000, 1, 600_000, 'dropped', 'the fetch passed its bound'),
      line(1_000, 600_000, 'fetch-failed'),
    ]);
  });

  it('ends the fetch when the whole bound passes during a retry wait, asking for no further address', async () => {
    const r = rig();
    r.get.plans.push({ kind: 'late', ms: 598_000 });
    await r.send(readyFor(r, pngOf(1_000)));
    await r.w.clock.advance(598_000);
    await r.w.clock.advance(2_000);
    await turnsUntil(() => r.answers.length === 1);
    expect([r.answers, r.cloud.calls]).toEqual([[FETCH_FAILED], [`fetch ${S3_ID} @0`]]);
  });

  it('bounds the whole fetch at 10 minutes and a minute a whole 10 MiB of the file', () => {
    expect([fetchBoundMs(10_485_759), fetchBoundMs(10_485_760), fetchBoundMs(200_000_000)]).toEqual([
      600_000, 660_000, 1_740_000,
    ]);
  });
});

describe('the bucket pin (R11)', () => {
  it.each([
    [
      'an address on another host',
      `https://evil.example.com/connect/sub/hosts/host/uploads/${S3_ID}?X-Amz-Signature=abc`,
      BUCKET,
      { code: 'not_bucket', host: 'evil.example.com', pinned: BUCKET },
    ],
    ['no bucket pinned any more', URL_ON_BUCKET, undefined, { code: 'no_bucket', host: null, pinned: null }],
  ])('refuses %s before any GET, logging the hosts and no path', async (_, url, pinned, fields) => {
    const r = rig();
    const ready = readyFor(r, pngOf(1_000));
    // The pin is read when the address comes, after the ready began its fetch.
    r.cloud.fetch = (upload) => {
      r.bucket = pinned;
      r.cloud.calls.push(`fetch ${upload}`);
      return Promise.resolve({ kind: 'granted', url, bytes: 1_000 });
    };
    await r.send(ready);
    await turnsUntil(() => r.answers.length === 1);
    expect([r.answers, r.get.calls, r.w.spooled()]).toEqual([[FETCH_FAILED], [], 0]);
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

describe('the answers, with no cloud call after the fetch (the owner, 2026-12-09)', () => {
  it('asks the cloud for nothing more whatever the outcome: the object stays until the bucket expires it', async () => {
    const ok = rig();
    await ok.send(readyFor(ok, pngOf(1_000)));
    await turnsUntil(() => ok.answers.length === 1);
    const refused = rig();
    await refused.send(readyFor(refused, pngOf(1_000), 'b'.repeat(64)));
    await turnsUntil(() => refused.answers.length === 1);
    await ok.w.clock.advance(600_000);
    await refused.w.clock.advance(600_000);
    expect([ok.cloud.calls, refused.cloud.calls]).toEqual([[`fetch ${S3_ID} @0`], [`fetch ${S3_ID} @0`]]);
  });

  it('logs each answer as it is handed to its session, with whether the session was there to take it', async () => {
    const r = rig();
    await r.send(check());
    r.taken = false;
    await r.send(readyFor(r, pngOf(1_000), 'b'.repeat(64)));
    await turnsUntil(() => r.answers.length === 2);
    expect(r.logger.entries.filter((each) => each.event === 'cloud.upload_answered')).toEqual([
      {
        level: 'info',
        event: 'cloud.upload_answered',
        fields: { cal: 'cal-s1', uid: UID, ok: true, reason: null, queued: true },
      },
      {
        level: 'info',
        event: 'cloud.upload_answered',
        fields: { cal: 'cal-s1', uid: UID, ok: false, reason: 'mismatch', queued: false },
      },
    ]);
  });

  it('answers each joined session, logging one that cannot take its answer', async () => {
    const r = rig();
    r.answerThrows = true;
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.answers.length === 1);
    expect(r.cloud.calls).toEqual([`fetch ${S3_ID} @0`]);
    const failed = r.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3_failed');
    expect(failed.map((each) => [each.level, each.fields['step'], (each.fields['error'] as Error).message])).toEqual([
      ['error', 'answer', 'the session could not take the answer'],
    ]);
  });
});

describe("the spool's failures (R4, R5)", () => {
  it('answers a check whose spool cannot be read failed, logging it', async () => {
    const r = rig();
    r.fault = 'room';
    await r.send(check());
    expect(r.answers).toEqual([
      { sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'the server could not make room to take the image' },
    ]);
    expect(r.lines().map((each) => [each.level, each.event, each.fields['step'] ?? each.fields['outcome']])).toEqual([
      ['error', 'cloud.app_upload_s3_failed', 'spool'],
      ['info', 'cloud.app_upload_s3', 'failed'],
    ]);
    expect([r.control.calls, r.w.spooled()]).toEqual([[], 0]);
  });

  it('answers failed when a byte cannot be written, logging the write', async () => {
    const r = rig();
    r.fault = 'append';
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.answers.length === 1);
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
    await turnsUntil(() => made.answers.length === 1);
    const discarded = rig();
    discarded.fault = 'discard';
    await discarded.send(readyFor(discarded, pngOf(1_000)));
    await turnsUntil(() => discarded.answers.length === 1);
    expect([made.answers, made.cloud.calls, made.get.calls]).toEqual([
      [{ sid: 's1', rid: UID, ok: false, reason: 'failed', detail: 'the server could not take the image' }],
      [],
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

  it('answers the disk refusal at a ready when the disk filled after the check, asking no address', async () => {
    const r = rig();
    await r.send(check());
    r.w.diskFree = 1_073_741_824;
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.answers.length === 2);
    expect(r.answers.at(-1)).toEqual({
      sid: 's1',
      rid: UID,
      ok: false,
      reason: 'failed',
      detail:
        "the server's disk has 1.07 GB free, and taking this 0.0 MB image needs 1.07 GB: free some space on it and try again",
    });
    expect([r.cloud.calls, r.get.calls]).toEqual([[], []]);
  });
});

describe('a ready refused or answered without a fetch (R4, R25)', () => {
  it('answers not-ready when the application files changed while its bytes came, posting nothing', async () => {
    const r = rig();
    // Ready at the check; changed by the time the bytes are in, which is when the ready state is read again.
    await r.send(check(UID, 1_000));
    r.control.state = 'files changed';
    await r.send(readyFor(r, pngOf(1_000)));
    await turnsUntil(() => r.answers.length === 2);
    expect([r.answers, r.control.calls, r.control.bytes, r.w.spooled()]).toEqual([
      [
        { sid: 's1', rid: UID, ok: true, go: true },
        { sid: 's1', rid: UID, ok: false, reason: 'not-ready', detail: 'files changed' },
      ],
      ['apps 3000', 'apps 3000'],
      [],
      0,
    ]);
  });

  it.each([
    [
      'the application cannot be read',
      (r: Rig): void => {
        r.control.fault = 'apps';
      },
      { reason: 'failed', detail: 'the server could not answer' },
      ['apps 3000'],
      [['apps', 'connect ECONNREFUSED 127.0.0.1:7777']],
    ],
    [
      'the application is not installed',
      (r: Rig): void => {
        r.control.slug = 'other-app';
      },
      { reason: 'unknown-app', detail: 'No application of that name is installed.' },
      ['apps 3000'],
      [],
    ],
    [
      'the daemon refuses the space',
      (r: Rig): void => {
        r.control.spaceAnswer = { ok: false, reason: 'no_agent' };
      },
      { reason: 'failed', detail: 'no_agent' },
      ['apps 3000', 'space app-image-generation 30000'],
      [],
    ],
    [
      'the daemon refuses the file',
      (r: Rig): void => {
        r.control.uploadAnswer = { ok: false, reason: 'too_many_files' };
      },
      { reason: 'failed', detail: 'too_many_files' },
      [
        'apps 3000',
        'space app-image-generation 30000',
        `upload app-image-generation local-user ${NAME} 1000 ${sha256Of(pngOf(1_000))} 30000`,
      ],
      [],
    ],
    [
      'the space call fails',
      (r: Rig): void => {
        r.control.fault = 'space';
      },
      { reason: 'failed', detail: 'the server could not take the image' },
      ['apps 3000', 'space app-image-generation 30000'],
      [['post', 'the space route answered no event within 30 s']],
    ],
    [
      'the upload call fails',
      (r: Rig): void => {
        r.control.fault = 'upload';
      },
      { reason: 'failed', detail: 'the server could not take the image' },
      [
        'apps 3000',
        'space app-image-generation 30000',
        `upload app-image-generation local-user ${NAME} 1000 ${sha256Of(pngOf(1_000))} 30000`,
      ],
      [['post', 'the upload route closed the connection']],
    ],
  ])(
    'answers a ready whose bytes are in but %s, posting nothing and holding nothing',
    async (_, change, refused, calls, errors) => {
      const r = rig();
      change(r);
      await r.send(readyFor(r, pngOf(1_000)));
      await turnsUntil(() => r.answers.length === 1);
      expect([r.answers, r.control.calls, r.control.bytes, r.w.spooled()]).toEqual([
        [{ sid: 's1', rid: UID, ok: false, ...refused }],
        calls,
        [],
        0,
      ]);
      expect(
        r.logger.entries
          .filter((each) => each.event === 'cloud.app_upload_failed')
          .map((each) => [each.fields['step'], (each.fields['error'] as Error).message]),
      ).toEqual(errors);
      expect(r.lines().at(-1)).toEqual(line(1_000, 0, refused.reason));
    },
  );

  it("drops an operator's frame with a line, answering nothing", async () => {
    const r = rig();
    await r.send(check(), 's1', 'operator');
    expect([r.answers, r.lines()]).toEqual([
      [],
      [{ level: 'warn', event: 'cloud.app_upload_dropped', fields: { reason: 'role-may-not-send', cal: 'cal-s1' } }],
    ]);
  });

  it('answers a ready with the channels off failed, asking for no address', async () => {
    const r = rig();
    r.relayOn = false;
    await r.send(readyFor(r, pngOf(1_000)));
    expect([r.answers[0]?.['reason'], r.cloud.calls, r.made.count]).toEqual(['failed', [], 0]);
  });
});

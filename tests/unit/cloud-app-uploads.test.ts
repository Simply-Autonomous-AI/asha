// An application's image uploaded from the website (docs/plans/applications.md, "Uploads from the website", R80 to
// R82; A58): `up_part` in the registry with R80's figures, read with its exact keys; the host's uploads against an
// injected control client and a test clock — one image posted once, as the space then the file with its exact bytes and
// the session's user, and answered with its id; each refusal, holding nothing after it; the bytes freed by a cancel, the
// session's end and 30 s without a part; the upload's id spent by one `say` of the session that made it; and the log
// record, which holds the size and never the name. Since 2026-12-07 (R81 as amended: no size is refused), the parts
// are written to the spool as they arrive, its file removed when the upload ends, and the host's disk too full to hold
// the image is the one refusal a size meets, said in plain words.

import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';

import type { AppsControl } from '../../src/daemon/cloud/app-requests.js';
import { DiskSpool, type Spool } from '../../src/daemon/cloud/spool.js';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppUploads,
  PART_DATA_MAX,
  UP_PART_BYTES,
  UPLOAD_CALL_MS,
  UPLOAD_IDLE_MS,
  sizeWords,
  readUpPart,
  uploadCallMs,
  type UploadsControl,
  type UpPart,
} from '../../src/daemon/cloud/app-uploads.js';
import { FRAME_KINDS, readTabFrame, registryProblems } from '../../src/daemon/cloud/relay-frames.js';
import type { AppState, AppsResponse } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { world, type World } from '../helpers/channel-relay-world.js';

const UPLOAD_ID = '0123456789abcdef0123456789abcdef';
const APP = 'image-generation';

function fail(why: string): never {
  throw new Error(why);
}

/** A PNG of `size` bytes: the signature, then filler. */
function png(size: number): Buffer {
  const bytes = Buffer.alloc(size, 7);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  return bytes;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The file's parts as the tab sends them, each `PART_DATA_MAX` bytes but the last. */
function partsOf(
  uid: string,
  bytes: Buffer,
  head: { readonly name?: string; readonly size?: number; readonly sha256?: string } = {},
): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  for (let seq = 0; seq * PART_DATA_MAX < bytes.length; seq += 1) {
    const data = bytes.subarray(seq * PART_DATA_MAX, (seq + 1) * PART_DATA_MAX).toString('base64');
    parts.push(
      seq === 0
        ? {
            k: 'up_part',
            uid,
            seq,
            data,
            app: APP,
            name: head.name ?? 'mug.png',
            size: head.size ?? bytes.length,
            sha256: head.sha256 ?? sha256(bytes),
          }
        : { k: 'up_part', uid, seq, data },
    );
  }
  return parts;
}

/** A part read as the sessions read it, from its plaintext. */
function read(value: Record<string, unknown>): UpPart {
  const frame = readTabFrame(Buffer.from(JSON.stringify(value)));
  if (!frame.ok || frame.frame.kind !== 'up_part') throw new Error(`the part did not read: ${JSON.stringify(frame)}`);
  return frame.frame.part;
}

/** The daemon over loopback: one ready application, and each space and upload it was asked for, with the bytes. */
class FakeControl implements Pick<AppsControl, 'apps'>, UploadsControl {
  readonly calls: string[] = [];
  readonly bytes: Buffer[] = [];
  spaceAnswer: { readonly ok: true } | { readonly ok: false; readonly reason: string } = { ok: true };
  uploadAnswer: { readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string } = {
    ok: true,
    upload: UPLOAD_ID,
  };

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
          state: 'ready',
        },
      ],
    });
  }

  space(
    channel: string,
    boundMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    this.calls.push(`space ${channel} ${String(boundMs)}`);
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
    const chunks: Buffer[] = [];
    for await (const chunk of file.bytes()) chunks.push(Buffer.from(chunk));
    this.bytes.push(Buffer.concat(chunks));
    return this.uploadAnswer;
  }
}

/**
 * Lets the uploads' own promise chains and a real file's reads run, a macrotask at a time, until `done` holds: at most
 * 10,000 turns, then a failure naming them.
 */
async function turnsUntil(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 10_000; turn += 1) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('the condition did not hold within 10,000 turns');
}

/** The uploads alone, on the world's test clock, with every answer and log record kept. */
function uploads(spool?: Spool): {
  readonly up: AppUploads;
  readonly control: FakeControl;
  readonly logger: RecordingLogger;
  readonly answers: Record<string, unknown>[];
  readonly w: World;
  send: (value: Record<string, unknown>, sid?: string, role?: 'owner' | 'operator') => Promise<void>;
} {
  const w = world();
  const control = new FakeControl();
  const logger = new RecordingLogger();
  const up = new AppUploads({ logger, schedule: w.clock.schedule, control, spool: spool ?? w.spool });
  const answers: Record<string, unknown>[] = [];
  return {
    up,
    control,
    logger,
    answers,
    w,
    send: async (value, sid = 's1', role = 'owner') => {
      up.part({ sid, cal: `cal-${sid}`, role, user: 'local-user', relayOn: true }, read(value), (answer) =>
        answers.push({ ...answer }),
      );
      await w.clock.advance(0);
    },
  };
}

describe('up_part in the registry (R80)', () => {
  it("registers up_part from the owner alone with R80's figures, and the registry holds", () => {
    expect(FRAME_KINDS.filter((each) => each.kind === 'up_part')).toEqual([
      {
        kind: 'up_part',
        direction: 'tab>host',
        burst: 4,
        everySeconds: 0.25,
        maxBytes: 110_000,
        whenFull: 'drop-oldest',
        roles: ['owner'],
      },
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
    expect([UP_PART_BYTES, PART_DATA_MAX, UPLOAD_IDLE_MS, UPLOAD_CALL_MS]).toEqual([110_000, 80_000, 30_000, 30_000]);
  });

  it("bounds the file's post at 30 s and a second for each whole megabyte, and says sizes in GB or MB", () => {
    expect([1, 999_999, 1_000_000, 8_388_609, 200_000_000].map(uploadCallMs)).toEqual([
      30_000, 30_000, 31_000, 38_000, 230_000,
    ]);
    expect([200_000, 999_999_999, 1_000_000_000, 1_273_741_824].map(sizeWords)).toEqual([
      '0.2 MB',
      '1000.0 MB',
      '1.00 GB',
      '1.27 GB',
    ]);
  });

  it('carries a whole part of 80,000 bytes within its size', () => {
    const [first] = partsOf('u1', png(PART_DATA_MAX));
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(UP_PART_BYTES);
  });

  it('reads a first part, a later part and a cancel with exactly their keys', () => {
    const bytes = png(PART_DATA_MAX + 1);
    const [first, second] = partsOf('u1', bytes);
    expect(readUpPart(first ?? {})).toEqual({
      uid: 'u1',
      seq: 0,
      data: bytes.subarray(0, PART_DATA_MAX),
      head: { app: APP, name: 'mug.png', size: PART_DATA_MAX + 1, sha256: sha256(bytes) },
    });
    expect(readUpPart(second ?? {})).toEqual({ uid: 'u1', seq: 1, data: bytes.subarray(PART_DATA_MAX) });
    expect(readUpPart({ k: 'up_part', uid: 'u1', cancel: true })).toEqual({ uid: 'u1', cancel: true });
  });

  const first = (change: Record<string, unknown>): Record<string, unknown> => ({
    ...(partsOf('u1', png(16))[0] ?? {}),
    ...change,
  });
  it.each([
    ['an extra key', first({ extra: 1 })],
    ['a later part with a head', { ...first({}), seq: 1 }],
    ['a uid of 33', first({ uid: 'a'.repeat(33) })],
    ['a uid with a dash', first({ uid: 'u-1' })],
    ['url-safe base64', first({ data: '-_-_' })],
    ['unpadded base64', first({ data: 'AAA' })],
    ['base64 that is not canonical', first({ data: 'AB==' })],
    ['empty data', first({ data: '' })],
    ['data of 80,001 bytes', first({ data: png(PART_DATA_MAX + 1).toString('base64') })],
    ['a name with a slash', first({ name: 'a/b.png' })],
    ['a name with a backslash', first({ name: 'a\\b.png' })],
    ['a name with a control character', first({ name: `a${String.fromCharCode(1)}.png` })],
    ['a name of 256', first({ name: 'n'.repeat(256) })],
    ['an empty name', first({ name: '' })],
    ['a bad slug', first({ app: 'Bad' })],
    ['a size that is not whole', first({ size: 1.5 })],
    ['an upper-case sha256', first({ sha256: 'A'.repeat(64) })],
    ['a negative seq', first({ seq: -1 })],
    ['cancel false', { k: 'up_part', uid: 'u1', cancel: false }],
    ['cancel with data', { k: 'up_part', uid: 'u1', cancel: true, seq: 1 }],
  ])('drops a part with %s as malformed', (_name, value) => {
    expect(readTabFrame(Buffer.from(JSON.stringify(value)))).toEqual({ ok: false, why: 'malformed' });
  });
});

describe("the host's uploads (R81)", () => {
  it('posts a 200,000-byte PNG sent as three parts once, as the space then the file and the user, and answers its id', async () => {
    const t = uploads();
    const bytes = png(200_000);
    const parts = partsOf('u1', bytes);
    expect(parts.map((each) => Buffer.from(String(each['data']), 'base64').length)).toEqual([80_000, 80_000, 40_000]);
    for (const part of parts) await t.send(part);
    expect(t.control.calls).toEqual([
      'apps 3000',
      'space app-image-generation 30000',
      `upload app-image-generation local-user mug.png 200000 ${sha256(bytes)} 30000`,
    ]);
    expect(t.control.bytes).toEqual([bytes]);
    expect(t.answers).toEqual([{ rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' }]);
    expect([t.up.held(), t.w.spooled()]).toEqual([0, 0]);
  });

  it("takes an image one byte over 8 MiB, its parts written to the host's disk and posted from there, then removed", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'asha-spool-')), 'spool');
    const t = uploads(new DiskSpool(dir, () => 1e15));
    const bytes = png(8_388_609);
    const parts = partsOf('u1', bytes);
    expect(parts).toHaveLength(105);
    for (const part of parts.slice(0, -1)) await t.send(part);
    expect([t.up.held(), readdirSync(dir).length, t.answers]).toEqual([8_320_000, 1, []]);
    await t.send(parts.at(-1) ?? {});
    // The post reads the spooled file from the disk: the answer comes once that read has ended, turns of the event loop
    // later and never on a real clock's polling.
    await turnsUntil(() => t.answers.length === 1);
    expect(t.control.calls.slice(1)).toEqual([
      'space app-image-generation 30000',
      `upload app-image-generation local-user mug.png 8388609 ${sha256(bytes)} 38000`,
    ]);
    expect(t.control.bytes.map(sha256)).toEqual([sha256(bytes)]);
    expect(t.answers).toEqual([{ rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' }]);
    expect([t.up.held(), readdirSync(dir)]).toEqual([0, []]);
  });

  it('begins an upload naming 200,000,000 bytes: no size is refused', async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(16), { size: 200_000_000 })[0] ?? {});
    expect([t.answers, t.up.held(), t.w.spooled()]).toEqual([[], 16, 1]);
    await t.send({ k: 'up_part', uid: 'u1', cancel: true });
    expect([t.up.held(), t.w.spooled()]).toEqual([0, 0]);
  });

  it("refuses, in plain words, an image the host's disk cannot hold with a gigabyte to spare, writing nothing", async () => {
    const t = uploads();
    t.w.diskFree = 1_073_741_824 + 200_000_000 - 1;
    await t.send(partsOf('u1', png(16), { size: 200_000_000 })[0] ?? {});
    expect(t.answers).toEqual([
      {
        rid: 'u1',
        ok: false,
        reason: 'failed',
        detail:
          "the server's disk has 1.27 GB free, and taking this 200.0 MB image needs 1.27 GB: free some space on it and try again",
      },
    ]);
    expect([t.up.held(), t.w.spooled(), t.control.calls]).toEqual([0, 0, []]);
    expect(t.logger.entries.at(-1)?.fields).toEqual({
      cal: 'cal-s1',
      app: APP,
      size: 200_000_000,
      outcome: 'disk-full',
      detail:
        "the server's disk has 1.27 GB free, and taking this 200.0 MB image needs 1.27 GB: free some space on it and try again",
    });
    t.w.diskFree = 1_073_741_824 + 200_000_000;
    await t.send(partsOf('u2', png(16), { size: 200_000_000 })[0] ?? {});
    expect([t.answers.length, t.up.held()]).toEqual([1, 16]);
  });

  it('answers failed, logged, when a part cannot be written to the disk, and removes the file', async () => {
    const discarded: string[] = [];
    const failing: Spool = {
      room: () => ({ ok: true }),
      create: () => ({
        ok: true,
        file: {
          written: 0,
          append: () => {
            throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
          },
          read: () => Buffer.alloc(0),
          stream: () => (async function* () {})(),
          discard: () => discarded.push('discard'),
        },
      }),
    };
    const t = uploads(failing);
    await t.send(partsOf('u1', png(16))[0] ?? {});
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'failed', detail: 'the server could not write the image to its disk' },
    ]);
    expect(t.logger.events('error')).toEqual(['cloud.app_upload_failed']);
    expect([t.up.held(), discarded]).toEqual([0, ['discard']]);
    expect(t.logger.entries.at(-1)?.fields).toEqual({
      cal: 'cal-s1',
      app: APP,
      size: 16,
      outcome: 'failed',
      detail: 'the server could not write the image to its disk',
    });
  });

  it('answers failed, logged, when the spool cannot make the file, holding nothing', async () => {
    const t = uploads({
      room: () => ({ ok: true }),
      create: () => {
        throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
      },
    });
    await t.send(partsOf('u1', png(16))[0] ?? {});
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'failed', detail: 'the server could not make room to take the image' },
    ]);
    expect(
      t.logger.entries.map((each) => [
        each.event,
        each.fields['step'] ?? each.fields['outcome'],
        each.fields['detail'],
      ]),
    ).toEqual([
      ['cloud.app_upload_failed', 'spool', undefined],
      ['cloud.app_upload', 'failed', 'the server could not make room to take the image'],
    ]);
    expect([t.up.held(), t.control.calls]).toEqual([0, []]);
  });

  it('logs a spooled file it cannot remove and still frees the upload, so the next one is taken', async () => {
    const t = uploads({
      room: () => ({ ok: true }),
      create: (size) => {
        const made = t.w.spool.create(size);
        if (!made.ok) return made;
        return {
          ok: true,
          file: Object.assign(Object.create(made.file) as typeof made.file, {
            append: (bytes: Uint8Array) => {
              made.file.append(bytes);
            },
            discard: () => {
              made.file.discard();
              throw Object.assign(new Error('EBUSY: resource busy, unlink'), { code: 'EBUSY' });
            },
          }),
        };
      },
    });
    await t.send(partsOf('u1', png(16), { size: 200_000 })[0] ?? {});
    await t.send({ k: 'up_part', uid: 'u1', cancel: true });
    expect(t.logger.entries.map((each) => [each.event, each.fields['step'] ?? each.fields['outcome']])).toEqual([
      ['cloud.app_upload_failed', 'discard'],
      ['cloud.app_upload', 'cancelled'],
    ]);
    expect([t.answers, t.up.held()]).toEqual([[], 0]);
    await t.send(partsOf('u2', png(16), { size: 200_000 })[0] ?? {});
    expect([t.answers, t.up.held()]).toEqual([[], 16]);
  });

  it('logs the upload with its size and outcome, never its name', async () => {
    const t = uploads();
    for (const part of partsOf('u1', png(200_000))) await t.send(part);
    expect(t.logger.entries).toEqual([
      { level: 'info', event: 'cloud.app_upload', fields: { cal: 'cal-s1', app: APP, size: 200_000, outcome: 'ok' } },
    ]);
    expect(JSON.stringify(t.logger.entries)).not.toContain('mug');
  });

  it("drops an operator's part, counted, holding and posting nothing", async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(16))[0] ?? {}, 's1', 'operator');
    expect(t.logger.entries).toEqual([
      { level: 'warn', event: 'cloud.app_upload_dropped', fields: { reason: 'role-may-not-send', cal: 'cal-s1' } },
    ]);
    expect([t.up.held(), t.control.calls, t.answers]).toEqual([0, [], []]);
  });

  it('answers not-an-image for a first part naming 0 bytes, and too-large past the size it named, holding nothing', async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(16), { size: 0 })[0] ?? {});
    await t.send(partsOf('u2', png(16), { size: 15 })[0] ?? {});
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'not-an-image', detail: 'only a PNG, JPEG or WebP image can be attached' },
      { rid: 'u2', ok: false, reason: 'too-large', detail: 'more bytes arrived than the upload named' },
    ]);
    expect([t.up.held(), t.w.spooled(), t.control.calls]).toEqual([0, 0, ['apps 3000']]);
    expect(
      t.logger.entries.map((each) => [each.fields['size'], each.fields['outcome'], each.fields['detail']]),
    ).toEqual([
      [0, 'not-an-image', 'only a PNG, JPEG or WebP image can be attached'],
      [15, 'too-large', 'more bytes arrived than the upload named'],
    ]);
  });

  it('answers incomplete for a missing seq, naming the part expected and the part that came, logs both, and frees what it held', async () => {
    const t = uploads();
    const [first, , third] = partsOf('u1', png(200_000));
    await t.send(first ?? {});
    expect(t.up.held()).toBe(80_000);
    await t.send(third ?? {});
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'incomplete', detail: 'part 1 was expected, part 2 came' },
    ]);
    // The refusal's reason is in the log (upload-10mb-failure: the owner's three refusals of 2026-12-08 logged none).
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_upload',
        fields: {
          cal: 'cal-s1',
          app: APP,
          size: 200_000,
          outcome: 'incomplete',
          detail: 'part 1 was expected, part 2 came',
        },
      },
    ]);
    expect(t.up.held()).toBe(0);
  });

  it('answers not-an-image for a GIF', async () => {
    const t = uploads();
    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(10)]);
    await t.send(partsOf('u1', gif)[0] ?? {});
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'not-an-image', detail: 'only a PNG, JPEG or WebP image can be attached' },
    ]);
    expect(t.up.held()).toBe(0);
  });

  it('takes a JPEG and a WebP by their first bytes', async () => {
    const t = uploads();
    const jpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(12)]);
    const webp = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1')]);
    for (const part of partsOf('u1', jpeg)) await t.send(part);
    for (const part of partsOf('u2', webp)) await t.send(part);
    expect(t.answers.map((each) => each['ok'])).toEqual([true, true]);
  });

  it('answers mismatch for a wrong sha256 and posts nothing', async () => {
    const t = uploads();
    for (const part of partsOf('u1', png(200_000), { sha256: 'c'.repeat(64) })) await t.send(part);
    expect(t.answers).toEqual([
      { rid: 'u1', ok: false, reason: 'mismatch', detail: 'the image did not arrive as it was sent' },
    ]);
    expect(t.logger.entries.map((each) => [each.fields['outcome'], each.fields['detail']])).toEqual([
      ['mismatch', 'the image did not arrive as it was sent'],
    ]);
    expect(t.control.calls.filter((each) => !each.startsWith('apps'))).toEqual([]);
    expect(t.up.held()).toBe(0);
  });

  it('answers busy for a second upload while one is open, and the first still finishes', async () => {
    const t = uploads();
    const parts = partsOf('u1', png(200_000));
    await t.send(parts[0] ?? {});
    await t.send(partsOf('u2', png(16))[0] ?? {});
    for (const part of parts.slice(1)) await t.send(part);
    expect(t.answers).toEqual([
      { rid: 'u2', ok: false, reason: 'busy', detail: 'another image is being uploaded' },
      { rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
    ]);
    expect(
      t.logger.entries.map((each) => [each.fields['size'], each.fields['outcome'], each.fields['detail']]),
    ).toEqual([
      [16, 'busy', 'another image is being uploaded'],
      [200_000, 'ok', undefined],
    ]);
  });

  it("answers failed with the daemon's reason word when it refuses the file, never the name", async () => {
    const t = uploads();
    t.control.uploadAnswer = { ok: false, reason: 'space_bytes' };
    for (const part of partsOf('u1', png(16))) await t.send(part);
    expect(t.answers).toEqual([{ rid: 'u1', ok: false, reason: 'failed', detail: 'space_bytes' }]);
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_upload',
        fields: { cal: 'cal-s1', app: APP, size: 16, outcome: 'failed', detail: 'space_bytes' },
      },
    ]);
  });

  it("answers each of the last part's checks and calls failing in its own words, holding nothing after", async () => {
    const ended = async (
      arrange: (t: ReturnType<typeof uploads>) => void,
      // null: the website's user forgotten by the last part (the first part's is checked as it begins).
      lastUser: string | null = 'local-user',
    ): Promise<unknown[]> => {
      const t = uploads();
      arrange(t);
      const parts = partsOf('u1', png(200_000));
      parts.forEach((part, at) => {
        const user = at === parts.length - 1 ? (lastUser ?? undefined) : 'local-user';
        t.up.part({ sid: 's1', cal: 'cal-s1', role: 'owner', user, relayOn: true }, read(part), (answer) =>
          t.answers.push({ ...answer }),
        );
      });
      await t.w.clock.advance(0);
      return [
        t.answers,
        // Each entry's event, its step or outcome, and the refusal's detail the log carries (upload-10mb-failure).
        t.logger.entries.map((each) => [
          each.event,
          each.fields['step'] ?? each.fields['outcome'],
          each.fields['detail'],
        ]),
        t.up.held(),
        t.w.spooled(),
      ];
    };
    const apps = (t: ReturnType<typeof uploads>, state: AppState | null): void => {
      const real = t.control.apps.bind(t.control);
      vi.spyOn(t.control, 'apps').mockImplementation(async (boundMs) => {
        const answer = await real(boundMs);
        return { ...answer, apps: state === null ? [] : answer.apps.map((each) => ({ ...each, state })) };
      });
    };
    expect(
      await ended((t) => {
        apps(t, 'files changed');
      }),
    ).toEqual([
      [{ rid: 'u1', ok: false, reason: 'not-ready', detail: 'files changed' }],
      [['cloud.app_upload', 'not-ready', 'files changed']],
      0,
      0,
    ]);
    expect(
      await ended((t) => {
        apps(t, null);
      }),
    ).toEqual([
      [{ rid: 'u1', ok: false, reason: 'unknown-app', detail: 'No application of that name is installed.' }],
      [['cloud.app_upload', 'unknown-app', 'No application of that name is installed.']],
      0,
      0,
    ]);
    expect(
      await ended((t) => {
        vi.spyOn(t.control, 'apps').mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1'));
      }),
    ).toEqual([
      [{ rid: 'u1', ok: false, reason: 'failed', detail: 'the server could not answer' }],
      [
        ['cloud.app_upload_failed', 'apps', undefined],
        ['cloud.app_upload', 'failed', 'the server could not answer'],
      ],
      0,
      0,
    ]);
    expect(await ended(() => undefined, null)).toEqual([
      [{ rid: 'u1', ok: false, reason: 'failed', detail: 'no user is stored for the website' }],
      [['cloud.app_upload', 'failed', 'no user is stored for the website']],
      0,
      0,
    ]);
    expect(
      await ended((t) => {
        t.control.spaceAnswer = { ok: false, reason: 'agent_unavailable' };
      }),
    ).toEqual([
      [{ rid: 'u1', ok: false, reason: 'failed', detail: 'agent_unavailable' }],
      [['cloud.app_upload', 'failed', 'agent_unavailable']],
      0,
      0,
    ]);
    expect(
      await ended((t) => {
        vi.spyOn(t.control, 'upload').mockRejectedValue(new Error('The operation was aborted'));
      }),
    ).toEqual([
      [{ rid: 'u1', ok: false, reason: 'failed', detail: 'the server could not take the image' }],
      [
        ['cloud.app_upload_failed', 'post', undefined],
        ['cloud.app_upload', 'failed', 'the server could not take the image'],
      ],
      0,
      0,
    ]);
  });

  it('answers incomplete a later part of an upload that is not open, holding nothing', async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(200_000))[1] ?? {});
    expect([t.answers, t.up.held(), t.w.spooled()]).toEqual([
      [{ rid: 'u1', ok: false, reason: 'incomplete', detail: 'no upload of that id is open' }],
      0,
      0,
    ]);
    expect(t.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'cloud.app_upload_dropped',
        fields: { reason: 'no-upload-open', cal: 'cal-s1', seq: 1 },
      },
    ]);
  });

  it('frees the bytes on a cancel, with no answer', async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(200_000))[0] ?? {});
    expect(t.up.held()).toBe(80_000);
    await t.send({ k: 'up_part', uid: 'u1', cancel: true });
    expect([t.up.held(), t.answers, t.control.calls]).toEqual([0, [], ['apps 3000']]);
    expect(t.logger.entries.at(-1)?.fields).toEqual({ cal: 'cal-s1', app: APP, size: 200_000, outcome: 'cancelled' });
  });

  it('frees the bytes when the session ends', async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(200_000))[0] ?? {});
    t.up.closed('s1');
    expect(t.up.held()).toBe(0);
    expect(t.logger.entries.at(-1)?.fields).toEqual({
      cal: 'cal-s1',
      app: APP,
      size: 200_000,
      outcome: 'session-ended',
    });
  });

  it("frees the bytes after 30 s without a part on the test's clock, and answers incomplete", async () => {
    const t = uploads();
    await t.send(partsOf('u1', png(200_000))[0] ?? {});
    await t.w.clock.advance(UPLOAD_IDLE_MS - 1);
    expect(t.up.held()).toBe(80_000);
    await t.w.clock.advance(1);
    expect(t.up.held()).toBe(0);
    expect(t.answers).toEqual([{ rid: 'u1', ok: false, reason: 'incomplete', detail: 'no part came for 30 s' }]);
    expect(t.logger.entries.at(-1)?.fields).toEqual({
      cal: 'cal-s1',
      app: APP,
      size: 200_000,
      outcome: 'incomplete',
      detail: 'no part came for 30 s',
    });
  });
});

describe("a say with the session's upload (R82)", () => {
  let w: World;
  let control: FakeControl;

  /** Sends a file's parts on a session through the relay. */
  async function upload(sid: string, uid: string): Promise<void> {
    for (const part of partsOf(uid, png(16))) {
      w.relay.heard(sid);
      w.relay.frame(sid, { kind: 'up_part', part: read(part) });
      await w.clock.advance(0);
    }
  }

  /** The relay with an application, its settings changed first by `change`, and two owner sessions open. */
  async function setUp(change: (settings: ChannelSettings) => ChannelSettings = (same) => same): Promise<void> {
    w = world();
    control = new FakeControl();
    w.applications = {
      control: {
        apps: (boundMs) => control.apps(boundMs),
        space: (channel, boundMs) => control.space(channel, boundMs),
        upload: (channel, user, file, boundMs) => control.upload(channel, user, file, boundMs),
        appRun: () => Promise.reject(new Error('no run in these tests')),
        file: () => Promise.reject(new Error('no file in these tests')),
        launchApp: () => {
          throw new Error('no launch in these tests');
        },
      },
      launchOn: () => Promise.resolve(true),
      filesOn: () => Promise.resolve(true),
    };
    w.settings = change(w.settings ?? fail('the world has no settings'));
    await w.relay.start();
    w.open('s1');
    w.open('s2');
  }

  beforeEach(async () => {
    await setUp();
  });

  const REFUSED = { k: 'app_res', rid: 'u1', ok: false, reason: 'failed', detail: 'relay is not on' };
  it.each([
    ['the mode watch', (each: ChannelSettings): ChannelSettings => ({ ...each, mode: 'watch' })],
    ['the mode off', (each: ChannelSettings): ChannelSettings => ({ ...each, mode: 'off' })],
    ['no stored user', (each: ChannelSettings): ChannelSettings => ({ ...each, user: '' })],
  ])(
    'refuses an upload with %s as failed, holding nothing and calling nothing (R81 as built)',
    async (_name, change) => {
      await setUp(change);
      w.relay.heard('s1');
      w.relay.frame('s1', { kind: 'up_part', part: read(partsOf('u1', png(200_000))[0] ?? {}) });
      await w.clock.advance(0);
      expect(w.frames('s1', 'app_res')).toEqual([REFUSED]);
      expect(control.calls).toEqual([]);
      expect(
        w.logger.entries.filter((each) => each.event === 'cloud.app_upload').map((each) => each.fields['outcome']),
      ).toEqual(['relay-off']);
    },
  );

  it('reads the mode at each first part: one sent after the mode drops to watch is refused', async () => {
    await upload('s1', 'u1');
    w.settings = { ...(w.settings ?? fail('the world has no settings')), mode: 'watch' };
    await w.clock.advance(2_000);
    await upload('s1', 'u2');
    expect(w.frames('s1', 'app_res')).toEqual([
      { k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
      { ...REFUSED, rid: 'u2' },
    ]);
  });

  it("answers the upload from the session's queue, and carries its id as attachments once", async () => {
    await upload('s1', 'u1');
    expect(w.frames('s1', 'app_res')).toEqual([
      { k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
    ]);
    await w.act('s1', 7, { a: 'say', channel: 'chat', text: 'make it red', to: 'hewo-1', upload: UPLOAD_ID });
    await w.act('s1', 8, { a: 'say', channel: 'chat', text: 'again', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual([
      { channel: 'chat', user: 'local-user', message: 'make it red', to: 'hewo-1', attachments: UPLOAD_ID },
    ]);
  });

  it("refuses an unknown id and another session's id as bad frames, counted", async () => {
    await upload('s1', 'u1');
    await w.act('s1', 7, { a: 'say', channel: 'chat', text: 'x', to: 'hewo-1', upload: 'f'.repeat(32) });
    await w.act('s2', 8, { a: 'say', channel: 'chat', text: 'x', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual([]);
    expect(
      w.logger.entries.filter(
        (each) => each.event === 'cloud.channel_dropped' && each.fields['reason'] === 'bad-upload',
      ),
    ).toHaveLength(2);
  });

  it('reads a say with an upload of the daemon id form, and drops one of any other form', () => {
    const say = (upload: unknown): unknown =>
      readTabFrame(
        Buffer.from(JSON.stringify({ k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x', upload })),
      );
    expect(say(UPLOAD_ID)).toMatchObject({
      ok: true,
      frame: { kind: 'ch_action', id: 1, action: { a: 'say', channel: 'chat', text: 'x', upload: UPLOAD_ID } },
    });
    expect(say('X'.repeat(32))).toEqual({ ok: false, why: 'malformed' });
    expect(say(1)).toEqual({ ok: false, why: 'malformed' });
  });
});

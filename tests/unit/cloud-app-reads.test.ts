// A picture read to the website over the encrypted session (docs/plans/archive/applications.md, Version 1.1, R92 to R97): no
// kind added to the registry, whose figures stand; the request and its answers read and checked from the vectors the
// website's tests hold byte for byte; the host's reads against an injected control client and a test clock — one file
// answered with its head and then its pieces in order, each refusal holding nothing after it, the file freed by the last
// piece, a cancel, the session's end and 120 s without a piece leaving; the relay's pacing of the pieces inside the
// minute's budget; and the log record, which holds the size and never a name. Since applications Version 1.7 (R124,
// the website's plan files-tab-redesign R29, A23), a thumbnail read of a host record: made by an injected maker from
// the file the daemon gives, kept by sha256, and answered as a read. Since 2026-12-07 (R94 as amended: no size is
// refused), a file of any size is read through the spool, its file there removed when the read ends, and the host's
// disk too full to hold it is the one refusal a size meets. Since the stage run stg-mxsvwh00-9e5d7d (2026-12-18), each
// read is logged as it is asked, the view switches it waits on are read within VIEW_SWITCHES_MS or answered `failed`,
// and a session that closes while one waits there logs it; and a read's head and pieces never wait behind a stored
// file's notice that waits for a subscribe's history replay.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  AppReads,
  NOTED_MAX,
  READ_CALL_MS,
  READ_IDLE_MS,
  READ_PART_BYTES,
  THUMB_MAKES_MAX,
  THUMB_WAIT_MS,
  THUMBS_KEPT,
  partsOf,
  readCallMs,
  readInfoOk,
  viewAllowed,
  type FileRead,
  type Reader,
  type ReadsControl,
} from '../../src/daemon/cloud/app-reads.js';
import { FILE_INFO_BYTES, fileInfoOk } from '../../src/daemon/cloud/artifacts-frames.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { hostBodyOk } from '../../src/daemon/cloud/channel-frames.js';
import { VIEW_SWITCHES_MS } from '../../src/daemon/cloud/channel-relay.js';
import { paddedSize } from '../../src/daemon/cloud/relay-crypto.js';
import { sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import {
  FRAME_KINDS,
  bucketOf,
  kindOf,
  readTabFrame,
  registryProblems,
  writeHostFrame,
} from '../../src/daemon/cloud/relay-frames.js';
import type { ThumbnailInput, ThumbnailResult } from '../../src/daemon/cloud/thumbnail.js';
import type { AppsResponse } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';

const VECTORS_PATH = join(import.meta.dirname, '..', 'fixtures', 'cloud', 'app-read-vectors.json');
/** The shared file's own sha256: the website's test pins the same, so the two copies are one. */
const VECTORS_SHA256 = '044dc22653891a77feb57919cb371746b2b6e4323cebb34b1f3d33643f589092';

interface Vectors {
  readonly partBytes: number;
  readonly fileInfoBytes: number;
  readonly file: { readonly size: number; readonly sha256: string };
  readonly request: Record<string, unknown>;
  readonly cancel: Record<string, unknown>;
  readonly head: Record<string, unknown>;
  readonly parts: readonly {
    readonly seq: number;
    readonly bytes: number;
    readonly dataSha256: string;
    readonly plainBytes: number;
  }[];
  readonly lastPart: Record<string, unknown>;
  readonly refusals: readonly Record<string, unknown>[];
  readonly badRequests: readonly Record<string, unknown>[];
  readonly badInfos: readonly Record<string, unknown>[];
  /** Applications Version 1.6, R121: the Files tab's read of a host record. */
  readonly files: {
    readonly request: Record<string, unknown>;
    readonly badRequests: readonly Record<string, unknown>[];
  };
  /** Applications Version 1.7, R124: the Files tab's thumbnail read of a host record. */
  readonly thumbs: {
    readonly request: Record<string, unknown>;
    readonly badRequests: readonly Record<string, unknown>[];
  };
  /** files-delete-rename R8 to R12: the owner's delete and rename of a host record, read the same at both ends. */
  readonly manage: {
    readonly requests: readonly Record<string, unknown>[];
    readonly badRequests: readonly Record<string, unknown>[];
    readonly answers: readonly Record<string, unknown>[];
    readonly badAnswers: readonly Record<string, unknown>[];
  };
  readonly views: {
    readonly host: readonly {
      readonly filesOn: boolean;
      readonly appsOn: boolean;
      readonly mode: 'on' | 'watch' | 'off';
      readonly filesView: boolean;
    }[];
  };
}

const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as Vectors;
const APP = 'image-generation';
const CHANNEL = 'app-image-generation';
const ID = 2_147_483_000;
const FILE_ID = '0123456789abcdef0123456789abcdef';
/** The host record the vectors' Files read names (R121). */
const RECORD = 'fedcba9876543210fedcba9876543210';
/** Twelve live messages of 90,000 characters: more than the minute's 1 MB of padded plaintext. */
const BIG_MESSAGES = 12;
const BIG_TEXT = 90_000;
/** The history's one message and the eleven big ones that fit the minute's 1 MB; the twelfth waits. */
const SENT_IN_THE_MINUTE = 12;
/** A subscribe's history as the stage's: the most a replay sends (R10). */
const REPLAYED = 50;

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The vectors' file: byte i is (i * 31 + 7) mod 256, a pattern of 256 bytes repeated (so a 50 MB file is quick to make). */
const PATTERN = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 31 + 7) % 256));
function filled(size: number): Buffer {
  return Buffer.alloc(size, PATTERN);
}

const FILE = filled(VECTORS.file.size);

/** A `file_req` read as the sessions read it, from its plaintext. */
function read(value: Record<string, unknown>): { readonly kind: 'file_req' } & FileRead {
  const frame = readTabFrame(Buffer.from(JSON.stringify(value)));
  if (!frame.ok || frame.frame.kind !== 'file_req' || frame.frame.form !== 'read')
    throw new Error(`the request did not read: ${JSON.stringify(frame)}`);
  return frame.frame;
}

/** A direction's frames a second: the kinds of a group are one bucket and add their rate once (the Part 2 list S1). */
function rate(direction: string): number {
  return FRAME_KINDS.filter((each, at) => FRAME_KINDS.findIndex((other) => bucketOf(other) === bucketOf(each)) === at)
    .filter((each) => each.direction === direction)
    .reduce((sum, each) => sum + 1 / each.everySeconds, 0);
}

/** The daemon's file route over loopback: each file by its id, and every call it was asked. */
class FakeControl implements ReadsControl {
  readonly calls: string[] = [];
  readonly files = new Map<string, Buffer>([[FILE_ID, FILE]]);
  status = 404;
  fails = false;
  /** While set, a call waits for it. */
  gate: Promise<void> = Promise.resolve();

  async file(
    id: string,
    maxBytes: number,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly body: AsyncIterable<Uint8Array> }
    | { readonly ok: false; readonly gone: boolean; readonly status: number }
  > {
    this.calls.push(`file ${id} ${String(maxBytes)} ${String(boundMs)}`);
    await this.gate;
    if (this.fails) throw new Error('the daemon did not answer');
    const bytes = this.files.get(id);
    return bytes === undefined
      ? { ok: false, gone: this.status === 404, status: this.status }
      : { ok: true, body: chunksOf(bytes) };
  }
}

/** `bytes` as a body arrives: in chunks of 64 KiB. */
async function* chunksOf(bytes: Buffer): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += 65_536) yield await Promise.resolve(bytes.subarray(at, at + 65_536));
}

/** A body read whole, as a test reads what `LoopbackControl.file` gave. */
async function whole(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

interface Rig {
  readonly reads: AppReads;
  readonly control: FakeControl;
  readonly logger: RecordingLogger;
  readonly answers: Record<string, unknown>[];
  readonly w: World;
  readonly wakes: string[];
  ready: boolean;
  ask: (
    value: Record<string, unknown>,
    who?: {
      sid?: string;
      role?: 'owner' | 'operator';
      allowed?: boolean;
      sees?: (user: string) => boolean;
      record?: NonNullable<Reader['record']>;
      thumbnail?: NonNullable<Reader['thumbnail']>;
    },
  ) => Promise<void>;
  /** Every piece of the session's read, taken as the relay takes them. */
  drain: (sid?: string) => Record<string, unknown>[];
}

/** The reads alone, on the world's test clock, with the vectors' file noted on the application's channel. */
function rig(): Rig {
  const w = world();
  const control = new FakeControl();
  const logger = new RecordingLogger();
  const answers: Record<string, unknown>[] = [];
  const wakes: string[] = [];
  const t: Rig = {
    reads: undefined as unknown as AppReads,
    control,
    logger,
    answers,
    w,
    wakes,
    ready: true,
    ask: async (value, who = {}) => {
      const sid = who.sid ?? 's1';
      void t.reads.request(
        {
          sid,
          cal: `cal-${sid}`,
          role: who.role ?? 'owner',
          allowed: who.allowed ?? true,
          sees: who.sees ?? (() => true),
          ...(who.record === undefined ? {} : { record: who.record }),
          ...(who.thumbnail === undefined ? {} : { thumbnail: who.thumbnail }),
        },
        read(value),
        (answer) => answers.push({ k: 'file_info', ...answer }),
        () => wakes.push(sid),
      );
      await w.clock.advance(0);
    },
    drain: (sid = 's1') => {
      const piece = t.reads.next(sid);
      if (piece === undefined) return [];
      t.reads.sent(sid);
      return [{ k: 'file_info', ...piece }, ...t.drain(sid)];
    },
  };
  Object.assign(t, {
    reads: new AppReads({
      logger,
      schedule: w.clock.schedule,
      control,
      spool: w.spool,
      appChannel: (channel) => Promise.resolve(t.ready && channel === CHANNEL),
    }),
  });
  t.reads.note(
    CHANNEL,
    [{ id: FILE_ID, name: 'b1.png', size: FILE.length, sha256: VECTORS.file.sha256 }],
    'local-user',
  );
  return t;
}

function outcomes(logger: RecordingLogger): unknown[] {
  return logger.entries.filter((each) => each.event === 'cloud.app_read').map((each) => each.fields['outcome']);
}

describe('the registry with a picture read to the website (R92)', () => {
  it('adds no kind: the tab sends at most 4.63 frames a second with up_s3 (direct-uploads R3), reads (cloud-relay.md, Telemetry) trace (upload-10mb-failure) and again (live-resilience R18) added since and up_part retired (amend-sdk), and the host, with the switches kind added since (cloud-connect-all R12), 11.99, inside 12', () => {
    // 24 kinds, and the four of an application's own API after the channel kinds (the Part 2 list S1): grouped with
    // ch_action and ch_event, they add nothing to the rates below.
    expect(FRAME_KINDS).toHaveLength(29);
    // Each of the newest kinds is registered; `recent` (fleet-readings) joins `telemetry`'s group, so the host's total is as it was.
    expect(
      ['up_s3', 'switches', 'reads', 'trace', 'again', 'recent'].filter((name) => kindOf(name) === undefined),
    ).toEqual([]);
    expect(rate('host>tab')).toBeCloseTo(11.9916666667, 9);
    expect(rate('tab>host')).toBeCloseTo(4.6333333333, 9);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it("has no room for a kind of its own from the host: one piece a second more is over R41's 12", () => {
    const answer = FRAME_KINDS.find((each) => each.kind === 'app_res') ?? fail();
    const more = { ...answer, kind: 'down_part', everySeconds: 1 };
    expect(registryProblems([...FRAME_KINDS, more])).toEqual([
      'the host>tab kinds add up to 12.991666666666667 frames a second, over 12',
    ]);
  });

  it("carries the request in file_req and the answers in file_info, at Cloud Connect 4's figures", () => {
    expect(FRAME_KINDS.filter((each) => each.kind === 'file_req' || each.kind === 'file_info')).toEqual([
      {
        kind: 'file_req',
        direction: 'tab>host',
        burst: 1,
        everySeconds: 1,
        maxBytes: 1_024,
        whenFull: 'drop-oldest',
        roles: ['owner', 'operator'],
      },
      {
        kind: 'file_info',
        direction: 'host>tab',
        burst: 1,
        everySeconds: 1,
        maxBytes: 61_440,
        whenFull: 'close',
        roles: null,
      },
    ]);
  });
});

function fail(): never {
  throw new Error('a registered kind is missing');
}

describe('the shared vectors (R92)', () => {
  it('are the file the website holds, byte for byte, with the figures of this module', () => {
    expect(sha256(readFileSync(VECTORS_PATH))).toBe(VECTORS_SHA256);
    expect(VECTORS.partBytes).toBe(READ_PART_BYTES);
    expect(VECTORS.fileInfoBytes).toBe(FILE_INFO_BYTES);
    expect(sha256(FILE)).toBe(VECTORS.file.sha256);
    expect([READ_PART_BYTES, READ_CALL_MS, READ_IDLE_MS, NOTED_MAX]).toEqual([45_000, 30_000, 120_000, 256]);
  });

  it('bounds the daemon call at 30 s and a second for each whole megabyte (R96 as amended 2026-12-07)', () => {
    expect([1, 999_999, 1_000_000, 8_388_609, 200_000_000].map(readCallMs)).toEqual([
      30_000, 30_000, 31_000, 38_000, 230_000,
    ]);
  });

  it('takes a head and a piece of a file of any size: 200,000,000 bytes in 4,445 pieces, its last seq 4,444', () => {
    const data = FILE.subarray(0, 45_000).toString('base64');
    expect(readInfoOk({ k: 'file_info', id: ID, form: 'read', size: 8_388_609, parts: 187 })).toBe(true);
    expect(readInfoOk({ k: 'file_info', id: ID, form: 'read', size: 200_000_000, parts: 4_445 })).toBe(true);
    expect(readInfoOk({ k: 'file_info', id: ID, form: 'read', size: 200_000_000, parts: 4_444 })).toBe(false);
    expect(readInfoOk({ k: 'file_info', id: ID, form: 'part', seq: 4_444, data })).toBe(true);
    expect(readInfoOk({ k: 'file_info', id: ID, form: 'part', seq: 1.5, data })).toBe(false);
  });

  it("decides files.view and the read by the vectors' switches: never file storage alone (Version 1.3, R105)", () => {
    expect(VECTORS.views.host.map(({ filesOn, appsOn, mode }) => viewAllowed({ filesOn, appsOn, mode }))).toEqual(
      VECTORS.views.host.map((each) => each.filesView),
    );
    expect(VECTORS.views.host.map((each) => each.filesView)).toEqual([true, true, true, true, false, false]);
  });

  it('reads the request and the cancel with their exact keys', () => {
    expect(read(VECTORS.request)).toEqual({
      kind: 'file_req',
      id: ID,
      form: 'read',
      app: APP,
      sha256: VECTORS.file.sha256,
    });
    expect(read(VECTORS.cancel)).toEqual({ kind: 'file_req', id: ID, form: 'read', cancel: true });
  });

  it('drops every request of another form as malformed', () => {
    expect(VECTORS.badRequests).toHaveLength(9);
    VECTORS.badRequests.forEach((bad) => {
      expect(readTabFrame(Buffer.from(JSON.stringify(bad))), JSON.stringify(bad)).toEqual({
        ok: false,
        why: 'malformed',
      });
    });
  });

  it('still reads Cloud Connect 4’s two forms of file_req as before', () => {
    expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'file_req', id: 1, form: 'list', page: 0 })))).toMatchObject({
      ok: true,
      frame: { kind: 'file_req', id: 1, form: 'list', page: 0 },
    });
  });

  it('takes the head, each refusal and the last piece as file_info, and refuses every other form', () => {
    expect(hostBodyOk('file_info', VECTORS.head)).toBe(true);
    expect(hostBodyOk('file_info', VECTORS.lastPart)).toBe(true);
    expect(VECTORS.refusals.map((each) => [each['why'], fileInfoOk(each)])).toEqual([
      ['off', true],
      ['unknown', true],
      ['gone', true],
      ['too_large', true],
      ['busy', true],
      ['failed', true],
    ]);
    expect(VECTORS.badInfos).toHaveLength(12);
    VECTORS.badInfos.forEach((bad) => {
      expect(fileInfoOk(bad), JSON.stringify(bad)).toBe(false);
    });
  });

  it('counts the pieces of a size: 1 for one byte, 2 past 45,000, 187 for 8 MiB, 4,445 for 200 MB', () => {
    expect([1, 45_000, 45_001, 90_007, 823_495, 8_388_608, 200_000_000].map(partsOf)).toEqual([
      1, 1, 2, 3, 19, 187, 4_445,
    ]);
  });

  it("writes the largest piece inside file_info's 61,440 bytes: 60,067 of plaintext, 61,440 once padded", () => {
    const largest = { id: 2_147_483_647, form: 'part', seq: 186, data: FILE.subarray(0, 45_000).toString('base64') };
    const plain = writeHostFrame({ kind: 'file_info', body: largest });
    expect(plain).toHaveLength(60_067);
    expect(paddedSize(plain.length)).toBe(61_440);
  });
});

describe("the host's reads (R93 to R97)", () => {
  it('answers the head at once, asks the daemon once for the file, then gives the pieces of the vectors in order', async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    expect(t.answers).toEqual([VECTORS.head]);
    expect(t.control.calls).toEqual([`file ${FILE_ID} 90007 30000`]);
    expect(t.wakes).toEqual(['s1']);
    expect(t.reads.held()).toBe(90_007);
    expect(t.reads.open('s1')).toBe(true);
    const pieces = t.drain();
    expect(
      pieces.map((each) => ({
        seq: each['seq'],
        bytes: Buffer.from(String(each['data']), 'base64').length,
        dataSha256: sha256(String(each['data'])),
        plainBytes: Buffer.byteLength(JSON.stringify(each)),
      })),
    ).toEqual(VECTORS.parts);
    expect(pieces.at(-1)).toEqual(VECTORS.lastPart);
    expect(pieces.every((each) => hostBodyOk('file_info', each))).toBe(true);
    expect(sha256(Buffer.concat(pieces.map((each) => Buffer.from(String(each['data']), 'base64'))))).toBe(
      VECTORS.file.sha256,
    );
    expect(t.reads.held()).toBe(0);
    expect(t.reads.open('s1')).toBe(false);
    expect(t.answers).toEqual([VECTORS.head]);
  });

  it('logs one record a read, with its size and outcome and never the name', async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    t.drain();
    expect(t.logger.entries).toEqual([
      { level: 'info', event: 'cloud.app_read', fields: { cal: 'cal-s1', app: APP, size: 90_007, outcome: 'ok' } },
    ]);
    expect(JSON.stringify(t.logger.entries)).not.toContain('b1');
  });

  it.each([
    ['an operator', { role: 'operator' as const }],
    ['a session that is not allowed now', { allowed: false }],
  ])('refuses %s off, asking the daemon nothing and holding nothing', async (_name, who) => {
    const t = rig();
    await t.ask(VECTORS.request, who);
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, why: 'off' }]);
    expect(t.control.calls).toEqual([]);
    expect(t.reads.open('s1')).toBe(false);
    expect(outcomes(t.logger)).toEqual(['off']);
  });

  it('refuses a second read of the session busy while the first is open, and takes one once it ended', async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    await t.ask({ ...VECTORS.request, id: 7 });
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: 7, why: 'busy' }]);
    expect(t.reads.held()).toBe(90_007);
    t.drain();
    await t.ask({ ...VECTORS.request, id: 8 });
    expect(t.answers.at(-1)).toEqual({ ...VECTORS.head, id: 8 });
  });

  it("reads another session's file beside it: one open read a session", async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    await t.ask(VECTORS.request, { sid: 's2' });
    expect(t.answers).toEqual([VECTORS.head, VECTORS.head]);
    expect(t.reads.held()).toBe(180_014);
  });

  it.each([
    [
      'a sha256 the channel never returned',
      (): Record<string, unknown> => ({ ...VECTORS.request, sha256: 'a'.repeat(64) }),
    ],
    ['an application that is not ready', (t: Rig) => (Object.assign(t, { ready: false }), VECTORS.request)],
    ['another application', (): Record<string, unknown> => ({ ...VECTORS.request, app: 'other' })],
  ])('refuses %s unknown, asking the daemon nothing', async (_name, make) => {
    const t = rig();
    await t.ask(make(t));
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, why: 'unknown' }]);
    expect(t.control.calls).toEqual([]);
    expect(t.reads.open('s1')).toBe(false);
  });

  it("refuses a file of a conversation the session is not sent unknown, asked with the message's user", async () => {
    const t = rig();
    const asked: string[] = [];
    await t.ask(VECTORS.request, { sees: (user) => (asked.push(user), false) });
    expect(asked).toEqual(['local-user']);
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, why: 'unknown' }]);
  });

  it('reads a file of a message outside a conversation without asking whose it is', async () => {
    const t = rig();
    t.reads.note(CHANNEL, [{ id: FILE_ID, name: 'b1.png', size: FILE.length, sha256: VECTORS.file.sha256 }], null);
    await t.ask(VECTORS.request, { sees: () => false });
    expect(t.answers).toEqual([VECTORS.head]);
  });

  it('refuses an empty file failed, asking the daemon nothing', async () => {
    const t = rig();
    t.reads.note(CHANNEL, [{ id: FILE_ID, name: 'none.png', size: 0, sha256: 'c'.repeat(64) }], null);
    await t.ask({ ...VECTORS.request, sha256: 'c'.repeat(64) });
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, why: 'failed' }]);
    expect(t.control.calls).toEqual([]);
    expect(t.logger.entries.map((each) => each.fields)).toEqual([
      { cal: 'cal-s1', app: APP, size: 0, outcome: 'failed' },
    ]);
  });

  it('reads a file one byte over 8 MiB in 187 pieces, through the spool, and removes its spooled file at the last', async () => {
    const t = rig();
    const big = filled(8_388_609);
    t.control.files.set(FILE_ID, big);
    t.reads.note(CHANNEL, [{ id: FILE_ID, name: 'big.png', size: big.length, sha256: sha256(big) }], null);
    await t.ask({ ...VECTORS.request, sha256: sha256(big) });
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, form: 'read', size: 8_388_609, parts: 187 }]);
    expect(t.control.calls).toEqual([`file ${FILE_ID} 8388609 38000`]);
    expect([t.reads.held(), t.w.spooled()]).toEqual([8_388_609, 1]);
    const pieces = t.drain();
    expect(pieces).toHaveLength(187);
    expect(Buffer.from(String(pieces.at(-1)?.['data']), 'base64')).toHaveLength(8_388_609 - 186 * 45_000);
    expect(sha256(Buffer.concat(pieces.map((each) => Buffer.from(String(each['data']), 'base64'))))).toBe(sha256(big));
    expect([t.reads.held(), t.w.spooled(), outcomes(t.logger)]).toEqual([0, 0, ['ok']]);
  });

  it("answers failed after the head when the host's disk cannot hold the file, logged disk-full, asking the daemon nothing", async () => {
    const t = rig();
    t.w.diskFree = 1_073_741_824 + 90_007 - 1;
    await t.ask(VECTORS.request);
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'failed' }]);
    expect([t.control.calls, t.reads.held(), t.w.spooled(), t.reads.open('s1')]).toEqual([[], 0, 0, false]);
    expect(t.logger.entries.map((each) => each.fields)).toEqual([
      { cal: 'cal-s1', app: APP, size: 90_007, outcome: 'disk-full' },
    ]);
    t.w.diskFree = 1_073_741_824 + 90_007;
    await t.ask(VECTORS.request);
    expect(t.answers.at(-1)).toEqual(VECTORS.head);
    expect(t.drain()).toHaveLength(3);
  });

  it('ends the read failed, logged, when the spool cannot give a piece, and frees its file', async () => {
    const t = rig();
    const create = t.w.spool.create.bind(t.w.spool);
    vi.spyOn(t.w.spool, 'create').mockImplementation((size) => {
      const made = create(size);
      if (!made.ok) return made;
      return {
        ok: true,
        file: Object.assign(Object.create(made.file) as typeof made.file, {
          append: (bytes: Uint8Array) => {
            made.file.append(bytes);
          },
          discard: () => {
            made.file.discard();
          },
          read: () => {
            throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
          },
        }),
      };
    });
    await t.ask(VECTORS.request);
    expect(t.drain()).toEqual([]);
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'failed' }]);
    expect(t.logger.entries.map((each) => [each.event, each.fields['step'] ?? each.fields['outcome']])).toEqual([
      ['cloud.app_read_failed', 'piece'],
      ['cloud.app_read', 'failed'],
    ]);
    expect([t.reads.held(), t.w.spooled(), t.reads.open('s1')]).toEqual([0, 0, false]);
  });

  it('removes the spooled file of a read whose session ended while the daemon gave it', async () => {
    const t = rig();
    let open: () => void = () => undefined;
    t.control.gate = new Promise((resolve) => {
      open = resolve;
    });
    await t.ask(VECTORS.request);
    t.reads.closed('s1');
    open();
    await t.w.clock.advance(0);
    expect([t.answers, t.reads.held(), t.w.spooled(), t.wakes]).toEqual([[VECTORS.head], 0, 0, []]);
  });

  it('answers gone after the head when the daemon no longer holds the file, logging no error', async () => {
    const t = rig();
    t.control.files.clear();
    await t.ask(VECTORS.request);
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'gone' }]);
    expect(t.reads.open('s1')).toBe(false);
    expect(t.logger.events('error')).toEqual([]);
    expect(outcomes(t.logger)).toEqual(['gone']);
  });

  it.each([
    [
      'the daemon answers 500',
      (t: Rig) => {
        Object.assign(t.control, { status: 500 });
        t.control.files.clear();
      },
    ],
    ['the daemon does not answer', (t: Rig) => Object.assign(t.control, { fails: true })],
    ['the file is not the size its message named', (t: Rig) => t.control.files.set(FILE_ID, FILE.subarray(1))],
    [
      'the file is not the sha256 its message named',
      (t: Rig) => t.control.files.set(FILE_ID, Buffer.alloc(FILE.length, 1)),
    ],
  ])('answers failed and logs the error when %s, holding nothing', async (_name, change) => {
    const t = rig();
    change(t);
    await t.ask(VECTORS.request);
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'failed' }]);
    expect(t.reads.held()).toBe(0);
    expect(t.reads.open('s1')).toBe(false);
    expect(t.logger.events('error')).toEqual(['cloud.app_read_failed']);
    expect(outcomes(t.logger)).toEqual(['failed']);
    expect(t.drain()).toEqual([]);
  });

  it('frees the file at a cancel of its id, and leaves it at a cancel of another', async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    await t.ask({ ...VECTORS.cancel, id: 3 });
    expect(t.reads.held()).toBe(90_007);
    await t.ask(VECTORS.cancel);
    expect(t.reads.held()).toBe(0);
    expect(t.reads.next('s1')).toBeUndefined();
    expect(t.answers).toEqual([VECTORS.head]);
    expect(outcomes(t.logger)).toEqual(['cancelled']);
  });

  it('gives no piece of a read cancelled while the daemon was asked', async () => {
    const t = rig();
    let open: () => void = () => undefined;
    t.control.gate = new Promise((resolve) => {
      open = resolve;
    });
    await t.ask(VECTORS.request);
    await t.ask(VECTORS.cancel);
    open();
    await t.w.clock.advance(0);
    expect(t.reads.held()).toBe(0);
    expect(t.wakes).toEqual([]);
    expect(t.answers).toEqual([VECTORS.head]);
  });

  it("frees the file at the session's end", async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    t.reads.closed('s1');
    t.reads.closed('s1');
    expect(t.reads.held()).toBe(0);
    expect(outcomes(t.logger)).toEqual(['session-ended']);
  });

  it("frees the file after 120 s without a piece leaving on the test's clock, and answers failed", async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    await t.w.clock.advance(READ_IDLE_MS - 1);
    expect(t.reads.held()).toBe(90_007);
    await t.w.clock.advance(1);
    expect(t.reads.held()).toBe(0);
    expect(t.answers).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'failed' }]);
    expect(outcomes(t.logger)).toEqual(['stalled']);
  });

  it('begins the 120 s again at each piece that leaves', async () => {
    const t = rig();
    await t.ask(VECTORS.request);
    await t.w.clock.advance(READ_IDLE_MS - 1);
    expect(t.reads.next('s1')).toMatchObject({ seq: 0 });
    t.reads.sent('s1');
    await t.w.clock.advance(READ_IDLE_MS - 1);
    expect(t.reads.next('s1')).toMatchObject({ seq: 1 });
    await t.w.clock.advance(1);
    expect(t.reads.next('s1')).toBeUndefined();
  });

  it('remembers the newest 256 files of a channel, and none whose id, size or sha256 is not of its form', async () => {
    const t = rig();
    const hex = (i: number): string => i.toString(16).padStart(64, '0');
    t.reads.note(
      CHANNEL,
      Array.from({ length: NOTED_MAX }, (_, i) => ({ id: FILE_ID, name: 'n', size: FILE.length, sha256: hex(i) })),
      null,
    );
    // The vectors' file, noted first, is now the 257th newest.
    await t.ask(VECTORS.request);
    expect(t.answers).toEqual([{ k: 'file_info', id: ID, why: 'unknown' }]);
    t.reads.note(
      CHANNEL,
      [
        { id: '../x', size: 1, sha256: 'd'.repeat(64) },
        { id: FILE_ID, size: 1.5, sha256: 'e'.repeat(64) },
        { id: FILE_ID, size: 1, sha256: 'F'.repeat(64) },
        'not a file',
      ],
      null,
    );
    t.reads.note(CHANNEL, 'not a list', null);
    await t.ask({ ...VECTORS.request, sha256: 'd'.repeat(64) });
    await t.ask({ ...VECTORS.request, sha256: 'e'.repeat(64) });
    expect(t.answers.slice(1).map((each) => each['why'])).toEqual(['unknown', 'unknown']);
    // The oldest of the 256 is still remembered: its head is answered (the fake's bytes are not its sha256).
    await t.ask({ ...VECTORS.request, sha256: hex(0) });
    expect(t.answers.slice(-2)).toEqual([VECTORS.head, { k: 'file_info', id: ID, why: 'failed' }]);
  });
});

describe('a read through the relay (R93, R94, R96)', () => {
  const READY: AppsResponse = {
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
  };

  interface RelayRig {
    readonly w: World;
    readonly control: FakeControl;
    filesOn: boolean;
    appsOn: boolean;
    /** A read of the file-storage switch that never settles, as the stage run stg-mxsvwh00-9e5d7d's two silent reads. */
    filesHang: boolean;
    send: (sid: string, value: Record<string, unknown>, n?: number) => Promise<void>;
    infos: (sid: string) => Record<string, unknown>[];
  }

  /** The relay with the application ready, `bytes` returned in the channel's history, and an owner subscribed to it. */
  async function relayed(bytes: Buffer = FILE, user: string | null = 'local-user'): Promise<RelayRig> {
    const w = world();
    const control = new FakeControl();
    control.files.set(FILE_ID, bytes);
    const t: RelayRig = {
      w,
      control,
      filesOn: true,
      appsOn: true,
      filesHang: false,
      send: async (sid, value, n = 0) => {
        w.relay.heard(sid);
        w.relay.frame(sid, read(value), n);
        await w.clock.advance(0);
      },
      infos: (sid) => w.frames(sid, 'file_info'),
    };
    w.applications = {
      control: {
        apps: () => Promise.resolve(READY),
        appRun: () => Promise.reject(new Error('no run in these tests')),
        launchApp: () => {
          throw new Error('no launch in these tests');
        },
        upload: () => Promise.reject(new Error('no upload in these tests')),
        file: (id, maxBytes, boundMs) => control.file(id, maxBytes, boundMs),
      },
      launchOn: () => Promise.resolve(t.appsOn),
      filesOn: () => (t.filesHang ? new Promise<boolean>(() => undefined) : Promise.resolve(t.filesOn)),
    };
    w.history.set(CHANNEL, [
      {
        type: 'message',
        ...message({
          id: 'm-9',
          channel: CHANNEL,
          from: 'artist-1',
          kind: 'output',
          text: 'done',
          user,
          files: [{ id: FILE_ID, name: 'b1.png', size: bytes.length, sha256: sha256(bytes) }],
        }),
      },
    ]);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: CHANNEL, details: true });
    await w.clock.advance(1_000);
    return t;
  }

  it('sends an owner the head, then the pieces one a second, of a file its history returned', async () => {
    const t = await relayed();
    // The tab is told the file without its id: it can ask by the sha256 alone.
    expect((t.w.events('s1')[0]?.['message'] as { files: unknown }).files).toEqual([
      { name: 'b1.png', size: 90_007, sha256: VECTORS.file.sha256 },
    ]);
    await t.send('s1', VECTORS.request);
    expect(t.infos('s1')).toEqual([VECTORS.head]);
    await t.w.clock.advance(999);
    expect(t.infos('s1').map((each) => each['form'])).toEqual(['read']);
    await t.w.clock.advance(1);
    expect(t.infos('s1').map((each) => each['seq'])).toEqual([undefined, 0]);
    await t.w.clock.advance(2_000);
    expect(t.infos('s1').map((each) => each['seq'])).toEqual([undefined, 0, 1, 2]);
    expect(t.infos('s1').at(-1)).toEqual(VECTORS.lastPart);
    expect(t.control.calls).toEqual([`file ${FILE_ID} 90007 30000`]);
    await t.w.clock.advance(READ_IDLE_MS);
    expect(t.infos('s1')).toHaveLength(4);
  });

  it("sends no piece while three wait for AppSync's answer, and goes on from the next one after: a slow AppSync fills no queue", async () => {
    const t = await relayed();
    await t.send('s1', VECTORS.request);
    t.w.waiting = 3;
    await t.w.clock.advance(5_000);
    expect(t.infos('s1')).toEqual([VECTORS.head]);
    t.w.waiting = 2;
    await t.w.clock.advance(3_000);
    expect(t.infos('s1').map((each) => each['seq'])).toEqual([undefined, 0, 1, 2]);
  });

  it('reads a file a live message returned', async () => {
    const t = await relayed();
    const live = filled(10);
    t.control.files.set('f'.repeat(32), live);
    t.w.daemon.watches.get(CHANNEL)?.onEvent({
      type: 'message',
      message: message({
        id: 'm-10',
        channel: CHANNEL,
        from: 'artist-1',
        kind: 'output',
        files: [{ id: 'f'.repeat(32), name: 'b2.png', size: 10, sha256: sha256(live) }],
      }),
    } as never);
    await t.w.clock.advance(1_000);
    await t.send('s1', { ...VECTORS.request, sha256: sha256(live) });
    await t.w.clock.advance(1_000);
    expect(t.infos('s1')).toEqual([
      { k: 'file_info', id: ID, form: 'read', size: 10, parts: 1 },
      { k: 'file_info', id: ID, form: 'part', seq: 0, data: live.toString('base64') },
    ]);
  });

  it("sends a stored file's notice and a picture read at once while an application's answer waits for its 30 s (the stage run of 2026-12-11, S14)", async () => {
    const t = await relayed();
    // A visit's answers: a state, a launch, and two uploads' check and ready are six; the burst is 5, so the sixth waits 30 s.
    for (let rid = 0; rid < 6; rid += 1) {
      const frame = readTabFrame(
        Buffer.from(JSON.stringify({ k: 'app_req', rid: `r${String(rid)}`, op: 'state', app: APP })),
      );
      if (!frame.ok || frame.frame.kind !== 'app_req') throw new Error('the request did not read');
      t.w.relay.heard('s1');
      t.w.relay.frame('s1', frame.frame, rid + 1);
    }
    await t.w.clock.advance(1_000);
    expect(t.w.frames('s1', 'app_res')).toHaveLength(5);
    t.w.relay.announce('local-user', {
      k: 'file_info',
      form: 'stored',
      message: 'm-9',
      file: 'f',
      id: '1'.repeat(32),
      sha256: 's',
      thumb: false,
    });
    await t.send('s1', VECTORS.request);
    // One file_info a second: the notice, the head, then the file's three pieces.
    await t.w.clock.advance(5_000);
    expect(t.infos('s1').map((each) => [each['form'], each['seq']])).toEqual([
      ['stored', undefined],
      ['read', undefined],
      ['part', 0],
      ['part', 1],
      ['part', 2],
    ]);
    expect(t.w.frames('s1', 'app_res')).toHaveLength(5);
  });

  it('sends a file\'s pieces outside the minute\'s 1 MB: the head, then 20 pieces one a second after it (the owner, 2026-12-05: "That limit should not apply to files.")', async () => {
    const big = filled(20 * READ_PART_BYTES);
    const t = await relayed(big);
    await t.send('s1', { ...VECTORS.request, sha256: sha256(big) });
    const parts = (): number => t.infos('s1').filter((each) => each['form'] === 'part').length;
    // The head and the pieces share file_info's rate, one a second: piece n leaves n + 1 seconds after the head.
    await t.w.clock.advance(19_999);
    expect(parts()).toBe(19);
    await t.w.clock.advance(1);
    expect(parts()).toBe(20);
    const sent = t.infos('s1').filter((each) => each['form'] === 'part');
    expect(sha256(Buffer.concat(sent.map((each) => Buffer.from(String(each['data']), 'base64'))))).toBe(sha256(big));
  });

  it("sends a read's pieces while the minute's budget is spent, and the chat's frames still wait for it", async () => {
    const t = await relayed();
    const watch = t.w.daemon.watches.get(CHANNEL);
    for (let index = 0; index < BIG_MESSAGES; index += 1)
      watch?.onEvent({
        type: 'message',
        message: message({
          id: `big-${String(index)}`,
          channel: CHANNEL,
          from: 'artist-1',
          kind: 'output',
          text: 'y'.repeat(BIG_TEXT),
        }),
      } as never);
    await t.w.clock.advance(5_000);
    const relayedNow = t.w.events('s1').length;
    expect(relayedNow).toBe(SENT_IN_THE_MINUTE);
    await t.send('s1', VECTORS.request);
    await t.w.clock.advance(4_000);
    expect(t.infos('s1').map((each) => each['form'])).toEqual(['read', 'part', 'part', 'part']);
    expect(t.infos('s1').at(-1)).toEqual(VECTORS.lastPart);
    // The budget is still spent: the chat's frames wait for the minute, not for the file.
    expect(t.w.events('s1')).toHaveLength(relayedNow);
    // The tab's heartbeat, every 10 s, keeps the session from going quiet while the minute passes.
    for (let second = 0; second < 60; second += 10) {
      t.w.relay.heard('s1');
      await t.w.clock.advance(10_000);
    }
    expect(t.w.events('s1')).toHaveLength(BIG_MESSAGES + 1);
  });

  it('sends the picture with file storage off: the read stores nothing in the cloud (Version 1.3, R105; the 2026-12-05 bug)', async () => {
    const t = await relayed();
    t.filesOn = false;
    await t.send('s1', VECTORS.request);
    await t.w.clock.advance(3_000);
    expect(t.infos('s1').map((each) => each['form'])).toEqual(['read', 'part', 'part', 'part']);
    expect(t.infos('s1').at(-1)).toEqual(VECTORS.lastPart);
    expect(t.control.calls).toEqual([`file ${FILE_ID} 90007 30000`]);
  });

  // The stage run stg-mxsvwh00-9e5d7d (2026-12-18): a picture read the daemon received and acted on was never answered
  // or logged, and the session that held it closed saying nothing of it; 20 s of silence made the page take every later
  // picture as unreadable. The read waited on the view switches, read with no bound.
  it('logs each read as it is asked: its session, counter and form, never the file it names', async () => {
    const t = await relayed();
    await t.send('s1', VECTORS.request, 12);
    await t.send('s1', { k: 'file_req', id: 9, form: 'read', cancel: true }, 14);
    expect(
      t.w.logger.entries.filter((each) => each.event === 'cloud.file_read_asked').map((each) => ({ ...each.fields })),
    ).toEqual([
      { cal: 'cal-s1', session: sessionTag('s1'), n: 12, form: 'app' },
      { cal: 'cal-s1', session: sessionTag('s1'), n: 14, form: 'cancel' },
    ]);
    expect(JSON.stringify(t.w.logger.entries)).not.toContain(VECTORS.file.sha256);
  });

  it(`answers failed, and logs it, when the view switches are not read in ${String(VIEW_SWITCHES_MS)} ms`, async () => {
    const t = await relayed();
    t.filesHang = true;
    await t.send('s1', VECTORS.request, 12);
    await t.w.clock.advance(VIEW_SWITCHES_MS - 1);
    expect(t.infos('s1')).toEqual([]);
    await t.w.clock.advance(1);
    expect(t.infos('s1')).toEqual([{ k: 'file_info', id: ID, why: 'failed' }]);
    expect(
      t.w.logger.entries.filter((each) => each.event === 'cloud.file_read_late').map((each) => ({ ...each.fields })),
    ).toEqual([{ cal: 'cal-s1', session: sessionTag('s1'), n: 12, waiting: ['filesOn'], boundMs: VIEW_SWITCHES_MS }]);
    // The session is free for the next read once the switches answer again.
    t.filesHang = false;
    await t.send('s1', { ...VECTORS.request, id: 5 }, 16);
    // file_info leaves one a second: the head follows the refusal a second later.
    await t.w.clock.advance(1_000);
    expect(t.infos('s1')[1]).toEqual({ ...VECTORS.head, id: 5 });
  });

  it('logs a read the session held unhanded when it closes, with how long it waited', async () => {
    const t = await relayed();
    t.filesHang = true;
    await t.send('s1', VECTORS.request, 12);
    await t.w.clock.advance(1_500);
    t.w.relay.closed('s1');
    expect(
      t.w.logger.entries
        .filter((each) => each.event === 'cloud.file_read_unanswered')
        .map((each) => ({ ...each.fields })),
    ).toEqual([{ cal: 'cal-s1', session: sessionTag('s1'), n: 12, form: 'app', waitedMs: 1_500 }]);
    // Its bound passing after the close adds nothing more for it.
    await t.w.clock.advance(VIEW_SWITCHES_MS);
    expect(t.w.logger.entries.filter((each) => each.event === 'cloud.file_read_late')).toEqual([]);
  });

  it('answers off with file storage and the apps switch both off, and while the channels mode is off', async () => {
    const t = await relayed();
    t.filesOn = false;
    t.appsOn = false;
    await t.send('s1', VECTORS.request);
    expect(t.infos('s1')).toEqual([{ k: 'file_info', id: ID, why: 'off' }]);
    t.filesOn = true;
    t.appsOn = true;
    t.w.settings = { ...(t.w.settings ?? fail()), mode: 'off' };
    await t.w.clock.advance(2_000);
    await t.send('s1', { ...VECTORS.request, id: 5 });
    await t.w.clock.advance(1_000);
    expect(t.infos('s1').at(-1)).toEqual({ k: 'file_info', id: 5, why: 'off' });
    expect(t.control.calls).toEqual([]);
  });

  /** A host's record of the vectors' file, of `rid`, found for an owner; the recalls and lookups recorded. */
  function recordsOn(t: RelayRig): { recalls: string[]; finds: string[] } {
    const seen = { recalls: [] as string[], finds: [] as string[] };
    t.w.files = {
      returned: () => Promise.resolve(),
      recall: (channel, records) => {
        seen.recalls.push(`${channel} ${String(records.length)}`);
        return Promise.resolve();
      },
      find: (viewer, rid) => {
        seen.finds.push(`${viewer.role} ${rid}`);
        return Promise.resolve(
          rid === RECORD && viewer.role === 'owner'
            ? { fileId: FILE_ID, size: FILE.length, sha256: VECTORS.file.sha256, user: 'local-user', type: 'image/png' }
            : undefined,
        );
      },
      request: (_viewer, _request, _room, answer) => {
        answer({ form: 'list', entries: [], more: false });
        return Promise.resolve();
      },
    };
    return seen;
  }

  it("sends a host record's file with file storage and the apps switch both off, only while the mode is on or watch (R121)", async () => {
    const t = await relayed();
    const seen = recordsOn(t);
    t.filesOn = false;
    t.appsOn = false;
    t.w.settings = { ...(t.w.settings ?? fail()), mode: 'watch' };
    await t.w.clock.advance(2_000);
    await t.send('s1', VECTORS.files.request);
    await t.w.clock.advance(3_000);
    expect(t.infos('s1').map((each) => each['form'])).toEqual(['read', 'part', 'part', 'part']);
    expect([seen.finds, t.control.calls]).toEqual([[`owner ${RECORD}`], [`file ${FILE_ID} 90007 30000`]]);
    t.w.settings = { ...t.w.settings, mode: 'off' };
    await t.w.clock.advance(2_000);
    await t.send('s1', { ...VECTORS.files.request, id: 6 });
    await t.w.clock.advance(1_000);
    expect(t.infos('s1').at(-1)).toEqual({ k: 'file_info', id: 6, why: 'off' });
  });

  it("hands the reads the daemon's thumbnail maker: a host record's thumbnail sent as a head and its piece (R124)", async () => {
    const t = await relayed();
    recordsOn(t);
    const m = maker();
    t.w.applications = { ...(t.w.applications ?? fail()), thumbnail: m.make };
    await t.send('s1', VECTORS.thumbs.request);
    await t.w.clock.advance(1_000);
    expect(t.infos('s1').map((each) => [each['form'], each['size'] ?? each['seq']])).toEqual([
      ['read', 20_000],
      ['part', 0],
    ]);
    expect([m.calls, t.control.calls]).toEqual([
      [{ id: FILE_ID, type: 'image/png', size: 90_007, sha256: VECTORS.file.sha256 }],
      [`file ${FILE_ID} 90007 30000`],
    ]);
  });

  it('answers a thumbnail read off where the daemon makes no thumbnail (R124)', async () => {
    const t = await relayed();
    recordsOn(t);
    await t.send('s1', VECTORS.thumbs.request);
    await t.w.clock.advance(1_000);
    expect([t.infos('s1'), t.control.calls]).toEqual([[{ k: 'file_info', id: 7, why: 'off' }], []]);
  });

  it("reads every listed channel's and ready application's history before a list's first page, once in 5 s, never for a later page (R121)", async () => {
    const t = await relayed();
    const seen = recordsOn(t);
    t.w.history.set('chat', [{ type: 'message' }, { type: 'message' }]);
    const list = async (id: number, page: number): Promise<void> => {
      t.w.relay.heard('s1');
      t.w.relay.frame('s1', { kind: 'file_req', id, form: 'list', page }, id);
      await t.w.clock.advance(0);
    };
    await list(1, 0);
    expect(seen.recalls).toEqual([`${CHANNEL} 1`, 'chat 2', 'work 0']);
    await list(2, 1);
    await t.w.clock.advance(4_000);
    await list(3, 0);
    expect(seen.recalls).toHaveLength(3);
    await t.w.clock.advance(1_000);
    await list(4, 0);
    expect(seen.recalls).toHaveLength(6);
    expect(t.infos('s1').filter((each) => each['form'] === 'list')).toHaveLength(4);
  });

  it("answers an operator off, and an owner unknown for a file of an invited person's conversation", async () => {
    const t = await relayed(FILE, 'c0123456789abcdef0123456789abcde');
    t.w.open('s2', { role: 'operator', cal: 'c-op' });
    await t.send('s2', VECTORS.request);
    await t.send('s1', VECTORS.request);
    expect(t.infos('s2')).toEqual([{ k: 'file_info', id: ID, why: 'off' }]);
    expect(t.infos('s1')).toEqual([{ k: 'file_info', id: ID, why: 'unknown' }]);
    expect(t.control.calls).toEqual([]);
  });

  it("frees the file when the session closes, and sends nothing after the tab's cancel", async () => {
    const t = await relayed();
    await t.send('s1', VECTORS.request);
    await t.w.clock.advance(1_000);
    await t.send('s1', VECTORS.cancel);
    await t.w.clock.advance(10_000);
    expect(t.infos('s1').map((each) => each['seq'])).toEqual([undefined, 0]);
    await t.send('s1', { ...VECTORS.request, id: 9 });
    t.w.relay.closed('s1');
    await t.w.clock.advance(10_000);
    expect(
      t.w.logger.entries.filter((each) => each.event === 'cloud.app_read').map((each) => each.fields['outcome']),
    ).toEqual(['cancelled', 'session-ended']);
  });

  // A subscribe's history replay (50 messages at ch_event's 4 a second, about 12 s) with a stored file's notice waiting:
  // the notice, counted in the minute's 1 MB, waits for every chat frame, and before 2026-12-18 the read's head waited
  // behind it in the same line until the replay ended, near the page's 20 s for an answer.
  it("sends a picture read's head at once while a history replay runs and a stored file's notice waits for it", async () => {
    const t = await relayed();
    const texts = Array.from({ length: REPLAYED - 1 }, (_, at) => ({
      type: 'message',
      ...message({ id: `h-${String(at)}`, channel: CHANNEL, from: 'artist-1', kind: 'output', text: `t${String(at)}` }),
    }));
    t.w.history.set(CHANNEL, [...(t.w.history.get(CHANNEL) ?? []), ...texts]);
    t.w.open('s2');
    await t.w.act('s2', 2, { a: 'subscribe', channel: CHANNEL, details: true }, 8);
    await t.w.clock.advance(2_000);
    expect(t.w.events('s2').length).toBeLessThan(REPLAYED);
    t.w.relay.announce('local-user', {
      k: 'file_info',
      form: 'stored',
      message: 'm-9',
      file: 'f',
      id: '1'.repeat(32),
      sha256: 's',
      thumb: false,
    });
    await t.send('s2', VECTORS.request, 12);
    // At the pump's next tick, a quarter second.
    await t.w.clock.advance(250);
    expect(t.infos('s2')).toEqual([VECTORS.head]);
    await t.w.clock.advance(3_000);
    // The pieces follow one a second, the replay still running; the notice leaves once it has ended.
    expect(t.infos('s2').map((each) => each['form'])).toEqual(['read', 'part', 'part', 'part']);
    expect(t.w.events('s2').length).toBeLessThan(REPLAYED);
    await t.w.clock.advance(10_000);
    expect(t.w.events('s2')).toHaveLength(REPLAYED);
    expect(t.infos('s2').map((each) => each['form'])).toEqual(['read', 'part', 'part', 'part', 'stored']);
  });
});

describe("the relay's client of the daemon's file route (R93)", () => {
  function client(answer: () => Response): { readonly control: LoopbackControl; readonly calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      control: new LoopbackControl({
        port: () => 7300,
        credential: 'cred',
        fetch: (input, init) => {
          const url = input instanceof Request ? input.url : input.toString();
          calls.push(`${init?.method ?? 'GET'} ${url} ${String(new Headers(init?.headers).get('authorization'))}`);
          return Promise.resolve(answer());
        },
      }),
    };
  }

  it('asks GET /v1/channel/files/<id> with the credential and gives the body as it arrives', async () => {
    const { control, calls } = client(() => new Response(new Uint8Array(FILE)));
    const got = await control.file(FILE_ID, FILE.length, READ_CALL_MS);
    expect(got.ok && (await whole(got.body))).toEqual(FILE);
    expect(calls).toEqual([`GET http://127.0.0.1:7300/v1/channel/files/${FILE_ID} Bearer cred`]);
  });

  it('says gone for a 404 and gives any other status as it is', async () => {
    const gone = client(() => Response.json({ error: 'no such file', reason: 'not_found' }, { status: 404 }));
    expect(await gone.control.file(FILE_ID, 1, READ_CALL_MS)).toEqual({ ok: false, gone: true, status: 404 });
    const refused = client(() => Response.json({ error: 'refused', reason: 'file_refused' }, { status: 409 }));
    expect(await refused.control.file(FILE_ID, 1, READ_CALL_MS)).toEqual({ ok: false, gone: false, status: 409 });
  });

  it('deletes by DELETE /v1/channel/files/<id> with the credential: the ids deleted, gone, busy, or failed with the status and words (files-delete-rename R11, R14)', async () => {
    const deleted = client(() => Response.json({ deleted: [FILE_ID, 'b'.repeat(32)], bytes: 'removed' }));
    expect(await deleted.control.removeFile(FILE_ID, 90_000)).toEqual({
      kind: 'deleted',
      ids: [FILE_ID, 'b'.repeat(32)],
    });
    expect(deleted.calls).toEqual([`DELETE http://127.0.0.1:7300/v1/channel/files/${FILE_ID} Bearer cred`]);
    const gone = client(() => Response.json({ error: 'no such file', reason: 'not_found' }, { status: 404 }));
    expect(await gone.control.removeFile(FILE_ID, 90_000)).toEqual({ kind: 'gone' });
    const busy = client(() => Response.json({ error: 'busy', reason: 'busy' }, { status: 409 }));
    expect(await busy.control.removeFile(FILE_ID, 90_000)).toEqual({ kind: 'busy' });
    const failed = client(() => Response.json({ error: 'rm failed', reason: 'failed' }, { status: 500 }));
    expect(await failed.control.removeFile(FILE_ID, 90_000)).toEqual({
      kind: 'failed',
      why: 'DELETE /v1/channel/files/<id> answered 500: {"error":"rm failed","reason":"failed"}',
    });
    const odd = client(() => Response.json({ deleted: ['../x'] }));
    expect(await odd.control.removeFile(FILE_ID, 90_000)).toEqual({
      kind: 'failed',
      why: 'DELETE /v1/channel/files/<id> answered 200 without its deleted ids',
    });
    await expect(deleted.control.removeFile('../health', 90_000)).rejects.toThrow(
      'a returned file is deleted by an id that is not 32 hex characters',
    );
    expect(deleted.calls).toHaveLength(1);
  });

  it('never puts an id that is not 32 hex characters in a path', async () => {
    const { control, calls } = client(() => new Response('x'));
    await expect(control.file('../health', 1, READ_CALL_MS)).rejects.toThrow(
      'a returned file is asked for by an id that is not 32 hex characters',
    );
    expect(calls).toEqual([]);
  });

  it('stops reading a body past the size its record named', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1_000));
      },
    });
    const { control } = client(() => new Response(endless));
    const got = await control.file(FILE_ID, 2_500, READ_CALL_MS);
    expect(got.ok && (await whole(got.body)).length).toBe(3_000);
    expect(pulled).toBeLessThan(10);
  });
});

describe("the Files tab's read of a host record (applications Version 1.6, R121)", () => {
  const record =
    (user: string | null = 'local-user'): NonNullable<Reader['record']> =>
    (rid) =>
      Promise.resolve(
        rid === RECORD
          ? { id: FILE_ID, size: FILE.length, sha256: VECTORS.file.sha256, user, type: 'image/png' }
          : undefined,
      );
  const head = { ...VECTORS.head, id: VECTORS.files.request['id'] };

  it('reads the request of the vectors by its record id, and refuses each bad one', () => {
    expect(readTabFrame(Buffer.from(JSON.stringify(VECTORS.files.request)))).toMatchObject({
      ok: true,
      frame: { kind: 'file_req', id: 2_147_483_001, form: 'read', rid: RECORD },
    });
    expect(VECTORS.files.badRequests).toHaveLength(5);
    VECTORS.files.badRequests.forEach((bad) => {
      expect(readTabFrame(Buffer.from(JSON.stringify(bad))), JSON.stringify(bad)).toEqual({
        ok: false,
        why: 'malformed',
      });
    });
  });

  it("answers the record's file as an application's: the head, the daemon asked once, the pieces, logged as files", async () => {
    const t = rig();
    t.ready = false;
    await t.ask(VECTORS.files.request, { record: record() });
    expect([t.answers, t.control.calls, t.wakes]).toEqual([[head], [`file ${FILE_ID} 90007 30000`], ['s1']]);
    const pieces = t.drain();
    expect(pieces.map((each) => each['seq'])).toEqual([0, 1, 2]);
    expect(sha256(Buffer.concat(pieces.map((each) => Buffer.from(String(each['data']), 'base64'))))).toBe(
      VECTORS.file.sha256,
    );
    expect(t.logger.entries).toEqual([
      { level: 'info', event: 'cloud.app_read', fields: { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'ok' } },
    ]);
  });

  it('refuses unknown a record it has not, one whose user the session may not see, and any without a record lookup', async () => {
    const id = VECTORS.files.request['id'];
    const t = rig();
    await t.ask({ ...VECTORS.files.request, rid: '0'.repeat(32) }, { record: record() });
    await t.ask(VECTORS.files.request, { sid: 's2', record: record('cbbb'), sees: (user) => user !== 'cbbb' });
    await t.ask(VECTORS.files.request, { sid: 's3' });
    expect(t.answers).toEqual([
      { k: 'file_info', id, why: 'unknown' },
      { k: 'file_info', id, why: 'unknown' },
      { k: 'file_info', id, why: 'unknown' },
    ]);
    expect(t.control.calls).toEqual([]);
  });

  it("refuses off an operator's and one not allowed, and busy a second while one is open, as an application's", async () => {
    const id = VECTORS.files.request['id'];
    const t = rig();
    await t.ask(VECTORS.files.request, { role: 'operator', record: record() });
    await t.ask(VECTORS.files.request, { sid: 's2', allowed: false, record: record() });
    await t.ask(VECTORS.files.request, { sid: 's3', record: record() });
    await t.ask(VECTORS.files.request, { sid: 's3', record: record() });
    expect(t.answers).toEqual([
      { k: 'file_info', id, why: 'off' },
      { k: 'file_info', id, why: 'off' },
      head,
      { k: 'file_info', id, why: 'busy' },
    ]);
  });
});

/** A JPEG of `size` bytes as the maker gives one: its signature, then filler. */
function jpegOf(size: number, fill = 1): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size - 4, fill)]);
}

/** A thumbnail input's bytes, read whole from a fresh stream of it. */
async function drain(input: ThumbnailInput): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of input.open()) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * A maker that gives `result` for each file and records what it was given, the file's bytes read from its stream, and
 * how many files the spool held while it made.
 */
function maker(
  result: (input: ThumbnailInput) => ThumbnailResult = () => ({ kind: 'made', jpeg: jpegOf(20_000) }),
  spooled?: () => number,
) {
  const calls: {
    readonly id: string;
    readonly type: string;
    readonly size: number;
    readonly sha256: string;
    readonly spooled?: number;
  }[] = [];
  const make = async (input: ThumbnailInput): Promise<ThumbnailResult> => {
    const bytes = await drain(input);
    calls.push({
      id: input.id,
      type: input.type,
      size: input.size,
      sha256: sha256(bytes),
      ...(spooled === undefined ? {} : { spooled: spooled() }),
    });
    return result(input);
  };
  return { make, calls };
}

describe("the owner's delete and rename of a host record, from the shared vectors (files-delete-rename R9; the website's A13)", () => {
  it('reads both requests by their exact keys and refuses each bad one', () => {
    expect(VECTORS.manage.requests.map((each) => readTabFrame(Buffer.from(JSON.stringify(each))))).toMatchObject([
      { ok: true, frame: { kind: 'file_req', id: 7, form: 'delete', rid: RECORD } },
      { ok: true, frame: { kind: 'file_req', id: 8, form: 'rename', rid: RECORD, name: 'cat.png' } },
    ]);
    expect(VECTORS.manage.badRequests).toHaveLength(6);
    VECTORS.manage.badRequests.forEach((bad) => {
      expect(readTabFrame(Buffer.from(JSON.stringify(bad))), JSON.stringify(bad)).toEqual({
        ok: false,
        why: 'malformed',
      });
    });
  });

  it('writes every answer of the vectors as a file_info, and none of the bad ones', () => {
    expect(VECTORS.manage.answers.map((each) => fileInfoOk(each))).toEqual([true, true, true, true]);
    expect(VECTORS.manage.badAnswers).toHaveLength(6);
    expect(VECTORS.manage.badAnswers.filter((each) => fileInfoOk(each))).toEqual([]);
  });
});

describe("the Files tab's thumbnail read of a host record (applications Version 1.7, R124; files-tab-redesign R29, A23)", () => {
  const record =
    (size: number = FILE.length, type = 'image/png'): NonNullable<Reader['record']> =>
    (rid) =>
      Promise.resolve(
        rid === RECORD ? { id: FILE_ID, size, sha256: VECTORS.file.sha256, user: 'local-user', type } : undefined,
      );
  const request = VECTORS.thumbs.request;

  it('reads the request of the vectors with thumb true, and refuses one with thumb false or a key more', () => {
    expect(readTabFrame(Buffer.from(JSON.stringify(request)))).toMatchObject({ ok: true });
    expect(read(request)).toEqual({ kind: 'file_req', id: 7, form: 'read', rid: RECORD, thumb: true });
    expect(VECTORS.thumbs.badRequests).toHaveLength(2);
    VECTORS.thumbs.badRequests.forEach((bad) => {
      expect(readTabFrame(Buffer.from(JSON.stringify(bad))), JSON.stringify(bad)).toEqual({
        ok: false,
        why: 'malformed',
      });
    });
    expect(THUMBS_KEPT).toBe(200);
  });

  it("makes the thumbnail of the record's file and answers it as a read: the head of its 20,000 bytes, one piece, logged thumb true and no name", async () => {
    const t = rig();
    const m = maker(undefined, () => t.w.spooled());
    await t.ask(request, { record: record(), thumbnail: m.make });
    expect([t.answers, t.control.calls, t.wakes]).toEqual([
      [{ k: 'file_info', id: 7, form: 'read', size: 20_000, parts: 1 }],
      [`file ${FILE_ID} 90007 30000`],
      ['s1'],
    ]);
    // The file was streamed to the maker from the spool, and its spooled file removed once the thumbnail was made.
    expect(m.calls).toEqual([
      { id: FILE_ID, type: 'image/png', size: 90_007, sha256: VECTORS.file.sha256, spooled: 1 },
    ]);
    expect(t.w.spooled()).toBe(0);
    const pieces = t.drain();
    expect(pieces.map((each) => [each['form'], each['seq']])).toEqual([['part', 0]]);
    expect(Buffer.from(String(pieces[0]?.['data']), 'base64').equals(jpegOf(20_000))).toBe(true);
    expect(t.reads.held()).toBe(0);
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s1', app: 'files', size: 20_000, outcome: 'ok', thumb: true },
      },
    ]);
  });

  it('makes the thumbnail of a file over 50 MB, refused too_large before 2026-12-07: fetched into the spool, streamed to the maker, then removed', async () => {
    const t = rig();
    const big = filled(52_428_801);
    t.control.files.set(FILE_ID, big);
    const bigRecord: NonNullable<Reader['record']> = (rid) =>
      Promise.resolve(
        rid === RECORD
          ? { id: FILE_ID, size: big.length, sha256: sha256(big), user: 'local-user', type: 'image/png' }
          : undefined,
      );
    const m = maker(undefined, () => t.w.spooled());
    await t.ask(request, { record: bigRecord, thumbnail: m.make });
    expect(t.answers).toEqual([{ k: 'file_info', id: 7, form: 'read', size: 20_000, parts: 1 }]);
    // Bounded at readCallMs of its 52,428,801 bytes: 30 s and 52 s more.
    expect(t.control.calls).toEqual([`file ${FILE_ID} 52428801 82000`]);
    expect(m.calls).toEqual([{ id: FILE_ID, type: 'image/png', size: 52_428_801, sha256: sha256(big), spooled: 1 }]);
    // The source's spooled file is gone once the thumbnail is made; only the thumbnail's 20,000 bytes are held to send.
    expect([t.w.spooled(), t.reads.held()]).toEqual([0, 20_000]);
    expect(t.drain()).toEqual([
      { k: 'file_info', id: 7, form: 'part', seq: 0, data: jpegOf(20_000).toString('base64') },
    ]);
    expect([t.w.spooled(), t.reads.held(), outcomes(t.logger)]).toEqual([0, 0, ['ok']]);
  });

  it("refuses failed, logged disk-full, a thumbnail whose file the host's disk cannot hold, asking the daemon and the maker nothing", async () => {
    const t = rig();
    const m = maker();
    t.w.diskFree = 1_073_741_824 + 90_007 - 1;
    await t.ask(request, { record: record(), thumbnail: m.make });
    expect([t.answers, t.control.calls, m.calls, t.w.spooled()]).toEqual([
      [{ k: 'file_info', id: 7, why: 'failed' }],
      [],
      [],
      0,
    ]);
    expect(t.logger.entries.map((each) => each.fields)).toEqual([
      { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'disk-full', thumb: true },
    ]);
    // A disk with room again: the next read makes it.
    t.w.diskFree = 1_073_741_824 + 90_007;
    await t.ask(request, { sid: 's2', record: record(), thumbnail: m.make });
    expect([t.answers.at(-1), m.calls.length]).toEqual([
      { k: 'file_info', id: 7, form: 'read', size: 20_000, parts: 1 },
      1,
    ]);
  });

  it('removes the spooled file when the maker throws, logged once', async () => {
    const t = rig();
    const failure = new Error('the thumbnail container could not start');
    await t.ask(request, {
      record: record(),
      thumbnail: async (input) => {
        await drain(input);
        throw failure;
      },
    });
    expect([t.answers, t.w.spooled()]).toEqual([[{ k: 'file_info', id: 7, why: 'failed' }], 0]);
    expect(t.logger.entries).toEqual([
      { level: 'error', event: 'cloud.app_read_failed', fields: { app: 'files', error: failure } },
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'failed', thumb: true },
      },
    ]);
  });

  it('answers failed when the maker makes none, holding nothing after it', async () => {
    const t = rig();
    const m = maker(() => ({ kind: 'none', code: 'not_image_type' }));
    await t.ask(request, { record: record(FILE.length, 'text/plain'), thumbnail: m.make });
    expect(t.answers).toEqual([{ k: 'file_info', id: 7, why: 'failed' }]);
    expect([m.calls.length, t.reads.held(), t.reads.open('s1'), t.wakes]).toEqual([1, 0, false, []]);
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'failed', thumb: true },
      },
    ]);
  });

  it('answers failed a record of no bytes, asking the daemon and the maker nothing and holding nothing', async () => {
    const t = rig();
    const m = maker();
    await t.ask(request, { record: record(0), thumbnail: m.make });
    expect(t.answers).toEqual([{ k: 'file_info', id: 7, why: 'failed' }]);
    expect([t.control.calls, m.calls, t.wakes, t.reads.held(), t.reads.open('s1')]).toEqual([[], [], [], 0, false]);
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s1', app: 'files', size: 0, outcome: 'failed', thumb: true },
      },
    ]);
  });

  it("answers an invited person's off, one where the host has no maker off, and a second while one is open busy", async () => {
    const t = rig();
    const m = maker();
    await t.ask(request, { role: 'operator', record: record(), thumbnail: m.make });
    await t.ask(request, { sid: 's2', record: record() });
    t.control.gate = new Promise(() => undefined);
    await t.ask(request, { sid: 's3', record: record(), thumbnail: m.make });
    await t.ask(request, { sid: 's3', record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, why: 'off' },
      { k: 'file_info', id: 7, why: 'off' },
      { k: 'file_info', id: 7, why: 'busy' },
    ]);
    expect(t.logger.entries.map((each) => each.fields['thumb'])).toEqual([true, true, true]);
  });

  it('refuses unknown a record it has not, and gone a file the daemon no longer holds', async () => {
    const t = rig();
    const m = maker();
    await t.ask({ ...request, rid: '0'.repeat(32) }, { record: record(), thumbnail: m.make });
    t.control.files.clear();
    await t.ask(request, { sid: 's2', record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, why: 'unknown' },
      { k: 'file_info', id: 7, why: 'gone' },
    ]);
    expect(m.calls).toEqual([]);
    // A file the daemon no longer holds is an answer, not a failure: no error is logged.
    expect(t.logger.events('error')).toEqual([]);
  });

  it.each([
    [
      'gives a file short of its record',
      (t: Rig) => t.control.files.set(FILE_ID, FILE.subarray(1)),
      'the file the daemon gave is not the size or the sha256 its message named',
    ],
    [
      'answers 500',
      (t: Rig) => {
        Object.assign(t.control, { status: 500 });
        t.control.files.clear();
      },
      "the daemon's file route answered 500",
    ],
  ])(
    'answers failed when the daemon %s, asking the maker nothing and logging the error before the read',
    async (_name, change, message) => {
      const t = rig();
      const m = maker();
      change(t);
      await t.ask(request, { record: record(), thumbnail: m.make });
      expect(t.answers).toEqual([{ k: 'file_info', id: 7, why: 'failed' }]);
      expect([t.control.calls, m.calls]).toEqual([[`file ${FILE_ID} 90007 30000`], []]);
      expect(t.logger.entries).toEqual([
        { level: 'error', event: 'cloud.app_read_failed', fields: { app: 'files', error: new Error(message) } },
        {
          level: 'info',
          event: 'cloud.app_read',
          fields: { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'failed', thumb: true },
        },
      ]);
    },
  );

  it('sends nothing for a read whose session ended, or that was cancelled, while its thumbnail was made', async () => {
    const t = rig();
    const release: (() => void)[] = [];
    const slow = async (input: ThumbnailInput): Promise<ThumbnailResult> => {
      await drain(input);
      await new Promise<void>((resolve) => release.push(resolve));
      return { kind: 'made', jpeg: jpegOf(1_000) };
    };
    await t.ask(request, { record: record(), thumbnail: slow });
    await t.ask(request, { sid: 's2', record: record(), thumbnail: slow });
    t.reads.closed('s1');
    void t.reads.request(
      { sid: 's2', cal: 'cal-s2', role: 'owner', allowed: true, sees: () => true },
      read({ ...VECTORS.cancel, id: 7 }),
      () => undefined,
      () => undefined,
    );
    release.forEach((each) => {
      each();
    });
    await t.w.clock.advance(0);
    expect([t.answers, t.wakes, t.reads.held()]).toEqual([[], [], 0]);
    expect(outcomes(t.logger)).toEqual(['session-ended', 'cancelled']);
  });

  it('keeps a made thumbnail by its sha256: a second read of it asks neither the daemon nor the maker', async () => {
    const t = rig();
    const m = maker();
    await t.ask(request, { record: record(), thumbnail: m.make });
    t.drain();
    await t.ask({ ...request, id: 8 }, { record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, form: 'read', size: 20_000, parts: 1 },
      { k: 'file_info', id: 8, form: 'read', size: 20_000, parts: 1 },
    ]);
    expect([t.control.calls.length, m.calls.length, t.wakes]).toEqual([1, 1, ['s1', 's1']]);
  });

  /** A maker whose makes are held until `release` makes them all, or `reject` fails them all; `calls` counts makes. */
  function heldMaker(jpeg: Buffer = jpegOf(1_000)) {
    const held: { readonly resolve: (result: ThumbnailResult) => void; readonly reject: (error: Error) => void }[] = [];
    const m = {
      calls: 0,
      release: (): void => {
        held.splice(0).forEach((each) => {
          each.resolve({ kind: 'made', jpeg });
        });
      },
      reject: (error: Error): void => {
        held.splice(0).forEach((each) => {
          each.reject(error);
        });
      },
      make: async (input: ThumbnailInput): Promise<ThumbnailResult> => {
        await drain(input);
        m.calls += 1;
        return new Promise<ThumbnailResult>((resolve, reject) => held.push({ resolve, reject }));
      },
    };
    return m;
  }

  it('keeps a thumbnail whose read was cancelled while it was made: asked again, it is answered from the kept one', async () => {
    const t = rig();
    const m = heldMaker();
    await t.ask(request, { record: record(), thumbnail: m.make });
    await t.ask({ ...VECTORS.cancel, id: 7 });
    m.release();
    await t.w.clock.advance(0);
    await t.ask({ ...request, id: 8 }, { record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([{ k: 'file_info', id: 8, form: 'read', size: 1_000, parts: 1 }]);
    expect([t.control.calls, m.calls, t.wakes]).toEqual([[`file ${FILE_ID} 90007 30000`], 1, ['s1']]);
    expect(Buffer.from(String(t.drain()[0]?.['data']), 'base64').equals(jpegOf(1_000))).toBe(true);
    expect(outcomes(t.logger)).toEqual(['cancelled', 'ok']);
  });

  it('forgets a kept thumbnail when its file is deleted: asked again, it is made anew from the daemon (files-delete-rename R11)', async () => {
    const t = rig();
    const m = heldMaker();
    await t.ask(request, { record: record(), thumbnail: m.make });
    await t.ask({ ...VECTORS.cancel, id: 7 });
    m.release();
    await t.w.clock.advance(0);
    t.reads.forget([], ['0'.repeat(64), VECTORS.file.sha256]);
    await t.ask({ ...request, id: 8 }, { record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([]);
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([{ k: 'file_info', id: 8, form: 'read', size: 1_000, parts: 1 }]);
    expect([t.control.calls, m.calls]).toEqual([[`file ${FILE_ID} 90007 30000`, `file ${FILE_ID} 90007 30000`], 2]);
  });

  it('forgets the notes of a deleted file id on every channel: a read of its sha256 is then unknown (files-delete-rename R11)', async () => {
    const t = rig();
    t.reads.forget(['b'.repeat(32)], []);
    await t.ask({ ...VECTORS.request, id: 3 });
    expect(t.answers.map((each) => each['form'] ?? each['why'])).toEqual(['read']);
    t.drain();
    t.reads.forget([FILE_ID], []);
    await t.ask({ ...VECTORS.request, id: 4 });
    expect(t.answers.at(-1)).toEqual({ k: 'file_info', id: 4, why: 'unknown' });
  });

  it('asked again after a cancel while the first make still runs, waits on that make: one daemon read, one make', async () => {
    const t = rig();
    const m = heldMaker();
    await t.ask(request, { record: record(), thumbnail: m.make });
    await t.ask({ ...VECTORS.cancel, id: 7 });
    await t.ask({ ...request, id: 8 }, { record: record(), thumbnail: m.make });
    expect(t.answers).toEqual([]);
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([{ k: 'file_info', id: 8, form: 'read', size: 1_000, parts: 1 }]);
    expect([t.control.calls, m.calls, t.wakes]).toEqual([[`file ${FILE_ID} 90007 30000`], 1, ['s1']]);
  });

  it('makes one thumbnail for two sessions that ask for the same file at once, and answers both', async () => {
    const t = rig();
    const m = heldMaker();
    await t.ask(request, { record: record(), thumbnail: m.make });
    await t.ask({ ...request, id: 9 }, { sid: 's2', record: record(), thumbnail: m.make });
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, form: 'read', size: 1_000, parts: 1 },
      { k: 'file_info', id: 9, form: 'read', size: 1_000, parts: 1 },
    ]);
    expect([t.control.calls, m.calls, t.wakes]).toEqual([[`file ${FILE_ID} 90007 30000`], 1, ['s1', 's2']]);
    expect([t.drain('s1').length, t.drain('s2').length, t.reads.held()]).toEqual([1, 1, 0]);
    expect(outcomes(t.logger)).toEqual(['ok', 'ok']);
  });

  it('refuses failed both sessions that waited on a make that failed, logs it once, and makes again at the next ask', async () => {
    const t = rig();
    const m = heldMaker();
    const error = new Error('the thumbnail container could not start');
    await t.ask(request, { record: record(), thumbnail: m.make });
    await t.ask({ ...request, id: 9 }, { sid: 's2', record: record(), thumbnail: m.make });
    m.reject(error);
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, why: 'failed' },
      { k: 'file_info', id: 9, why: 'failed' },
    ]);
    expect(t.logger.entries).toEqual([
      { level: 'error', event: 'cloud.app_read_failed', fields: { app: 'files', error } },
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s1', app: 'files', size: 90_007, outcome: 'failed', thumb: true },
      },
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s2', app: 'files', size: 90_007, outcome: 'failed', thumb: true },
      },
    ]);
    await t.ask({ ...request, id: 10 }, { sid: 's3', record: record(), thumbnail: m.make });
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers.at(-1)).toEqual({ k: 'file_info', id: 10, form: 'read', size: 1_000, parts: 1 });
    expect([t.control.calls.length, m.calls, t.reads.held()]).toEqual([2, 2, 1_000]);
  });

  /**
   * The n-th file of its own, `filled(10 + n)`, set in the daemon's files: its record of `type` for every rid, and the
   * JPEG a maker makes of it, filled with n.
   */
  function fileNo(t: Rig, n: number, type = 'image/png') {
    const id = n.toString(16).padStart(32, '0');
    const bytes = filled(10 + n);
    t.control.files.set(id, bytes);
    const record: NonNullable<Reader['record']> = () =>
      Promise.resolve({ id, size: bytes.length, sha256: sha256(bytes), user: 'local-user', type });
    return { id, record, jpeg: jpegOf(100, n) };
  }

  /** A maker whose makes are held until `release`, each then made of its own file (filled with its id's last byte). */
  function heldPerFile() {
    const held: { readonly input: ThumbnailInput; readonly resolve: (result: ThumbnailResult) => void }[] = [];
    const m = {
      made: [] as { readonly id: string; readonly type: string }[],
      release: (): void => {
        held.splice(0).forEach(({ input, resolve }) => {
          resolve(
            input.type === 'image/png'
              ? { kind: 'made', jpeg: jpegOf(100, Number.parseInt(input.id.slice(-2), 16)) }
              : { kind: 'none', code: 'not_image_type' },
          );
        });
      },
      make: async (input: ThumbnailInput): Promise<ThumbnailResult> => {
        await drain(input);
        m.made.push({ id: input.id, type: input.type });
        return new Promise<ThumbnailResult>((resolve) => held.push({ input, resolve }));
      },
    };
    return m;
  }

  it('makes the thumbnails of two different files in flight at once, each of its own file, and answers each its own', async () => {
    const t = rig();
    const m = heldPerFile();
    const one = fileNo(t, 1);
    const two = fileNo(t, 2);
    await t.ask(request, { record: one.record, thumbnail: m.make });
    await t.ask({ ...request, id: 9 }, { sid: 's2', record: two.record, thumbnail: m.make });
    expect(m.made).toEqual([
      { id: one.id, type: 'image/png' },
      { id: two.id, type: 'image/png' },
    ]);
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, form: 'read', size: 100, parts: 1 },
      { k: 'file_info', id: 9, form: 'read', size: 100, parts: 1 },
    ]);
    // Each fetched into the spool at its own size: 11 and 12 bytes.
    expect(t.control.calls).toEqual([`file ${one.id} 11 30000`, `file ${two.id} 12 30000`]);
    expect(t.drain('s1')).toEqual([{ k: 'file_info', id: 7, form: 'part', seq: 0, data: one.jpeg.toString('base64') }]);
    expect(t.drain('s2')).toEqual([{ k: 'file_info', id: 9, form: 'part', seq: 0, data: two.jpeg.toString('base64') }]);
  });

  it("makes one thumbnail a file and declared type: two records of the same bytes and another type each take their own make's outcome", async () => {
    const t = rig();
    const m = heldPerFile();
    const text = fileNo(t, 1, 'text/plain');
    const png = fileNo(t, 1, 'image/png');
    await t.ask(request, { record: text.record, thumbnail: m.make });
    await t.ask({ ...request, id: 9 }, { sid: 's2', record: png.record, thumbnail: m.make });
    expect(m.made).toEqual([
      { id: text.id, type: 'text/plain' },
      { id: png.id, type: 'image/png' },
    ]);
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([
      { k: 'file_info', id: 7, why: 'failed' },
      { k: 'file_info', id: 9, form: 'read', size: 100, parts: 1 },
    ]);
    t.drain('s2');
    // The PNG record's thumbnail is kept for it alone: the text record of the same bytes is made again, and fails again.
    await t.ask({ ...request, id: 10 }, { sid: 's3', record: text.record, thumbnail: m.make });
    await t.ask({ ...request, id: 11 }, { sid: 's4', record: png.record, thumbnail: m.make });
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers.slice(2)).toEqual([
      { k: 'file_info', id: 11, form: 'read', size: 100, parts: 1 },
      { k: 'file_info', id: 10, why: 'failed' },
    ]);
    expect(m.made).toHaveLength(3);
    // A deleted file's thumbnails are forgotten whatever their type.
    t.reads.forget([], [sha256(filled(11))]);
    await t.ask({ ...request, id: 12 }, { sid: 's5', record: png.record, thumbnail: m.make });
    expect(m.made).toEqual([
      { id: text.id, type: 'text/plain' },
      { id: png.id, type: 'image/png' },
      { id: text.id, type: 'text/plain' },
      { id: png.id, type: 'image/png' },
    ]);
  });

  it(`makes at most ${String(THUMB_MAKES_MAX)} thumbnails at once across every session; the next waits for a make to end`, async () => {
    const t = rig();
    const m = heldPerFile();
    const files = [1, 2, 3].map((n) => fileNo(t, n));
    for (const [n, file] of files.entries())
      await t.ask({ ...request, id: n }, { sid: `s${String(n)}`, record: file.record, thumbnail: m.make });
    expect(THUMB_MAKES_MAX).toBe(2);
    expect([t.control.calls.length, m.made.map((each) => each.id)]).toEqual([2, [files[0]?.id, files[1]?.id]]);
    m.release();
    await t.w.clock.advance(0);
    expect(t.control.calls).toEqual(files.map((file, n) => `file ${file.id} ${String(11 + n)} 30000`));
    expect(m.made.map((each) => each.id)).toEqual(files.map((file) => file.id));
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([0, 1, 2].map((id) => ({ k: 'file_info', id, form: 'read', size: 100, parts: 1 })));
    expect(t.logger.entries.filter((each) => each.level !== 'info')).toEqual([]);
  });

  it(`refuses busy, and logs, a make that waited ${String(THUMB_WAIT_MS)} ms for its turn; one that waited a millisecond less runs`, async () => {
    const t = rig();
    const m = heldPerFile();
    const files = [1, 2, 3, 4].map((n) => fileNo(t, n));
    await t.ask({ ...request, id: 0 }, { sid: 's0', record: files[0]?.record ?? fail(), thumbnail: m.make });
    await t.ask({ ...request, id: 1 }, { sid: 's1', record: files[1]?.record ?? fail(), thumbnail: m.make });
    await t.ask({ ...request, id: 2 }, { sid: 's2', record: files[2]?.record ?? fail(), thumbnail: m.make });
    await t.w.clock.advance(1);
    await t.ask({ ...request, id: 3 }, { sid: 's3', record: files[3]?.record ?? fail(), thumbnail: m.make });
    await t.w.clock.advance(THUMB_WAIT_MS - 1);
    expect(t.answers).toEqual([{ k: 'file_info', id: 2, why: 'busy' }]);
    expect(t.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'cloud.thumbnail_wait_timeout',
        fields: { id: files[2]?.id, waitedMs: THUMB_WAIT_MS, making: THUMB_MAKES_MAX },
      },
      {
        level: 'info',
        event: 'cloud.app_read',
        fields: { cal: 'cal-s2', app: 'files', size: 13, outcome: 'busy', thumb: true },
      },
    ]);
    m.release();
    await t.w.clock.advance(0);
    expect(m.made.map((each) => each.id)).toEqual([files[0]?.id, files[1]?.id, files[3]?.id]);
    expect(t.control.calls).toEqual([0, 1, 3].map((n) => `file ${files[n]?.id ?? ''} ${String(11 + n)} 30000`));
    m.release();
    await t.w.clock.advance(THUMB_WAIT_MS);
    expect(t.answers.slice(1)).toEqual(
      [0, 1, 3].map((id) => ({ k: 'file_info', id, form: 'read', size: 100, parts: 1 })),
    );
    // A refused make is not remembered: asked again, the file is made.
    await t.ask({ ...request, id: 4 }, { sid: 's2', record: files[2]?.record ?? fail(), thumbnail: m.make });
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers.at(-1)).toEqual({ k: 'file_info', id: 4, form: 'read', size: 100, parts: 1 });
  });

  it("hands each ended make's turn to the oldest waiter, keeps the cap after a hand-on, and drops a timed-out waiter and its timer from the queue", async () => {
    const t = rig();
    const m = heldPerFile();
    const files = [1, 2, 3, 4, 5, 6].map((n) => fileNo(t, n));
    const ask = (n: number): Promise<void> =>
      t.ask({ ...request, id: n }, { sid: `s${String(n)}`, record: files[n]?.record ?? fail(), thumbnail: m.make });
    const made = (): string[] => m.made.map((each) => each.id);
    const ids = (ns: readonly number[]): string[] => ns.map((n) => files[n]?.id ?? fail());
    await ask(0);
    await ask(1);
    await ask(2);
    await t.w.clock.advance(THUMB_WAIT_MS - 1);
    await ask(3);
    await ask(4);
    // 2 has waited its 60 s and is refused; 3 and 4 wait behind 0 and 1.
    await t.w.clock.advance(1);
    expect(t.answers).toEqual([{ k: 'file_info', id: 2, why: 'busy' }]);
    // 0 and 1 end: their turns go to 3 then 4, oldest first, and none to the timed-out 2.
    m.release();
    await t.w.clock.advance(0);
    expect(made()).toEqual(ids([0, 1, 3, 4]));
    // Two run, so 5 waits: a turn handed on freed no slot.
    await ask(5);
    await t.w.clock.advance(0);
    expect(made()).toEqual(ids([0, 1, 3, 4]));
    // Past the 60 s that 3's and 4's waits would have ended at, 5 is still queued and takes the next turn.
    await t.w.clock.advance(THUMB_WAIT_MS - 1);
    m.release();
    await t.w.clock.advance(0);
    expect(made()).toEqual(ids([0, 1, 3, 4, 5]));
    m.release();
    await t.w.clock.advance(0);
    expect(t.answers).toEqual([
      { k: 'file_info', id: 2, why: 'busy' },
      ...[0, 1, 3, 4, 5].map((id) => ({ k: 'file_info', id, form: 'read', size: 100, parts: 1 })),
    ]);
  });

  it('keeps at most 200 thumbnails, the oldest out first', async () => {
    const t = rig();
    const m = maker((input) => ({ kind: 'made', jpeg: jpegOf(100, Number.parseInt(input.id.slice(-2), 16)) }));
    /** The record of the n-th file, a file of its own. */
    const nth = (n: number): NonNullable<Reader['record']> => {
      const id = n.toString(16).padStart(32, '0');
      const bytes = filled(10 + n);
      t.control.files.set(id, bytes);
      return () =>
        Promise.resolve({ id, size: bytes.length, sha256: sha256(bytes), user: 'local-user', type: 'image/png' });
    };
    for (let n = 0; n <= THUMBS_KEPT; n += 1) {
      await t.ask({ ...request, id: n }, { record: nth(n), thumbnail: m.make });
      t.drain();
    }
    expect(m.calls).toHaveLength(201);
    await t.ask({ ...request, id: 1_000 }, { record: nth(1), thumbnail: m.make });
    t.drain();
    expect(m.calls).toHaveLength(201);
    await t.ask({ ...request, id: 1_001 }, { record: nth(0), thumbnail: m.make });
    t.drain();
    expect(m.calls).toHaveLength(202);
    expect(m.calls.at(-1)?.id).toBe('0'.repeat(32));
  });
});

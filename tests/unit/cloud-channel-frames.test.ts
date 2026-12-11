// Cloud Connect 3's six frame kinds (the web plan cloud-connect-live-channels.md, Frames and The frames' fields; R3,
// R4, R32, R33; A2): the registry entries, the shared vectors the website tests too, and the action reader.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { appResOk } from '../../src/daemon/cloud/app-requests.js';
import { hostBodyOk, readChannelFrame, type HostChannelKind } from '../../src/daemon/cloud/channel-frames.js';
import {
  FRAME_KINDS,
  KindRates,
  RECEIVE_TOLERANCE,
  kindOf,
  readTabFrame,
  registryProblems,
  telemetryBodyOk,
  writeHostFrame,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';

interface Vectors {
  readonly receiveTolerance: number;
  readonly kinds: readonly FrameKind[];
  /** The console's two kinds (console-live-fields R5). */
  readonly appKinds: readonly FrameKind[];
  readonly appRequestKinds: readonly FrameKind[];
  readonly uploadKinds: readonly FrameKind[];
  /** The page's word of the sample fields it reads (cloud-relay.md, Telemetry). */
  readonly readsKinds: readonly FrameKind[];
  /** The page's trace (upload-10mb-failure instrumentation). */
  readonly traceKinds: readonly FrameKind[];
  readonly valid: readonly Record<string, unknown>[];
  readonly invalid: readonly Record<string, unknown>[];
  /** What an older harness sends: the website takes it, this side never writes it (console-live-fields R9). */
  readonly legacy: readonly Record<string, unknown>[];
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-channel-vectors.json'), 'utf8'),
) as Vectors;

const CHANNEL_KINDS = ['ch_action', 'ch_ack', 'ch_reply', 'ch_list', 'ch_event', 'ch_delta'];
const HOST_KINDS: readonly string[] = ['ch_reply', 'ch_list', 'ch_event', 'ch_delta', 'apps', 'app_job'];

/** Whether this side takes a vector: a tab kind read as the host reads it, a host kind checked as it writes it. */
function accepted(value: Record<string, unknown>): boolean {
  const kind = String(value['k']);
  // The sample's usage figures (host-facts R13) are checked as the writer holds every sample to them.
  if (kind === 'telemetry') return telemetryBodyOk(value);
  if (HOST_KINDS.includes(kind)) return hostBodyOk(kind as HostChannelKind, value);
  return readTabFrame(Buffer.from(JSON.stringify(value))).ok;
}

describe("a receiver's one frame of burst more, shared with the website (R20; the plan's A10)", () => {
  it("is the shared file's receiveTolerance, which the page's RECEIVE_TOLERANCE is held to too", () => {
    expect(RECEIVE_TOLERANCE).toBe(VECTORS.receiveTolerance);
    expect(RECEIVE_TOLERANCE).toBe(1);
  });

  it("takes a kind's burst and that many more at once, then one each period: a sender's bucket takes the burst alone", () => {
    const action = kindOf('ch_action') as FrameKind;
    const receiver = new KindRates(RECEIVE_TOLERANCE);
    const sender = new KindRates();
    const taken = (rates: KindRates, at: number): boolean[] => [1, 2, 3, 4].map(() => rates.admit(action, at));
    expect(taken(receiver, 0)).toEqual([true, true, true, false]);
    expect(taken(sender, 0)).toEqual([true, true, false, false]);
    expect([receiver.admit(action, 499), receiver.admit(action, 500), receiver.admit(action, 500)]).toEqual([
      false,
      true,
      false,
    ]);
  });
});

describe('the registry with Cloud Connect 3 (R4, R32, R33, A2)', () => {
  it("holds the shared file's six entries exactly, after project 2's six", () => {
    const added = FRAME_KINDS.filter((each) => CHANNEL_KINDS.includes(each.kind)).map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.kinds);
    expect(FRAME_KINDS.map((each) => each.kind)).toEqual([
      'open',
      'heartbeat',
      'bye',
      'caps',
      'heartbeat_ack',
      'telemetry',
      ...CHANNEL_KINDS,
      'file_req',
      'file_info',
      'host_bye',
      'apps',
      'app_job',
      'app_req',
      'app_res',
      // The web plan direct-uploads.md R3 (`up_part` before it until 2026-12-09, `amend-sdk`).
      'up_s3',
      // docs/plans/cloud-connect-all.md R12, pinned in cloud-switches.test.ts.
      'switches',
      // cloud-relay.md, Telemetry: the page's word that it reads a sample's others.
      'reads',
      // upload-10mb-failure instrumentation: the page's trace, logged by the host.
      'trace',
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it("holds the shared file's two application kinds exactly, last (docs/plans/applications.md R62)", () => {
    const added = FRAME_KINDS.filter((each) => each.kind === 'app_req' || each.kind === 'app_res').map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.appRequestKinds);
    expect(FRAME_KINDS.slice(-6, -3).map((each) => each.kind)).toEqual(['app_req', 'app_res', 'up_s3']);
    // direct-uploads R3: app_res's burst rises from 3 to 5 for a direct upload's two answers, its rate unchanged.
    expect(FRAME_KINDS.find((each) => each.kind === 'app_res')).toEqual({
      kind: 'app_res',
      direction: 'host>tab',
      burst: 5,
      everySeconds: 30,
      maxBytes: 3_000,
      whenFull: 'drop-oldest',
      roles: null,
    });
  });

  it("holds the shared file's one upload kind exactly, last before the switches, and no up_part (direct-uploads R3, amend-sdk)", () => {
    const added = FRAME_KINDS.filter((each) => each.kind === 'up_part' || each.kind === 'up_s3').map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.uploadKinds);
    expect(FRAME_KINDS.slice(-4, -3).map((each) => each.kind)).toEqual(['up_s3']);
    expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'up_part', uid: 'u1', seq: 0, data: 'AAAA' })))).toEqual({
      ok: false,
      why: 'unknown-kind',
    });
    expect(FRAME_KINDS.find((each) => each.kind === 'up_s3')).toEqual({
      kind: 'up_s3',
      direction: 'tab>host',
      burst: 2,
      everySeconds: 1,
      maxBytes: 2_048,
      whenFull: 'drop-oldest',
      roles: ['owner'],
    });
  });

  it("holds the shared file's trace kind exactly, last (upload-10mb-failure instrumentation)", () => {
    const added = FRAME_KINDS.filter((each) => each.kind === 'trace').map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.traceKinds);
    expect(FRAME_KINDS.at(-1)).toEqual({
      kind: 'trace',
      direction: 'tab>host',
      burst: 2,
      everySeconds: 10,
      maxBytes: 2_048,
      whenFull: 'drop-oldest',
      roles: ['owner', 'operator'],
    });
    const lines = ['ended publish_refused no_answer 10000 ms'];
    expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'trace', about: 'left', lines })))).toEqual({
      ok: true,
      frame: { kind: 'trace', about: 'left', lines },
      kind: FRAME_KINDS.at(-1),
    });
    // Sixteen full lines are 2,008 bytes, inside the kind's 2,048; an inference session does not know it (CC6's R36).
    const full = JSON.stringify({ k: 'trace', about: 'upload', lines: Array<string>(16).fill('a'.repeat(120)) });
    expect(full).toHaveLength(2_008);
    expect(readTabFrame(Buffer.from(full)).ok).toBe(true);
    expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'trace', about: 'left', lines })), 'inference')).toEqual({
      ok: false,
      why: 'unknown-kind',
    });
  });

  it("holds the shared file's reads kind exactly, last but the trace (cloud-relay.md, Telemetry)", () => {
    const added = FRAME_KINDS.filter((each) => each.kind === 'reads').map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.readsKinds);
    expect(FRAME_KINDS.at(-2)).toEqual({
      kind: 'reads',
      direction: 'tab>host',
      burst: 1,
      everySeconds: 60,
      maxBytes: 512,
      whenFull: 'drop-oldest',
      roles: ['owner', 'operator'],
    });
    // An inference session does not know it (CC6's R36).
    expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'reads', sample: ['others'] })), 'inference')).toEqual({
      ok: false,
      why: 'unknown-kind',
    });
  });

  it("holds the shared file's two console kinds exactly, last (console-live-fields R5)", () => {
    const added = FRAME_KINDS.filter((each) => each.kind === 'apps' || each.kind === 'app_job').map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.appKinds);
  });

  it("with Cloud Connect 4's two kinds, Cloud Connect 5's host_bye, the console's two, the applications' two, the upload's one, the switches' one, reads and trace makes 4.43 frames a second from the tab and 11.99 from the host, inside 12", () => {
    const rate = (direction: string): number =>
      FRAME_KINDS.filter((each) => each.direction === direction).reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    // 3.28 until an `app_req` every 30 s (applications R62): 3.32; an `up_s3` a second (direct-uploads R3): 4.32; a
    // `reads` a minute (cloud-relay.md, Telemetry): 4.33; a `trace` every 10 s (upload-10mb-failure instrumentation):
    // 4.43. An `up_part` every 0.25 s (R80) added 4 until it was retired on 2026-12-09.
    expect(rate('tab>host')).toBeCloseTo(4.4333333333, 9);
    // 11.67 with Cloud Connect 4's, one `host_bye` a minute (CC5's R54), one `apps` a minute and one `app_job` every 4 s
    // (console-live-fields R5): 11.95; one `app_res` every 30 s (applications R62): 11.98; one `switches` every 120 s
    // (cloud-connect-all R12): 11.99.
    expect(rate('host>tab')).toBeCloseTo(11.9916666667, 9);
  });

  it('adds 2.2 frames a second from the tab and 10.5 from the host, inside 12 with project 2 (R4)', () => {
    const rate = (direction: string, kinds: readonly string[]): number =>
      FRAME_KINDS.filter((each) => each.direction === direction && kinds.includes(each.kind)).reduce(
        (sum, each) => sum + 1 / each.everySeconds,
        0,
      );
    expect(rate('tab>host', CHANNEL_KINDS)).toBeCloseTo(2.2, 10);
    expect(rate('host>tab', CHANNEL_KINDS)).toBeCloseTo(10.5, 10);
  });

  it("fails when ch_delta's rate is raised to 6 a second (A2)", () => {
    const raised = FRAME_KINDS.map((each) => (each.kind === 'ch_delta' ? { ...each, everySeconds: 1 / 6 } : each));
    expect(registryProblems(raised)).toEqual([
      'the host>tab kinds add up to 13.991666666666667 frames a second, over 12',
    ]);
  });

  it("opens ch_action and ch_ack to the roles owner and operator, with no check per action (R33; CC5's Roles)", () => {
    expect([kindOf('ch_action')?.roles, kindOf('ch_ack')?.roles]).toEqual([
      ['owner', 'operator'],
      ['owner', 'operator'],
    ]);
  });

  it("binds project 2's 3 KB to its own kinds only, and every kind to one AppSync event once sealed", () => {
    const event = kindOf('ch_event');
    if (event === undefined) throw new Error('no ch_event');
    expect(
      registryProblems([...FRAME_KINDS.filter((each) => each.kind !== 'ch_event'), { ...event, maxBytes: 200_000 }]),
    ).toEqual(['ch_event is over one AppSync event once sealed']);
    const small = kindOf('caps');
    if (small === undefined) throw new Error('no caps');
    // Once an hour, so that the extra kind's rate does not take the host's direction past 12 (11.98 with every kind).
    expect(registryProblems([...FRAME_KINDS, { ...small, kind: 'big', maxBytes: 3_069, everySeconds: 3_600 }])).toEqual(
      ['big is over 3 KB once padded'],
    );
  });
});

describe('the shared vectors (The frames’ fields)', () => {
  it("holds a say's upload cases exactly as the website's own unit cases assert them (applications R82)", () => {
    const uploads = (list: readonly Record<string, unknown>[]): unknown[] =>
      list.filter((each) => each['a'] === 'say' && 'upload' in each).map((each) => each['upload']);
    expect(uploads(VECTORS.valid)).toEqual(['0123456789abcdef0123456789abcdef']);
    expect(uploads(VECTORS.invalid)).toEqual([
      'u1',
      '0123456789abcdef0123456789abcde',
      '0123456789abcdef0123456789abcdef0',
      'A'.repeat(32),
      'g'.repeat(32),
      '',
      1,
      null,
    ]);
  });

  it.each(VECTORS.valid.map((each) => [JSON.stringify(each), each] as const))('takes %s', (_name, value) => {
    expect(accepted(value)).toBe(true);
  });

  it.each(VECTORS.invalid.map((each) => [JSON.stringify(each), each] as const))('refuses %s', (_name, value) => {
    expect(accepted(value)).toBe(false);
  });

  it.each(VECTORS.legacy.map((each) => [JSON.stringify(each), each] as const))(
    'never writes the older form %s, which the website still takes (console-live-fields R8, R9)',
    (_name, value) => {
      expect(accepted(value)).toBe(false);
    },
  );
});

describe('reading an action (R3)', () => {
  it('reads each of the six into its exact fields', () => {
    expect(
      readChannelFrame('ch_action', { k: 'ch_action', id: 3, a: 'say', channel: 'chat', text: 'hi', to: 'a-1' }),
    ).toEqual({
      kind: 'ch_action',
      id: 3,
      action: { a: 'say', channel: 'chat', text: 'hi', to: 'a-1' },
    });
    expect(
      readChannelFrame('ch_action', { k: 'ch_action', id: 4, a: 'subscribe', channel: 'c', details: true }),
    ).toEqual({
      kind: 'ch_action',
      id: 4,
      action: { a: 'subscribe', channel: 'c', details: true },
    });
    expect(readChannelFrame('ch_ack', { k: 'ch_ack' })).toEqual({ kind: 'ch_ack' });
  });

  it('refuses a channel of 129 characters and takes one of 128', () => {
    const at = (length: number): unknown =>
      readChannelFrame('ch_action', { k: 'ch_action', id: 1, a: 'stop', channel: 'c'.repeat(length) });
    expect([at(128) !== undefined, at(129) !== undefined]).toEqual([true, false]);
  });

  it("reads a tab's ch_action through the registry, and drops a host kind sent by the tab", () => {
    const read = (value: unknown): ReturnType<typeof readTabFrame> => readTabFrame(Buffer.from(JSON.stringify(value)));
    expect(read({ k: 'ch_action', id: 1, a: 'list' })).toMatchObject({
      ok: true,
      frame: { kind: 'ch_action', id: 1, action: { a: 'list' } },
    });
    expect(read({ k: 'ch_list', mode: 'on', channels: [] })).toEqual({ ok: false, why: 'wrong-direction' });
    expect(read({ k: 'ch_action', id: 1, a: 'say', channel: 'c', text: 'x'.repeat(70_000) })).toEqual({
      ok: false,
      why: 'too-large',
    });
  });
});

describe('writing a host frame', () => {
  it('writes a body of its exact form, and throws on one that is not', () => {
    expect(writeHostFrame({ kind: 'ch_reply', body: { id: 1, ok: false, why: 'input_off' } }).toString('utf8')).toBe(
      '{"k":"ch_reply","id":1,"ok":false,"why":"input_off"}',
    );
    expect(() => writeHostFrame({ kind: 'ch_reply', body: { id: 1, ok: false, why: 'relay_off' } })).toThrow(
      'a ch_reply frame is not of its form',
    );
    expect(() => writeHostFrame({ kind: 'ch_delta', body: { pieces: [], cut: [], extra: 'x'.repeat(10) } })).toThrow(
      'a ch_delta frame is not of its form',
    );
  });
});

describe("a direct upload's frame, up_s3, and its answers (the web plan direct-uploads.md R3 to R5, amend-sdk)", () => {
  const KEY = Buffer.alloc(32, 0x5a);
  const head = { app: 'image-generation', name: 'mug.png', size: 200_000_000, sha256: 'a'.repeat(64) };
  const check = { k: 'up_s3', uid: 'u7Kq2Zr9', form: 'check', ...head };
  const ready = {
    ...check,
    form: 'ready',
    upload: '0123456789abcdef0123456789abcdef',
  };
  const read = (value: Record<string, unknown>): ReturnType<typeof readTabFrame> =>
    readTabFrame(Buffer.from(JSON.stringify(value)));
  const kind = {
    kind: 'up_s3',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 1,
    maxBytes: 2_048,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  };

  it('reads each of its three forms with exactly its keys, the S3 upload id apart from the head', () => {
    expect(read(check)).toEqual({
      ok: true,
      kind,
      frame: { kind: 'up_s3', up: { form: 'check', uid: 'u7Kq2Zr9', head } },
    });
    expect(read(ready)).toEqual({
      ok: true,
      kind,
      frame: {
        kind: 'up_s3',
        up: { form: 'ready', uid: 'u7Kq2Zr9', head, s3Upload: ready.upload },
      },
    });
    expect(read({ k: 'up_s3', uid: 'u7Kq2Zr9', form: 'cancel' })).toEqual({
      ok: true,
      kind,
      frame: { kind: 'up_s3', up: { form: 'cancel', uid: 'u7Kq2Zr9' } },
    });
    // The largest ready a 255-character name makes is inside the kind's 2,048 bytes.
    expect(Buffer.byteLength(JSON.stringify({ ...ready, name: 'n'.repeat(255), size: 5_368_709_120 }))).toBeLessThan(
      2_048,
    );
  });

  it.each([
    ['a fourth key on a ready', { ...ready, extra: 1 }],
    ['a fourth key on a cancel', { k: 'up_s3', uid: 'u7Kq2Zr9', form: 'cancel', app: 'image-generation' }],
    ['a check with a ready field', { ...check, partBytes: 8_388_608 }],
    ['a key on a ready, as the encrypted form sent it', { ...ready, key: KEY.toString('base64') }],
    ['a partBytes on a ready', { ...ready, partBytes: 8_388_608 }],
    ['a size of 5,368,709,121, one byte past one PUT', { ...ready, size: 5_368_709_121 }],
    ['a size of 0', { ...check, size: 0 }],
    ['an upper-case upload', { ...ready, upload: ready.upload.toUpperCase() }],
    ['an upload of 31', { ...ready, upload: ready.upload.slice(1) }],
    ['a form outside the three', { ...check, form: 'begin' }],
    ['a uid with a dash', { ...check, uid: 'u-1' }],
    ['a name with a slash', { ...check, name: 'a/b.png' }],
    ['an upper-case sha256', { ...check, sha256: 'A'.repeat(64) }],
  ])('drops %s as malformed', (_name, value) => {
    expect(read(value)).toEqual({ ok: false, why: 'malformed' });
  });

  it('drops one over 2,048 bytes as too large', () => {
    expect(read({ ...ready, name: 'n'.repeat(2_048) })).toEqual({ ok: false, why: 'too-large' });
  });

  it('answers go, fetch-failed and gone as app_res frames, and nothing else of those words', () => {
    expect(appResOk({ k: 'app_res', rid: 'u7Kq2Zr9', ok: true, go: true })).toBe(true);
    expect(appResOk({ k: 'app_res', rid: 'u7Kq2Zr9', ok: true, go: false })).toBe(false);
    expect(appResOk({ k: 'app_res', rid: 'u7Kq2Zr9', ok: false, reason: 'fetch-failed', detail: 'd' })).toBe(true);
    expect(appResOk({ k: 'app_res', rid: 'u7Kq2Zr9', ok: false, reason: 'gone', detail: 'd' })).toBe(true);
    expect(appResOk({ k: 'app_res', rid: 'u7Kq2Zr9', ok: false, reason: 'lost', detail: 'd' })).toBe(false);
  });
});

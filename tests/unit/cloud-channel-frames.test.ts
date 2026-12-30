// Cloud Connect 3's six frame kinds (the web plan cloud-connect-live-channels.md, Frames and The frames' fields; R3,
// R4, R32, R33; A2): the registry entries, the shared vectors the website tests too, and the action reader.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { appResOk } from '../../src/daemon/cloud/app-requests.js';
import { hostBodyOk, readChannelFrame, type HostChannelKind } from '../../src/daemon/cloud/channel-frames.js';
import {
  FRAME_KINDS,
  INFERENCE_SESSION_KINDS,
  KindRates,
  RECEIVE_TOLERANCE,
  holdLimit,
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
  /** The page's asking for a frame that never came (the web plan live-resilience R18). */
  readonly againKinds: readonly FrameKind[];
  /** An application's own API (the Part 2 list S1): the four kinds, with their group and, on the host's, their queue. */
  readonly apiKinds: readonly FrameKind[];
  /** Each group's kinds: they share one rate bucket and one hold count, and are acted on in arrival order. */
  readonly groups: Readonly<Record<string, readonly string[]>>;
  /** The hold bound of a kind at the quiet its receiver waits (R20): what `holdLimit` gives. */
  readonly holdLimits: readonly { readonly kind: string; readonly silenceMs: number; readonly limit: number }[];
  readonly valid: readonly Record<string, unknown>[];
  readonly invalid: readonly Record<string, unknown>[];
  /** What an older harness sends: the website takes it, this side never writes it (console-live-fields R9). */
  readonly legacy: readonly Record<string, unknown>[];
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-channel-vectors.json'), 'utf8'),
) as Vectors;

const CHANNEL_KINDS = ['ch_action', 'ch_ack', 'ch_reply', 'ch_list', 'ch_event', 'ch_delta'];
const API_KINDS = ['api_req', 'api_cancel', 'api_res', 'api_end'];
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
    // The whole order, once: every other test finds a kind by its name.
    expect(FRAME_KINDS.map((each) => each.kind)).toEqual([
      'open',
      'heartbeat',
      'bye',
      'caps',
      'heartbeat_ack',
      'telemetry',
      ...CHANNEL_KINDS,
      // An application's own API (the Part 2 list S1): after the channel kinds, so the kinds counted from the end stay.
      ...API_KINDS,
      'file_req',
      'file_info',
      'host_bye',
      'apps',
      'app_job',
      'app_req',
      'app_res',
      // The web plan direct-uploads.md R3 (`up_part` before it until 2026-12-09, `amend-sdk`).
      'up_s3',
      // docs/plans/archive/cloud-connect-all.md R12, pinned in cloud-switches.test.ts.
      'switches',
      // cloud-relay.md, Telemetry: the page's word that it reads a sample's others.
      'reads',
      // upload-10mb-failure instrumentation: the page's trace, logged by the host.
      'trace',
      'again',
      'recent',
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it("holds the shared file's two application kinds exactly, last (docs/plans/archive/applications.md R62)", () => {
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

  it("holds the shared file's trace kind exactly (upload-10mb-failure instrumentation)", () => {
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
    expect(kindOf('trace')).toEqual({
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
      kind: kindOf('trace'),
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

  it("holds the shared file's again kind exactly, last, in a console session alone (the web plan live-resilience R18)", () => {
    const again = kindOf('again');
    expect([again]).toEqual(VECTORS.againKinds);
    const asked = { k: 'again', missing: [0, 5], after: 9 };
    expect(readTabFrame(Buffer.from(JSON.stringify(asked)))).toEqual({
      ok: true,
      frame: { kind: 'again', missing: [0, 5], after: 9 },
      kind: again,
    });
    expect(readTabFrame(Buffer.from(JSON.stringify(asked)), 'inference')).toEqual({ ok: false, why: 'unknown-kind' });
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
    expect(kindOf('reads')).toEqual({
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

  it("with Cloud Connect 4's two kinds, Cloud Connect 5's host_bye, the console's two, the applications' two, the upload's one, the switches' one, reads, trace and again makes 4.63 frames a second from the tab and 11.99 from the host, inside 12", () => {
    // The kinds of a group share one bucket, so a group's rate is counted once (the Part 2 list S1).
    const rate = (direction: string): number =>
      FRAME_KINDS.filter(
        (each, at) =>
          each.direction === direction &&
          FRAME_KINDS.findIndex((other) => (other.group ?? other.kind) === (each.group ?? each.kind)) === at,
      ).reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    // 3.28 until an `app_req` every 30 s (applications R62): 3.32; an `up_s3` a second (direct-uploads R3): 4.32; a
    // `reads` a minute (cloud-relay.md, Telemetry): 4.33; a `trace` every 10 s (upload-10mb-failure instrumentation):
    // 4.43. An `up_part` every 0.25 s (R80) added 4 until it was retired on 2026-12-09.
    // An `again` every 5 s (the web plan live-resilience R18): 4.63.
    expect(rate('tab>host')).toBeCloseTo(4.6333333333, 9);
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

/**
 * The registry as it was before an application's own API (read from the code at cdad69a3b, the commit before the four kinds
 * were added): a released website or host knows these 24 kinds by exactly these entries. Held as a literal, so a change
 * to one is a change to this file, said so.
 */
const BEFORE_API: readonly FrameKind[] = [
  {
    kind: 'open',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 60,
    maxBytes: 2000,
    whenFull: 'close',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'heartbeat',
    direction: 'tab>host',
    burst: 3,
    everySeconds: 20,
    maxBytes: 2000,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'bye',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 60,
    maxBytes: 64,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'caps',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 60,
    maxBytes: 256,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'heartbeat_ack',
    direction: 'host>tab',
    burst: 3,
    everySeconds: 20,
    maxBytes: 64,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'telemetry',
    direction: 'host>tab',
    burst: 3,
    everySeconds: 10,
    maxBytes: 3000,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_action',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 69632,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'ch_ack',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 5,
    maxBytes: 1024,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'ch_reply',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 1024,
    whenFull: 'close',
    roles: null,
  },
  {
    kind: 'ch_list',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 2,
    maxBytes: 122880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_event',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 122880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_delta',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 16384,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'file_req',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 1,
    maxBytes: 1024,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'file_info',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 1,
    maxBytes: 61440,
    whenFull: 'close',
    roles: null,
  },
  {
    kind: 'host_bye',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 60,
    maxBytes: 64,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'apps',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 60,
    maxBytes: 3000,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'app_job',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 4,
    maxBytes: 256,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'app_req',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 30,
    maxBytes: 512,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
  {
    kind: 'app_res',
    direction: 'host>tab',
    burst: 5,
    everySeconds: 30,
    maxBytes: 3000,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'up_s3',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 1,
    maxBytes: 2048,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
  {
    kind: 'switches',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 120,
    maxBytes: 256,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'reads',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 60,
    maxBytes: 512,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'trace',
    direction: 'tab>host',
    burst: 2,
    everySeconds: 10,
    maxBytes: 2048,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
  {
    kind: 'again',
    direction: 'tab>host',
    burst: 3,
    everySeconds: 5,
    maxBytes: 512,
    whenFull: 'drop-oldest',
    roles: ['owner', 'operator'],
  },
];

describe("the registry with an application's own API (the Part 2 list S1, S-a, S-d, S-e, S-h)", () => {
  const entry = (name: string): FrameKind => {
    const found = kindOf(name);
    if (found === undefined) throw new Error(`${name} is not registered`);
    return found;
  };
  const inGroup = (name: string): string => entry(name).group ?? name;

  it("holds the old kinds' entries as they were, but the roles of app_req and the group of ch_action and ch_event", () => {
    const now = FRAME_KINDS.filter((each) => !API_KINDS.includes(each.kind) && each.kind !== 'recent');
    const expected = BEFORE_API.map((each) => {
      if (each.kind === 'app_req') return { ...each, roles: ['owner', 'operator'] };
      if (each.kind === 'ch_action') return { ...each, group: 'act' };
      if (each.kind === 'ch_event') return { ...each, group: 'ev' };
      if (each.kind === 'telemetry') return { ...each, group: 'sample' };
      return each;
    });
    expect(BEFORE_API).toHaveLength(24);
    expect(now).toStrictEqual(expected);
  });

  it("holds the shared file's four kinds exactly, after the channel kinds: a group each and, on the host's two, a queue of 8", () => {
    const added = FRAME_KINDS.filter((each) => API_KINDS.includes(each.kind));
    expect(added).toStrictEqual(VECTORS.apiKinds);
    expect(
      FRAME_KINDS.slice(6 + CHANNEL_KINDS.length, 6 + CHANNEL_KINDS.length + API_KINDS.length).map((each) => each.kind),
    ).toEqual(API_KINDS);
    expect(added.map((each) => [each.kind, each.direction, each.group, each.queue])).toEqual([
      ['api_req', 'tab>host', 'act', undefined],
      ['api_cancel', 'tab>host', 'act', undefined],
      ['api_res', 'host>tab', 'ev', 8],
      ['api_end', 'host>tab', 'ev', 8],
    ]);
  });

  it("opens app_req to the operator as well, the shared file's entry too: what an operator may ask is not the registry's", () => {
    expect(entry('app_req').roles).toEqual(['owner', 'operator']);
    expect(VECTORS.appRequestKinds.find((each) => each.kind === 'app_req')?.roles).toEqual(['owner', 'operator']);
    expect(entry('up_s3').roles).toEqual(['owner']);
  });

  it("puts each group's kinds where the shared file says, and no kind in two", () => {
    const grouped = FRAME_KINDS.filter((each) => each.group !== undefined).reduce<Record<string, string[]>>(
      (all, each) => ({ ...all, [each.group as string]: [...(all[each.group as string] ?? []), each.kind] }),
      {},
    );
    // The shared file's two groups, and the host's own `sample` (fleet-readings: `telemetry` with `recent`).
    expect(grouped).toEqual({ ...VECTORS.groups, sample: ['telemetry', 'recent'] });
    expect(Object.keys(VECTORS.groups)).toEqual(['act', 'ev']);
  });

  it('has the same direction, burst and rate in every kind of a group, and reports a group whose kinds differ', () => {
    const planted = (patch: Partial<FrameKind>): FrameKind[] =>
      FRAME_KINDS.map((each) => (each.kind === 'api_cancel' ? { ...each, ...patch } : each));
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
    expect(registryProblems(planted({ burst: 3 }))).toEqual(['the group act has kinds of different burst']);
    expect(registryProblems(planted({ everySeconds: 1 }))).toEqual(['the group act has kinds of different rate']);
    expect(registryProblems(planted({ direction: 'host>tab', roles: null }))).toEqual([
      'the group act has kinds of different direction',
    ]);
  });

  it('counts a group once in its direction, as it is one bucket: without the group the host>tab kinds are over 12', () => {
    const ungrouped = FRAME_KINDS.map(
      (each) => Object.fromEntries(Object.entries(each).filter(([key]) => key !== 'group')) as unknown as FrameKind,
    );
    expect(registryProblems(ungrouped).filter((each) => each.startsWith('the host>tab kinds add up to'))).toHaveLength(
      1,
    );
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('is over one AppSync event once sealed or over 3 KB once padded by its own size, and the API kinds state theirs', () => {
    const big = { ...entry('api_res'), maxBytes: 200_000 };
    expect(registryProblems(FRAME_KINDS.map((each) => (each.kind === 'api_res' ? big : each)))).toEqual([
      'api_res is over one AppSync event once sealed',
    ]);
    // api_req is 40,960 bytes, past project 2's 3 KB, and is no problem: it names its own size like the channel kinds.
    expect(entry('api_req').maxBytes).toBeGreaterThan(3_072);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
    // Without its own size stated, the same kind is over 3 KB once padded: the check is live for it.
    const unnamed = { ...entry('api_req'), kind: 'api_req_unsized' };
    expect(registryProblems([...FRAME_KINDS, unnamed])).toEqual(['api_req_unsized is over 3 KB once padded']);
  });

  it.each(VECTORS.holdLimits.map((each) => [`${each.kind} at ${String(each.silenceMs)} ms`, each] as const))(
    'bounds the hold of %s at the shared file’s figure, burst + tolerance + what its rate allows in the quiet',
    (_name, { kind, silenceMs, limit }) => {
      expect(holdLimit(entry(kind), silenceMs)).toBe(limit);
    },
  );

  it('gives every kind of a group the one hold bound, so one count of the group is one bound for each', () => {
    const limits = (names: readonly string[], silenceMs: number): number[] =>
      names.map((name) => holdLimit(entry(name), silenceMs));
    expect(new Set(limits(['ch_action', 'api_req', 'api_cancel'], 150_000))).toEqual(new Set([303]));
    expect(new Set(limits(['ch_event', 'api_res', 'api_end'], 90_000))).toEqual(new Set([365]));
  });

  it('shares one rate bucket among the kinds of a group: any of them spends the burst and the tolerance, then one a period', () => {
    const receiver = new KindRates(RECEIVE_TOLERANCE);
    const sender = new KindRates();
    const mix = ['ch_action', 'api_req', 'api_cancel', 'ch_action', 'api_req'];
    expect(mix.map((name) => receiver.admit(entry(name), 0))).toEqual([true, true, true, false, false]);
    expect(mix.map((name) => sender.admit(entry(name), 0))).toEqual([true, true, false, false, false]);
    expect([receiver.admit(entry('api_cancel'), 499), receiver.admit(entry('api_cancel'), 500)]).toEqual([false, true]);
    // Waiting for one kind's turn is waiting for the group's.
    expect(sender.waitMs(entry('api_cancel'), 0)).toBe(sender.waitMs(entry('ch_action'), 0));
    expect(sender.waitMs(entry('api_req'), 0)).toBe(500);
  });

  it('keeps a bucket of its own for a kind of no group and for each group, one group never spending another’s', () => {
    const receiver = new KindRates(RECEIVE_TOLERANCE);
    ['ch_action', 'api_req', 'api_cancel'].forEach((name) => receiver.admit(entry(name), 0));
    expect(receiver.admit(entry('ch_ack'), 0)).toBe(true);
    expect(receiver.admit(entry('file_req'), 0)).toBe(true);
    const events = ['ch_event', 'api_res', 'api_end', 'ch_event', 'api_end', 'api_res'];
    expect(events.map((name) => receiver.admit(entry(name), 0))).toEqual([true, true, true, true, true, false]);
    expect(receiver.admit(entry('ch_delta'), 0)).toBe(true);
    expect(inGroup('ch_delta')).toBe('ch_delta');
  });

  it('knows no API kind in an inference session: it drops one as unknown, never reading it', () => {
    const frames = [
      { k: 'api_req', id: 'r1', method: 'GET', target: '/v1/health' },
      { k: 'api_cancel', id: 'r1' },
      { k: 'api_res', id: 'r1', part: 0, parts: 1, status: 200, text: '' },
      { k: 'api_end', id: 'r1', count: 1 },
    ];
    frames.forEach((frame) => {
      expect(readTabFrame(Buffer.from(JSON.stringify(frame)), 'inference'), frame.k).toEqual({
        ok: false,
        why: 'unknown-kind',
      });
    });
    expect(INFERENCE_SESSION_KINDS.some((each) => API_KINDS.includes(each.kind))).toBe(false);
  });

  it('reads an api_req and an api_cancel from the tab and drops an api_res or api_end sent by it as the wrong direction', () => {
    const read = (value: unknown): ReturnType<typeof readTabFrame> => readTabFrame(Buffer.from(JSON.stringify(value)));
    expect(read({ k: 'api_req', id: 'r1', method: 'GET', target: '/v1/health' })).toEqual({
      ok: true,
      frame: { kind: 'api_req', request: { id: 'r1', method: 'GET', target: '/v1/health' } },
      kind: entry('api_req'),
    });
    expect(read({ k: 'api_cancel', id: 'r1' })).toEqual({
      ok: true,
      frame: { kind: 'api_cancel', id: 'r1' },
      kind: entry('api_cancel'),
    });
    expect(read({ k: 'api_res', id: 'r1', part: 0, parts: 1, status: 200, text: '' })).toEqual({
      ok: false,
      why: 'wrong-direction',
    });
    expect(read({ k: 'api_end', id: 'r1', count: 0 })).toEqual({ ok: false, why: 'wrong-direction' });
  });
});

describe('a host before the API, whose registry is the 24 kinds frozen above (the Part 2 list T3: frozen old registry)', () => {
  /**
   * What a reader of the frozen registry decides on a frame's kind: the first steps of `readTabFrame` as it was at
   * cdad69a3b, a kind it does not hold being unknown, one of the host's sent by a tab the wrong direction.
   */
  const oldDecides = (name: string): 'unknown-kind' | 'wrong-direction' | 'known' => {
    const found = BEFORE_API.find((each) => each.kind === name);
    if (found === undefined) return 'unknown-kind';
    return found.direction === 'tab>host' ? 'known' : 'wrong-direction';
  };
  const readNew = (name: string): ReturnType<typeof readTabFrame> =>
    readTabFrame(Buffer.from(JSON.stringify({ k: name })));

  it('drops each of the four API kinds as an unknown kind, as it drops any kind it does not know: a count, no close', () => {
    ['api_req', 'api_cancel', 'api_res', 'api_end', 'nonsense'].forEach((name) => {
      expect(oldDecides(name), name).toBe('unknown-kind');
    });
  });

  it('is the real reader’s own decision for each of the 24 old kinds, so the copy above says what the old reader said', () => {
    BEFORE_API.forEach((each) => {
      const real = readNew(each.kind);
      if (each.direction === 'host>tab') expect(real, each.kind).toEqual({ ok: false, why: 'wrong-direction' });
      else expect(real.ok || real.why !== 'unknown-kind', each.kind).toBe(true);
      expect(oldDecides(each.kind), each.kind).toBe(each.direction === 'host>tab' ? 'wrong-direction' : 'known');
    });
    // The reader as it is knows the four, which the frozen one does not: that is the whole of the difference.
    expect(['api_req', 'api_cancel'].map((name) => readNew(name))).toEqual([
      { ok: false, why: 'malformed' },
      { ok: false, why: 'malformed' },
    ]);
    expect(['api_res', 'api_end'].map((name) => readNew(name))).toEqual([
      { ok: false, why: 'wrong-direction' },
      { ok: false, why: 'wrong-direction' },
    ]);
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

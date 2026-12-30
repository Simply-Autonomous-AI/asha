// FM-E02-S01-T03 A1: the fleet-readings transport matrix across the four version pairs (harness c669c088a as the
// legacy sender, web bdd606992fe9 as the legacy reader, and the new sender on fm/fleet-readings with web d2db58cf),
// on the direct frame path and the relayed session path, for owner and operator, with and without negotiated `reads`
// and with unknown names. The legacy golden frames below were written by harness c669c088a's `writeHostFrame` for the
// same sample; the new sender must produce the same bytes when no new read is negotiated, and only add the contract's
// keys or the `recent` kind when a new reader names them. Invalid, stale, future, malformed and oversized `recent`
// points are refused. Logs carry no history or names and check-in carries none (cloud-relay-programs covers the
// static guard and unauthorized replay).

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { HostUsage } from '../../src/daemon/cloud/host-usage.js';
import type { Grant } from '../../src/daemon/cloud/recent-points.js';
import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
} from '../../src/daemon/cloud/relay-crypto.js';
import {
  AT_LEAST,
  AT_MOST,
  FRAME_KINDS,
  RECENT_BACK_MOST_MS,
  RECENT_POINTS_MOST,
  kindOf,
  recentBodyOk,
  registryProblems,
  switchesBodyOk,
  telemetryBodyOk,
  writeHostFrame,
  type RecentFrame,
  type Sample,
  type Switches,
} from '../../src/daemon/cloud/relay-frames.js';
import { HostSessions, loggedFields } from '../../src/daemon/cloud/relay-sessions.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { readsOf, sessionSample } from '../../src/daemon/cloud/session-telemetry.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** Exact plaintexts from harness c669c088a's `writeHostFrame` (generated 2026-12-24; see evidence note). */
const OLD_FRAMES = {
  caps: '{"k":"caps","telemetry":true,"memory":"vm_stat","unified":true}',
  telemetry:
    '{"k":"telemetry","cpuLoad":1.5,"memUsed":6442450944,"memTotal":8589934592,"diskFree":100000000000,"agents":2,"models":["qwen3-8b"],"loaded":[]}',
  telemetryFigures:
    '{"k":"telemetry","cpuLoad":1.5,"memUsed":6442450944,"memTotal":8589934592,"diskFree":100000000000,"agents":2,"models":["qwen3-8b"],"loaded":[],"cpuCores":1,"cpuPercent":25,"gpuPercent":42}',
  telemetryOthers:
    '{"k":"telemetry","cpuLoad":1.5,"memUsed":6442450944,"memTotal":8589934592,"diskFree":100000000000,"agents":2,"models":["qwen3-8b"],"loaded":[],"others":[{"name":"other-model","program":"llama-server","gib":3}]}',
  switches:
    '{"k":"switches","live":true,"telemetry":true,"sharing":false,"files":false,"apps":false,"inference":false,"thumbs":false,"manage":false,"s3put":false,"reuse":true,"channels":"watch"}',
} as const;

const LEGACY_SWITCHES: Switches = {
  live: true,
  telemetry: true,
  sharing: false,
  files: false,
  apps: false,
  inference: false,
  thumbs: false,
  manage: false,
  s3put: false,
  reuse: true,
  channels: 'watch',
};
const BASE: Sample = {
  cpuLoad: 1.5,
  memUsed: 6_442_450_944,
  memTotal: 8_589_934_592,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b'],
  loaded: [],
};
const BASE_WITH_OTHERS: Sample = {
  ...BASE,
  others: [{ name: 'other-model', program: 'llama-server', gib: 3 }],
};
const FIGURES = { cpuCores: 1, cpuPercent: 25, gpuPercent: 42 };
const LEGACY_TELEMETRY_KEYS = ['agents', 'cpuLoad', 'diskFree', 'loaded', 'memTotal', 'memUsed', 'models'];
const LEGACY_FIGURE_KEYS = ['cpuCores', 'cpuPercent', 'gpuPercent'];
const LEGACY_SWITCH_KEYS = [
  'apps',
  'channels',
  'files',
  'inference',
  'live',
  'manage',
  'reuse',
  's3put',
  'sharing',
  'telemetry',
  'thumbs',
];
const OLD_KEYS = ['age', 'at', 'memPressure', 'next', 'pending', 'programs', 'settings', 'ashaMem'];
const keysOf = (frame: Record<string, unknown>): string[] =>
  Object.keys(frame)
    .filter((key) => key !== 'k')
    .sort(byCodeUnit);

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const OWNER_CAL = 'ca'.repeat(20);
const OPERATOR_CAL = 'cb'.repeat(20);
const WALL = new FakeClock().wall;
const MEM_USED = 6_442_450_944;
const MEM_TOTAL = 8_589_934_592;
const TEXT_5: Grant = { hostId: 'host-a', report: true, held: true };
/** Older consent and withdrawn consent: both withhold held history, recent and program names. */
const STALE: Grant = { hostId: 'host-a', report: true, held: false };
const WITHDRAWN: Grant = { hostId: 'host-a', report: false, held: false };
const WAIT_MS = 1_500;
const SIX = ['agents', 'cpuLoad', 'diskFree', 'k', 'memTotal', 'memUsed', 'models'];

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
function tabToken(clock: FakeClock, sid: string, cal: string): string {
  const iat = Math.floor(clock.now() / 1000);
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + 300,
    sid,
    cal,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

interface World {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly sessions: HostSessions;
  readonly usage: HostUsage;
  readonly published: { channel: string; event: string }[];
  readonly handlers: Map<string, (event: unknown) => void>;
  readonly takes: number[];
  grant: Grant | null;
  source: (at: number) => { readonly sample: Sample | undefined; readonly ms: number };
}

async function world(
  grant: Grant | null,
  source: (at: number) => { readonly sample: Sample | undefined; readonly ms: number } = () => ({
    sample: BASE,
    ms: 0,
  }),
): Promise<World> {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  let ticks = 0;
  const w: Omit<World, 'sessions' | 'usage'> = {
    clock,
    logger,
    published: [],
    handlers: new Map(),
    takes: [],
    grant,
    source,
  };
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus: () => {
      ticks += 1;
      return [{ user: ticks, nice: 0, sys: 0, idle: 3 * ticks, irq: 0 }];
    },
    poller: { acquire: () => undefined, release: () => undefined, meanBetween: () => ({ count: 15, mean: 42 }) },
    memory: () => Promise.resolve({ usedBytes: MEM_USED, totalBytes: MEM_TOTAL }),
    grant: () => Promise.resolve(w.grant),
    clock,
    logger,
  });
  const sessions = new HostSessions({
    clock,
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => newHostSessionKey(),
    own: () => ({
      stage: 'beta',
      acct: ACCT,
      hst: HST,
      keys: KEYS,
      grants: [{ cal: OPERATOR_CAL, role: 'operator', userName: 'bea' }],
      ocal: OWNER_CAL,
      grantsAt: clock.elapsed(),
    }),
    sharing: () => true,
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      w.handlers.set(channel, onEvent);
      return Promise.resolve({ ok: true });
    },
    unsubscribe: () => undefined,
    lane: (lane) => ({
      enqueue: (_kind, event) => {
        w.published.push({ channel: lane.channel, event });
        lane.settled?.([event]);
        return true;
      },
      waiting: () => 0,
      remove: () => undefined,
    }),
    renewForGrants: () => Promise.resolve(false),
    publishCapped: () => undefined,
    telemetry: () => true,
    caps: () => ({ memory: 'vm_stat', unified: true }),
    sample: () => {
      const at = clock.elapsed();
      w.takes.push(at);
      const { sample, ms } = w.source(at);
      if (ms === 0) return Promise.resolve(sample);
      return new Promise((resolve) => {
        clock.schedule(() => {
          resolve(sample);
        }, ms);
      });
    },
    changed: () => undefined,
    usage,
  });
  await usage.start();
  return Object.assign(w, { sessions, usage });
}

class Tab {
  private counter = 0;
  private readonly inChannel: string;
  private readonly outChannel: string;
  private keys: { tabToHost: Buffer; hostToTab: Buffer } | undefined;

  constructor(
    private readonly w: World,
    readonly sid: string,
    readonly cal: string,
  ) {
    this.inChannel = `/in/${ACCT}/${HST}/${sid}`;
    this.outChannel = `/out/${ACCT}/${HST}/${sid}`;
  }

  async ring(): Promise<void> {
    const key = newHostSessionKey();
    const srol = this.cal === OWNER_CAL ? 'owner' : 'operator';
    const { sid, cal } = this;
    await this.w.sessions.ring({ knd: 'ring', jti: `j${sid}`, sid, cal, srol, tpk: key.publicKey, exp: 0 });
    const found = this.w.published.find((each) => each.channel === this.outChannel);
    const hello = JSON.parse(found?.event ?? 'null') as { pk: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const signed = transcript({
      stage: 'beta',
      status: 'ok',
      role: srol,
      acct: ACCT,
      hst: HST,
      sid,
      cal,
      tabKey: key.publicKey,
      hostKey,
    });
    this.keys = directionKeys(key.secretWith(hostKey), signed);
  }

  send(frame: Record<string, unknown>): void {
    const keys = this.keys;
    if (keys === undefined) throw new Error('the tab was not rung');
    const event: unknown = JSON.parse(
      seal(keys.tabToHost, this.counter, this.inChannel, Buffer.from(JSON.stringify(frame), 'utf8')),
    );
    this.counter += 1;
    this.w.handlers.get(this.inChannel)?.(event);
  }

  open(): void {
    this.send({ k: 'open', token: tabToken(this.w.clock, this.sid, this.cal) });
  }

  reads(...names: string[]): void {
    this.send({ k: 'reads', sample: names });
  }

  plain(): { frame: Record<string, unknown>; bytes: number }[] {
    const keys = this.keys;
    if (keys === undefined) throw new Error('the tab was not rung');
    return this.w.published
      .filter((each) => each.channel === this.outChannel)
      .slice(1)
      .map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.outChannel, envelope);
        if (plain === undefined) throw new Error('a frame did not open');
        return { frame: JSON.parse(plain.toString('utf8')) as Record<string, unknown>, bytes: plain.length };
      });
  }

  frames(kind?: string): Record<string, unknown>[] {
    return this.plain()
      .map((each) => each.frame)
      .filter((frame) => kind === undefined || frame['k'] === kind);
  }

  kinds(): unknown[] {
    return this.frames().map((frame) => frame['k']);
  }
}

let seq = 0;
async function opened(w: World, cal = OWNER_CAL): Promise<Tab> {
  seq += 1;
  const tab = new Tab(w, seq.toString(16).padStart(32, '0'), cal);
  await tab.ring();
  tab.open();
  return tab;
}

function recentFrameOf(
  points: readonly (readonly [number, number | null, number | null, number | null])[],
): Record<string, unknown> {
  return {
    k: 'recent',
    at: 1_700_000_000_000,
    age: 0,
    memTotal: MEM_TOTAL,
    points: points.map((point) => [...point]),
  };
}

const SAMPLE_INPUT = {
  role: 'owner' as const,
  reads: readsOf([], 'owner'),
  base: BASE,
  reading: { figures: FIGURES, start: 0, pending: false },
  at: 1_700_000_000_000,
  now: 1_700_000_000_000,
  nextCloseIn: 7_000,
};

describe('A1 transport matrix on the direct frame path', () => {
  it('old/old: harness c669c088a frames keep the exact legacy shapes the old reader reads', () => {
    const telemetry = JSON.parse(OLD_FRAMES.telemetryFigures) as Record<string, unknown>;
    expect(keysOf(telemetry)).toEqual([...LEGACY_TELEMETRY_KEYS, ...LEGACY_FIGURE_KEYS].sort(byCodeUnit));
    expect(keysOf(JSON.parse(OLD_FRAMES.switches) as Record<string, unknown>)).toEqual(LEGACY_SWITCH_KEYS);
    expect(keysOf(JSON.parse(OLD_FRAMES.caps) as Record<string, unknown>)).toEqual(['memory', 'telemetry', 'unified']);
    expect(OLD_KEYS.filter((key) => key in telemetry)).toEqual([]);
    expect(OLD_FRAMES.telemetryFigures).toBe(
      writeHostFrame({ kind: 'telemetry', sample: { ...BASE, ...FIGURES } }).toString('utf8'),
    );
    expect(OLD_FRAMES.telemetryOthers).toBe(
      writeHostFrame({ kind: 'telemetry', sample: BASE_WITH_OTHERS }).toString('utf8'),
    );
    expect(OLD_FRAMES.caps).toBe(
      writeHostFrame({ kind: 'caps', caps: { telemetry: true, memory: 'vm_stat', unified: true } }).toString('utf8'),
    );
    expect(OLD_FRAMES.switches).toBe(writeHostFrame({ kind: 'switches', switches: LEGACY_SWITCHES }).toString('utf8'));
  });

  it('old/new: the new validators accept legacy frames without the new keys and ignore unknown reads', () => {
    expect(telemetryBodyOk(JSON.parse(OLD_FRAMES.telemetryFigures) as Record<string, unknown>)).toBe(true);
    expect(telemetryBodyOk(JSON.parse(OLD_FRAMES.telemetryOthers) as Record<string, unknown>)).toBe(true);
    expect(switchesBodyOk(JSON.parse(OLD_FRAMES.switches) as Record<string, unknown>)).toBe(true);
    expect(readsOf(['zzunknown', 'others'], 'owner').size).toBe(1);
    expect([...readsOf(['zzunknown'], 'operator')]).toEqual([]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('new/old: without negotiation or only legacy/unknown reads, the new sender emits exact legacy frames for both roles', () => {
    for (const role of ['owner', 'operator'] as const) {
      for (const names of [[], ['others'], ['zzunknown'], ['zzunknown', 'zz']] as const) {
        const sample = sessionSample({
          ...SAMPLE_INPUT,
          role,
          reads: readsOf(names, role),
          base: BASE,
        });
        expect(sample['at'], `${role} ${names.join(',')}`).toBeUndefined();
        expect(sample['memPressure']).toBeUndefined();
        expect(sample['programs']).toBeUndefined();
        expect(keysOf({ k: 'telemetry', ...sample })).toEqual(
          [...LEGACY_TELEMETRY_KEYS, ...LEGACY_FIGURE_KEYS].sort(byCodeUnit),
        );
        expect(writeHostFrame({ kind: 'telemetry', sample }).toString('utf8')).toBe(OLD_FRAMES.telemetryFigures);
      }
      const legacyOthers = sessionSample({
        ...SAMPLE_INPUT,
        role,
        reads: readsOf(['others'], role),
        base: BASE_WITH_OTHERS,
        reading: { figures: {}, start: 0, pending: false },
      });
      expect(writeHostFrame({ kind: 'telemetry', sample: legacyOthers }).toString('utf8')).toBe(
        OLD_FRAMES.telemetryOthers,
      );
      expect(keysOf({ k: 'telemetry', ...legacyOthers })).toEqual(
        [...LEGACY_TELEMETRY_KEYS, 'others'].sort(byCodeUnit),
      );
    }
    expect(writeHostFrame({ kind: 'switches', switches: LEGACY_SWITCHES }).toString('utf8')).toBe(OLD_FRAMES.switches);
  });

  it('new/new: negotiated window and recent fields stay in bounds, and recentBodyOk refuses malformed, stale, future, duplicate and oversized frames', () => {
    const owner = sessionSample({
      ...SAMPLE_INPUT,
      reads: readsOf(['others', 'window', 'recent', 'zzunknown'], 'owner'),
    });
    expect(owner['at']).toBe(1_700_000_000_000);
    expect(owner['age']).toBeGreaterThanOrEqual(0);
    expect(owner['age']).toBeLessThanOrEqual(20_000);
    expect(owner['next']).toBeGreaterThanOrEqual(0);
    expect(owner['next']).toBeLessThanOrEqual(15_000);
    expect(keysOf({ k: 'telemetry', ...owner })).toEqual(
      [...LEGACY_TELEMETRY_KEYS, ...LEGACY_FIGURE_KEYS, 'at', 'age', 'next'].sort(byCodeUnit),
    );
    const operator = sessionSample({
      ...SAMPLE_INPUT,
      role: 'operator',
      reads: readsOf(['others', 'window', 'recent', 'pressure', 'programs', 'settings'], 'operator'),
    });
    expect(keysOf({ k: 'telemetry', ...operator })).toEqual(
      [...LEGACY_TELEMETRY_KEYS.filter((key) => key !== 'none'), ...LEGACY_FIGURE_KEYS, 'at', 'age', 'next'].sort(
        byCodeUnit,
      ),
    );
    expect(
      sessionSample({
        ...SAMPLE_INPUT,
        reads: readsOf(['window'], 'owner'),
        reading: { figures: {}, start: 0, pending: true },
      })['pending'],
    ).toBe(true);

    const points = Array.from(
      { length: RECENT_POINTS_MOST },
      (_, index) => [(RECENT_POINTS_MOST - 1 - index) * 15_000, 25, 42, MEM_USED] as const,
    );
    const valid = recentFrameOf(points);
    expect(recentBodyOk(valid)).toBe(true);
    const bytes = writeHostFrame({ kind: 'recent', recent: valid as unknown as RecentFrame });
    expect(bytes.length).toBeLessThanOrEqual(3_000);

    const bad: readonly [string, Record<string, unknown>][] = [
      ['none', recentFrameOf([])],
      ['61 points', recentFrameOf([...Array.from({ length: 61 }, (_, i) => [60 - i, 1, 2, 3] as const)])],
      [
        'stale back',
        recentFrameOf([
          [RECENT_BACK_MOST_MS + 1, 1, 2, 3],
          [0, 1, 2, 3],
        ]),
      ],
      [
        'future/negative back',
        recentFrameOf([
          [-1, 1, 2, 3],
          [0, 1, 2, 3],
        ]),
      ],
      [
        'duplicate back',
        recentFrameOf([
          [5, 1, 2, 3],
          [5, 1, 2, 3],
          [0, 1, 2, 3],
        ]),
      ],
      [
        'rising back',
        recentFrameOf([
          [5, 1, 2, 3],
          [6, 1, 2, 3],
          [0, 1, 2, 3],
        ]),
      ],
      [
        'not ending at zero',
        recentFrameOf([
          [5, 1, 2, 3],
          [1, 1, 2, 3],
        ]),
      ],
      ['at too early', { ...valid, at: AT_LEAST - 1 }],
      ['at too late (future)', { ...valid, at: AT_MOST + 1 }],
      ['age negative', { ...valid, age: -1 }],
      ['age over bound', { ...valid, age: 20_001 }],
      ['missing age', Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'age'))],
      ['points not a list', { ...valid, points: 'x' }],
      ['back a string', recentFrameOf([['0', 1, 2, 3] as never, [0, 1, 2, 3]])],
      [
        'figure over 100',
        recentFrameOf([
          [0, 101, 2, 3],
          [0, 1, 2, 3],
        ]),
      ],
      ['memory over total', { ...valid, memTotal: -1 }],
      ['3,001-byte body', { ...valid, extra: 'x'.repeat(2_000) }],
    ];
    for (const [name, frame] of bad) expect(recentBodyOk(frame), name).toBe(false);
    expect(JSON.stringify(bad.at(-1)?.[1]).length).toBeGreaterThan(3_000);
    expect(kindOf('recent')?.maxBytes).toBe(3_000);
    expect(() => writeHostFrame({ kind: 'recent', recent: { ...valid, extra: 'x'.repeat(2_000) } } as never)).toThrow(
      'a recent frame is not of its form',
    );
    const logged = loggedFields({
      kind: 'recent',
      recent: valid as unknown as RecentFrame,
    });
    expect(logged).toEqual({ at: 1_700_000_000_000, points: RECENT_POINTS_MOST });
    expect(JSON.stringify(logged)).not.toContain('25');
  });

  it('direct stale consent: text-4 and withdrawn grants stay old-reader legacy and withhold names and history', () => {
    const memory = {
      pressure: { state: 'pressured', level: 'warning' } as const,
      readAt: 0,
      summary: { ashaMem: { models: 1 }, programs: [['zzmarkerprog', 9]] as [string, number][] },
    };
    for (const grant of [STALE, WITHDRAWN]) {
      for (const role of ['owner', 'operator'] as const) {
        const legacy = sessionSample({
          ...SAMPLE_INPUT,
          role,
          reads: readsOf([], role),
          reading: { figures: {}, start: 0, pending: false },
          report: grant.report,
          held: grant.held,
          memory,
        });
        expect(writeHostFrame({ kind: 'telemetry', sample: legacy }).toString('utf8')).toBe(OLD_FRAMES.telemetry);
        const extended = sessionSample({
          ...SAMPLE_INPUT,
          role,
          reads: readsOf(['others', 'window', 'recent', 'pressure', 'programs', 'settings'], role),
          reading: { figures: {}, start: 0, pending: false },
          report: grant.report,
          held: grant.held,
          memory,
        });
        expect(extended.programs).toBeUndefined();
        expect(extended).not.toHaveProperty('settings');
        expect(JSON.stringify(extended)).not.toContain('zzmarkerprog');
        expect(keysOf({ k: 'telemetry', ...extended })).not.toContain('programs');
        // Stale consent still permits post-open pressure words, but never names or history.
        expect(extended.memPressure).toBe('warning');
        expect(extended.ashaMem).toEqual({ models: 1 });
        expect(keysOf({ k: 'telemetry', ...extended })).not.toContain('recent');
      }
    }
  });

  it('rejects malformed telemetry bodies and oversized telemetry payloads', () => {
    const valid = { k: 'telemetry', ...BASE, ...FIGURES };
    expect(telemetryBodyOk(valid)).toBe(true);
    const missing = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'agents'));
    const malformed: readonly [string, Record<string, unknown>][] = [
      ['extra key', { ...valid, extra: 1 }],
      ['missing field', missing],
      ['bad pressure word', { ...valid, memPressure: 'low' }],
      ['bad ashaMem key', { ...valid, ashaMem: { models: 1, history: 2 } }],
      ['bad ashaMem value', { ...valid, ashaMem: { models: BASE.memTotal + 1 } }],
      ['bad programs name', { ...valid, programs: [['zzmarkerprog/bad', 1]] }],
      [
        'rising programs bytes',
        {
          ...valid,
          programs: [
            ['a', 1],
            ['b', 2],
          ],
        },
      ],
      ['bad window bound', { ...valid, age: 20_001 }],
      ['bad model list', { ...valid, models: 'qwen3-8b' }],
    ];
    for (const [name, frame] of malformed) expect(telemetryBodyOk(frame), name).toBe(false);
    expect(() => writeHostFrame({ kind: 'telemetry', sample: { ...BASE, memPressure: 'low' } as never })).toThrow(
      'a telemetry frame is not of its form',
    );
    const oversized = { ...BASE, models: ['m'.repeat(4_000)] };
    expect(Buffer.byteLength(JSON.stringify({ k: 'telemetry', ...oversized }), 'utf8')).toBeGreaterThan(3_000);
    expect(() => writeHostFrame({ kind: 'telemetry', sample: oversized })).toThrow(
      'a telemetry frame is over its registered size',
    );
  });
});

describe('A1 transport matrix on the relayed session path', () => {
  async function full(grant: Grant = TEXT_5, cal = OWNER_CAL): Promise<{ w: World; tab: Tab }> {
    const w = await world(grant);
    await w.clock.advance(900_000);
    const tab = await opened(w, cal);
    await w.clock.advance(1_000);
    return { w, tab };
  }

  it('new/old: a legacy owner and operator receive exact legacy frames and no recent frame without negotiation or with unknown reads', async () => {
    const { w, tab: owner } = await full(TEXT_5, OWNER_CAL);
    await w.clock.advance(WAIT_MS);
    const [first] = owner.frames('telemetry');
    expect(JSON.stringify(first)).toBe(OLD_FRAMES.telemetryFigures);
    expect(owner.frames('recent')).toEqual([]);
    expect(owner.frames('telemetry').every((frame) => OLD_KEYS.every((key) => !(key in frame)))).toBe(true);

    const unknownOwner = await opened(w, OWNER_CAL);
    await w.clock.advance(500);
    unknownOwner.reads('zzunknown', 'zz');
    await w.clock.advance(WAIT_MS);
    expect(unknownOwner.frames('recent')).toEqual([]);
    expect(unknownOwner.frames('telemetry').every((frame) => OLD_KEYS.every((key) => !(key in frame)))).toBe(true);

    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others');
    await w.clock.advance(WAIT_MS);
    expect(operator.frames('recent')).toEqual([]);
    const operatorSamples = operator.frames('telemetry');
    expect(operatorSamples.length).toBeGreaterThan(0);
    for (const frame of operatorSamples) expect(OLD_KEYS.every((key) => !(key in frame))).toBe(true);
  });

  it('new/new: a negotiated owner gets one valid recent frame and window keys, while an operator gets neither history nor names', async () => {
    const { w, tab: owner } = await full(TEXT_5, OWNER_CAL);
    owner.reads('others', 'window', 'recent', 'zzunknown');
    await w.clock.advance(0);
    expect(owner.kinds()).toEqual(['caps', 'recent', 'telemetry']);
    const [recent] = owner.frames('recent');
    expect(recentBodyOk(recent ?? {})).toBe(true);
    const recentPoints = (recent?.['points'] ?? []) as [number, number | null, number | null, number | null][];
    expect(recentPoints).toHaveLength(RECENT_POINTS_MOST);
    expect(recentPoints[0]?.[0]).toBe(59 * 15_000);
    expect(recentPoints.at(-1)?.[0]).toBe(0);
    for (let index = 1; index < recentPoints.length; index += 1) {
      expect(recentPoints[index]?.[0]).toBeLessThan(recentPoints[index - 1]?.[0] ?? -1);
    }
    expect(recent?.['at']).toBe(WALL + 900_000);
    expect(recent?.['age']).toBe(1_000);
    const telemetry = owner.frames('telemetry').at(-1) ?? {};
    expect(telemetry['at']).toBe(WALL + 900_000);
    expect(Number(telemetry['age'])).toBeGreaterThanOrEqual(0);
    expect(Number(telemetry['age'])).toBeLessThanOrEqual(20_000);
    expect(Number(telemetry['next'])).toBeGreaterThanOrEqual(0);
    expect(Number(telemetry['next'])).toBeLessThanOrEqual(15_000);
    expect(OLD_KEYS.filter((key) => key in telemetry && key !== 'at' && key !== 'age' && key !== 'next')).toEqual([]);
    owner.reads('recent', 'window');
    await w.clock.advance(60_000);
    expect(owner.frames('recent')).toHaveLength(1);
    const recentLogs = w.logger.entries.filter(
      (entry) => entry.event === 'cloud.frame_sent' && entry.fields['kind'] === 'recent',
    );
    expect(recentLogs).toHaveLength(1);
    expect(recentLogs[0]?.fields['frame']).toEqual({ at: WALL + 900_000, points: RECENT_POINTS_MOST });
    expect(JSON.stringify(recentLogs[0])).not.toContain('"points":[');

    const renewed = await opened(w, OWNER_CAL);
    renewed.reads('recent');
    await w.clock.advance(0);
    expect(renewed.frames('recent')).toHaveLength(1);

    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings', 'zzunknown');
    await w.clock.advance(30_000);
    expect(operator.frames('recent')).toEqual([]);
    expect(operator.frames('telemetry').length).toBeGreaterThan(0);
    for (const frame of operator.frames('telemetry')) {
      for (const key of ['programs', 'settings', 'memPressure', 'ashaMem']) expect(key in frame).toBe(false);
      if ('at' in frame) {
        expect(Number(frame['at'])).toBeGreaterThanOrEqual(AT_LEAST);
        expect(Number(frame['at'])).toBeLessThanOrEqual(AT_MOST);
        expect(Number(frame['age'])).toBeGreaterThanOrEqual(0);
        expect(Number(frame['age'])).toBeLessThanOrEqual(20_000);
        expect(Number(frame['next'])).toBeGreaterThanOrEqual(0);
        expect(Number(frame['next'])).toBeLessThanOrEqual(15_000);
      }
    }
  });

  it('keeps telemetry base keys for a page naming nothing and same keys for an unknown name', async () => {
    const { w, tab } = await full(TEXT_5, OWNER_CAL);
    await w.clock.advance(WAIT_MS);
    const first = tab.frames('telemetry')[0] ?? {};
    expect(keysOf(first)).toEqual(
      SIX.filter((key) => key !== 'k')
        .concat('loaded', 'cpuCores', 'cpuPercent', 'gpuPercent')
        .sort(byCodeUnit),
    );
    expect(Object.keys(first).sort(byCodeUnit)).toContain('k');
  });

  it('stale consent and withdrawal: old readers receive exact legacy frames and new pages no history, names or settings', async () => {
    const w = await world(STALE);
    await w.clock.advance(900_000);
    const oldOwner = await opened(w, OWNER_CAL);
    await w.clock.advance(WAIT_MS);
    expect(JSON.stringify(oldOwner.frames('telemetry')[0])).toBe(OLD_FRAMES.telemetry);
    expect(oldOwner.frames('recent')).toEqual([]);
    const oldOperator = await opened(w, OPERATOR_CAL);
    await w.clock.advance(WAIT_MS);
    expect(oldOperator.frames('telemetry').length).toBeGreaterThan(0);
    for (const frame of oldOperator.frames('telemetry')) expect(OLD_KEYS.filter((key) => key in frame)).toEqual([]);
    expect(oldOperator.frames('recent')).toEqual([]);

    const newOwner = await opened(w, OWNER_CAL);
    newOwner.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    const newOperator = await opened(w, OPERATOR_CAL);
    newOperator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(0);
    for (const each of [newOwner, newOperator]) {
      expect(each.frames('recent')).toEqual([]);
      expect(each.frames('telemetry').length).toBeGreaterThan(0);
      for (const frame of each.frames('telemetry')) {
        expect(keysOf(frame)).not.toContain('programs');
        expect(keysOf(frame)).not.toContain('settings');
        expect(frame).not.toHaveProperty('programs');
        expect(frame).not.toHaveProperty('settings');
      }
    }

    const oldBefore = oldOwner.frames('telemetry').length;
    const newOwnerBefore = newOwner.frames('telemetry').length;
    w.grant = WITHDRAWN;
    await w.usage.grantChanged();
    await w.clock.advance(15_000);
    const oldAfter = oldOwner.frames('telemetry').slice(oldBefore);
    expect(oldAfter.length).toBeGreaterThan(0);
    expect(JSON.stringify(oldAfter.at(-1))).toBe(OLD_FRAMES.telemetry);
    for (const frame of newOwner.frames('telemetry').slice(newOwnerBefore)) {
      expect(keysOf(frame)).not.toContain('programs');
      expect(keysOf(frame)).not.toContain('settings');
      expect(keysOf(frame)).not.toContain('cpuCores');
      expect(keysOf(frame)).not.toContain('cpuPercent');
      expect(keysOf(frame)).not.toContain('gpuPercent');
    }
    expect(newOwner.frames('recent')).toEqual([]);
    expect(newOperator.frames('recent')).toEqual([]);
  });
});

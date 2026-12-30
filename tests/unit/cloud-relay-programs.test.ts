// Low memory on the wire (plan server, "Fleet Readings, Settings And Memory", R20 to R27; A19, A21, A23 to A26): who is
// sent `memPressure`, `ashaMem` and `programs`, the frames a session keeps let go when what allows them ends, the 3,000
// bytes, and the logs and check-in a program's name never reaches. The relay's sessions run over the one sampler on the
// shared fake clock, as cloud-relay-first-reading.test.ts plays them; a tab is played as the website does. The marker
// `zzmarkerprog` is a program's name that must reach an owner's text-5 session and nothing else.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { bindingStore } from '../../src/daemon/cloud/index.js';
import { HostUsage, type MemoryView, type UsageRole } from '../../src/daemon/cloud/host-usage.js';
import { MemoryPressure, type PressureState } from '../../src/daemon/cloud/memory-pressure.js';
import type { Grant } from '../../src/daemon/cloud/recent-points.js';
import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
} from '../../src/daemon/cloud/relay-crypto.js';
import { TELEMETRY_BYTES, writeHostFrame, type Sample } from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { HostSessions, loggedFields, sessionTag, wantedBy } from '../../src/daemon/cloud/relay-sessions.js';
import { CheckinScheduler } from '../../src/daemon/cloud/scheduler.js';
import { readsOf, sessionSample, type Reads } from '../../src/daemon/cloud/session-telemetry.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { SystemMemoryReader } from '../../src/daemon/resources/reader.js';
import { JsonLinesLogger, type Logger } from '../../src/daemon/log.js';
import type { MemoryParts } from '../../src/daemon/resources/scheduler.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeCloud } from '../helpers/fake-cloud.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { FakeRunner, RecordingLogger, ok } from '../helpers/fakes.js';

/** A RecordingLogger that also writes through a real JSON-lines logger, so a test can inspect the log sink. */
class TeeLogger extends RecordingLogger {
  constructor(private readonly sink: Logger) {
    super();
  }
  override info(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    super.info(event, fields);
    this.sink.info(event, fields);
  }
  override warn(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    super.warn(event, fields);
    this.sink.warn(event, fields);
  }
  override error(event: string, fields: Readonly<Record<string, unknown>> & { readonly error: unknown }): void {
    super.error(event, fields);
    this.sink.error(event, fields);
  }
}

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const OWNER_CAL = 'ca'.repeat(20);
const OPERATOR_CAL = 'cb'.repeat(20);

const TEXT_5: Grant = { hostId: 'host-a', report: true, held: true };
const TEXT_4: Grant = { hostId: 'host-a', report: true, held: false };
/** What a withdrawal leaves: telemetry on, no agreement stored, so neither `report` nor `held`. */
const WITHDRAWN: Grant = { hostId: 'host-a', report: false, held: false };
const MARKER = 'zzmarkerprog';
const MEM_TOTAL = 8_589_934_592;
const BASE: Sample = {
  cpuLoad: 1.5,
  memUsed: 1_000,
  memTotal: 2_000,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b'],
  loaded: [],
  others: [{ name: 'other-model', program: 'llama-server', gib: 3 }],
};
const WITHOUT_OTHERS = Object.fromEntries(
  Object.entries(BASE).filter(([key]) => key !== 'others'),
) as unknown as Sample;
const SIX = ['agents', 'cpuLoad', 'diskFree', 'k', 'memTotal', 'memUsed', 'models'];

const WARNING: PressureState = { state: 'pressured', level: 'warning' };
const HOLD: PressureState = { state: 'pressured', level: 'normal' };
const NORMAL: PressureState = { state: 'normal', level: 'normal' };
const UNKNOWN: PressureState = { state: 'unknown' };

/** What the scheduler's one reading gives: three consumers and five processes, two of them one program, one the login user's. */
const PARTS: MemoryParts = {
  models: [{ pid: 10, bytes: 1_000_000 }],
  vm: [
    { pid: 20, bytes: 2_000_000 },
    { pid: 21, bytes: 500_000 },
  ],
  server: [{ pid: 30, bytes: 300_000 }],
  others: [
    { name: MARKER, bytes: 9_000_000 },
    { name: 'Safari', bytes: 5_000_000 },
    { name: 'Safari', bytes: 1_000_000 },
    { name: 'tester', bytes: 4_000_000 },
    { name: `${MARKER}-with-a-name-over-sixteen`, bytes: 8_000_000 },
  ],
};
const ASHA = { models: 1_000_000, vm: 2_500_000, server: 300_000 };
/** `ashaMem` in a frame of a window that read no memory: every figure at the base sample's `memTotal`. */
const CLAMPED = { models: 2_000, vm: 2_000, server: 2_000 };
const PROGRAMS: [string, number][] = [
  [MARKER, 9_000_000],
  ['Safari', 6_000_000],
];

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
  grant: Grant | null;
  telemetry: boolean;
  /** What the kernel's level reads as at the next window's close. */
  pressure: PressureState;
  /** What the scheduler's reading gives, or the error it throws; and how many were taken, and how. */
  parts: MemoryParts | Error;
  partsCalls: number;
  partsOptions: { readonly programs: boolean }[];
  /** Whether the kernel's level cannot be read at all (the reader throws, which its contract says it never does). */
  pressureFails: boolean;
  /** Run when the scheduler's reading is taken, before it answers. */
  onParts: (() => Promise<void>) | undefined;
  /** While `on`, each read of the grant waits for the test to answer it, in the order begun. */
  gate: { on: boolean; readonly pending: ((grant: Grant | null) => void)[] };
}

/** The relay's sessions over the one sampler, on one fake clock; the sampler started at 0 under text 5, telemetry on. */
async function world(
  grant: Grant | null = TEXT_5,
  loginName = 'tester',
  partsOverride?: (wanted: { readonly programs: boolean }) => Promise<MemoryParts>,
  logSink?: Logger,
): Promise<World> {
  const clock = new FakeClock();
  const logger: RecordingLogger = logSink === undefined ? new RecordingLogger() : new TeeLogger(logSink);
  let ticks = 0;
  const w: Omit<World, 'sessions' | 'usage'> = {
    clock,
    logger,
    published: [],
    handlers: new Map(),
    grant,
    telemetry: true,
    pressure: UNKNOWN,
    parts: PARTS,
    partsCalls: 0,
    partsOptions: [],
    pressureFails: false,
    onParts: undefined,
    gate: { on: false, pending: [] },
  };
  const usage = new HostUsage({
    cpus: () => {
      ticks += 1;
      return [{ user: ticks, nice: 0, sys: 0, idle: 3 * ticks, irq: 0 }];
    },
    poller: { acquire: () => undefined, release: () => undefined, meanBetween: () => ({ count: 15, mean: 42 }) },
    memory: () => Promise.resolve({ usedBytes: 6_442_450_944, totalBytes: MEM_TOTAL }),
    grant: () =>
      w.gate.on
        ? new Promise<Grant | null>((resolve) => {
            w.gate.pending.push(resolve);
          })
        : Promise.resolve(w.grant),
    pressure: {
      read: () => (w.pressureFails ? Promise.reject(new Error('sysctl broke')) : Promise.resolve(w.pressure)),
    },
    parts: async (wanted) => {
      w.partsCalls += 1;
      w.partsOptions.push(wanted);
      if (partsOverride !== undefined) return partsOverride(wanted);
      await w.onParts?.();
      if (w.parts instanceof Error) throw w.parts;
      return w.parts;
    },
    loginName,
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
    telemetry: () => w.telemetry,
    caps: () => ({ memory: 'vm_stat', unified: true }),
    sample: () => Promise.resolve(BASE),
    changed: () => undefined,
    usage,
  });
  await usage.start();
  // What the relay does within its settings poll of a change of the switch, the binding or the agreement (R5).
  const wired = Object.assign(w, { sessions, usage });
  return wired;
}

/** One tab: rung, its keys from the host's `hello`, its frames sealed and the host's decrypted. */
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

  /** The page says counter `n` never came. */
  again(n: number): void {
    this.send({ k: 'again', missing: [n], after: null });
  }

  /** The host's frames after its `hello`, decrypted, each with its counter. */
  numbered(): { n: number; frame: Record<string, unknown> }[] {
    const keys = this.keys;
    if (keys === undefined) throw new Error('the tab was not rung');
    return this.w.published
      .filter((each) => each.channel === this.outChannel)
      .slice(1)
      .map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.outChannel, envelope);
        if (envelope === undefined || plain === undefined) throw new Error('a frame did not open');
        return { n: envelope.counter, frame: JSON.parse(plain.toString('utf8')) as Record<string, unknown> };
      });
  }

  frames(kind?: string): Record<string, unknown>[] {
    return this.numbered()
      .map((each) => each.frame)
      .filter((frame) => kind === undefined || frame['k'] === kind);
  }

  /** The newest `telemetry` frame. */
  last(): Record<string, unknown> {
    const frame = this.frames('telemetry').at(-1);
    if (frame === undefined) throw new Error('no telemetry frame was sent');
    return frame;
  }

  /** The counters of the frames of `kind`, or of those carrying `key`. */
  counters(match: (frame: Record<string, unknown>) => boolean): number[] {
    return this.numbered()
      .filter((each) => match(each.frame))
      .map((each) => each.n);
  }

  /** How many times counter `n` was published, the first time included. */
  copies(n: number): number {
    return this.w.published.filter(
      (each) => each.channel === this.outChannel && (JSON.parse(each.event) as { n?: number }).n === n,
    ).length;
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

const keysOf = (frame: Record<string, unknown>): string[] => Object.keys(frame).sort(byCodeUnit);

/** A directly supplied demand after read selection, bypassing the old readsOf filter in the test only. */
function demand(
  role: UsageRole,
  names: readonly string[],
  grant: { readonly report: boolean; readonly held: boolean } = { report: true, held: true },
): { session: { readonly role: UsageRole; readonly reads: Reads }; readout: { report: boolean; held: boolean } } {
  return {
    session: { role, reads: new Set(names) as Reads },
    readout: { report: grant.report, held: grant.held },
  };
}

/**
 * A text-5 world whose first window (15 s) closed with the kernel's level `pressure`, and a tab opened after it that named
 * `names`: its first frame came at its `reads`, its next at the window of 30 s, which is the first that can carry a summary.
 */
async function pressured(names: string[], pressure: PressureState = WARNING, cal = OWNER_CAL) {
  const w = await world();
  w.pressure = pressure;
  await w.clock.advance(15_000);
  const tab = await opened(w, cal);
  tab.reads(...names);
  await w.clock.advance(0);
  return { w, tab };
}

describe('pressure roles (A19, A20, R2, R7, R20, R25)', () => {
  it('sends an owner and an operator who named pressure memPressure and ashaMem, the operator only after its open', async () => {
    const { w, tab } = await pressured(['pressure']);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure');
    await w.clock.advance(0);
    // Opened after the close that read warning: its first frame carries no pre-open pressure word or summary.
    expect(keysOf(operator.last())).not.toContain('memPressure');
    expect(keysOf(operator.last())).not.toContain('ashaMem');
    await w.clock.advance(14_000);
    expect(keysOf(tab.last())).toEqual(
      [...SIX, 'loaded', 'cpuCores', 'cpuPercent', 'gpuPercent', 'memPressure', 'ashaMem'].sort(byCodeUnit),
    );
    expect(tab.last()['memPressure']).toBe('warning');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(operator.last())).toEqual(
      [...SIX, 'loaded', 'cpuCores', 'cpuPercent', 'gpuPercent', 'memPressure', 'ashaMem'].sort(byCodeUnit),
    );
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(operator.frames('recent')).toEqual([]);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
  });

  it('gives exact key sets to an owner and an operator whose pages named every field', async () => {
    const { w, tab } = await pressured(['others', 'window', 'recent', 'pressure', 'programs', 'settings']);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).toEqual(
      [
        ...SIX,
        'loaded',
        'others',
        'cpuCores',
        'cpuPercent',
        'gpuPercent',
        'at',
        'age',
        'next',
        'memPressure',
        'ashaMem',
        'programs',
      ].sort(byCodeUnit),
    );
    expect(keysOf(operator.last())).toEqual(
      [
        ...SIX,
        'loaded',
        'others',
        'cpuCores',
        'cpuPercent',
        'gpuPercent',
        'at',
        'age',
        'next',
        'memPressure',
        'ashaMem',
      ].sort(byCodeUnit),
    );
    expect(operator.frames('recent')).toEqual([]);
    expect(tab.frames('recent')).toHaveLength(1);
  });

  it('sends the kernel word as it reads, ashaMem while the state is pressured even as the level shows normal, and neither once normal or unknown', async () => {
    const { w, tab } = await pressured(['pressure', 'programs'], WARNING);
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('normal');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
    // Names are sent while the state is pressured, the hold included, and not a window after.
    expect(tab.last()['programs']).toEqual(PROGRAMS);
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('normal');
    expect(keysOf(tab.last())).not.toContain('ashaMem');
    expect(keysOf(tab.last())).not.toContain('programs');
    w.pressure = UNKNOWN;
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('memPressure');
  });

  it('adds none of the new keys for a page that named none of them, in any role', async () => {
    const { w, tab } = await pressured([]);
    const operator = await opened(w, OPERATOR_CAL);
    await w.clock.advance(15_000);
    for (const each of [tab, operator]) {
      for (const frame of each.frames('telemetry')) {
        const figures = ['cpuCores', 'cpuPercent', 'gpuPercent'];
        expect(keysOf(frame).filter((key) => !figures.includes(key))).toEqual([...SIX, 'loaded'].sort(byCodeUnit));
      }
    }
  });

  it("keeps names to an owner whatever reads it is given, while pressure keys follow the session's own reads", () => {
    const input = {
      reads: new Set(['pressure', 'programs']) as ReturnType<typeof readsOf>,
      base: BASE,
      reading: { figures: {}, pending: false },
      at: 1_700_000_000_000,
      now: 1_700_000_000_000,
      nextCloseIn: 0,
      memory: { pressure: WARNING, readAt: 0, summary: { ashaMem: ASHA, programs: [[MARKER, 9]] } } as MemoryView,
      report: true,
      held: true,
    };
    expect(sessionSample({ ...input, role: 'operator' })).toEqual({
      ...WITHOUT_OTHERS,
      memPressure: 'warning',
      ashaMem: CLAMPED,
    });
    expect(Object.keys(sessionSample({ ...input, role: 'owner' }))).toEqual([
      ...Object.keys(WITHOUT_OTHERS),
      'memPressure',
      'ashaMem',
      'programs',
    ]);
  });

  it('adds ashaMem and programs only while the state is pressured, whatever a summary holds', () => {
    const input = {
      role: 'owner' as const,
      reads: readsOf(['pressure', 'programs'], 'owner'),
      base: BASE,
      reading: { figures: {}, pending: false },
      at: 1_700_000_000_000,
      now: 1_700_000_000_000,
      nextCloseIn: 0,
      report: true,
      held: true,
    };
    const summary = { ashaMem: ASHA, programs: [[MARKER, 9]] as [string, number][] };
    expect(sessionSample({ ...input, memory: { pressure: NORMAL, readAt: 0, summary } })).toEqual({
      ...WITHOUT_OTHERS,
      memPressure: 'normal',
    });
    expect(sessionSample({ ...input, memory: { pressure: UNKNOWN, readAt: 0, summary } })).toEqual(WITHOUT_OTHERS);
  });

  it("clamps each ashaMem figure to the frame's memTotal", () => {
    const sample = sessionSample({
      role: 'owner',
      reads: readsOf(['pressure'], 'owner'),
      base: BASE,
      reading: { figures: {}, pending: false },
      at: 1_700_000_000_000,
      now: 1_700_000_000_000,
      nextCloseIn: 0,
      memory: { pressure: WARNING, readAt: 0, summary: { ashaMem: { models: 1_999, vm: 2_000, server: 5_000 } } },
    });
    expect(sample.ashaMem).toEqual({ models: 1_999, vm: 2_000, server: 2_000 });
  });
});

describe('disclosure (A23, R25)', () => {
  it('sends the marker to an owner under text 5 that named programs while pressured', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    expect(tab.last()['programs']).toEqual(PROGRAMS);
    expect(w.partsCalls).toBe(1);
  });

  it('sends programs [] where every name is filtered, and no key where the processes could not be read', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    w.parts = {
      ...PARTS,
      others: [
        { name: 'tester', bytes: 4 },
        { name: '/bin/x y', bytes: 9 },
      ],
    };
    await w.clock.advance(15_000);
    expect(tab.last()['programs']).toEqual([]);
    w.parts = Object.fromEntries(Object.entries(PARTS).filter(([key]) => key !== 'others'));
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
  });

  it('sends the marker to no operator, in any frame, though its page names every field', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(30_000);
    expect(JSON.stringify(tab.frames())).toContain(MARKER);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
  });

  it.each([
    [
      'a session lowered from text 5 to text 4',
      (w: World) => {
        w.grant = TEXT_4;
      },
    ],
    [
      'a withdrawal between two sends',
      (w: World) => {
        w.grant = WITHDRAWN;
      },
    ],
  ])('sends no programs key to %s', async (_name, change) => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).toContain('programs');
    change(w);
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(JSON.stringify(tab.numbered().at(-1))).not.toContain(MARKER);
  });

  it('sends none to a page that did not name programs, nor while normal', async () => {
    const { w, tab } = await pressured(['pressure']);
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(keysOf(tab.last())).toContain('ashaMem');
    w.pressure = NORMAL;
    const other = await opened(w);
    other.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    expect(keysOf(other.last())).not.toContain('programs');
    expect(JSON.stringify(other.frames())).not.toContain(MARKER);
  });

  it('sends names to the session that named programs and not to another owner session of the same window', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    const other = await opened(w);
    other.reads('pressure');
    await w.clock.advance(15_000);
    expect(tab.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(other.last())).not.toContain('programs');
    expect(other.last()['ashaMem']).toEqual(ASHA);
    expect(JSON.stringify(other.frames())).not.toContain(MARKER);
  });

  it('sends no names where the grant is withdrawn after the reading was taken and before the frame is sent', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    w.onParts = async () => {
      w.grant = WITHDRAWN;
      await w.usage.grantChanged();
    };
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(JSON.stringify(tab.numbered().at(-1))).not.toContain(MARKER);
  });

  it('sends nothing at all, and reads no process, with telemetry off', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    const before = tab.frames().length;
    w.telemetry = false;
    await w.usage.grantChanged();
    const calls = w.partsCalls;
    await w.clock.advance(45_000);
    expect(tab.frames()).toHaveLength(before);
    expect(w.partsCalls).toBe(calls);
  });
});

describe('no process is read without need (R22)', () => {
  it('runs no ps with telemetry off, permission missing, the state normal or unknown, or no eligible pressure session', async () => {
    const off = await pressured(['pressure', 'programs']);
    off.w.telemetry = false;
    await off.w.clock.advance(30_000);
    const calls = off.w.partsCalls;
    expect(calls).toBe(0);

    // Permission missing: text 4 and a page that named programs alone.
    const missing = await world(TEXT_4);
    missing.pressure = WARNING;
    await missing.clock.advance(15_000);
    (await opened(missing)).reads('programs');
    await missing.clock.advance(45_000);
    expect(missing.partsCalls).toBe(0);

    for (const state of [NORMAL, UNKNOWN]) {
      const calm = await pressured(['pressure', 'programs'], state);
      await calm.w.clock.advance(45_000);
      expect(calm.w.partsCalls).toBe(0);
    }
  });

  it('takes one managed reading per eligible post-open pressured window for an operator through the real readsOf filter', async () => {
    const { w, tab } = await pressured(
      ['others', 'window', 'recent', 'pressure', 'programs', 'settings'],
      WARNING,
      OPERATOR_CAL,
    );
    await w.clock.advance(45_000);
    expect(w.partsCalls).toBe(3);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: false }, { programs: false }]);
    expect(tab.last()['memPressure']).toBe('warning');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(tab.frames('recent')).toEqual([]);
    expect(tab.frames('switches')).toEqual([]);
    expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
  });

  it('takes one reading a window for any number of sessions, and none after the recovery', async () => {
    const { w } = await pressured(['pressure', 'programs']);
    (await opened(w)).reads('pressure');
    (await opened(w, OPERATOR_CAL)).reads('pressure');
    await w.clock.advance(30_000);
    expect(w.partsCalls).toBe(2);
    // The recovery hold: the first normal reading is still pressured, the second ends it.
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    await w.clock.advance(30_000);
    expect(w.partsCalls).toBe(3);
  });

  it('reads an unreadable level as unknown, logs it and sends no memPressure', async () => {
    const { w, tab } = await pressured(['pressure']);
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('warning');
    w.pressureFails = true;
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('memPressure');
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.pressure_failed')).toHaveLength(1);
  });

  it('takes one reading a window however often it is asked for', async () => {
    const { w } = await pressured(['pressure']);
    const wanted = { managedWanted: true, programsWanted: true };
    await w.clock.advance(15_000);
    const calls = w.partsCalls;
    const [first, second] = [await w.usage.memory(wanted), await w.usage.memory(wanted)];
    expect(second).toBe(first);
    expect(w.partsCalls).toBe(calls);
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(calls + 1);
  });

  it('logs a reading that failed and sends its frame without the summary', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    w.parts = new Error('the reading failed');
    await w.clock.advance(15_000);
    expect(keysOf(tab.last())).not.toContain('ashaMem');
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(tab.last()['memPressure']).toBe('warning');
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.memory_summary_failed')).toHaveLength(1);
  });
});

describe('text 3 and 4, and the sessions born under them (R7, D-0004 a)', () => {
  /** A text-4 world whose window of 15 s read a warning with no session open, and an owner opened at 20 s. */
  async function after(names: string[]) {
    const w = await world(TEXT_4);
    w.pressure = WARNING;
    await w.clock.advance(20_000);
    const tab = await opened(w);
    tab.reads(...names);
    await w.clock.advance(0);
    return { w, tab };
  }

  it('sends no memPressure in a first frame before any close since the open, and sends it with ashaMem after the next, a warning that began before the open going on', async () => {
    const { w, tab } = await after(['pressure']);
    expect(tab.frames('telemetry')).toHaveLength(1);
    expect(keysOf(tab.last())).not.toContain('memPressure');
    await w.clock.advance(10_000);
    expect(tab.last()['memPressure']).toBe('warning');
    // The warning goes on past the open and each close reads it: R7 bars only what was read before the open.
    expect(tab.last()['ashaMem']).toEqual(CLAMPED);
  });

  it('sends none either in the frame a late reads brings, until the next close', async () => {
    const { w, tab } = await after([]);
    await w.clock.advance(1_500);
    expect(tab.frames('telemetry')).toHaveLength(1);
    tab.reads('pressure');
    await w.clock.advance(0);
    expect(tab.frames('telemetry')).toHaveLength(2);
    expect(keysOf(tab.last())).not.toContain('memPressure');
    await w.clock.advance(10_000);
    expect(tab.last()['memPressure']).toBe('warning');
  });

  it('sends it at once under text 5, which may be sent what was read before the open', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(20_000);
    const tab = await opened(w);
    tab.reads('pressure');
    await w.clock.advance(0);
    expect(tab.last()['memPressure']).toBe('warning');
    expect(keysOf(tab.last())).not.toContain('ashaMem');
  });

  it('gives a session born under text 4 in a warning memPressure and ashaMem, and never programs or the marker', async () => {
    const { w, tab } = await after(['pressure', 'programs']);
    await w.clock.advance(10_000);
    expect(tab.last()['memPressure']).toBe('warning');
    expect(tab.last()['ashaMem']).toEqual(CLAMPED);
    expect(w.partsCalls).toBe(1);
    for (const frame of tab.frames('telemetry')) expect(keysOf(frame)).not.toContain('programs');
    expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
  });
});

describe('a reading that takes time (R22, R23)', () => {
  it('sends and keeps nothing where telemetry was turned off while the reading was taken', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    const before = w.published.length;
    w.onParts = () => {
      w.telemetry = false;
      return Promise.resolve();
    };
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(w.published).toHaveLength(before);
    expect(tab.counters((frame) => JSON.stringify(frame).includes(MARKER))).toEqual([]);
  });

  it('sends no frame of an older window after a newer one where its reading outlasted the next close', async () => {
    const { w, tab } = await pressured(['pressure', 'programs', 'window']);
    w.onParts = () =>
      new Promise((resolve) => {
        w.clock.schedule(resolve, 16_000);
      });
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    w.pressure = NORMAL;
    await w.clock.advance(20_000);
    expect(w.partsCalls).toBe(1);
    const frames = tab.frames('telemetry');
    expect(frames).toHaveLength(2);
    const times = frames.map((frame) => frame['at'] as number);
    expect(times[1]).toBeGreaterThan(times[0] ?? Infinity);
    expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
  });

  it('sends no name of a reading that outlasted the relay that took it, and keeps none', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    w.onParts = () =>
      new Promise((resolve) => {
        w.clock.schedule(resolve, 5_000);
      });
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    w.usage.stop();
    await w.clock.advance(6_000);
    expect(tab.frames('telemetry')).toHaveLength(2);
    expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
    expect(keysOf(tab.last())).not.toContain('programs');
  });

  it('lets go what a session kept of the pressure when the relay stops', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    const counters = tab.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(counters).toHaveLength(1);
    w.usage.stop();
    const published = w.published.length;
    tab.again(counters[0] ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(1);
  });

  it('lets go the frames kept at the first poll after the first open where telemetry is off by then', async () => {
    const { w, tab } = await pressured(['pressure']);
    const [first] = tab.counters((frame) => frame['k'] === 'telemetry');
    w.telemetry = false;
    await w.usage.grantChanged();
    const published = w.published.length;
    tab.again(first ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
  });
});

describe('the let-go state is seeded where the sessions start listening (R23)', () => {
  /** Lets the answers the test gave reach the frames they were for. */
  const answer = async (w: World, grant: Grant | null): Promise<void> => {
    w.gate.pending.shift()?.(grant);
    await w.clock.advance(0);
  };

  it('lets go the frames a first frame kept under a grant that a later read found gone', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    // An earlier session takes the summary at the close of 30 s and goes, so the next opens in the same cycle with it held.
    const earlier = await opened(w);
    earlier.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    earlier.send({ k: 'bye' });
    await w.clock.advance(0);
    const tab = await opened(w);
    // Read A is held, read B begins after it and overtakes it, A answers (its release is skipped), the frames go; then B answers: no grant.
    w.gate.on = true;
    tab.reads('pressure', 'programs', 'recent');
    await w.clock.advance(0);
    const settled = w.usage.grantChanged();
    await w.clock.advance(0);
    expect(w.gate.pending).toHaveLength(2);
    await answer(w, TEXT_5);
    const kept = tab.counters((frame) => frame['k'] === 'telemetry' || frame['k'] === 'recent');
    expect(kept).toHaveLength(2);
    expect(JSON.stringify(tab.frames('telemetry'))).toContain(MARKER);
    await answer(w, null);
    await settled;
    const published = w.published.length;
    for (const n of kept) tab.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(2);
  });

  it('lets go the frames of a binding with no agreement where telemetry was turned off meanwhile', async () => {
    const noAgreement: Grant = { hostId: 'host-a', report: false, held: false };
    const w = await world(noAgreement);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const tab = await opened(w);
    w.gate.on = true;
    tab.reads('pressure');
    await w.clock.advance(0);
    const settled = w.usage.grantChanged();
    await w.clock.advance(0);
    await answer(w, noAgreement);
    const [first] = tab.counters((frame) => frame['k'] === 'telemetry');
    expect(tab.last()['memPressure']).toBe('warning');
    w.telemetry = false;
    await answer(w, noAgreement);
    await settled;
    const published = w.published.length;
    tab.again(first ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(1);
  });

  it('logs a release listener that throws, and tells the others', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    const [n] = tab.counters((frame) => JSON.stringify(frame).includes(MARKER));
    w.usage.onRelease(() => {
      throw new Error('a listener broke');
    });
    w.grant = TEXT_4;
    await w.usage.grantChanged();
    const failed = w.logger.entries.filter((entry) => entry.event === 'cloud.usage_release_failed');
    expect(failed).toHaveLength(1);
    expect((failed[0]?.fields['error'] as Error).message).toBe('a listener broke');
    const published = w.published.length;
    tab.again(n ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
  });
});

describe('what a session is sent of a state it was not there for (R7, D-0004 a; L4)', () => {
  it('sends a text-4 session opened in the recovery hold no ashaMem, the warning having been read before its open', async () => {
    const w = await world(TEXT_4);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    const tab = await opened(w);
    tab.reads('pressure');
    await w.clock.advance(0);
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('normal');
    expect(keysOf(tab.last())).not.toContain('ashaMem');
  });

  it('sends a text-4 session its ashaMem in the hold that follows a warning read after its open', async () => {
    const w = await world(TEXT_4);
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    const tab = await opened(w);
    tab.reads('pressure');
    await w.clock.advance(0);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('warning');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
    // The hold after it: its warning was read after the open, so the summary goes on.
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('normal');
    expect(tab.last()['ashaMem']).toEqual(ASHA);
  });

  it('sends an owner whose grant lacks report, telemetry on and no agreement, memPressure and ashaMem and never programs', async () => {
    const w = await world(WITHDRAWN);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const tab = await opened(w);
    tab.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    expect(tab.last()['memPressure']).toBe('warning');
    expect(tab.last()['ashaMem']).toEqual(CLAMPED);
    expect(keysOf(tab.last())).not.toContain('programs');
    expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
  });
});

describe('no process without a grant that names programs (R22, R25; D-0003 b)', () => {
  it.each([
    ['a withdrawn grant', WITHDRAWN],
    ['no binding', null],
  ])('runs no ps for a page that named programs alone under %s', async (_name, grant) => {
    const w = await world(grant);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    (await opened(w)).reads('programs');
    await w.clock.advance(45_000);
    expect(w.partsCalls).toBe(0);
  });

  it('stops reading at the next close after a withdrawal', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const tab = await opened(w);
    tab.reads('programs');
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(tab.last()['programs']).toEqual(PROGRAMS);
    w.grant = WITHDRAWN;
    await w.clock.advance(30_000);
    expect(w.partsCalls).toBe(1);
    expect(keysOf(tab.last())).not.toContain('programs');
  });
});

describe('what each session keeps, one by one (R23)', () => {
  it('lets go one session at its own change, every session at a grant change, and counts each refusal', async () => {
    const { w, tab: a } = await pressured(['pressure', 'programs']);
    const b = await opened(w);
    b.reads('pressure', 'programs');
    const o = await opened(w, OPERATOR_CAL);
    o.reads('pressure');
    await w.clock.advance(15_000);
    const mine = (tab: Tab): number[] => tab.counters((frame) => frame['k'] === 'telemetry');
    const [nA, nB, nO] = [mine(a).length, mine(b).length, mine(o).length];
    expect([nA, nB, nO]).toEqual([2, 2, 2]);
    const refused = (): number => w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused').length;

    // One session stops naming programs: its frames go, its siblings' (the other owner's, the operator's) stay.
    a.reads('pressure');
    await w.clock.advance(0);
    for (const n of mine(a)) a.again(n);
    for (const n of mine(b)) b.again(n);
    for (const n of mine(o)) o.again(n);
    await w.clock.advance(0);
    expect(refused()).toBe(nA);
    for (const n of mine(b)) expect(b.copies(n)).toBe(2);
    for (const n of mine(o)) expect(o.copies(n)).toBe(2);

    // A grant change: every session's, the operator's included.
    w.grant = TEXT_4;
    await w.usage.grantChanged();
    const published = w.published.length;
    for (const n of mine(b)) b.again(n);
    for (const n of mine(o)) o.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(refused()).toBe(nA + nB + nO);
  });
});

describe('first frames and replays with a summary held (R8, R20, R25)', () => {
  it("sends an operator's first frame and its replay no pre-open pressure key or name, then the first post-open window's, and a late-naming owner's replay its own", async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    expect(tab.last()['programs']).toEqual(PROGRAMS);

    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    await w.clock.advance(1_500);
    operator.reads('others', 'window', 'pressure', 'programs', 'settings');
    await w.clock.advance(0);
    expect(operator.frames('telemetry')).toHaveLength(2);
    for (const frame of operator.frames('telemetry')) {
      for (const key of ['memPressure', 'ashaMem', 'programs']) expect(keysOf(frame)).not.toContain(key);
    }
    expect(operator.frames('recent')).toEqual([]);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
    await w.clock.advance(12_500);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(operator.last())).not.toContain('programs');
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);

    const late = await opened(w);
    await w.clock.advance(1_500);
    expect(keysOf(late.last())).not.toContain('memPressure');
    late.reads('pressure', 'programs');
    await w.clock.advance(0);
    expect(late.frames('telemetry')).toHaveLength(2);
    expect(late.last()['memPressure']).toBe('warning');
    expect(late.last()['ashaMem']).toEqual(ASHA);
    expect(late.last()['programs']).toEqual(PROGRAMS);
  });
});

describe('kept frames (A21, R23)', () => {
  /** The counters of every frame carrying a program's name, after two windows have carried it. */
  async function marked(names = ['pressure', 'programs', 'recent']) {
    const { w, tab } = await pressured(names);
    await w.clock.advance(15_000);
    const counters = tab.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(counters).toHaveLength(1);
    return { w, tab, counters };
  }

  it('republishes a frame still kept, a marker one among them', async () => {
    const { tab, w, counters } = await marked();
    const n = counters[0] ?? -1;
    tab.again(n);
    await w.clock.advance(0);
    expect(tab.copies(n)).toBe(2);
  });

  it.each([
    [
      'telemetry turned off',
      async (w: World) => {
        w.telemetry = false;
        await w.usage.grantChanged();
      },
    ],
    [
      'a withdrawal',
      async (w: World) => {
        w.grant = WITHDRAWN;
        await w.usage.grantChanged();
      },
    ],
    [
      'the text lowered to 4',
      async (w: World) => {
        w.grant = TEXT_4;
        await w.usage.grantChanged();
      },
    ],
    [
      'the state back to normal',
      async (w: World) => {
        w.pressure = NORMAL;
        await w.clock.advance(30_000);
      },
    ],
  ])(
    'lets go the frames kept with a program name at %s: an again republishes nothing and is logged',
    async (_name, change) => {
      const { w, tab, counters } = await marked();
      await change(w);
      const published = w.published.length;
      for (const n of counters) tab.again(n);
      await w.clock.advance(0);
      expect(w.published).toHaveLength(published);
      expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(counters.length);
    },
  );

  it('lets go the frames of a session that stops naming programs', async () => {
    const { w, tab, counters } = await marked();
    tab.reads('pressure', 'recent');
    await w.clock.advance(0);
    const published = w.published.length;
    for (const n of counters) tab.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
  });

  it('lets go a kept recent frame at a grant change, and still republishes a frame of another kind', async () => {
    const { w, tab } = await marked();
    const [recent] = tab.counters((frame) => frame['k'] === 'recent');
    const [caps] = tab.counters((frame) => frame['k'] === 'caps');
    expect(recent).toBeDefined();
    w.grant = TEXT_4;
    await w.usage.grantChanged();
    const published = w.published.length;
    tab.again(recent ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    tab.again(caps ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published + 1);
  });
});

/** The base sample padded so that adding `memory` as `sessionSample` does comes to `bytes` bytes of frame. */
function padded(memory: MemoryView, pad: number): Sample {
  const loaded = Array.from({ length: 8 }, (_unused, index) => ({
    id: `model-${String(index)}-${'i'.repeat(30)}`,
    name: `Modèle numéro ${String(index)} ${'é'.repeat(10)}`,
    kind: 'chat' as const,
    gib: 12.5,
    module: null,
  }));
  const others = Array.from({ length: 4 }, (_unused, index) => ({
    name: `other-${String(index)}-${'o'.repeat(20)}`,
    program: 'llama-server' as const,
    gib: 120,
  }));
  const base: Sample = { ...BASE, memTotal: 17_179_869_184, models: ['m'.repeat(pad)], loaded, others };
  return sessionSample({
    role: 'owner',
    reads: readsOf(['others', 'pressure', 'programs'], 'owner'),
    base,
    reading: { figures: {}, pending: false },
    at: 1_700_000_000_000,
    now: 1_700_000_000_000,
    nextCloseIn: 0,
    memory,
    report: true,
    held: true,
  });
}
const bytes = (sample: Sample): number => Buffer.byteLength(JSON.stringify({ k: 'telemetry', ...sample }), 'utf8');

describe('size (A24, R26)', () => {
  const summary: NonNullable<MemoryView['summary']> = {
    ashaMem: ASHA,
    programs: [...PROGRAMS, ['Chrome', 4_000_000], ['Slack', 3_000_000], ['Mail', 2_000_000]],
  };
  const all: MemoryView = { pressure: WARNING, readAt: 0, summary };
  const asha: MemoryView = { pressure: WARNING, readAt: 0, summary: { ashaMem: ASHA } };
  const none: MemoryView = { pressure: WARNING, readAt: 0 };

  /** The pad at which the base with memPressure and ashaMem is exactly 3,000 bytes. */
  function edge(): number {
    let pad = 1;
    for (let round = 0; round < 5; round += 1) pad += TELEMETRY_BYTES - bytes(padded(asha, pad));
    return pad;
  }

  it('drops programs first, then ashaMem, keeps the base and memPressure, and is never over 3,000 bytes', () => {
    const pad = edge();
    expect(bytes(padded(asha, pad))).toBe(TELEMETRY_BYTES);
    // Base about 2,850 bytes: everything fits but programs would not.
    expect(bytes(padded(none, pad))).toBeLessThan(TELEMETRY_BYTES);
    const withoutPrograms = padded(all, pad);
    expect(withoutPrograms).toEqual(padded(asha, pad));
    expect(withoutPrograms.ashaMem).toEqual(ASHA);
    expect(withoutPrograms.programs).toBeUndefined();
    // The real writer takes what is left, whatever its characters weigh.
    expect(writeHostFrame({ kind: 'telemetry', sample: withoutPrograms }).length).toBeLessThanOrEqual(TELEMETRY_BYTES);
    // One byte more, and ashaMem goes too.
    const bare = padded(all, pad + 1);
    expect(bare).toEqual(padded(none, pad + 1));
    expect(bare.ashaMem).toBeUndefined();
    expect(bare.memPressure).toBe('warning');
    expect(bare.models).toEqual(['m'.repeat(pad + 1)]);
    for (let near = pad - 120; near <= pad + 40; near += 1)
      expect(bytes(padded(all, near))).toBeLessThanOrEqual(TELEMETRY_BYTES);
  });

  it('keeps programs where everything fits', () => {
    const sample = padded(all, 1);
    expect(sample.programs).toHaveLength(5);
    expect(sample.ashaMem).toEqual(ASHA);
    expect(bytes(sample)).toBeLessThan(TELEMETRY_BYTES);
  });
});

/** Everything the logger holds, errors as their name, message and stack, searched as text. */
function everything(logger: RecordingLogger): string {
  return JSON.stringify(logger.entries, (_key, value: unknown) =>
    value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value,
  );
}

/** Every file under `dir`, whole: the storage sink scan of the check-in and memory tests. */
async function filesUnder(dir: string): Promise<string[]> {
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = names.filter((each) => each.isFile());
  return Promise.all(files.map((each) => readFile(join(each.parentPath, each.name), 'utf8')));
}

/** A telemetry sample padded by its model id to the requested UTF-8 frame size (A1, R26). */
function matrixSample(
  reads: readonly string[],
  memory: MemoryView,
  pad: number,
  options: { readonly figures?: boolean; readonly pending?: boolean } = {},
): Sample {
  const loaded = Array.from({ length: 4 }, (_unused, index) => ({
    id: `model-${String(index)}-${'i'.repeat(20)}`,
    name: `Model ${String(index)} ${'é'.repeat(8)}`,
    kind: 'chat' as const,
    gib: 12.5,
    module: null,
  }));
  const others = Array.from({ length: 2 }, (_unused, index) => ({
    name: `other-${String(index)}-${'o'.repeat(12)}`,
    program: 'llama-server' as const,
    gib: 120,
  }));
  const base: Sample = { ...BASE, memTotal: 17_179_869_184, models: ['m'.repeat(pad)], loaded, others };
  return sessionSample({
    role: 'owner',
    reads: readsOf(reads, 'owner'),
    base,
    reading: {
      figures: options.figures ? { cpuCores: 8, cpuPercent: 25, gpuPercent: 42 } : {},
      pending: options.pending ?? false,
    },
    at: 1_700_000_000_000,
    now: 1_700_000_010_000,
    nextCloseIn: 12_000,
    memory,
    report: true,
    held: true,
  });
}

const matrixBytes = (sample: Sample): number =>
  Buffer.byteLength(JSON.stringify({ k: 'telemetry', ...sample }), 'utf8');

/** The model-id pad whose frame, after shedding, is exactly `target` UTF-8 bytes. */
function padAt(
  reads: readonly string[],
  memory: MemoryView,
  target: number,
  options: { readonly figures?: boolean; readonly pending?: boolean } = {},
): number {
  let pad = 1;
  for (let round = 0; round < 12; round += 1) {
    const difference = target - matrixBytes(matrixSample(reads, memory, pad, options));
    if (difference === 0) return pad;
    pad += difference;
    if (pad < 1) throw new Error(`cannot pad a frame to ${String(target)} bytes`);
  }
  throw new Error(`no exact pad for ${String(target)} bytes`);
}

describe('redaction and size matrix (A1, R1, R26, R27)', () => {
  const summary: NonNullable<MemoryView['summary']> = {
    ashaMem: ASHA,
    programs: [...PROGRAMS, ['Chrome', 4_000_000], ['Slack', 3_000_000], ['Mail', 2_000_000]],
  };
  const full: MemoryView = { pressure: WARNING, readAt: 0, summary };
  const ashaOnly: MemoryView = { pressure: WARNING, readAt: 0, summary: { ashaMem: ASHA } };
  const noSummary: MemoryView = { pressure: WARNING, readAt: 0 };
  const holdFull: MemoryView = { pressure: HOLD, readAt: 0, summary };
  const holdAshaOnly: MemoryView = { pressure: HOLD, readAt: 0, summary: { ashaMem: ASHA } };
  const holdNoSummary: MemoryView = { pressure: HOLD, readAt: 0 };
  const TIMING = { at: 1_700_000_000_000, age: 10_000, next: 12_000 };

  it('keeps a fitting frame at 3,000 UTF-8 bytes and at 3,001 sheds programs first, then ashaMem, keeping base, timing and pressure', () => {
    const reads = ['others', 'window', 'pressure', 'programs'];
    const pad = padAt(reads, full, TELEMETRY_BYTES, { pending: true });
    const exact = matrixSample(reads, full, pad, { pending: true });
    expect(matrixBytes(exact)).toBe(TELEMETRY_BYTES);
    expect(writeHostFrame({ kind: 'telemetry', sample: exact }).length).toBeLessThanOrEqual(TELEMETRY_BYTES);
    expect(exact.programs).toEqual(summary.programs);
    expect(exact.ashaMem).toEqual(ASHA);
    expect(exact.memPressure).toBe('warning');
    expect(exact).toMatchObject({ ...TIMING, pending: true });

    const overPrograms = matrixSample(reads, full, pad + 1, { pending: true });
    expect(overPrograms).toEqual(matrixSample(reads, ashaOnly, pad + 1, { pending: true }));
    expect(overPrograms.programs).toBeUndefined();
    expect(JSON.stringify(overPrograms)).not.toContain(MARKER);
    expect(overPrograms.ashaMem).toEqual(ASHA);
    expect(overPrograms.memPressure).toBe('warning');
    expect(overPrograms).toMatchObject({ ...TIMING, pending: true });
    expect(overPrograms.models).toEqual(['m'.repeat(pad + 1)]);

    const ashaPad = padAt(reads, ashaOnly, TELEMETRY_BYTES);
    const overBoth = matrixSample(reads, full, ashaPad + 1);
    expect(overBoth).toEqual(matrixSample(reads, noSummary, ashaPad + 1));
    expect(overBoth.programs).toBeUndefined();
    expect(overBoth.ashaMem).toBeUndefined();
    expect(overBoth.memPressure).toBe('warning');
    expect(overBoth).toMatchObject(TIMING);
    expect(matrixBytes(overBoth)).toBeLessThanOrEqual(TELEMETRY_BYTES);
    expect(writeHostFrame({ kind: 'telemetry', sample: overBoth }).length).toBeLessThanOrEqual(TELEMETRY_BYTES);
  });

  it('includes L1 programs-only and L2 hold frames in the 3,000/3,001-byte size and redaction matrix', () => {
    // L1: a programs-only page gets names without memPressure or ashaMem, at 3,000 bytes; one more drops names.
    const l1Reads = ['others', 'window', 'programs'];
    const l1Pad = padAt(l1Reads, full, TELEMETRY_BYTES);
    const l1Exact = matrixSample(l1Reads, full, l1Pad);
    expect(matrixBytes(l1Exact)).toBe(TELEMETRY_BYTES);
    expect(l1Exact.programs).toEqual(summary.programs);
    expect(l1Exact.memPressure).toBeUndefined();
    expect(l1Exact.ashaMem).toBeUndefined();
    expect(l1Exact).toMatchObject(TIMING);
    const l1Over = matrixSample(l1Reads, full, l1Pad + 1);
    expect(l1Over).toEqual(matrixSample(l1Reads, noSummary, l1Pad + 1));
    expect(l1Over.programs).toBeUndefined();
    expect(JSON.stringify(l1Over)).not.toContain(MARKER);
    expect(l1Over).toMatchObject(TIMING);

    // L2 hold: pressured with the kernel's normal level keeps ashaMem and names; it sheds in the same order.
    const reads = ['others', 'window', 'pressure', 'programs'];
    const holdPad = padAt(reads, holdFull, TELEMETRY_BYTES);
    const holdExact = matrixSample(reads, holdFull, holdPad);
    expect(matrixBytes(holdExact)).toBe(TELEMETRY_BYTES);
    expect(holdExact.memPressure).toBe('normal');
    expect(holdExact.ashaMem).toEqual(ASHA);
    expect(holdExact.programs).toEqual(summary.programs);
    expect(holdExact).toMatchObject(TIMING);
    const holdOverPrograms = matrixSample(reads, holdFull, holdPad + 1);
    expect(holdOverPrograms).toEqual(matrixSample(reads, holdAshaOnly, holdPad + 1));
    expect(holdOverPrograms.memPressure).toBe('normal');
    expect(holdOverPrograms.ashaMem).toEqual(ASHA);
    expect(holdOverPrograms.programs).toBeUndefined();
    expect(JSON.stringify(holdOverPrograms)).not.toContain(MARKER);
    expect(holdOverPrograms).toMatchObject(TIMING);
    const holdAshaPad = padAt(reads, holdAshaOnly, TELEMETRY_BYTES);
    const holdOverBoth = matrixSample(reads, holdFull, holdAshaPad + 1);
    expect(holdOverBoth).toEqual(matrixSample(reads, holdNoSummary, holdAshaPad + 1));
    expect(holdOverBoth.memPressure).toBe('normal');
    expect(holdOverBoth.ashaMem).toBeUndefined();
    expect(holdOverBoth.programs).toBeUndefined();
    expect(holdOverBoth).toMatchObject(TIMING);
    expect(matrixBytes(holdOverBoth)).toBeLessThanOrEqual(TELEMETRY_BYTES);
  });

  it('preserves negotiated legacy keys at 3,000 bytes with no marker, pressure detail or new field', () => {
    const pad = padAt([], full, TELEMETRY_BYTES, { figures: true });
    const legacy = matrixSample([], full, pad, { figures: true });
    expect(matrixBytes(legacy)).toBe(TELEMETRY_BYTES);
    const wire = JSON.parse(writeHostFrame({ kind: 'telemetry', sample: legacy }).toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(keysOf(wire)).toEqual([...SIX, 'loaded', 'cpuCores', 'cpuPercent', 'gpuPercent'].sort(byCodeUnit));
    expect(JSON.stringify(wire)).not.toContain(MARKER);
    expect(wire).not.toHaveProperty('memPressure');
    expect(wire).not.toHaveProperty('ashaMem');
    expect(wire).not.toHaveProperty('programs');
    expect(wire).not.toHaveProperty('at');
    expect(wire).not.toHaveProperty('age');
    expect(wire).not.toHaveProperty('next');
    expect(wire).not.toHaveProperty('pending');
  });

  it('filters zzmarkerprog in the owner/login field from every frame, log, error and replay cache while a safe name is sent', async () => {
    const w = await world(TEXT_5, MARKER);
    w.pressure = WARNING;
    w.parts = {
      ...PARTS,
      others: [
        { name: MARKER, bytes: 9_000_000 },
        { name: 'Safari', bytes: 5_000_000 },
      ],
    };
    await w.clock.advance(15_000);
    const owner = await opened(w, OWNER_CAL);
    owner.reads('pressure', 'programs');
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    expect(owner.last()['programs']).toEqual([['Safari', 5_000_000]]);
    expect(JSON.stringify(owner.frames())).not.toContain(MARKER);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
    expect(everything(w.logger)).not.toContain(MARKER);
    expect(everything(w.logger)).toContain('cloud.frame_sent');

    const kept = owner.counters((frame) => JSON.stringify(frame).includes('Safari'));
    expect(kept.length).toBeGreaterThan(0);
    owner.again(kept[0] ?? -1);
    await w.clock.advance(0);
    expect(owner.copies(kept[0] ?? -1)).toBeGreaterThan(1);
    expect(JSON.stringify(owner.frames())).not.toContain(MARKER);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
    expect(everything(w.logger)).not.toContain(MARKER);
  });

  it('keeps zzmarkerprog in a rejected process row and ps stderr out of frames, logs, errors and replay cache', async () => {
    const VM_STAT_MIN = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               1.',
      'Pages inactive:                           1.',
      'Pages speculative:                        1.',
      'Pages wired down:                         1.',
      'Anonymous pages:                          1.',
      'Pages occupied by compressor:             1.',
    ].join('\n');
    for (const bad of ['rejected-row', 'ps-stderr'] as const) {
      const readerLog = new RecordingLogger();
      const runner = new FakeRunner().on('vm_stat', ok(VM_STAT_MIN));
      if (bad === 'rejected-row') {
        const text = [
          '100 1 100 Wed Nov 25 17:06:02 2026 asha',
          '700 1 100 Wed Nov 25 17:06:02 2026 node',
          `701 1 100 Yesterday ${MARKER}`,
        ].join('\n');
        runner.on('ps', ok(text));
      } else {
        runner.on('ps', { code: 1, stdout: '', stderr: `${MARKER} ps: denied` });
      }
      const reader = new SystemMemoryReader({
        runner,
        hwMemsizeBytes: () => 17_179_869_184,
        now: () => 0,
        logger: readerLog,
      });
      const w = await world(TEXT_5, 'tester', async () => {
        await reader.read();
        return {};
      });
      w.pressure = WARNING;
      await w.clock.advance(15_000);
      const owner = await opened(w, OWNER_CAL);
      owner.reads('pressure', 'programs');
      const operator = await opened(w, OPERATOR_CAL);
      operator.reads('pressure', 'programs');
      await w.clock.advance(15_000);
      expect(readerLog.events('error')).toContain('resources.read_failed');
      expect(w.logger.events('error')).toContain('cloud.memory_summary_failed');
      const first = owner.numbered()[0]?.n;
      if (first !== undefined) {
        owner.again(first);
        await w.clock.advance(0);
      }
      expect(JSON.stringify(owner.frames())).not.toContain(MARKER);
      expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
      expect(JSON.stringify(w.published)).not.toContain(MARKER);
      expect(everything(w.logger)).not.toContain(MARKER);
      expect(everything(readerLog)).not.toContain(MARKER);
      expect(everything(readerLog)).toContain(bad === 'rejected-row' ? 'line 3' : 'exited 1');
    }
  });
});

describe('logs (A25, R27)', () => {
  it('logs no program name in any line while the marker is sent, programs as their count and the rest allowed', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    w.parts = {
      ...PARTS,
      others: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']
        .map((name, index) => ({ name, bytes: 100 - index }))
        .concat([{ name: MARKER, bytes: 900 }]),
    };
    await w.clock.advance(15_000);
    expect(JSON.stringify(tab.last())).toContain(MARKER);
    const sent = w.logger.entries
      .filter((entry) => entry.event === 'cloud.frame_sent' && entry.fields['kind'] === 'telemetry')
      .at(-1);
    const frame = sent?.fields['frame'] as Record<string, unknown>;
    expect(frame['programs']).toBe(5);
    expect(frame['ashaMem']).toEqual(ASHA);
    expect(frame['memPressure']).toBe('warning');
    expect(everything(w.logger)).not.toContain(MARKER);
  });

  it('logs no name where the reading fails or a frame is let go', async () => {
    const { w, tab } = await pressured(['pressure', 'programs']);
    await w.clock.advance(15_000);
    const [n] = tab.counters((frame) => JSON.stringify(frame).includes(MARKER));
    w.grant = TEXT_4;
    await w.usage.grantChanged();
    tab.again(n ?? -1);
    w.parts = new Error('ps exited with code 1');
    await w.clock.advance(15_000);
    expect(w.logger.events('error')).toContain('cloud.memory_summary_failed');
    expect(everything(w.logger)).not.toContain(MARKER);
    expect(everything(w.logger)).toContain('ps exited with code 1');
  });

  it('logs a telemetry frame through the allow-list: every key it names, `programs` as its count, a recent frame as its time and count', () => {
    const sample: Sample = {
      ...BASE,
      memPressure: 'critical',
      ashaMem: ASHA,
      programs: [...PROGRAMS, ['a', 3], ['b', 2], ['c', 1]] as [string, number][],
    };
    const logged = loggedFields({ kind: 'telemetry', sample });
    expect(logged).toEqual({ ...BASE, memPressure: 'critical', ashaMem: ASHA, programs: 5 });
    expect(JSON.stringify(logged)).not.toContain(MARKER);
    expect(loggedFields({ kind: 'recent', recent: { at: 5, age: 0, memTotal: 9, points: [[0, 1, 2, 3]] } })).toEqual({
      at: 5,
      points: 1,
    });
  });
});

// A26 is a static guard, and says so: the check-in is built from the binding and the host's facts, and shares no object
// with the sessions' sampler, so no test can make a name reach it. The guard is the body's exact keys and the code that
// builds it: the scheduler and the client import none of the modules that hold a reading, a point or a name.
describe('check-in (A26, R28): a static guard', () => {
  it('builds the check-in in modules that import none of the usage, pressure or summary modules', async () => {
    for (const file of ['scheduler.ts', 'client.ts']) {
      const source = await readFile(join(__dirname, '../../src/daemon/cloud', file), 'utf8');
      expect(source).not.toMatch(
        /memory-pressure|memory-summary|host-usage|recent-points|session-telemetry|usage-sampler/,
      );
    }
  });

  const HARDWARE = {
    model: 'Mac Studio',
    chip: 'Apple M3 Ultra',
    cpuCores: 32,
    gpuCores: 80,
    memoryBytes: 274_877_906_944,
    diskBytes: 3_996_329_328_640,
    os: 'macOS 26.5.2',
  };

  /** Every file under `dir`, whole. */
  it('carries the same keys and hardware as without pressure, and no word of a reading or a program in its calls or files', async () => {
    const { w, tab } = await pressured(['pressure', 'programs', 'recent']);
    await w.clock.advance(15_000);
    expect(JSON.stringify(tab.frames())).toContain(MARKER);

    const home = await mkdtemp(join(tmpdir(), 'asha-cloud-programs-'));
    try {
      const logger = new RecordingLogger();
      const store = bindingStore(
        harnessPaths({ ASHA_HOME: home }),
        logger,
        4242,
        () => false,
        () => Promise.resolve(false),
      );
      const cloud = new FakeCloud();
      const key = newHostKey();
      cloud.knowKey(key.publicKey);
      await store.save(
        {
          cloud: 'https://api-beta.simplyautonomous.ai',
          hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
          name: 'lab-mac',
          userName: 'testuser2',
          tokenExpiresAt: '2026-12-26T12:00:00.000Z',
          boundAt: '2026-11-26T11:00:00.000Z',
        },
        key.privateKey,
        'host.token.first',
      );
      cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } });
      const scheduler = new CheckinScheduler({
        store,
        client: cloud,
        schedule: () => () => undefined,
        now: () => 1_700_000_000_000,
        logger,
        report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
        startedAt: 1_700_000_000_000,
        lastActivity: () => 1_700_000_000_000,
        hardware: () => Promise.resolve(HARDWARE),
      });
      scheduler.start();
      await scheduler.idle();
      const body = cloud.calls[0]?.body as Record<string, unknown>;
      expect(Object.keys(body).sort(byCodeUnit)).toEqual([
        'build',
        'hardware',
        'platform',
        'state',
        'uptime',
        'usedInLast24h',
        'version',
      ]);
      expect(body['hardware']).toEqual(HARDWARE);
      for (const text of [JSON.stringify(cloud.calls), ...(await filesUnder(home))]) {
        for (const word of [MARKER, 'memPressure', 'ashaMem', 'programs', '"points"']) expect(text).not.toContain(word);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    // The session's own tag is the only trace of the tab in what was logged.
    expect(everything(w.logger)).toContain(sessionTag(tab.sid));
  });
});

describe('shared-only managed demand before role projection (A3, R19, R22)', () => {
  const OPERATOR_ALL = ['others', 'window', 'recent', 'pressure', 'programs', 'settings'] as const;

  it('takes one managed reading per eligible shared-only warning window and constructs no external name rows', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    let otherRows = 0;
    w.parts = {
      models: PARTS.models,
      vm: PARTS.vm,
      server: PARTS.server,
      get others() {
        otherRows += 1;
        return PARTS.others;
      },
    };
    const operator = demand('operator', OPERATOR_ALL);
    expect(wantedBy([operator])).toEqual({ managedWanted: true, programsWanted: false });
    const first = await w.usage.memory(wantedBy([operator]));
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(first.summary).toEqual({ ashaMem: ASHA });
    expect(first.summary?.programs).toBeUndefined();
    expect(otherRows).toBe(0);
    // Same window: the one summary, with no second managed read.
    const again = await w.usage.memory(wantedBy([operator]));
    expect(again).toBe(first);
    expect(w.partsCalls).toBe(1);
    // The next eligible warning window takes one managed read again.
    await w.clock.advance(15_000);
    const next = await w.usage.memory(wantedBy([operator]));
    expect(next).not.toBe(first);
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: false }]);
    expect(next.summary).toEqual({ ashaMem: ASHA });
    expect(otherRows).toBe(0);
  });

  it('waits for the next eligible read to add names after a renewed owner joins mid-window, with identical managed bytes and no second read', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    let otherRows = 0;
    w.parts = {
      models: PARTS.models,
      vm: PARTS.vm,
      server: PARTS.server,
      get others() {
        otherRows += 1;
        return PARTS.others;
      },
    };
    const operator = demand('operator', OPERATOR_ALL);
    const sharedOnly = await w.usage.memory(wantedBy([operator]));
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(sharedOnly.summary).toEqual({ ashaMem: ASHA });
    expect(sharedOnly.summary?.programs).toBeUndefined();
    expect(otherRows).toBe(0);

    const owner = demand('owner', ['pressure', 'programs']);
    const joined = wantedBy([operator, owner]);
    expect(joined).toEqual({ managedWanted: true, programsWanted: true });
    const sameWindow = await w.usage.memory(joined);
    expect(sameWindow).toBe(sharedOnly);
    expect(sameWindow.summary).toEqual({ ashaMem: ASHA });
    expect(sameWindow.summary?.programs).toBeUndefined();
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(otherRows).toBe(0);

    w.parts = PARTS;
    await w.clock.advance(15_000);
    const next = await w.usage.memory(wantedBy([operator, owner]));
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: true }]);
    expect(next.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });
    expect(next.summary?.ashaMem).toEqual(sharedOnly.summary?.ashaMem);
    expect(next.readAt).toBeGreaterThan(sharedOnly.readAt);
  });

  it('keeps one managed read and identical bytes whatever the session order, with names only for the eligible owner', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const operator = demand('operator', OPERATOR_ALL);
    const owner = demand('owner', ['pressure', 'programs']);
    const forward = wantedBy([operator, owner]);
    const reverse = wantedBy([owner, operator]);
    expect(forward).toEqual({ managedWanted: true, programsWanted: true });
    expect(reverse).toEqual(forward);
    const first = await w.usage.memory(forward);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(first.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });
    const again = await w.usage.memory(reverse);
    expect(again).toBe(first);
    expect(w.partsCalls).toBe(1);
  });

  it('reads per-session demand before projection: operator pressure is managed-only, and only an eligible owner asks for names', () => {
    expect(wantedBy([demand('operator', ['pressure'])])).toEqual({ managedWanted: true, programsWanted: false });
    expect(wantedBy([demand('operator', ['programs'])])).toEqual({ managedWanted: false, programsWanted: false });
    expect(wantedBy([demand('owner', ['pressure'])])).toEqual({ managedWanted: true, programsWanted: false });
    expect(wantedBy([demand('owner', ['programs'], { report: true, held: false })])).toEqual({
      managedWanted: false,
      programsWanted: false,
    });
    expect(wantedBy([demand('owner', ['programs'])])).toEqual({ managedWanted: true, programsWanted: true });
    expect(wantedBy([demand('owner', ['pressure', 'programs'], { report: false, held: false })])).toEqual({
      managedWanted: true,
      programsWanted: false,
    });
    expect(wantedBy([])).toEqual({ managedWanted: false, programsWanted: false });
  });

  it('calls no attribution with no eligible demand', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const nobody = [
      demand('operator', ['programs']),
      demand('owner', ['programs'], { report: true, held: false }),
      demand('owner', []),
    ];
    expect(wantedBy(nobody)).toEqual({ managedWanted: false, programsWanted: false });
    const view = await w.usage.memory(wantedBy(nobody));
    expect(view.summary).toBeUndefined();
    expect(w.partsCalls).toBe(0);
    expect(w.partsOptions).toEqual([]);
  });

  it('drops the names demand when the grant is revoked between reading and sending, with no second managed read', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const owner = demand('owner', ['pressure', 'programs']);
    const first = await w.usage.memory(wantedBy([owner]));
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(first.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });

    const revoked = demand('owner', ['pressure', 'programs'], { report: false, held: false });
    expect(wantedBy([revoked])).toEqual({ managedWanted: true, programsWanted: false });
    const sameWindow = await w.usage.memory(wantedBy([revoked]));
    expect(sameWindow).toBe(first);
    expect(w.partsCalls).toBe(1);

    await w.clock.advance(15_000);
    const next = await w.usage.memory(wantedBy([revoked]));
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: true }, { programs: false }]);
    expect(next.summary).toEqual({ ashaMem: ASHA });
    expect(next.summary?.programs).toBeUndefined();
  });

  it('does not reuse a pre-open summary for an operator opened after it: the next eligible window reads anew', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const preopen = await w.usage.memory(wantedBy([demand('owner', ['pressure'])]));
    expect(w.partsCalls).toBe(1);
    expect(preopen.readAt).toBe(15_000);

    await w.clock.advance(1_000);
    w.usage.opened('opened-later', 'operator');
    const freshParts: MemoryParts = {
      ...PARTS,
      models: [{ pid: 10, bytes: 4_000_000 }],
    };
    w.parts = freshParts;
    const operator = demand('operator', ['pressure', 'programs']);
    await w.clock.advance(14_000);
    const fresh = await w.usage.memory(wantedBy([operator]));
    expect(fresh).not.toBe(preopen);
    expect(fresh.readAt).toBe(30_000);
    expect(fresh.summary).toEqual({ ashaMem: { models: 4_000_000, vm: 2_500_000, server: 300_000 } });
    expect(fresh.summary?.programs).toBeUndefined();
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: false }]);
  });
});

describe('programs-only and pressure-only owner eligibility before role projection (FM-E05-S01-T03 A3, R2)', () => {
  const ALL_READS = ['others', 'window', 'recent', 'pressure', 'programs', 'settings'] as const;

  it('keeps operator demand managed-only and toggles a programs-only owner without losing names eligibility', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    let nameRows = 0;
    w.parts = {
      models: PARTS.models,
      vm: PARTS.vm,
      server: PARTS.server,
      get others() {
        nameRows += 1;
        return PARTS.others;
      },
    };
    const operator = demand('operator', ALL_READS);
    const pressureOnly = demand('owner', ['pressure']);
    const programsOnly = demand('owner', ['programs']);
    expect(wantedBy([operator])).toEqual({ managedWanted: true, programsWanted: false });
    const managed = await w.usage.memory(wantedBy([operator, pressureOnly]));
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(managed.summary).toEqual({ ashaMem: ASHA });
    expect(nameRows).toBe(0);

    await w.clock.advance(15_000);
    expect(wantedBy([pressureOnly])).toEqual({ managedWanted: true, programsWanted: false });
    expect(wantedBy([programsOnly])).toEqual({ managedWanted: true, programsWanted: true });
    const shared = await w.usage.memory(wantedBy([pressureOnly, programsOnly]));
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: true }]);
    expect(shared.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });
    expect(nameRows).toBeGreaterThan(0);

    await w.clock.advance(15_000);
    const withPressure = demand('owner', ['pressure', 'programs']);
    const toggledOn = await w.usage.memory(wantedBy([pressureOnly, withPressure]));
    expect(w.partsCalls).toBe(3);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: true }, { programs: true }]);
    expect(toggledOn.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });
    await w.clock.advance(15_000);
    const toggledOff = await w.usage.memory(wantedBy([pressureOnly, programsOnly]));
    expect(w.partsCalls).toBe(4);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: true }, { programs: true }, { programs: true }]);
    expect(toggledOff.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });
  });

  it('shares one managed read and names across warning and hold, then clears names and replay at recovery and unknown before a fresh request', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const programsOwner = await opened(w);
    const pressureOwner = await opened(w);
    programsOwner.reads('programs');
    pressureOwner.reads('pressure');
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(programsOwner.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(pressureOwner.last())).not.toContain('programs');
    expect(pressureOwner.last()['ashaMem']).toEqual(ASHA);
    expect(JSON.stringify(pressureOwner.frames())).not.toContain(MARKER);
    const firstMarkers = programsOwner.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(firstMarkers).toHaveLength(1);

    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: true }, { programs: true }]);
    expect(programsOwner.last()['programs']).toEqual(PROGRAMS);
    expect(pressureOwner.last()['ashaMem']).toEqual(ASHA);
    const holdMarkers = programsOwner.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(holdMarkers.length).toBeGreaterThan(firstMarkers.length);

    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(keysOf(programsOwner.last())).not.toContain('programs');
    expect(keysOf(pressureOwner.last())).not.toContain('ashaMem');
    expect(JSON.stringify(programsOwner.frames().at(-1))).not.toContain(MARKER);
    const refusedAtRecovery = w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused').length;
    const published = w.published.length;
    for (const n of holdMarkers) programsOwner.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(
      refusedAtRecovery + holdMarkers.length,
    );

    w.pressure = UNKNOWN;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(keysOf(programsOwner.last())).not.toContain('memPressure');
    expect(keysOf(pressureOwner.last())).not.toContain('memPressure');

    const fresh = await opened(w);
    fresh.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(JSON.stringify(fresh.frames())).not.toContain(MARKER);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    expect(w.partsOptions.at(-1)).toEqual({ programs: true });
    expect(fresh.last()['programs']).toEqual(PROGRAMS);
    expect(programsOwner.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(pressureOwner.last())).not.toContain('programs');
  });

  it('drops a session names and cached replay when it removes programs during a read beside another eligible owner', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const removed = await opened(w);
    const remaining = await opened(w);
    removed.reads('pressure', 'programs');
    remaining.reads('pressure', 'programs');
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(removed.last()['programs']).toEqual(PROGRAMS);
    expect(remaining.last()['programs']).toEqual(PROGRAMS);
    const removedMarkers = removed.counters((frame) => JSON.stringify(frame).includes(MARKER));
    const remainingMarkers = remaining.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(removedMarkers).toHaveLength(1);
    expect(remainingMarkers).toHaveLength(1);

    w.onParts = () => {
      removed.reads('pressure');
      return Promise.resolve();
    };
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: true }, { programs: true }]);
    expect(JSON.stringify(removed.last())).not.toContain(MARKER);
    expect(keysOf(removed.last())).not.toContain('programs');
    expect(remaining.last()['programs']).toEqual(PROGRAMS);
    const published = w.published.length;
    removed.again(removedMarkers[0] ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(1);
    remaining.again(remainingMarkers[0] ?? -1);
    await w.clock.advance(0);
    expect(remaining.copies(remainingMarkers[0] ?? -1)).toBe(2);
  });

  it('drops names and cached replay on a grant revoked during a read, while an eligible owner record still asks for names', async () => {
    const w = await world();
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const revoked = demand('owner', ['pressure', 'programs'], { report: false, held: false });
    const eligible = demand('owner', ['pressure', 'programs']);
    expect(wantedBy([revoked])).toEqual({ managedWanted: true, programsWanted: false });
    expect(wantedBy([revoked, eligible])).toEqual({ managedWanted: true, programsWanted: true });
    const shared = await w.usage.memory(wantedBy([revoked, eligible]));
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(shared.summary).toEqual({ ashaMem: ASHA, programs: PROGRAMS });

    const relay = await world();
    relay.pressure = WARNING;
    await relay.clock.advance(15_000);
    const a = await opened(relay);
    const b = await opened(relay);
    a.reads('pressure', 'programs');
    b.reads('pressure', 'programs');
    await relay.clock.advance(15_000);
    expect(relay.partsCalls).toBe(1);
    const aMarkers = a.counters((frame) => JSON.stringify(frame).includes(MARKER));
    const bMarkers = b.counters((frame) => JSON.stringify(frame).includes(MARKER));
    expect(aMarkers).toHaveLength(1);
    expect(bMarkers).toHaveLength(1);

    relay.onParts = async () => {
      relay.grant = WITHDRAWN;
      await relay.usage.grantChanged();
    };
    await relay.clock.advance(15_000);
    expect(relay.partsCalls).toBe(2);
    expect(relay.partsOptions).toEqual([{ programs: true }, { programs: true }]);
    for (const tab of [a, b]) {
      expect(JSON.stringify(tab.last())).not.toContain(MARKER);
      expect(keysOf(tab.last())).not.toContain('programs');
    }
    const published = relay.published.length;
    a.again(aMarkers[0] ?? -1);
    b.again(bMarkers[0] ?? -1);
    await relay.clock.advance(0);
    expect(relay.published).toHaveLength(published);
    expect(relay.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(2);
  });
});

describe('operator pressure projection and post-open rules (FM-E05-S02-T02 A3, R2, R7, R20, R25)', () => {
  const OPERATOR_KEYS = [
    ...SIX,
    'loaded',
    'others',
    'cpuCores',
    'cpuPercent',
    'gpuPercent',
    'at',
    'age',
    'next',
    'memPressure',
    'ashaMem',
  ].sort(byCodeUnit);
  const OWNER_KEYS = [...OPERATOR_KEYS, 'programs'].sort(byCodeUnit);

  it('gives an owner alone who named all six exact keys with names and recent', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const owner = await opened(w, OWNER_CAL);
    owner.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(0);
    await w.clock.advance(14_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(keysOf(owner.last())).toEqual(OWNER_KEYS);
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    expect(owner.frames('recent')).toHaveLength(1);
  });

  it('sends an operator under text 4 only post-open pressure data', async () => {
    const w = await world(TEXT_4);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure');
    await w.clock.advance(0);
    expect(keysOf(operator.last())).not.toContain('memPressure');
    expect(keysOf(operator.last())).not.toContain('ashaMem');
    await w.clock.advance(14_000);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(CLAMPED);
    await w.clock.advance(15_000);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
  });

  it('gives an operator requesting all six reads on a fresh post-open warning exact keys and one managed read with no names', async () => {
    const w = await world();
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(0);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(keysOf(operator.last())).toEqual(OPERATOR_KEYS);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(operator.frames('recent')).toEqual([]);
    expect(operator.frames('switches')).toEqual([]);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
  });

  it('sends an operator opened during warning no pre-open pressure data on text 5, then the first post-open warning', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
    await w.clock.advance(0);
    expect(keysOf(operator.last())).not.toContain('memPressure');
    expect(keysOf(operator.last())).not.toContain('ashaMem');
    expect(keysOf(operator.last())).not.toContain('programs');
    expect(operator.frames('recent')).toEqual([]);
    expect(operator.frames('switches')).toEqual([]);
    await w.clock.advance(14_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(operator.last())).not.toContain('programs');
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
  });

  it('rejects a stale hold from a pre-open warning for an operator, then allows the first fresh warning', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure');
    await w.clock.advance(0);
    expect(keysOf(operator.last())).not.toContain('memPressure');
    expect(keysOf(operator.last())).not.toContain('ashaMem');
    await w.clock.advance(14_000);
    expect(operator.last()['memPressure']).toBe('normal');
    expect(keysOf(operator.last())).not.toContain('ashaMem');
    expect(w.partsCalls).toBe(1);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(w.partsCalls).toBe(2);
  });

  it('sends an operator a post-open hold with managed bytes after a warning read after its open', async () => {
    const w = await world(TEXT_5);
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure');
    await w.clock.advance(0);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(operator.last()['memPressure']).toBe('normal');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
  });

  it('omits pressure keys without a pressure read or on unknown, and keeps names for a programs-only owner', async () => {
    const noPressure = await pressured(['others', 'window', 'recent', 'programs', 'settings'], WARNING, OPERATOR_CAL);
    await noPressure.w.clock.advance(15_000);
    expect(keysOf(noPressure.tab.last())).not.toContain('memPressure');
    expect(keysOf(noPressure.tab.last())).not.toContain('ashaMem');
    expect(keysOf(noPressure.tab.last())).not.toContain('programs');
    expect(noPressure.tab.frames('recent')).toEqual([]);
    expect(noPressure.w.partsCalls).toBe(0);

    const unknown = await pressured(['pressure'], UNKNOWN, OPERATOR_CAL);
    await unknown.w.clock.advance(15_000);
    expect(keysOf(unknown.tab.last())).not.toContain('memPressure');
    expect(keysOf(unknown.tab.last())).not.toContain('ashaMem');
    expect(unknown.w.partsCalls).toBe(0);

    const owner = await pressured(['programs']);
    await owner.w.clock.advance(15_000);
    expect(owner.w.partsCalls).toBe(1);
    expect(owner.w.partsOptions).toEqual([{ programs: true }]);
    expect(owner.tab.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(owner.tab.last())).not.toContain('memPressure');
    expect(keysOf(owner.tab.last())).not.toContain('ashaMem');
    expect(keysOf(owner.tab.last())).toEqual(
      [...SIX, 'loaded', 'cpuCores', 'cpuPercent', 'gpuPercent', 'programs'].sort(byCodeUnit),
    );
  });

  it('suppresses operator pressure on telemetry off and when the operator loses session authority', async () => {
    const off = await world(TEXT_5);
    off.pressure = WARNING;
    await off.clock.advance(15_000);
    await off.clock.advance(1_000);
    const offTab = await opened(off, OPERATOR_CAL);
    offTab.reads('others', 'pressure', 'programs');
    await off.clock.advance(0);
    await off.clock.advance(14_000);
    expect(offTab.last()['memPressure']).toBe('warning');
    expect(offTab.last()['ashaMem']).toEqual(ASHA);
    off.telemetry = false;
    await off.usage.grantChanged();
    const beforeOff = offTab.frames().length;
    const callsOff = off.partsCalls;
    await off.clock.advance(30_000);
    expect(offTab.frames()).toHaveLength(beforeOff);
    expect(off.partsCalls).toBe(callsOff);

    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'pressure', 'programs');
    await w.clock.advance(0);
    await w.clock.advance(14_000);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    const beforeLoss = operator.frames('telemetry').length;
    w.sessions.closeAll('sharing-off');
    const callsLoss = w.partsCalls;
    await w.clock.advance(30_000);
    expect(operator.frames('telemetry')).toHaveLength(beforeLoss);
    expect(w.partsCalls).toBe(callsLoss);
  });

  it.each([
    ['operator then owner', OPERATOR_CAL, OWNER_CAL],
    ['owner then operator', OWNER_CAL, OPERATOR_CAL],
  ])(
    'gives exact owner and operator keys and one managed read in join order %s',
    async (_name, firstCal, secondCal) => {
      const w = await world(TEXT_5);
      w.pressure = WARNING;
      await w.clock.advance(15_000);
      await w.clock.advance(1_000);
      const first = await opened(w, firstCal);
      const second = await opened(w, secondCal);
      first.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
      second.reads('others', 'window', 'recent', 'pressure', 'programs', 'settings');
      await w.clock.advance(0);
      await w.clock.advance(14_000);
      const owner = firstCal === OWNER_CAL ? first : second;
      const operator = firstCal === OPERATOR_CAL ? first : second;
      expect(w.partsCalls).toBe(1);
      expect(w.partsOptions).toEqual([{ programs: true }]);
      expect(keysOf(owner.last())).toEqual(OWNER_KEYS);
      expect(keysOf(operator.last())).toEqual(OPERATOR_KEYS);
      expect(owner.last()['programs']).toEqual(PROGRAMS);
      expect(owner.last()['ashaMem']).toEqual(operator.last()['ashaMem']);
      expect(owner.frames('recent')).toHaveLength(1);
      expect(operator.frames('recent')).toEqual([]);
      expect(operator.frames('switches')).toEqual([]);
      expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
    },
  );

  it('treats duplicate reads from one session as one demand, with no extra frame or repeated read', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure');
    operator.reads('pressure', 'pressure', 'pressure');
    await w.clock.advance(0);
    await w.clock.advance(14_000);
    expect(w.partsCalls).toBe(1);
    expect(operator.frames('telemetry')).toHaveLength(2);
    operator.reads('pressure');
    await w.clock.advance(0);
    expect(operator.frames('telemetry')).toHaveLength(2);
    expect(w.partsCalls).toBe(1);
  });

  it('withdraws during an awaited operator read, dropping names and replay while post-open pressure remains', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others', 'pressure', 'programs');
    await w.clock.advance(0);
    await w.clock.advance(14_000);
    const kept = operator.counters((frame) => frame['k'] === 'telemetry');
    expect(kept.length).toBeGreaterThanOrEqual(2);
    w.onParts = async () => {
      w.grant = WITHDRAWN;
      await w.usage.grantChanged();
    };
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(keysOf(operator.last())).not.toContain('programs');
    expect(operator.frames('recent')).toEqual([]);
    expect(JSON.stringify(operator.frames())).not.toContain(MARKER);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(CLAMPED);
    const published = w.published.length;
    for (const n of kept) operator.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(kept.length);
  });

  it('clears operator replay on leaving pressure reads and on recovery', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    await w.clock.advance(1_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('pressure', 'others');
    await w.clock.advance(0);
    await w.clock.advance(14_000);
    const first = operator.counters((frame) => frame['k'] === 'telemetry');
    expect(first).toHaveLength(2);
    operator.reads('others');
    await w.clock.advance(0);
    let published = w.published.length;
    operator.again(first[0] ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(1);

    operator.reads('pressure');
    await w.clock.advance(0);
    await w.clock.advance(15_000);
    const second = operator.counters((frame) => frame['k'] === 'telemetry');
    expect(second.length).toBeGreaterThan(first.length);
    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    published = w.published.length;
    operator.again(second.at(-1) ?? -1);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.repeat_refused')).toHaveLength(2);
  });
});

describe('synthetic denied, unsupported, duplicated and recovering low-memory cases (FM-E05-S03-T02 A1, R1)', () => {
  const ALL_READS = ['others', 'window', 'pressure', 'programs'] as const;
  const VM_STAT_MIN = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               1.',
    'Pages inactive:                           1.',
    'Pages speculative:                        1.',
    'Pages wired down:                         1.',
    'Anonymous pages:                          1.',
    'Pages occupied by compressor:             1.',
  ].join('\n');
  const BASE_KEYS = {
    cpuLoad: BASE.cpuLoad,
    memUsed: 6_442_450_944,
    memTotal: MEM_TOTAL,
    diskFree: BASE.diskFree,
    agents: BASE.agents,
    models: BASE.models,
    others: BASE.others,
  };
  const DIRECT_BASE_KEYS = {
    cpuLoad: BASE.cpuLoad,
    memUsed: BASE.memUsed,
    memTotal: BASE.memTotal,
    diskFree: BASE.diskFree,
    agents: BASE.agents,
    models: BASE.models,
    others: BASE.others,
  };

  it('denied managed read: sends base telemetry and the pressure word without details, error stack and frames marker-free', async () => {
    const readerLog = new RecordingLogger();
    const runner = new FakeRunner()
      .on('vm_stat', ok(VM_STAT_MIN))
      .on('ps', { code: 1, stdout: '', stderr: `${MARKER} ps: denied` });
    const reader = new SystemMemoryReader({
      runner,
      hwMemsizeBytes: () => 17_179_869_184,
      now: () => 0,
      logger: readerLog,
    });
    const w = await world(TEXT_5, 'tester', async () => {
      await reader.read();
      return {};
    });
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const owner = await opened(w);
    owner.reads(...ALL_READS);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads(...ALL_READS);
    await w.clock.advance(15_000);

    expect(readerLog.events('error')).toContain('resources.read_failed');
    expect(w.logger.events('error')).toContain('cloud.memory_summary_failed');
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject(BASE_KEYS);
      expect(tab.last()['memPressure']).toBe('warning');
      expect(keysOf(tab.last())).not.toContain('ashaMem');
      expect(keysOf(tab.last())).not.toContain('programs');
      expect(JSON.stringify(tab.frames())).not.toContain(MARKER);
      const sample = { ...tab.last() };
      delete sample['k'];
      expect(
        JSON.parse(writeHostFrame({ kind: 'telemetry', sample: sample as unknown as Sample }).toString('utf8')),
      ).toEqual(tab.last());
    }
    expect(everything(w.logger)).not.toContain(MARKER);
    expect(everything(readerLog)).not.toContain(MARKER);
    expect(everything(readerLog)).toContain('exited 1');
  });

  it('unsupported platform: reads pressure as unknown without running sysctl, and sends base telemetry without detail keys', async () => {
    const clock = new FakeClock();
    const runner = new FakeRunner();
    const logger = new RecordingLogger();
    const pressure = new MemoryPressure({ runner, mac: false, clock, logger });
    expect(await pressure.read()).toEqual({ state: 'unknown' });
    expect(await pressure.read()).toEqual({ state: 'unknown' });
    expect(runner.calls).toEqual([]);
    expect(logger.entries).toEqual([]);

    const memory: MemoryView = {
      pressure: { state: 'unknown' },
      readAt: 0,
      summary: { ashaMem: ASHA, programs: PROGRAMS },
    };
    for (const role of ['owner', 'operator'] as const) {
      const sample = sessionSample({
        role,
        reads: readsOf([...ALL_READS], role),
        base: BASE,
        reading: { figures: {}, pending: false },
        at: 1_700_000_000_000,
        now: 1_700_000_010_000,
        nextCloseIn: 12_000,
        memory,
        report: true,
        held: true,
      });
      expect(sample).toMatchObject(DIRECT_BASE_KEYS);
      expect(sample).not.toHaveProperty('memPressure');
      expect(sample).not.toHaveProperty('ashaMem');
      expect(sample).not.toHaveProperty('programs');
      const wire = JSON.parse(writeHostFrame({ kind: 'telemetry', sample }).toString('utf8')) as Record<
        string,
        unknown
      >;
      expect(wire).toMatchObject({ k: 'telemetry', ...DIRECT_BASE_KEYS });
      expect(wire).not.toHaveProperty('memPressure');
      expect(wire).not.toHaveProperty('ashaMem');
      expect(wire).not.toHaveProperty('programs');
    }
  });

  it('duplicated process rows, PIDs and reads: one managed read and one deduplicated frame keep base telemetry', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    w.parts = {
      models: [
        { pid: 10, bytes: 1_000_000 },
        { pid: 10, bytes: 1_000_000 },
      ],
      vm: [
        { pid: 20, bytes: 2_000_000 },
        { pid: 21, bytes: 500_000 },
        { pid: 20, bytes: 2_000_000 },
      ],
      server: [{ pid: 30, bytes: 300_000 }],
      others: [
        { name: MARKER, bytes: 9_000_000 },
        { name: MARKER, bytes: 100 },
        { name: 'Safari', bytes: 5_000_000 },
        { name: 'Safari', bytes: 1_000_000 },
        { name: 'Safari', bytes: 1_000_000 },
      ],
    };
    const owner = await opened(w);
    owner.reads(...ALL_READS);
    owner.reads(...ALL_READS);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads(...ALL_READS);
    operator.reads(...ALL_READS);
    await w.clock.advance(15_000);

    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: true }]);
    expect(owner.last()['ashaMem']).toEqual({ models: 1_000_000, vm: 2_500_000, server: 300_000 });
    expect(owner.last()['programs']).toEqual([
      [MARKER, 9_000_100],
      ['Safari', 7_000_000],
    ]);
    expect(operator.last()['ashaMem']).toEqual({ models: 1_000_000, vm: 2_500_000, server: 300_000 });
    expect(keysOf(operator.last())).not.toContain('programs');
    for (const tab of [owner, operator]) expect(tab.last()).toMatchObject(BASE_KEYS);
    expect(everything(w.logger)).not.toContain(MARKER);
  });

  it('recovering cases: L2 hold keeps details through the first normal, clears them at the second normal and unknown, and base telemetry survives', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const owner = await opened(w);
    owner.reads(...ALL_READS);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads(...ALL_READS);
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(owner.last()['memPressure']).toBe('warning');
    expect(owner.last()['ashaMem']).toEqual(ASHA);
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(operator.last())).not.toContain('programs');

    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject(BASE_KEYS);
      expect(tab.last()['memPressure']).toBe('normal');
      expect(tab.last()['ashaMem']).toEqual(ASHA);
    }
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(operator.last())).not.toContain('programs');
    const heldFrames = owner.counters((frame) => JSON.stringify(frame).includes(MARKER));

    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject(BASE_KEYS);
      expect(tab.last()['memPressure']).toBe('normal');
      expect(keysOf(tab.last())).not.toContain('ashaMem');
      expect(keysOf(tab.last())).not.toContain('programs');
    }
    const published = w.published.length;
    for (const n of heldFrames) owner.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);

    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    w.pressure = UNKNOWN;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject(BASE_KEYS);
      expect(keysOf(tab.last())).not.toContain('memPressure');
      expect(keysOf(tab.last())).not.toContain('ashaMem');
      expect(keysOf(tab.last())).not.toContain('programs');
    }
    expect(everything(w.logger)).not.toContain(MARKER);
  });

  it('log, stack-trace, error and storage sinks keep the marker and memory fields out independently of static guards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-fm-e05-s03-t02-'));
    const home = join(dir, 'home');
    const logFile = join(dir, 'logs', 'daemon.jsonl');
    await mkdir(home, { recursive: true });
    try {
      const echoes: string[] = [];
      const sink = new JsonLinesLogger({
        file: logFile,
        echo: (line) => echoes.push(line),
        clock: () => new Date(1_700_000_000_000),
      });
      const runner = new FakeRunner()
        .on('vm_stat', ok(VM_STAT_MIN))
        .on('ps', { code: 1, stdout: '', stderr: `${MARKER} ps: denied` });
      const reader = new SystemMemoryReader({
        runner,
        hwMemsizeBytes: () => 17_179_869_184,
        now: () => 0,
        logger: sink,
      });
      let failure: unknown;
      try {
        await reader.read();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      sink.error('cloud.memory_summary_failed', { error: failure });

      const w = await world(TEXT_5, 'tester', undefined, sink);
      w.pressure = WARNING;
      await w.clock.advance(15_000);
      const owner = await opened(w);
      owner.reads(...ALL_READS);
      await w.clock.advance(15_000);
      expect(owner.last()['programs']).toEqual(PROGRAMS);

      const store = bindingStore(
        harnessPaths({ ASHA_HOME: home }),
        w.logger,
        4242,
        () => false,
        () => Promise.resolve(false),
      );
      const cloud = new FakeCloud();
      const key = newHostKey();
      cloud.knowKey(key.publicKey);
      await store.save(
        {
          cloud: 'https://api-beta.simplyautonomous.ai',
          hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
          name: 'lab-mac',
          userName: 'testuser2',
          tokenExpiresAt: '2026-12-26T12:00:00.000Z',
          boundAt: '2026-11-26T11:00:00.000Z',
        },
        key.privateKey,
        'host.token.first',
      );
      cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } });
      const scheduler = new CheckinScheduler({
        store,
        client: cloud,
        schedule: () => () => undefined,
        now: () => 1_700_000_000_000,
        logger: w.logger,
        report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
        startedAt: 1_700_000_000_000,
        lastActivity: () => 1_700_000_000_000,
      });
      scheduler.start();
      await scheduler.idle();
      const body = cloud.calls[0]?.body as Record<string, unknown>;

      const logText = await readFile(logFile, 'utf8');
      expect(logText).toContain('resources.read_failed');
      expect(logText).toContain('cloud.memory_summary_failed');
      expect(logText).toContain('cloud.frame_sent');
      expect(logText).toContain('"stack"');
      expect(logText).not.toContain(MARKER);
      expect(echoes.join('\n')).not.toContain(MARKER);

      expect(body).not.toHaveProperty('memPressure');
      expect(body).not.toHaveProperty('ashaMem');
      expect(body).not.toHaveProperty('programs');
      expect(body).not.toHaveProperty('points');
      const sinkNames = await readdir(home, { recursive: true, withFileTypes: true });
      const storageFiles = await Promise.all(
        sinkNames.filter((each) => each.isFile()).map((each) => readFile(join(each.parentPath, each.name), 'utf8')),
      );
      for (const text of [JSON.stringify(cloud.calls), ...storageFiles]) {
        expect(text).not.toContain(MARKER);
        for (const word of ['memPressure', 'ashaMem', 'programs', '"points"']) expect(text).not.toContain(word);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('shared memory accuracy and privacy end to end (FM-E05-S03-T02 A4, R2)', () => {
  const ALL_READS = ['others', 'window', 'recent', 'pressure', 'programs', 'settings'] as const;
  const isMarker = (frame: Record<string, unknown>): boolean => JSON.stringify(frame).includes(MARKER);
  const WORLD_BASE = {
    cpuLoad: BASE.cpuLoad,
    memUsed: 6_442_450_944,
    memTotal: MEM_TOTAL,
    diskFree: BASE.diskFree,
    agents: BASE.agents,
    models: BASE.models,
  };

  it('operator alone and alongside a renewed owner compare exact ASHA figures while programs stay owner-only and out of shared sinks', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads(...ALL_READS);
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(operator.last()['memPressure']).toBe('warning');
    expect(operator.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(operator.last())).not.toContain('programs');
    const alone = operator.last()['ashaMem'];

    const ownerAll = await opened(w);
    ownerAll.reads(...ALL_READS);
    const pressureOnly = await opened(w);
    pressureOnly.reads('pressure');
    const programsOnly = await opened(w);
    programsOnly.reads('programs');
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(w.partsOptions).toEqual([{ programs: false }, { programs: true }]);
    expect(operator.last()['ashaMem']).toEqual(alone);
    expect(ownerAll.last()['ashaMem']).toEqual(operator.last()['ashaMem']);
    expect(pressureOnly.last()['ashaMem']).toEqual(operator.last()['ashaMem']);
    expect(ownerAll.last()['programs']).toEqual(PROGRAMS);
    expect(programsOnly.last()['programs']).toEqual(PROGRAMS);
    expect(keysOf(programsOnly.last())).not.toContain('ashaMem');
    expect(keysOf(pressureOnly.last())).not.toContain('programs');
    expect(keysOf(operator.last())).not.toContain('programs');
    for (const shared of [operator, pressureOnly]) {
      expect(shared.frames().some(isMarker)).toBe(false);
    }
    expect(everything(w.logger)).not.toContain(MARKER);
    // Borrowed permission: an operator's reads never include programs, and even a direct operator sample with a
    // programs read and a full owner summary gets ASHA figures without names.
    expect(readsOf(['pressure', 'programs'], 'operator').has('programs')).toBe(false);
    const borrowed = sessionSample({
      role: 'operator',
      reads: new Set(['pressure', 'programs']),
      base: { ...BASE, memUsed: 6_442_450_944, memTotal: MEM_TOTAL },
      reading: { figures: {}, pending: false },
      at: 1_700_000_000_000,
      now: 1_700_000_010_000,
      nextCloseIn: 12_000,
      memory: { pressure: WARNING, readAt: 0, summary: { ashaMem: ASHA, programs: PROGRAMS } },
      report: true,
      held: true,
    });
    expect(borrowed.ashaMem).toEqual(ASHA);
    expect(keysOf({ k: 'telemetry', ...borrowed })).not.toContain('programs');
    expect(JSON.stringify(borrowed)).not.toContain(MARKER);

    // The operator's kept/replayed state never carries a program name either.
    for (const n of operator.counters((frame) => frame['k'] === 'telemetry')) operator.again(n);
    await w.clock.advance(0);
    expect(operator.frames().some(isMarker)).toBe(false);

    // The shared check-in call and storage under ASHA_HOME hold no marker while the owner summary does.
    const home = await mkdtemp(join(tmpdir(), 'asha-fm-e05-s03-t02-a4-'));
    try {
      const store = bindingStore(
        harnessPaths({ ASHA_HOME: home }),
        w.logger,
        4242,
        () => false,
        () => Promise.resolve(false),
      );
      const cloud = new FakeCloud();
      const key = newHostKey();
      cloud.knowKey(key.publicKey);
      await store.save(
        {
          cloud: 'https://api-beta.simplyautonomous.ai',
          hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
          name: 'lab-mac',
          userName: 'testuser2',
          tokenExpiresAt: '2026-12-26T12:00:00.000Z',
          boundAt: '2026-11-26T11:00:00.000Z',
        },
        key.privateKey,
        'host.token.first',
      );
      cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } });
      const scheduler = new CheckinScheduler({
        store,
        client: cloud,
        schedule: () => () => undefined,
        now: () => 1_700_000_000_000,
        logger: w.logger,
        report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
        startedAt: 1_700_000_000_000,
        lastActivity: () => 1_700_000_000_000,
      });
      scheduler.start();
      await scheduler.idle();
      expect(JSON.stringify(cloud.calls)).not.toContain(MARKER);
      for (const text of await filesUnder(home)) expect(text).not.toContain(MARKER);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('recovery and withdrawal between sends clear shared details, stop stale replay and keep ASHA figures equal through the hold', async () => {
    const w = await world(TEXT_5);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const owner = await opened(w);
    owner.reads(...ALL_READS);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads(...ALL_READS);
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    const firstAsha = operator.last()['ashaMem'];
    expect(owner.last()['ashaMem']).toEqual(firstAsha);
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    expect(operator.frames().some(isMarker)).toBe(false);

    w.pressure = HOLD;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    expect(operator.last()['memPressure']).toBe('normal');
    expect(operator.last()['ashaMem']).toEqual(firstAsha);
    expect(owner.last()['ashaMem']).toEqual(firstAsha);
    expect(owner.last()['programs']).toEqual(PROGRAMS);
    expect(operator.frames().some(isMarker)).toBe(false);
    const holdFrames = owner.counters((frame) => frame['k'] === 'telemetry' && JSON.stringify(frame).includes(MARKER));
    expect(holdFrames.length).toBeGreaterThan(0);

    w.pressure = NORMAL;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(2);
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject(WORLD_BASE);
      expect(tab.last()['memPressure']).toBe('normal');
      expect(keysOf(tab.last())).not.toContain('ashaMem');
      expect(keysOf(tab.last())).not.toContain('programs');
    }
    expect(operator.frames().some(isMarker)).toBe(false);
    const published = w.published.length;
    for (const n of holdFrames) owner.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(published);
    expect(everything(w.logger)).not.toContain(MARKER);

    w.pressure = WARNING;
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(3);
    expect(keysOf(owner.last())).toContain('programs');
    const renewalFrames = owner.counters(
      (frame) => frame['k'] === 'telemetry' && JSON.stringify(frame).includes(MARKER),
    );
    w.grant = WITHDRAWN;
    await w.usage.grantChanged();
    await w.clock.advance(15_000);
    for (const tab of [owner, operator]) {
      expect(tab.last()).toMatchObject({
        cpuLoad: BASE.cpuLoad,
        diskFree: BASE.diskFree,
        agents: BASE.agents,
        models: BASE.models,
      });
      expect(keysOf(tab.last())).not.toContain('programs');
    }
    expect(JSON.stringify(owner.last())).not.toContain(MARKER);
    expect(operator.frames().some(isMarker)).toBe(false);
    const afterWithdrawal = w.published.length;
    for (const n of renewalFrames) owner.again(n);
    await w.clock.advance(0);
    expect(w.published).toHaveLength(afterWithdrawal);
    expect(everything(w.logger)).not.toContain(MARKER);
  });

  it('rejects an old-grant owner borrowing programs permission while returning its ASHA figures', async () => {
    const w = await world(TEXT_4);
    w.pressure = WARNING;
    await w.clock.advance(15_000);
    const owner = await opened(w);
    owner.reads(...ALL_READS);
    await w.clock.advance(15_000);
    expect(w.partsCalls).toBe(1);
    expect(w.partsOptions).toEqual([{ programs: false }]);
    expect(owner.last()['ashaMem']).toEqual(ASHA);
    expect(keysOf(owner.last())).not.toContain('programs');
    expect(owner.frames().some(isMarker)).toBe(false);
    expect(everything(w.logger)).not.toContain(MARKER);
  });
});

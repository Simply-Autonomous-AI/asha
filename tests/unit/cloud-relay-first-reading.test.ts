// The first reading and the frames after it (plan server, "Fleet Readings, Settings And Memory", R7 to R10; A6 to A9):
// the relay's sessions over the one sampler, both on the shared fake clock. A test plays each tab as the website does: it
// rings, reads the host's `hello`, derives the session's keys, seals its `open` and `reads`, and decrypts what the host
// published to it. The sampler closes a window every 15 s from the moment the test starts it, whatever is open.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
import type { Sample } from '../../src/daemon/cloud/relay-frames.js';
import { KeptFrames } from '../../src/daemon/cloud/relay-kept.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { HostSessions, sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';
import { RecordingLogger } from '../helpers/fakes.js';

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const OWNER_CAL = 'ca'.repeat(20);
const OPERATOR_CAL = 'cb'.repeat(20);
/** The fake clock's wall time at its monotonic 0. */
const WALL = new FakeClock().wall;

const TEXT_5: Grant = { hostId: 'host-a', report: true, held: true };
const TEXT_4: Grant = { hostId: 'host-a', report: true, held: false };
/** 6 of 8 GiB, as each window's memory read gives it. */
const MEM_USED = 6_442_450_944;
const MEM_TOTAL = 8_589_934_592;
/** What each window's point adds: one core 25% busy, the GPU at 42. */
const FIGURES = { cpuCores: 1, cpuPercent: 25, gpuPercent: 42 };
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
const { others: OTHERS, ...WITHOUT_OTHERS } = BASE;
/** A base sample whose models name the marker program, R7's case: it must never reach a text-4 session opened after it. */
const MARKED: Sample = { ...BASE, agents: 7, models: ['zzmarkerprog-model'] };
/** R8: the first frame waits this long after the open for the page's `reads`. */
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
  /** When each base sample was taken, by the monotonic clock. */
  readonly takes: number[];
  grant: Grant | null;
  /** How long a grant read asked for now takes to answer. */
  grantMs: number;
  /** The base sample a take begun at `at` gives (none where it failed), and how long it takes to answer. */
  source: (at: number) => { readonly sample: Sample | undefined; readonly ms: number };
}

/** The relay's sessions over the one sampler, on one fake clock; the sampler started at 0 unless the clock is set up first. */
async function world(
  grant: Grant | null,
  fixture?: FirstReadingFixture,
  setupClock?: (clock: FakeClock) => void,
): Promise<World> {
  const clock = new FakeClock();
  setupClock?.(clock);
  const logger = new RecordingLogger();
  let ticks = 0;
  let cpuReads = 0;
  let memoryReads = 0;
  const fixtureCounters = [
    { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
    { user: 25, nice: 0, sys: 0, idle: 75, irq: 0 },
    { user: 50, nice: 0, sys: 0, idle: 150, irq: 0 },
    { user: 125, nice: 0, sys: 0, idle: 175, irq: 0 },
  ];
  const w: Omit<World, 'sessions' | 'usage'> = {
    clock,
    logger,
    published: [],
    handlers: new Map(),
    takes: [],
    grant,
    grantMs: 0,
    source: () => ({ sample: BASE, ms: 0 }),
  };
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus: () => {
      if (fixture !== undefined) {
        const index = Math.min(cpuReads, fixtureCounters.length - 1);
        cpuReads += 1;
        const counter = fixtureCounters[index];
        if (counter === undefined) throw new Error(`no fixture counter at ${String(index)}`);
        return [counter];
      }
      ticks += 1;
      return [{ user: ticks, nice: 0, sys: 0, idle: 3 * ticks, irq: 0 }];
    },
    poller: fixture
      ? {
          acquire: () => undefined,
          release: () => undefined,
          meanBetween: (_after: number, upTo: number) =>
            upTo <= 2 * fixture.clock.windowMs
              ? { count: 10, mean: fixture.stable.expected.gpuPercent }
              : { count: 10, mean: fixture.step.expected.gpuPercent },
        }
      : { acquire: () => undefined, release: () => undefined, meanBetween: () => ({ count: 15, mean: 42 }) },
    memory: () => {
      if (fixture !== undefined) {
        const window = memoryReads;
        memoryReads += 1;
        return Promise.resolve(
          window < 2
            ? { usedBytes: fixture.stable.memoryUsedBytes, totalBytes: fixture.stable.memoryTotalBytes }
            : { usedBytes: fixture.step.memoryUsedBytes, totalBytes: fixture.step.memoryTotalBytes },
        );
      }
      return Promise.resolve({ usedBytes: MEM_USED, totalBytes: MEM_TOTAL });
    },
    grant: () => {
      if (w.grantMs === 0) return Promise.resolve(w.grant);
      return new Promise((resolve) => {
        clock.schedule(() => {
          resolve(w.grant);
        }, w.grantMs);
      });
    },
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

  /** The host's frames after its `hello`, decrypted, each with its plaintext's size. */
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

const keysOf = (frame: Record<string, unknown>): string[] => Object.keys(frame).sort(byCodeUnit);

interface FirstReadingFixture {
  clock: { windowMs: number; wallMs: number };
  stable: {
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    expected: { cpuPercent: number; gpuPercent: number; memoryPercent: number };
  };
  step: {
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    expected: { cpuPercent: number; gpuPercent: number; memoryPercent: number };
  };
  handshake: {
    openMs: number;
    readsAfterOpenMs: number;
    firstFrame: { windowEndMs: number; at: number; ageMs: number; nextMs: number; expected: Record<string, number> };
    forcedRepeat: {
      readsAfterOpenMs: number;
      sameAt: number;
      extraFramesForWindow: number;
      expected: Record<string, number>;
    };
    nextClose: { windowEndMs: number; at: number; expected: Record<string, number> };
    stepClose: { windowEndMs: number; at: number; expected: Record<string, number> };
  };
}

// FM-E02-S02-T02 A1: tests/unit/fixtures/fm-first-reading-v1.json has identical bytes to the web copy.
const FIRST_READING = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'fm-first-reading-v1.json'), 'utf8'),
) as FirstReadingFixture;

describe('the first frame and one frame a window (R8, A7)', () => {
  it("sends the first frame at the page's reads, 400 ms after the open, and none at the wait's end; logs afterOpenMs", async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = await opened(w);
    await w.clock.advance(400);
    expect(tab.kinds()).toEqual(['caps']);
    tab.reads('others');
    await w.clock.advance(0);
    expect(tab.kinds()).toEqual(['caps', 'telemetry']);
    await w.clock.advance(WAIT_MS);
    expect(tab.frames('telemetry')).toEqual([
      { k: 'telemetry', ...BASE, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
    ]);
    expect(w.takes).toEqual([20_400]);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads')).toEqual([
      {
        level: 'info',
        event: 'cloud.session_reads',
        fields: { sample: ['others'], cal: OWNER_CAL, session: sessionTag(tab.sid), afterOpenMs: 400 },
      },
    ]);
  });

  it('sends the first frame 1,500 ms after the open where no reads comes, not 1 ms sooner', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = await opened(w);
    await w.clock.advance(WAIT_MS - 1);
    expect(tab.kinds()).toEqual(['caps']);
    await w.clock.advance(1);
    expect(tab.frames('telemetry')).toEqual([
      { k: 'telemetry', ...WITHOUT_OTHERS, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
    ]);
    expect(w.takes).toEqual([21_500]);
  });

  it("sends the first frame at a window's close when that comes before the wait's end, and none at the wait's end", async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(14_000);
    const tab = await opened(w);
    await w.clock.advance(999);
    expect(tab.kinds()).toEqual(['caps']);
    await w.clock.advance(1);
    expect(tab.kinds()).toEqual(['caps', 'telemetry']);
    await w.clock.advance(WAIT_MS);
    expect(tab.frames('telemetry')).toEqual([
      { k: 'telemetry', ...WITHOUT_OTHERS, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
    ]);
    expect(w.takes).toEqual([15_000]);
  });

  it('takes one base sample a window for three text-5 sessions, their first frames sharing the newest', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tabs = [await opened(w), await opened(w), await opened(w, OPERATOR_CAL)];
    await w.clock.advance(30_000);
    expect(w.takes).toEqual([21_500, 30_000, 45_000]);
    expect(tabs.map((tab) => tab.frames('telemetry').length)).toEqual([3, 3, 3]);
  });

  it('never sends one window twice to a session but for one late reads newly naming others: one more frame, the same at, once', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(0);
    const [first] = tab.frames('telemetry');
    expect(first).toEqual({
      k: 'telemetry',
      ...WITHOUT_OTHERS,
      memUsed: MEM_USED,
      memTotal: MEM_TOTAL,
      ...FIGURES,
      at: WALL + 15_000,
      age: 5_000,
      next: 10_000,
    });
    await w.clock.advance(1_000);
    tab.reads('window', 'others');
    await w.clock.advance(0);
    expect(tab.frames('telemetry').slice(1)).toEqual([{ ...first, others: OTHERS, age: 6_000, next: 9_000 }]);
    // Others dropped and named again, each `reads` acted on at its turn (one a minute): never a second extra frame.
    tab.reads('window');
    tab.reads('window', 'others');
    await w.clock.advance(125_000);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads')).toHaveLength(4);
    // Each window's close sends its window, once.
    const windows = Array.from({ length: 8 }, (_, i) => WALL + 30_000 + i * 15_000);
    expect(tab.frames('telemetry').map((frame) => frame['at'])).toEqual([WALL + 15_000, WALL + 15_000, ...windows]);
    expect(w.takes).toEqual([20_000, ...windows.map((at) => at - WALL)]);
  });

  it("sends a text-4 session no frame at a close whose window gave no point, rather than its last window again (R8, the project agent's decision of 2026-12-21)", async () => {
    const w = await world(TEXT_4);
    await w.clock.advance(1_000);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(28_999);
    // The window from 30 s closes 32 s later, too long to give a point (R3).
    w.clock.lateNext = 17_000;
    await w.clock.advance(32_001);
    const sent = (): unknown[] => tab.frames('telemetry').map((frame) => [frame['at'], frame['pending'] ?? false]);
    expect(sent()).toEqual([
      [WALL + 1_000, true],
      [WALL + 15_000, true],
      [WALL + 30_000, false],
    ]);
    // The next, back on the grid at 75 s, is 13 s long, so gives none either; the one after does.
    await w.clock.advance(28_000);
    expect(sent()).toEqual([
      [WALL + 1_000, true],
      [WALL + 15_000, true],
      [WALL + 30_000, false],
      [WALL + 90_000, false],
    ]);
  });

  it('sends no more frame for a late reads that names only window, while an operator naming pressure gets one same-at frame', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const owner = await opened(w);
    const operator = await opened(w, OPERATOR_CAL);
    await w.clock.advance(WAIT_MS);
    owner.reads('window');
    operator.reads('pressure', 'programs');
    await w.clock.advance(0);
    expect([owner.kinds(), operator.kinds()]).toEqual([
      ['caps', 'telemetry'],
      ['caps', 'telemetry', 'telemetry'],
    ]);
    const frames = operator.frames('telemetry');
    expect(frames.map((frame) => frame['at'])).toEqual([frames[0]?.['at'], frames[0]?.['at']]);
    expect(keysOf(frames[1] ?? {})).not.toContain('programs');
    operator.reads('pressure');
    await w.clock.advance(0);
    expect(operator.kinds()).toEqual(['caps', 'telemetry', 'telemetry']);
  });

  it.each(['pressure', 'programs'])(
    'sends an owner naming %s late one more frame of the same window, with its at',
    async (name) => {
      const w = await world(TEXT_5);
      await w.clock.advance(20_000);
      const tab = await opened(w);
      tab.reads('window');
      await w.clock.advance(1_000);
      tab.reads('window', name);
      await w.clock.advance(0);
      expect(tab.frames('telemetry').map((frame) => [frame['at'], frame['age']])).toEqual([
        [WALL + 15_000, 5_000],
        [WALL + 15_000, 6_000],
      ]);
    },
  );

  it('sends a session that named reads before its open nothing early: the reads is dropped before-open and the wait still runs, nothing logged as failed', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = new Tab(w, 'f'.repeat(32), OWNER_CAL);
    await tab.ring();
    tab.reads('others');
    tab.open();
    await w.clock.advance(WAIT_MS - 1);
    expect(tab.kinds()).toEqual(['caps']);
    await w.clock.advance(1);
    expect(tab.frames('telemetry')).toEqual([
      { k: 'telemetry', ...WITHOUT_OTHERS, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
    ]);
    expect(w.sessions.counts.get('before-open')).toBe(1);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads')).toEqual([]);
    expect(w.logger.events('error')).toEqual([]);
  });

  it("sends no first frame after a window's frame that went while the first frame's take was read", async () => {
    const w = await world(TEXT_5);
    w.source = (at) => ({ sample: BASE, ms: at === 14_900 ? 200 : 0 });
    await w.clock.advance(14_000);
    const tab = await opened(w);
    await w.clock.advance(900);
    tab.reads('window');
    await w.clock.advance(1_000);
    expect(tab.frames('telemetry').map((frame) => frame['at'])).toEqual([WALL + 15_000]);
    expect(w.takes).toEqual([14_900, 15_000]);
  });

  it("sends no late reads' extra frame after a window's frame that went while its grant was read", async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(9_900);
    w.grantMs = 1_000;
    tab.reads('window', 'others');
    w.grantMs = 0;
    await w.clock.advance(2_000);
    expect(tab.frames('telemetry').map((frame) => frame['at'])).toEqual([WALL + 15_000, WALL + 30_000]);
  });

  it('sends no figure read under a grant that changed while the base sample was read', async () => {
    const w = await world(TEXT_5);
    w.source = (at) => ({ sample: BASE, ms: at === 21_500 ? 200 : 0 });
    await w.clock.advance(20_000);
    const tab = await opened(w);
    await w.clock.advance(WAIT_MS + 100);
    w.grant = null;
    await w.usage.grantChanged();
    await w.clock.advance(100);
    expect(tab.frames('telemetry')).toEqual([{ k: 'telemetry', ...WITHOUT_OTHERS }]);
  });

  it('logs a session whose window frame the writer refuses, by its tag, and still sends the next session its frame', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const refused = await opened(w);
    const other = await opened(w);
    refused.reads('others');
    other.reads('window');
    await w.clock.advance(0);
    // From the 30 s close on, `others` is not of its form: only a page that named it is sent it.
    w.source = () => ({
      sample: { ...BASE, others: [{ name: 'other-model', program: 'llama-server', gib: -1 }] },
      ms: 0,
    });
    await w.clock.advance(10_000);
    expect([refused.frames('telemetry').length, other.frames('telemetry').map((frame) => frame['at'])]).toEqual([
      1,
      [WALL + 15_000, WALL + 30_000],
    ]);
    expect(
      w.logger.entries
        .filter((entry) => entry.level === 'error')
        .map((entry) => [entry.event, entry.fields['session'], String(entry.fields['error'])]),
    ).toEqual([['cloud.sample_send_failed', sessionTag(refused.sid), 'Error: a telemetry frame is not of its form']]);
  });
});

describe('which base sample a first frame may share (R7)', () => {
  it('takes a fresh one for a text-5 session opened 10 minutes after the last take', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const first = await opened(w);
    await w.clock.advance(WAIT_MS);
    first.send({ k: 'bye' });
    await w.clock.advance(600_000);
    const later = await opened(w);
    await w.clock.advance(WAIT_MS);
    expect(w.takes).toEqual([21_500, 623_000]);
    expect(later.frames('telemetry')).toHaveLength(1);
  });

  it('takes a fresh one where the newest take failed', async () => {
    const w = await world(TEXT_5);
    w.source = (at) => ({ sample: at === 21_500 ? undefined : BASE, ms: 0 });
    await w.clock.advance(20_000);
    const first = await opened(w);
    await w.clock.advance(1_000);
    const second = await opened(w);
    await w.clock.advance(2_000);
    expect(w.takes).toEqual([21_500, 22_500]);
    expect([first.frames('telemetry').length, second.frames('telemetry').length]).toEqual([0, 1]);
  });
});

describe('what a session may be sent of a take begun before the open (R7, A6)', () => {
  /** A take at the 15 s close, taking 200 ms to answer, whose models name the marker: any later take is clean. */
  async function marked(grant: Grant): Promise<{ w: World; tab: Tab }> {
    const w = await world(grant);
    w.source = (at) => (at === 15_000 ? { sample: MARKED, ms: 200 } : { sample: BASE, ms: 0 });
    await w.clock.advance(10_000);
    // A session open before the close, so the close takes its sample.
    await opened(w, OPERATOR_CAL);
    await w.clock.advance(5_100);
    const tab = await opened(w);
    await w.clock.advance(60_000);
    return { w, tab };
  }

  it('sends a text-4 session nothing of a take begun 100 ms before its open: a fresh one is taken for it', async () => {
    const { w, tab } = await marked(TEXT_4);
    const sent = JSON.stringify(tab.frames());
    expect(sent).not.toContain('zzmarkerprog');
    expect(tab.frames('telemetry').map((frame) => frame['agents'])).toEqual([2, 2, 2, 2, 2]);
    // The first session's first frame, the close's marked take, then this session's own and one a window.
    expect(w.takes).toEqual([11_500, 15_000, 16_600, 30_000, 45_000, 60_000, 75_000]);
  });

  it('may send a text-5 owner session opened at the same moment that take', async () => {
    const { w, tab } = await marked(TEXT_5);
    const [first] = tab.frames('telemetry');
    expect([first?.['agents'], first?.['models']]).toEqual([7, ['zzmarkerprog-model']]);
    expect(w.takes).toEqual([11_500, 15_000, 30_000, 45_000, 60_000, 75_000]);
  });

  it('sends an operator under text 5 no take begun before its open: a fresh clean sample is taken, never the pre-open marker', async () => {
    const w = await world(TEXT_5);
    w.source = (at) => (at === 15_000 ? { sample: MARKED, ms: 200 } : { sample: BASE, ms: 0 });
    await w.clock.advance(10_000);
    await opened(w, OWNER_CAL);
    await w.clock.advance(5_100);
    const operator = await opened(w, OPERATOR_CAL);
    operator.reads('others');
    await w.clock.advance(0);
    expect(operator.frames('telemetry')).toHaveLength(1);
    expect(operator.frames('telemetry')[0]?.['agents']).toBe(2);
    expect(JSON.stringify(operator.frames())).not.toContain('zzmarkerprog');
    expect(w.takes.slice(0, 3)).toEqual([11_500, 15_000, 15_100]);
  });

  it('sends an operator under text 5 no point of a window that closed before its open, then the first that closed after', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(16_000);
    const tab = await opened(w, OPERATOR_CAL);
    tab.reads('window');
    await w.clock.advance(14_000);
    expect(tab.frames('telemetry')).toEqual([
      { k: 'telemetry', ...WITHOUT_OTHERS, at: WALL + 16_000, age: 0, next: 14_000, pending: true },
      {
        k: 'telemetry',
        ...WITHOUT_OTHERS,
        memUsed: MEM_USED,
        memTotal: MEM_TOTAL,
        ...FIGURES,
        at: WALL + 30_000,
        age: 0,
        next: 15_000,
      },
    ]);
  });
});

describe('the window fields (R9, A8)', () => {
  it("gives a page that named window at, age and next on every frame and the window's memory; none of the four to one that named others only", async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const windowed = await opened(w);
    const others = await opened(w);
    windowed.reads('window');
    others.reads('others');
    await w.clock.advance(400);
    await w.clock.advance(9_600);
    const want = [
      { at: WALL + 15_000, age: 5_000, next: 10_000 },
      { at: WALL + 30_000, age: 0, next: 15_000 },
    ];
    expect(windowed.frames('telemetry')).toEqual(
      want.map((keys) => ({
        k: 'telemetry',
        ...WITHOUT_OTHERS,
        memUsed: MEM_USED,
        memTotal: MEM_TOTAL,
        ...FIGURES,
        ...keys,
      })),
    );
    expect(others.frames('telemetry')).toEqual([
      { k: 'telemetry', ...BASE, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
      { k: 'telemetry', ...BASE, memUsed: MEM_USED, memTotal: MEM_TOTAL, ...FIGURES },
    ]);
    expect(keysOf(others.frames('telemetry')[0] ?? {})).toEqual(
      [...SIX, 'cpuCores', 'cpuPercent', 'gpuPercent', 'loaded', 'others'].sort(byCodeUnit),
    );
  });

  it('gives the next frame an at one above the last where the wall clock steps back 60 s', async () => {
    const w = await world(TEXT_5);
    await w.clock.advance(20_000);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(10_000);
    w.clock.wall -= 60_000;
    await w.clock.advance(15_000);
    expect(tab.frames('telemetry').map((frame) => [frame['at'], frame['age'], frame['next']])).toEqual([
      [WALL + 15_000, 5_000, 10_000],
      [WALL + 30_000, 0, 15_000],
      [WALL + 30_001, 0, 15_000],
    ]);
  });

  it("gives next 0 while a window's close is 16 s late", async () => {
    const w = await world(TEXT_5);
    // The second window's close, due at 30 s, fires at 46 s.
    w.clock.lateNext = 16_000;
    await w.clock.advance(31_000);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(0);
    expect(tab.frames('telemetry').map((frame) => [frame['at'], frame['age'], frame['next']])).toEqual([
      [WALL + 15_000, 16_000, 0],
    ]);
  });
});

describe('the recent minutes (R10, A9)', () => {
  /** A world whose sampler has kept 60 points (15 minutes), and an owner's tab open after them. */
  async function full(grant: Grant, cal = OWNER_CAL): Promise<{ w: World; tab: Tab }> {
    const w = await world(grant);
    await w.clock.advance(900_000);
    const tab = await opened(w, cal);
    await w.clock.advance(1_000);
    return { w, tab };
  }

  it('sends an owner under text 5 that named recent one recent frame of the 60 points with its first frame, within 3,000 bytes, and never again', async () => {
    const { w, tab } = await full(TEXT_5);
    tab.reads('recent', 'window');
    await w.clock.advance(0);
    expect(tab.kinds()).toEqual(['caps', 'recent', 'telemetry']);
    const [recent] = tab.plain().filter((each) => each.frame['k'] === 'recent');
    const points = Array.from({ length: 60 }, (_, i) => [(59 - i) * 15_000, 25, 42, MEM_USED]);
    expect(recent?.frame).toEqual({ k: 'recent', at: WALL + 900_000, age: 1_000, memTotal: MEM_TOTAL, points });
    expect(recent?.bytes).toBeLessThanOrEqual(3_000);
    expect(tab.frames('telemetry')[0]?.['at']).toBe(WALL + 900_000);
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.frame_sent' && entry.fields['kind'] === 'recent'),
    ).toEqual([
      {
        level: 'info',
        event: 'cloud.frame_sent',
        fields: {
          session: sessionTag(tab.sid),
          n: 1,
          kind: 'recent',
          queued: true,
          frame: { at: WALL + 900_000, points: 60 },
        },
      },
    ]);
    tab.reads('recent', 'others');
    await w.clock.advance(30_000);
    expect(tab.frames('recent')).toHaveLength(1);
  });

  it('fractional clock: sends the text-5 first frame at once with whole-ms recent point backs', async () => {
    // performance.now has a fractional origin while Date.now stays whole: the window ends 15,000.4 and 30,000.4 ms have
    // a fractional difference (15000.000000000002) in binary floating point, which the wire contract does not take.
    const w = await world(TEXT_5, undefined, (clock) => {
      clock.at = 0.4;
      clock.wall = WALL - 0.4;
    });
    await w.clock.advance(30_000);
    const tab = await opened(w);
    tab.reads('recent', 'window');
    await w.clock.advance(0);
    expect(tab.kinds()).toEqual(['caps', 'recent', 'telemetry']);
    expect(tab.frames('recent')).toEqual([
      {
        k: 'recent',
        at: WALL + 30_000,
        age: 0,
        memTotal: MEM_TOTAL,
        points: [
          [15_000, 25, 42, MEM_USED],
          [0, 25, 42, MEM_USED],
        ],
      },
    ]);
    expect(tab.frames('telemetry')).toEqual([
      {
        k: 'telemetry',
        ...WITHOUT_OTHERS,
        memUsed: MEM_USED,
        memTotal: MEM_TOTAL,
        ...FIGURES,
        at: WALL + 30_000,
        age: 0,
        next: 15_000,
      },
    ]);
    expect(w.logger.events('error')).toEqual([]);
  });

  it('sends the recent frame when the reads naming it comes after the first frame', async () => {
    const { w, tab } = await full(TEXT_5);
    await w.clock.advance(WAIT_MS);
    tab.reads('recent');
    await w.clock.advance(0);
    expect(tab.kinds()).toEqual(['caps', 'telemetry', 'recent']);
  });

  it.each([
    ['an operator that named recent', TEXT_5, OPERATOR_CAL, ['recent']],
    ['an owner under text 4', TEXT_4, OWNER_CAL, ['recent']],
    ['an owner that did not name recent', TEXT_5, OWNER_CAL, ['window', 'others']],
  ] as const)('sends no recent frame to %s', async (_name, grant, cal, names) => {
    const { w, tab } = await full(grant, cal);
    tab.reads(...names);
    await w.clock.advance(30_000);
    expect(tab.frames('recent')).toEqual([]);
    expect(tab.frames('telemetry')).toHaveLength(3);
  });

  it('sends none with no point kept, then or at a later window', async () => {
    const w = await world(TEXT_5);
    const tab = await opened(w);
    tab.reads('recent');
    await w.clock.advance(30_000);
    expect(tab.kinds()).toEqual(['caps', 'telemetry', 'telemetry', 'telemetry']);
  });

  it.each([
    [20_000, ['caps', 'recent', 'telemetry']],
    [20_001, ['caps', 'telemetry']],
  ] as const)('with the newest point %i ms old sends %j', async (age, kinds) => {
    const w = await world(TEXT_5);
    // The second close, due at 30 s, fires at 60 s: the newest point stays the first window's, ended at 15 s.
    w.clock.lateNext = 30_000;
    await w.clock.advance(15_000 + age);
    const tab = await opened(w);
    tab.reads('recent');
    await w.clock.advance(0);
    expect(tab.kinds()).toEqual(kinds);
  });
});

describe('the kept frames let go by kind (R23)', () => {
  it('lets go of every kept frame of the kinds named, and of no other; channelsOff of the channel kinds alone', () => {
    const kept = new KeptFrames();
    ['telemetry', 'recent', 'switches', 'ch_event', 'telemetry'].forEach((kind, n) => {
      kept.keep(n, kind, `event ${String(n)}`);
    });
    kept.settle(['event 0', 'event 1', 'event 2', 'event 3', 'event 4']);
    kept.letGo(new Set(['telemetry', 'recent']));
    expect([0, 1, 2, 3, 4].map((n) => kept.name(n))).toEqual(['refused', 'refused', 'now', 'now', 'refused']);
    expect(kept.span).toEqual({ oldest: 2, newest: 3 });
    kept.channelsOff();
    expect([2, 3].map((n) => kept.name(n))).toEqual(['now', 'refused']);
  });
});

describe('FM-E02-S02-T02 A1 versioned first-reading fixture across handshake, forced repeat and step close', () => {
  it('replays first frame, forced repeat, next close and step close on the shared clocks', async () => {
    const w = await world(TEXT_5, FIRST_READING);
    await w.clock.advance(FIRST_READING.handshake.openMs);
    const tab = await opened(w);
    tab.reads('window');
    await w.clock.advance(FIRST_READING.handshake.readsAfterOpenMs);
    const first = tab.frames('telemetry')[0];
    expect(first).toMatchObject({
      k: 'telemetry',
      ...FIRST_READING.handshake.firstFrame.expected,
      at: FIRST_READING.handshake.firstFrame.at,
      age: FIRST_READING.handshake.firstFrame.ageMs,
      next: FIRST_READING.handshake.firstFrame.nextMs,
    });
    // A late reads naming others adds one more frame for the same window and at, at most once.
    await w.clock.advance(FIRST_READING.handshake.forcedRepeat.readsAfterOpenMs);
    tab.reads('window', 'others');
    await w.clock.advance(0);
    const repeated = tab
      .frames('telemetry')
      .filter((frame) => frame['at'] === FIRST_READING.handshake.forcedRepeat.sameAt);
    expect(repeated).toHaveLength(1 + FIRST_READING.handshake.forcedRepeat.extraFramesForWindow);
    expect(repeated.at(-1)).toMatchObject({
      k: 'telemetry',
      ...FIRST_READING.handshake.forcedRepeat.expected,
      at: FIRST_READING.handshake.forcedRepeat.sameAt,
    });
    // The next 15 s close keeps the stable values; the step close carries 75/80/50.
    const forcedAt =
      FIRST_READING.handshake.openMs +
      FIRST_READING.handshake.readsAfterOpenMs +
      FIRST_READING.handshake.forcedRepeat.readsAfterOpenMs;
    await w.clock.advance(FIRST_READING.handshake.nextClose.windowEndMs - forcedAt);
    expect(tab.frames('telemetry').find((frame) => frame['at'] === FIRST_READING.handshake.nextClose.at)).toMatchObject(
      {
        k: 'telemetry',
        ...FIRST_READING.handshake.nextClose.expected,
      },
    );
    await w.clock.advance(FIRST_READING.clock.windowMs);
    expect(tab.frames('telemetry').find((frame) => frame['at'] === FIRST_READING.handshake.stepClose.at)).toMatchObject(
      {
        k: 'telemetry',
        ...FIRST_READING.handshake.stepClose.expected,
      },
    );
  });
});

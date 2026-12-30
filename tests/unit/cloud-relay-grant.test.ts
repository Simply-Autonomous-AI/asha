// The relay's start, stop and grant event for the usage sampler (plan server, "Fleet Readings, Settings And Memory" R2
// and R5; A4; FM-E02-S01-T02): a real HostUsage over a real grant reader, the relay's own settings poll on a fake clock,
// and a mint that is down (refused, then asked again by the relay's own backoff), so nothing else of the relay runs.

import { describe, expect, it } from 'vitest';

import { storedAgreement, type StoredAgreement } from '../../src/daemon/cloud/agreement-number.js';
import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { HostUsage, type CpuTimes } from '../../src/daemon/cloud/host-usage.js';
import { Relay, SETTINGS_POLL_MS } from '../../src/daemon/cloud/relay.js';
import type { RelaySettings, RelayStatus } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { usageGrant } from '../../src/daemon/cloud/usage-grant.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';

const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const OTHER_HOST_ID = Buffer.alloc(16, 0x1e).toString('base64url');

const HOST: BoundHost = {
  binding: {
    cloud: 'https://api.example',
    hostId: HOST_ID,
    name: 'studio',
    userName: 'owner',
    tokenExpiresAt: '2027-01-01T00:00:00.000Z',
    boundAt: '2026-11-28T00:00:00.000Z',
  },
  key: newHostKey(),
  token: 'host-token',
};

const core = (n: number): CpuTimes => ({ user: n, nice: 0, sys: 0, idle: 3 * n, irq: 0 });

interface World {
  readonly clock: FakeClock;
  readonly relay: Relay;
  readonly usage: HostUsage;
  readonly poller: { acquired: number; released: number };
  readonly logger: RecordingLogger;
  /** What the relay's other doubles were asked: the file it writes, the mint, a socket, a check-in and the daemon's lifetime. */
  readonly calls: {
    statuses: RelayStatus[];
    mints: number[];
    opens: number;
    checkins: number;
    begins: number;
  };
  /** The windows the sampler closed. */
  readonly closes: number[];
  settings: RelaySettings;
  /** The bound host id now: none is an unbound server. */
  hostId: string | undefined;
  /** The text stored for the binding: none is no agreement. */
  text: StoredAgreement | null;
}

function world(): World {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const poller = {
    acquired: 0,
    released: 0,
    acquire: () => {
      poller.acquired += 1;
    },
    release: () => {
      poller.released += 1;
    },
    meanBetween: () => ({ count: 15, mean: 50 }),
  };
  const calls = { statuses: [] as RelayStatus[], mints: [] as number[], opens: 0, checkins: 0, begins: 0 };
  const w: Omit<World, 'relay' | 'usage'> = {
    clock,
    logger,
    calls,
    poller,
    closes: [],
    settings: { hostId: HOST_ID, live: true, telemetry: true, sharing: false },
    hostId: HOST_ID,
    text: storedAgreement(5),
  };
  const holder: { relay?: Relay } = {};
  let ticks = 0;
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus: () => {
      ticks += 1;
      return [core(ticks)];
    },
    poller,
    memory: () => Promise.resolve({ usedBytes: 1, totalBytes: 2 }),
    grant: usageGrant({
      telemetryOn: () => holder.relay?.telemetryOn === true,
      hostId: () => Promise.resolve(w.hostId),
      text: () => Promise.resolve(w.text),
    }),
    clock,
    logger,
  });
  usage.onWindow((window) => w.closes.push(window.end));
  const relay = new Relay({
    clock,
    logger,
    readHost: () => Promise.resolve(HOST),
    files: {
      settings: () => Promise.resolve(w.settings),
      writeStatus: (status) => {
        calls.statuses.push(status);
        return Promise.resolve();
      },
    },
    requestToken: () => {
      calls.mints.push(clock.elapsed());
      return Promise.resolve({ kind: 'unavailable', status: 503 });
    },
    open: () => {
      calls.opens += 1;
      throw new Error('no socket is opened: the mint is down');
    },
    random: () => 0,
    checkinNow: () => {
      calls.checkins += 1;
    },
    begin: () => {
      calls.begins += 1;
      return () => undefined;
    },
    caps: () => ({ memory: 'os', unified: false }),
    sample: () => Promise.resolve(undefined),
    usage,
  });
  holder.relay = relay;
  return Object.assign(w, { relay, usage });
}

/** Stops the relay, and checks that nothing but the sampler's own life ran: no socket, no check-in, no error logged. */
async function finish(w: World): Promise<void> {
  await w.relay.stop();
  expect(w.calls.opens).toBe(0);
  expect(w.calls.checkins).toBe(0);
  // The mint is down, so each attempt is logged; nothing else is an error.
  expect(w.logger.events('error')).toEqual(w.calls.mints.map(() => 'cloud.relay_token_failed'));
}

describe("the relay's start, stop and grant event for the sampler (R2, R5, A4)", () => {
  it('starts the sampler at the relay start whatever sessions: windows close every 15 s from it', async () => {
    const w = world();
    expect(w.closes).toEqual([]);
    await w.relay.start();
    await w.clock.advance(45_000);
    expect(w.closes).toEqual([15_000, 30_000, 45_000]);
    expect([w.poller.acquired, w.poller.released]).toEqual([1, 0]);
    expect(w.usage.recent().map((point) => point.end)).toEqual([15_000, 30_000, 45_000]);
    // The relay's other doubles: the mint asked, the status written, and nothing else (the file's claim).
    // The mint, refused, is asked again at 1, 2, 4, 8 and 16 s on (R17's doubling); the status is written at the start and at
    // each failed attempt, standing by with no session.
    expect(w.calls.mints).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000]);
    expect(w.calls.statuses.map((status) => [status.hostId, status.state, status.sessions])).toEqual(
      Array.from({ length: 7 }, () => [HOST_ID, 'standing_by', 0]),
    );
    expect([w.calls.opens, w.calls.checkins, w.calls.begins]).toEqual([0, 0, 0]);
    await finish(w);
  });

  it.each([
    ['telemetry off', (w: World) => (w.settings = { ...w.settings, telemetry: false })],
    ['the agreement withdrawn', (w: World) => (w.text = null)],
    ['text 5 lowered to 4', (w: World) => (w.text = storedAgreement(4))],
    ['unbound', (w: World) => (w.hostId = undefined)],
    ['another host id', (w: World) => (w.hostId = OTHER_HOST_ID)],
  ])('empties the store and drops the window in progress within the settings poll of %s', async (_name, change) => {
    const w = world();
    await w.relay.start();
    await w.clock.advance(40_000);
    expect(w.usage.recent().map((point) => point.end)).toEqual([15_000, 30_000]);
    change(w);
    await w.clock.advance(SETTINGS_POLL_MS - 1);
    // The poll at 42,000 has not run: the points stand.
    expect(w.usage.recent()).toHaveLength(2);
    await w.clock.advance(1);
    expect(w.usage.recent()).toEqual([]);
    // The window in progress when the change was read yields no point: the one closing at 45,000.
    await w.clock.advance(3_000);
    expect(w.closes).toEqual([15_000, 30_000, 45_000]);
    expect(w.usage.recent()).toEqual([]);
    await finish(w);
  });

  it("does the poll's other work before the grant event: sharing turned off is checked in though the event never finishes", async () => {
    const w = world();
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await w.clock.advance(40_000);
    expect(w.calls.checkins).toBe(0);
    // A grant event that does not come back must not hold up what the poll did before it.
    w.usage.grantChanged = () => new Promise(() => undefined);
    w.settings = { ...w.settings, sharing: false };
    await w.clock.advance(SETTINGS_POLL_MS);
    expect(w.calls.checkins).toBe(1);
    await w.relay.stop();
  });

  it('keeps its points through a poll that finds the grant as it was', async () => {
    const w = world();
    await w.relay.start();
    await w.clock.advance(40_000);
    await w.clock.advance(4_000);
    expect(w.usage.recent().map((point) => point.end)).toEqual([15_000, 30_000]);
    await finish(w);
  });

  it('empties the store at the stop, cancels the sampler and lets the poller go once', async () => {
    const w = world();
    await w.relay.start();
    await w.clock.advance(35_000);
    expect(w.usage.recent()).toHaveLength(2);
    await w.relay.stop();
    expect(w.usage.recent()).toEqual([]);
    expect([w.poller.acquired, w.poller.released]).toEqual([1, 1]);
    await w.clock.advance(120_000);
    expect(w.closes).toEqual([15_000, 30_000]);
    expect(w.usage.recent()).toEqual([]);
    expect(w.logger.events('error')).toEqual(w.calls.mints.map(() => 'cloud.relay_token_failed'));
  });

  it('does not start the sampler for a relay that is stopped before its start finishes', async () => {
    const w = world();
    const starting = w.relay.start();
    await w.relay.stop();
    await starting;
    await w.clock.advance(60_000);
    expect(w.closes).toEqual([]);
    expect([w.poller.acquired, w.poller.released]).toEqual([0, 0]);
    expect(w.logger.events('error')).toEqual(w.calls.mints.map(() => 'cloud.relay_token_failed'));
  });
});

describe('the grant reader (R5)', () => {
  const read = (props: { telemetry: boolean; hostId: string | undefined; text: StoredAgreement | null }) =>
    usageGrant({
      telemetryOn: () => props.telemetry,
      hostId: () => Promise.resolve(props.hostId),
      text: () => Promise.resolve(props.text),
    })();

  it.each([
    ['text 5, telemetry on', true, 5, { hostId: HOST_ID, report: true, held: true }],
    ['text 4, telemetry on', true, 4, { hostId: HOST_ID, report: true, held: false }],
    ['text 3, telemetry on', true, 3, { hostId: HOST_ID, report: true, held: false }],
    ['text 5, telemetry off', false, 5, { hostId: HOST_ID, report: false, held: true }],
    ['text 6, telemetry on', true, 6, { hostId: HOST_ID, report: true, held: true }],
    ['text 2, telemetry on', true, 2, { hostId: HOST_ID, report: false, held: false }],
    ['text 7, telemetry on', true, 7, { hostId: HOST_ID, report: false, held: false }],
  ])('reads %s', async (_name, telemetry, number, grant) => {
    await expect(read({ telemetry, hostId: HOST_ID, text: storedAgreement(number) })).resolves.toEqual(grant);
  });

  it('reads no agreement as no report and no hold, and no binding as none', async () => {
    await expect(read({ telemetry: true, hostId: HOST_ID, text: null })).resolves.toEqual({
      hostId: HOST_ID,
      report: false,
      held: false,
    });
    await expect(read({ telemetry: true, hostId: undefined, text: storedAgreement(5) })).resolves.toBeNull();
  });
});

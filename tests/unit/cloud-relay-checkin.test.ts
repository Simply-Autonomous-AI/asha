// The check-in with a relay beside it (Cloud Connect 2, the web plan's R22, R27, R40 and the host states' "checks in at
// once"; A9's check-in clauses): the state comes from the relay (`listening` or `off`), a check-in can be asked for at
// once, and the relay hears of each check-in; with no relay the body is Cloud Connect 1's, `idle`. And `bind/start`'s
// `relay` and `channels` read only when `true` (R27). And a check-in asked for at once that is refused as unbound ends
// the binding then, which the relay's `token_refused` relies on (the stage run of 2026-12-18, S12).

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { bindingStore } from '../../src/daemon/cloud/index.js';
import { HttpsCloudClient } from '../../src/daemon/cloud/client.js';
import { CheckinScheduler } from '../../src/daemon/cloud/scheduler.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeCloud } from '../helpers/fake-cloud.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const CLOUD = 'https://api-beta.simplyautonomous.ai';

async function world(state?: () => 'listening' | 'off') {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-relay-checkin-'));
  const logger = new RecordingLogger();
  const store = bindingStore(
    harnessPaths({ ASHA_HOME: home }),
    logger,
    4242,
    () => false,
    () => Promise.resolve(false),
  );
  const key = newHostKey();
  const cloud = new FakeCloud();
  cloud.knowKey(key.publicKey);
  await store.save(
    {
      cloud: CLOUD,
      hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
      name: 'lab-mac',
      userName: 'testuser2',
      tokenExpiresAt: '2026-12-28T12:00:00.000Z',
      boundAt: '2026-11-28T11:00:00.000Z',
    },
    key.privateKey,
    'host.token.first',
  );
  const schedule = new ManualSchedule();
  const heard: string[] = [];
  const scheduler = new CheckinScheduler({
    store,
    client: cloud,
    schedule: schedule.schedule,
    now: () => START,
    logger,
    report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
    startedAt: START,
    lastActivity: () => START,
    ...(state === undefined
      ? {}
      : {
          state,
          afterCheckin: () => {
            heard.push('checked in');
          },
        }),
  });
  return { cloud, schedule, scheduler, heard, store, logger };
}

const states = (cloud: FakeCloud): unknown[] =>
  cloud.calls.map((call) => (call.body as Record<string, unknown> | undefined)?.['state']);

describe('the check-in with a relay (R22)', () => {
  it("reports the relay's state at each check-in, and tells the relay after each", async () => {
    let state: 'listening' | 'off' = 'listening';
    const w = await world(() => state);
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 3600 } }, { kind: 'ok', value: { interval: 3600 } });
    w.scheduler.start();
    await w.scheduler.idle();
    state = 'off';
    w.schedule.fire();
    await w.scheduler.idle();
    expect(states(w.cloud)).toEqual(['listening', 'off']);
    expect(w.heard).toEqual(['checked in', 'checked in']);
  });

  it('reports idle with no relay, as Cloud Connect 1 does', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 3600 } });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(states(w.cloud)).toEqual(['idle']);
  });

  it('checks in at once when asked, the waiting one brought forward, and once more after one in flight', async () => {
    const w = await world(() => 'off');
    w.cloud.checkins.push(
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
    );
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.schedule.pending()).toEqual([3_600_000]);
    w.scheduler.checkNow();
    await w.scheduler.idle();
    expect(w.cloud.calls).toHaveLength(2);
    expect(w.schedule.pending()).toEqual([3_600_000]);
    w.schedule.fire();
    w.scheduler.checkNow();
    await w.scheduler.idle();
    expect(w.cloud.calls).toHaveLength(3);
    expect(w.schedule.pending()).toEqual([0]);
  });

  // The link the relay's `token_refused` relies on (the stage run of 2026-12-18, S12): the check-in it asks for at once,
  // refused as unbound, ends the binding then and not at the hourly one.
  it('ends the binding at a check-in asked for at once, refused as unbound, and logs cloud.unbound (R24)', async () => {
    const w = await world(() => 'listening');
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 3600 } }, { kind: 'refused', status: 401, code: 'unbound' });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.schedule.pending()).toEqual([3_600_000]);
    w.scheduler.checkNow();
    await w.scheduler.idle();
    expect(await w.store.read()).toBeUndefined();
    expect(w.logger.events('warn')).toEqual(['cloud.unbound']);
    expect(w.schedule.pending()).toEqual([]);
  });

  it('checks in no more once stopped', async () => {
    const w = await world(() => 'off');
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 3600 } });
    w.scheduler.start();
    await w.scheduler.idle();
    await w.scheduler.stop();
    w.scheduler.checkNow();
    // A check-in records its call only after reading the binding, so the count is read once the loop has settled.
    await w.scheduler.idle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.cloud.calls).toHaveLength(1);
    expect(w.schedule.pending()).toEqual([]);
  });
});

describe("bind/start's relay and channels (R27)", () => {
  function started(extra: Record<string, unknown>) {
    const client = new HttpsCloudClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              deviceCode: 'd'.repeat(43),
              userCode: 'BCDF-GHJK',
              verificationUri: 'https://test.simplyautonomous.ai/account/hosts/bind',
              expiresIn: 600,
              interval: 5,
              ...extra,
            }),
            { status: 200 },
          ),
        ),
      schedule: new ManualSchedule().schedule,
      now: () => START,
    });
    return client.bindStart(CLOUD, {
      name: 'lab-mac',
      publicKey: newHostKey().publicKey,
      platform: 'darwin arm64',
      version: '0.2.7',
    });
  }

  it('reads relay and channels only when each is true, a missing or other value as false', async () => {
    await expect(started({ relay: true, channels: true })).resolves.toMatchObject({
      kind: 'ok',
      value: { relay: true, channels: true },
    });
    const missing = await started({});
    const other = await started({ relay: 'true', channels: 1 });
    expect(
      [missing, other].map((answer) => answer.kind === 'ok' && ['relay', 'channels'].map((k) => k in answer.value)),
    ).toEqual([
      [false, false],
      [false, false],
    ]);
  });
});

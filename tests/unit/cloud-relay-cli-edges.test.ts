// The command line and the check-in of Cloud Connect 2 beyond `cloud-relay-cli.test.ts` and `cloud-relay-checkin.test.ts`
// (the web plan's R21, R22; A9's `live` and `status` clauses and its check-in clauses): `live on` and `telemetry off` on an
// unbound host as `live off` is already held to, `status` wording for the doorbell's other states, and the check-in's exact
// keys for each of the four host states.

import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cloud, type LoginIo } from '../../src/cli/login.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { CheckinScheduler } from '../../src/daemon/cloud/scheduler.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { HOST_STATES, reported } from '../../src/daemon/cloud/relay-state.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { BOUND, FakeCloud } from '../helpers/fake-cloud.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const CLOUD = 'https://api-beta.simplyautonomous.ai';
const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';

async function world() {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-relay-cli-edges-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const store = bindingStore(
    paths,
    logger,
    111,
    () => false,
    () => Promise.resolve(false),
  );
  const relay = new RelayFiles(paths.cloudDir);
  const io: LoginIo = {
    client: new FakeCloud(),
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
  } as unknown as Parameters<typeof cloud>[0];
  const bind = (): Promise<void> =>
    store.save(
      {
        cloud: CLOUD,
        hostId: HOST_ID,
        name: 'lab-mac',
        userName: 'testuser2',
        tokenExpiresAt: '2026-12-28T12:00:00.000Z',
        boundAt: '2026-11-28T11:00:00.000Z',
      },
      newHostKey().privateKey,
      'host.token.value',
    );
  return { home, paths, out, err, store, relay, io, ctx, bind, text: () => out.join('') };
}

describe('--cloud live and telemetry on an unbound host (R21; A9)', () => {
  it.each([[['live', 'on']], [['live', 'off']], [['telemetry', 'on']], [['telemetry', 'off']]])(
    'says the host is not bound, exits non-zero and stores nothing for %j',
    async (args) => {
      const w = await world();
      await expect(cloud(w.ctx, args, w.io)).resolves.toBe(1);
      expect(w.err.join('')).toBe(NOT_BOUND);
      expect(w.out).toEqual([]);
      // No file at all: a file holding the defaults would read back the same as none.
      expect(existsSync(join(w.paths.cloudDir, 'relay.json'))).toBe(false);
      await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        live: true,
        telemetry: false,
        sharing: false,
      });
      await expect(w.relay.status(HOST_ID)).resolves.toBeUndefined();
    },
  );

  it('says on status that the host is not bound, and exits zero', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(NOT_BOUND);
  });
});

describe("--cloud status's state and its switches (R21)", () => {
  it('prints standing by with the doorbell’s time and no sessions', async () => {
    const w = await world();
    await w.bind();
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      subscribedAt: '2026-11-28T11:59:00.000Z',
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'live:           on',
        'telemetry:      off (asha --cloud telemetry on turns it on)',
        'sharing:        off (asha --cloud sharing on turns it on)',
        'relay:          standing by',
        'open sessions:  0',
        'doorbell:       subscribed 2026-11-28T11:59:00.000Z',
        '',
      ].join('\n'),
    );
  });

  it('prints live off with the command that turns it on, and the daemon’s state off with no doorbell', async () => {
    const w = await world();
    await w.bind();
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(0);
    await w.relay.writeStatus({ hostId: HOST_ID, at: '2026-11-28T12:00:02.000Z', state: 'off', sessions: 0 });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'live:           off (asha --cloud live on turns it on)',
        'telemetry:      off (asha --cloud telemetry on turns it on)',
        'sharing:        off (asha --cloud sharing on turns it on)',
        'relay:          off',
        'open sessions:  0',
        'doorbell:       not subscribed',
        '',
      ].join('\n'),
    );
  });

  it('keeps live off for the binding it was stored for, and reads live on for another', async () => {
    const w = await world();
    await w.bind();
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: false,
      telemetry: false,
      sharing: false,
    });
    await expect(w.relay.settings('BBBBBBBBBBBBBBBBBBBBBB')).resolves.toEqual({
      hostId: 'BBBBBBBBBBBBBBBBBBBBBB',
      live: true,
      telemetry: false,
      sharing: false,
    });
  });
});

describe('the check-in for each host state (R22; A9)', () => {
  const KEYS = ['build', 'platform', 'state', 'uptime', 'usedInLast24h', 'version'];

  async function checkins(
    state: ReturnType<typeof reported>,
    bound: boolean,
  ): Promise<{ readonly calls: FakeCloud['calls']; readonly state: unknown }> {
    const home = await mkdtemp(join(tmpdir(), 'asha-cloud-relay-checkin-edges-'));
    const store = bindingStore(
      harnessPaths({ ASHA_HOME: home }),
      new RecordingLogger(),
      4242,
      () => false,
      () => Promise.resolve(false),
    );
    const key = newHostKey();
    const fake = new FakeCloud();
    fake.knowKey(key.publicKey);
    if (bound)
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
    fake.checkins.push({ kind: 'ok', value: { interval: 3600 } });
    const scheduler = new CheckinScheduler({
      store,
      client: fake,
      schedule: new ManualSchedule().schedule,
      now: () => START,
      logger: new RecordingLogger(),
      report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
      startedAt: START,
      lastActivity: () => START,
      ...(state === undefined ? {} : { state: () => state }),
    });
    scheduler.start();
    await scheduler.idle();
    await scheduler.stop();
    return { calls: fake.calls, state };
  }

  it('makes none while unbound, and says listening or off with the same six fields otherwise', async () => {
    expect(HOST_STATES).toEqual(['unbound', 'off', 'standing_by', 'in_session']);
    const unbound = await checkins(reported('unbound'), false);
    expect(unbound.calls).toEqual([]);
    const said = await Promise.all(
      HOST_STATES.filter((state) => state !== 'unbound').map(async (state) => {
        const { calls } = await checkins(reported(state), true);
        expect(calls).toHaveLength(1);
        const body = calls[0]?.body as Record<string, unknown>;
        expect(Object.keys(body).sort(byCodeUnit)).toEqual(KEYS);
        return [state, body['state']];
      }),
    );
    expect(said).toEqual([
      ['off', 'off'],
      ['standing_by', 'listening'],
      ['in_session', 'listening'],
    ]);
  });

  it('says idle, with the same six fields, from a harness that runs no relay', async () => {
    const { calls } = await checkins(undefined, true);
    const body = calls[0]?.body as Record<string, unknown>;
    expect(Object.keys(body).sort(byCodeUnit)).toEqual(KEYS);
    expect(body['state']).toBe('idle');
  });
});

// The console's live fields in the channel relay (docs/plans/archive/console-live-fields.md R1 to R8, R11; A2, A3, A4): the
// `apps` frame after `caps` to the server's own account only, again when the set changes and never empty at first;
// a listed application's jobs as `app_job`; and each listed channel's `lastAt`.

import { describe, expect, it } from 'vitest';

import { storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import type { AppEntry } from '../../src/daemon/cloud/app-frames.js';
import type { JobView } from '../../src/daemon/cloud/app-jobs.js';
import { OWED_JOBS, QUIET_MS } from '../../src/daemon/cloud/channel-relay.js';
import { OTHER, world, type World } from '../helpers/channel-relay-world.js';

const IMAGES: AppEntry = { id: 'image_generation', name: 'Image Generation', page: 'image-generation' };
const VIDEO: AppEntry = { id: 'video_generation', name: 'Video Generation', page: 'video-generation' };
const JOB = '0123456789abcdef0123456789abcdef';

function job(over: Partial<JobView>): JobView {
  return { id: JOB, module: 'image_generation', state: 'running', progress: { step: 1, of: 4 }, ...over };
}

async function started(apps: AppEntry[] = [IMAGES]): Promise<World> {
  const w = world();
  w.apps = apps;
  await w.relay.start();
  return w;
}

describe('the apps frame (R1, R3, R6, R11; A2)', () => {
  it("is sent to the owner's session as it opens, holding each listed application", async () => {
    const w = await started([IMAGES, VIDEO]);
    w.open('s1');
    await w.clock.advance(0);
    expect(w.frames('s1')).toEqual([{ k: 'apps', apps: [IMAGES, VIDEO] }]);
  });

  it("is never sent to a grantee's session", async () => {
    const w = await started();
    w.open('s1', { role: 'operator', cal: OTHER });
    await w.clock.advance(4_000);
    expect(w.frames('s1', 'apps')).toEqual([]);
  });

  it('is not sent while no module is listed, and is once one is', async () => {
    const w = await started([]);
    w.open('s1');
    await w.clock.advance(4_000);
    expect(w.frames('s1')).toEqual([]);
    w.apps = [IMAGES];
    await w.clock.advance(2_000);
    expect(w.frames('s1')).toEqual([{ k: 'apps', apps: [IMAGES] }]);
  });

  it('is sent again when the set changes, and not when it does not, an empty set included once one was sent', async () => {
    const w = await started();
    w.open('s1');
    await w.clock.advance(6_000);
    w.apps = [IMAGES, VIDEO];
    await w.clock.advance(2_000);
    w.apps = [];
    await w.clock.advance(60_000);
    expect(w.frames('s1', 'apps')).toEqual([
      { k: 'apps', apps: [IMAGES] },
      { k: 'apps', apps: [IMAGES, VIDEO] },
      { k: 'apps', apps: [] },
    ]);
  });

  it.each([
    ['telemetry off', (w: World) => (w.telemetry = false)],
    ['the channels off', (w: World) => (w.settings = w.settings && { ...w.settings, mode: 'off' })],
    [
      'the channels agreed under text 1',
      (w: World) =>
        (w.settings = w.settings && {
          ...w.settings,
          agreement: { number: storedAgreement(1), at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
        }),
    ],
    ['no channels from the mint', (w: World) => (w.stage = false)],
  ])('is not sent with %s, and nothing else is sent for it', async (_label, change) => {
    const w = world();
    w.apps = [IMAGES];
    change(w);
    await w.relay.start();
    w.open('s1');
    w.job(job({}));
    await w.clock.advance(10_000);
    expect(w.frames('s1')).toEqual([]);
  });

  it('is sent to a session watching the channels read only', async () => {
    const w = world();
    w.apps = [IMAGES];
    w.settings = w.settings && { ...w.settings, mode: 'watch' };
    await w.relay.start();
    w.open('s1');
    await w.clock.advance(0);
    expect(w.frames('s1')).toEqual([{ k: 'apps', apps: [IMAGES] }]);
  });
});

describe('a job of a listed application (R4; A3)', () => {
  it('reaches the sessions that were sent its application, one frame in 2 s, and a last one at its end', async () => {
    const w = await started();
    w.open('s1');
    w.open('s2', { role: 'operator', cal: OTHER });
    await w.clock.advance(0);
    w.job(job({ progress: { step: 1, of: 4 } }));
    w.job(job({ progress: { step: 2, of: 4 } }));
    w.job(job({ module: 'suite_jobs', id: 'other', progress: { step: 1, of: 2 } }));
    await w.clock.advance(1_000);
    w.job(job({ state: 'succeeded', progress: { step: 4, of: 4 } }));
    await w.clock.advance(10_000);
    expect(w.frames('s1', 'app_job')).toEqual([
      { k: 'app_job', app: 'image_generation', job: JOB, step: 1, total: 4, end: null },
      { k: 'app_job', app: 'image_generation', job: JOB, step: 4, total: 4, end: 'succeeded' },
    ]);
    expect(w.frames('s2')).toEqual([]);
  });

  it('sends a session quiet when the job ended its last frame once it is heard again (the plan review M3)', async () => {
    const w = await started();
    w.open('s1');
    w.open('s2', { role: 'operator', cal: OTHER });
    await w.clock.advance(0);
    w.job(job({ progress: { step: 1, of: 4 } }));
    await w.clock.advance(QUIET_MS + 10_000);
    w.job(job({ progress: { step: 3, of: 4 } }));
    await w.clock.advance(3_000);
    w.job(job({ state: 'failed', progress: { step: 3, of: 4 } }));
    await w.clock.advance(10_000);
    // Quiet: nothing of the job left for it.
    expect(w.frames('s1', 'app_job')).toEqual([
      { k: 'app_job', app: 'image_generation', job: JOB, step: 1, total: 4, end: null },
    ]);
    w.relay.heard('s1');
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'app_job')).toEqual([
      { k: 'app_job', app: 'image_generation', job: JOB, step: 1, total: 4, end: null },
      { k: 'app_job', app: 'image_generation', job: JOB, step: 3, total: 4, end: 'failed' },
    ]);
    // Owed once: heard again, nothing more.
    w.relay.heard('s1');
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'app_job')).toHaveLength(2);
    expect(w.frames('s2')).toEqual([]);
  });

  it.each([
    ['telemetry was', (w: World, on: boolean) => (w.telemetry = on)],
    [
      'the channels were',
      (w: World, on: boolean) => (w.settings = w.settings && { ...w.settings, mode: on ? 'on' : 'off' }),
    ],
  ])('sends the last frame of a job that ended while %s off once on again (M3)', async (_label, turn) => {
    const w = await started();
    w.open('s1');
    await w.clock.advance(0);
    w.job(job({ progress: { step: 1, of: 4 } }));
    await w.clock.advance(1_000);
    turn(w, false);
    await w.clock.advance(4_000);
    w.job(job({ state: 'succeeded', progress: { step: 4, of: 4 } }));
    await w.clock.advance(10_000);
    expect(w.frames('s1', 'app_job')).toHaveLength(1);
    turn(w, true);
    await w.clock.advance(4_000);
    expect(w.frames('s1', 'app_job').at(-1)).toEqual({
      k: 'app_job',
      app: 'image_generation',
      job: JOB,
      step: 4,
      total: 4,
      end: 'succeeded',
    });
  });

  it('owes a job frame that waited when the channels went off, and sends it when they are on again (M3)', async () => {
    const w = await started();
    w.open('s1');
    await w.clock.advance(0);
    // Two jobs at once: the second's frame waits for the session's app_job budget, a burst of 2.
    w.job(job({ id: 'a', progress: { step: 1, of: 4 } }));
    w.job(job({ id: 'b', progress: { step: 1, of: 4 } }));
    w.job(job({ id: 'c', progress: { step: 1, of: 4 } }));
    expect(w.frames('s1', 'app_job').map((each) => each['job'])).toEqual(['a', 'b']);
    w.settings = w.settings && { ...w.settings, mode: 'off' };
    await w.clock.advance(2_000);
    w.settings = w.settings && { ...w.settings, mode: 'on' };
    await w.clock.advance(12_000);
    expect(w.frames('s1', 'app_job').map((each) => each['job'])).toEqual(['a', 'b', 'a', 'b', 'c']);
  });

  it("sends a session that opens while a job runs the job's newest frame after the list (M3)", async () => {
    const w = await started();
    w.job(job({ progress: { step: 2, of: 4 } }));
    w.open('s1');
    await w.clock.advance(0);
    expect(w.frames('s1')).toEqual([
      { k: 'apps', apps: [IMAGES] },
      { k: 'app_job', app: 'image_generation', job: JOB, step: 2, total: 4, end: null },
    ]);
  });

  it(`keeps at most ${String(OWED_JOBS)} jobs owed to a session, the oldest dropped`, async () => {
    const w = await started();
    w.open('s1');
    await w.clock.advance(0);
    await w.clock.advance(QUIET_MS + 10_000);
    for (let index = 0; index < OWED_JOBS + 2; index += 1) w.job(job({ id: `j${String(index)}` }));
    w.relay.heard('s1');
    await w.clock.advance(4 * 60_000);
    expect(OWED_JOBS).toBe(32);
    const owed = w.frames('s1', 'app_job').map((each) => each['job']);
    expect(owed).toHaveLength(OWED_JOBS);
    expect(owed.slice(0, 2)).toEqual(['j2', 'j3']);
  });

  it('sends nothing once the relay has stopped', async () => {
    const w = await started();
    w.open('s1');
    w.relay.stop();
    expect(w.jobWatchers.size).toBe(0);
  });
});

describe("a channel's lastAt (R7, R8; A4)", () => {
  it("lists each channel's newest message time, null for one with none, and a new time at the next list", async () => {
    const w = await started([]);
    w.lastAt.set('chat', '2026-12-02T15:00:00.000Z');
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_list')).toEqual([
      {
        k: 'ch_list',
        mode: 'on',
        channels: [
          {
            name: 'chat',
            agents: [{ handle: 'hewo-1', recipe: 'hello-world', working: true }],
            lastAt: '2026-12-02T15:00:00.000Z',
            entry: null,
          },
          { name: 'work', agents: [{ handle: 'bot-1', recipe: 'coder', working: false }], lastAt: null, entry: null },
        ],
      },
    ]);
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(1);
    w.lastAt.set('chat', '2026-12-02T15:00:07.000Z');
    await w.clock.advance(5_000);
    const lists = w.frames('s1', 'ch_list');
    expect(lists.map((each) => (each['channels'] as { lastAt: unknown }[])[0]?.lastAt)).toEqual([
      '2026-12-02T15:00:00.000Z',
      '2026-12-02T15:00:07.000Z',
    ]);
  });
});

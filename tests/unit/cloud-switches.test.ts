// The `switches` frame (docs/plans/archive/cloud-connect-all.md R12 to R14, A9): its kind in the registry and its exact form
// as the host writes it; the reader, which sends a switch that cannot be read as off and logs once for each change in
// which cannot; and the hook around the channels' relay, which tells each owner's session once after its open and
// again only when a reading differs, tells an operator's nothing, and passes everything on to the relay it wraps.
// Against scripted sources, a recording inner hook and a schedule the test fires. Since the web repository's plan
// files-tab-redesign (R29, A23; H1), the frame also says `thumbs`: whether the host's thumbnail maker is available now.

import { describe, expect, it } from 'vitest';

import {
  FRAME_KINDS,
  bucketOf,
  kindOf,
  registryProblems,
  switchesBodyOk,
  writeHostFrame,
  type HostFrame,
  type Switches,
} from '../../src/daemon/cloud/relay-frames.js';
import type { ChannelHook, ChannelSession } from '../../src/daemon/cloud/relay-sessions.js';
import type { FilesHook } from '../../src/daemon/cloud/channel-relay.js';
import {
  directReady,
  manageReady,
  SWITCHES_READ_MS,
  SwitchesHook,
  switchesReader,
  type SwitchSources,
} from '../../src/daemon/cloud/switches.js';
import { thumbnailsReady, type ThumbnailHooks } from '../../src/daemon/cloud/thumbnail-wiring.js';
import { RecordingLogger } from '../helpers/fakes.js';

const ALL_ON: Switches = {
  live: true,
  telemetry: true,
  sharing: true,
  files: true,
  apps: true,
  inference: true,
  thumbs: true,
  manage: true,
  s3put: true,
  reuse: true,
  channels: 'on',
};
const ALL_OFF: Switches = {
  ...ALL_ON,
  telemetry: false,
  sharing: false,
  files: false,
  apps: false,
  inference: false,
  thumbs: false,
  manage: false,
  s3put: false,
  // What this host can do, not a switch: always true (applications R82).
  reuse: true,
  channels: 'off',
};

describe('the switches kind (R12, R13)', () => {
  it("is the last registered kind but the page's reads, trace and again: from the host, 256 bytes, a burst of 4 then one every 120 s, the newest kept", () => {
    expect(FRAME_KINDS.at(-4)).toEqual({
      kind: 'switches',
      direction: 'host>tab',
      burst: 4,
      everySeconds: 120,
      maxBytes: 256,
      whenFull: 'drop-oldest',
      roles: null,
    });
    expect(kindOf('switches')).toBe(FRAME_KINDS.at(-4));
  });

  it("brings the host's kinds to 11.99 frames a second, inside the registry's 12, with no problem found", () => {
    // The kinds of a group are one bucket and add their rate once (an application's own API, the Part 2 list S1).
    const rate = FRAME_KINDS.filter(
      (each, at) => FRAME_KINDS.findIndex((other) => bucketOf(other) === bucketOf(each)) === at,
    )
      .filter((each) => each.direction === 'host>tab')
      .reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    expect(rate).toBeCloseTo(11.9916666667, 9);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('is written as k and its eleven fields, thumbs, manage, s3put and reuse among them, within its size, and caps is written as before', () => {
    const plain = writeHostFrame({ kind: 'switches', switches: ALL_OFF });
    expect(plain.toString('utf8')).toBe(
      '{"k":"switches","live":true,"telemetry":false,"sharing":false,"files":false,"apps":false,"inference":false,"thumbs":false,"manage":false,"s3put":false,"reuse":true,"channels":"off"}',
    );
    // The longest it can be, every flag on and the mode `watch`: 175 of its 256 bytes (files-delete-rename A2; 162 before
    // applications R82's `reuse`, 2026-12-11).
    expect(writeHostFrame({ kind: 'switches', switches: { ...ALL_ON, channels: 'watch' } })).toHaveLength(175);
    expect(
      writeHostFrame({ kind: 'caps', caps: { telemetry: true, memory: 'os', unified: false } }).toString('utf8'),
    ).toBe('{"k":"caps","telemetry":true,"memory":"os","unified":false}');
  });

  it.each([
    ['a mode outside off, watch and on', { ...ALL_ON, channels: 'read' }],
    ['a flag that is no boolean', { ...ALL_ON, apps: 'on' }],
    ['thumbs that is no boolean', { ...ALL_ON, thumbs: 1 }],
    ['manage that is no boolean', { ...ALL_ON, manage: 'yes' }],
    ['s3put that is no boolean', { ...ALL_ON, s3put: 1 }],
    ['s3put missing', { ...ALL_ON, s3put: undefined }],
    ['reuse missing', { ...ALL_ON, reuse: undefined }],
    ['a field more', { ...ALL_ON, teams: true }],
    [
      'a field missing',
      {
        live: true,
        telemetry: true,
        sharing: true,
        files: true,
        apps: true,
        thumbs: true,
        manage: true,
        channels: 'on',
      },
    ],
    [
      'thumbs missing',
      {
        live: true,
        telemetry: true,
        sharing: true,
        files: true,
        apps: true,
        inference: true,
        manage: true,
        channels: 'on',
      },
    ],
    [
      'manage missing',
      {
        live: true,
        telemetry: true,
        sharing: true,
        files: true,
        apps: true,
        inference: true,
        thumbs: true,
        channels: 'on',
      },
    ],
  ])('refuses to write %s', (_, switches) => {
    expect(switchesBodyOk({ k: 'switches', ...switches })).toBe(false);
    expect(() => writeHostFrame({ kind: 'switches', switches } as unknown as HostFrame)).toThrow(
      'a switches frame is not of its form',
    );
  });
});

function sources(over: Partial<SwitchSources> = {}): SwitchSources {
  return {
    telemetry: () => true,
    sharing: () => true,
    channels: () => Promise.resolve('watch'),
    files: () => Promise.resolve(true),
    apps: () => Promise.resolve(true),
    inference: () => true,
    thumbs: () => Promise.resolve(true),
    manage: () => true,
    s3put: () => true,
    ...over,
  };
}

/** The thumbnail hooks with an image that is `tag`, or none, or a rejection; the runner is never reached here. */
function hooksWith(image: () => Promise<string | null>): ThumbnailHooks {
  return {
    image,
    runner: {
      run: () => Promise.reject(new Error('no container is run to read the switch')),
    },
  };
}

describe('the reader (R12, R14)', () => {
  it('reads each switch from its source, live always true', async () => {
    const logger = new RecordingLogger();
    await expect(switchesReader(sources(), logger)()).resolves.toEqual({ ...ALL_ON, channels: 'watch' });
    await expect(
      switchesReader(
        sources({ telemetry: () => false, files: () => Promise.resolve(false), channels: () => 'off' }),
        logger,
      )(),
    ).resolves.toEqual({ ...ALL_ON, telemetry: false, files: false, channels: 'off' });
    expect(logger.entries).toEqual([]);
  });

  it('says s3put exactly when the mint offered uploads and named a bucket and the mode is on (direct-uploads R2, A2)', async () => {
    const bucket = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
    const cases: readonly [boolean, string | undefined, 'on' | 'watch' | 'off'][] = [
      [true, bucket, 'on'],
      [false, bucket, 'on'],
      [true, undefined, 'on'],
      [true, bucket, 'watch'],
      [true, bucket, 'off'],
    ];
    const read = await Promise.all(
      cases.map(([uploads, named, mode]) =>
        directReady(
          () => ({ uploads, bucket: named }),
          () => Promise.resolve(mode),
        )(),
      ),
    );
    expect(read).toEqual([true, false, false, false, false]);
    const logger = new RecordingLogger();
    await expect(
      switchesReader(
        sources({
          s3put: directReady(
            () => ({ uploads: true, bucket }),
            () => Promise.resolve('watch'),
          ),
        }),
        logger,
      )(),
    ).resolves.toEqual({ ...ALL_ON, channels: 'watch', s3put: false });
    expect(logger.entries).toEqual([]);
  });

  it('says manage exactly when the relay is given a files hook, which answers delete and rename (files-delete-rename R8, A2)', async () => {
    const logger = new RecordingLogger();
    const hook = { returned: () => Promise.resolve(), recall: () => Promise.resolve() } as unknown as FilesHook;
    expect(manageReady(hook)()).toBe(true);
    expect(manageReady(undefined)()).toBe(false);
    await expect(switchesReader(sources({ manage: manageReady(hook) }), logger)()).resolves.toEqual({
      ...ALL_ON,
      channels: 'watch',
    });
    await expect(switchesReader(sources({ manage: manageReady(undefined) }), logger)()).resolves.toEqual({
      ...ALL_ON,
      channels: 'watch',
      manage: false,
    });
    expect(logger.entries).toEqual([]);
  });

  it('says thumbs exactly when the thumbnail maker is available: its image has a tag now (files-tab-redesign R29, A23)', async () => {
    const logger = new RecordingLogger();
    const tag = `asha-image-thumbnailer:${'a'.repeat(64)}`;
    const state = { image: tag as string | null };
    const read = switchesReader(
      sources({ thumbs: thumbnailsReady(hooksWith(() => Promise.resolve(state.image))) }),
      logger,
    );
    await expect(read()).resolves.toEqual({ ...ALL_ON, channels: 'watch', thumbs: true });
    state.image = null;
    await expect(read()).resolves.toEqual({ ...ALL_ON, channels: 'watch', thumbs: false });
    expect(logger.entries).toEqual([]);
  });

  it('sends thumbs off when the maker cannot be asked, and logs it as a switch that cannot be read', async () => {
    const logger = new RecordingLogger();
    const broken = new Error('the licence agreement does not parse');
    const read = switchesReader(sources({ thumbs: thumbnailsReady(hooksWith(() => Promise.reject(broken))) }), logger);
    await expect(read()).resolves.toEqual({ ...ALL_ON, channels: 'watch', thumbs: false });
    expect(logger.entries).toEqual([
      { level: 'error', event: 'cloud.switches_unreadable', fields: { error: broken, switches: 'thumbs' } },
    ]);
  });

  it('sends a switch that cannot be read as off, and logs once for each change in which cannot be read', async () => {
    const logger = new RecordingLogger();
    const corrupt = new Error('apps.json is not what the command writes');
    const state = { apps: 'bad', channels: 'ok' };
    const read = switchesReader(
      sources({
        apps: () => (state.apps === 'bad' ? Promise.reject(corrupt) : Promise.resolve(true)),
        channels: () => (state.channels === 'bad' ? Promise.reject(corrupt) : Promise.resolve('on')),
      }),
      logger,
    );
    await expect(read()).resolves.toEqual({ ...ALL_ON, apps: false });
    await expect(read()).resolves.toEqual({ ...ALL_ON, apps: false });
    expect(logger.entries).toEqual([
      { level: 'error', event: 'cloud.switches_unreadable', fields: { error: corrupt, switches: 'apps' } },
    ]);
    state.channels = 'bad';
    await expect(read()).resolves.toEqual({ ...ALL_ON, apps: false, channels: 'off' });
    state.apps = 'ok';
    state.channels = 'ok';
    await expect(read()).resolves.toEqual(ALL_ON);
    state.apps = 'bad';
    await expect(read()).resolves.toEqual({ ...ALL_ON, apps: false });
    expect(logger.entries.map((each) => each.fields['switches'])).toEqual(['apps', 'channels,apps', 'apps']);
  });
});

/** A hook around a recording inner one, read from `now`, on a schedule the test fires. */
function hooked() {
  const calls: string[] = [];
  const inner: ChannelHook = {
    opened: (session) => calls.push(`opened ${session.sid}`),
    heard: (sid) => calls.push(`heard ${sid}`),
    frame: (sid, frame, n) => calls.push(`frame ${sid} ${frame.kind} ${String(n)}`),
    closed: (sid) => calls.push(`closed ${sid}`),
  };
  const timers: { readonly run: () => void; readonly ms: number; cancelled: boolean }[] = [];
  const world = { now: ALL_OFF, reads: 0, fail: undefined as Error | undefined };
  const logger = new RecordingLogger();
  const hook = new SwitchesHook({
    inner,
    read: () => {
      world.reads += 1;
      return world.fail === undefined ? Promise.resolve(world.now) : Promise.reject(world.fail);
    },
    schedule: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    logger,
  });
  const session = (sid: string, role: 'owner' | 'operator', open = { value: true }) => {
    const sent: HostFrame[] = [];
    const told: ChannelSession = {
      sid,
      cal: 'c'.repeat(40),
      role,
      waiting: () => 0,
      send: (frame) => {
        if (open.value) sent.push(frame);
        return open.value;
      },
    };
    return { told, sent, open };
  };
  /** Lets the reading in flight, and one it may have started, finish. */
  const settle = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  /** Fires the one timer armed and not cancelled. */
  const tick = async (): Promise<void> => {
    const armed = timers.filter((each) => !each.cancelled);
    expect(armed.map((each) => each.ms)).toEqual([SWITCHES_READ_MS]);
    armed.forEach((each) => {
      each.cancelled = true;
      each.run();
    });
    await settle();
  };
  return { hook, calls, timers, world, logger, session, settle, tick };
}

describe('the hook (R12)', () => {
  it("sends an owner's session the switches once after its open, and reads again every 5 seconds", async () => {
    const w = hooked();
    const owner = w.session('s1', 'owner');
    w.hook.opened(owner.told);
    expect(w.calls).toEqual(['opened s1']);
    await w.settle();
    expect(owner.sent).toEqual([{ kind: 'switches', switches: ALL_OFF }]);
    expect(SWITCHES_READ_MS).toBe(5_000);
    await w.tick();
    await w.tick();
    expect({ reads: w.world.reads, sent: owner.sent.length }).toEqual({ reads: 3, sent: 1 });
  });

  it('sends another frame only when a reading differs from what the session was last sent', async () => {
    const w = hooked();
    const owner = w.session('s1', 'owner');
    w.hook.opened(owner.told);
    await w.settle();
    w.world.now = { ...ALL_OFF, channels: 'on', telemetry: true };
    await w.tick();
    await w.tick();
    w.world.now = ALL_ON;
    await w.tick();
    expect(owner.sent).toEqual([
      { kind: 'switches', switches: ALL_OFF },
      { kind: 'switches', switches: { ...ALL_OFF, channels: 'on', telemetry: true } },
      { kind: 'switches', switches: ALL_ON },
    ]);
  });

  it("sends an operator's session nothing, reads nothing for it, and still tells the relay it wraps", async () => {
    const w = hooked();
    const operator = w.session('s2', 'operator');
    w.hook.opened(operator.told);
    await w.settle();
    expect({ sent: operator.sent, reads: w.world.reads, timers: w.timers, calls: w.calls }).toEqual({
      sent: [],
      reads: 0,
      timers: [],
      calls: ['opened s2'],
    });
  });

  it('tells a session that opens while a reading is in flight by one more reading, and arms one timer', async () => {
    const w = hooked();
    const first = w.session('s1', 'owner');
    const second = w.session('s2', 'owner');
    w.hook.opened(first.told);
    w.hook.opened(second.told);
    await w.settle();
    expect([first.sent, second.sent]).toEqual([
      [{ kind: 'switches', switches: ALL_OFF }],
      [{ kind: 'switches', switches: ALL_OFF }],
    ]);
    expect(w.timers.filter((each) => !each.cancelled)).toHaveLength(1);
  });

  it('passes heard, frame and closed on, and stops reading when the last owner session closes', async () => {
    const w = hooked();
    const owner = w.session('s1', 'owner');
    w.hook.opened(owner.told);
    await w.settle();
    w.hook.heard('s1');
    w.hook.frame('s1', { kind: 'ch_ack' }, 7);
    w.hook.closed('s1');
    expect(w.calls).toEqual(['opened s1', 'heard s1', 'frame s1 ch_ack 7', 'closed s1']);
    expect(w.timers.map((each) => each.cancelled)).toEqual([true]);
    await w.settle();
    expect(w.world.reads).toBe(1);
  });

  it('sends again at the next reading where a send was not taken, and logs a reading that fails', async () => {
    const w = hooked();
    const owner = w.session('s1', 'owner', { value: false });
    w.hook.opened(owner.told);
    await w.settle();
    expect(owner.sent).toEqual([]);
    owner.open.value = true;
    await w.tick();
    expect(owner.sent).toEqual([{ kind: 'switches', switches: ALL_OFF }]);
    w.world.fail = new Error('the reader threw');
    await w.tick();
    expect(w.logger.entries).toEqual([
      { level: 'error', event: 'cloud.switches_send_failed', fields: { error: w.world.fail } },
    ]);
    expect(w.timers.filter((each) => !each.cancelled)).toHaveLength(1);
  });
});

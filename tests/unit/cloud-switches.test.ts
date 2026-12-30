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
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { ChannelFiles } from '../../src/daemon/cloud/channel-settings.js';
import {
  HARDWARE_NOTICE_NUMBER,
  HostFactsFile,
  UsageAgreement,
  type HostFacts,
} from '../../src/daemon/cloud/host-facts.js';
import {
  hardwareAgreed,
  settingsSources,
  shapeSwitches,
  UNREAD_ORDER,
  unreadMask,
  usageInForce,
} from '../../src/daemon/cloud/settings-state.js';
import { readsOf } from '../../src/daemon/cloud/session-telemetry.js';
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
  it("is the last registered kind but the page's reads, trace and again and the recent minutes: from the host, 256 bytes, a burst of 4 then one every 120 s, the newest kept", () => {
    expect(kindOf('switches')).toEqual({
      kind: 'switches',
      direction: 'host>tab',
      burst: 4,
      everySeconds: 120,
      maxBytes: 256,
      whenFull: 'drop-oldest',
      roles: null,
    });
    expect(kindOf('switches')).toBe(FRAME_KINDS.find((each) => each.kind === 'switches'));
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

/** What the default sources add to every reading: hardware agreed, usage text 4, nothing unread. */
const EXTRA = { hardware: true, usage: 4, unread: 0 };
function full(switches: Switches, extra: { readonly unread?: number } = {}): Switches {
  return { ...switches, ...EXTRA, ...extra };
}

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
    hardware: () => Promise.resolve(true),
    usage: () => Promise.resolve(4),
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
    await expect(switchesReader(sources(), logger)()).resolves.toEqual(full({ ...ALL_ON, channels: 'watch' }));
    await expect(
      switchesReader(
        sources({ telemetry: () => false, files: () => Promise.resolve(false), channels: () => 'off' }),
        logger,
      )(),
    ).resolves.toEqual(full({ ...ALL_ON, telemetry: false, files: false, channels: 'off' }));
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
    ).resolves.toEqual(full({ ...ALL_ON, channels: 'watch', s3put: false }));
    expect(logger.entries).toEqual([]);
  });

  it('says manage exactly when the relay is given a files hook, which answers delete and rename (files-delete-rename R8, A2)', async () => {
    const logger = new RecordingLogger();
    const hook = { returned: () => Promise.resolve(), recall: () => Promise.resolve() } as unknown as FilesHook;
    expect(manageReady(hook)()).toBe(true);
    expect(manageReady(undefined)()).toBe(false);
    await expect(switchesReader(sources({ manage: manageReady(hook) }), logger)()).resolves.toEqual(
      full({
        ...ALL_ON,
        channels: 'watch',
      }),
    );
    await expect(switchesReader(sources({ manage: manageReady(undefined) }), logger)()).resolves.toEqual(
      full({
        ...ALL_ON,
        channels: 'watch',
        manage: false,
      }),
    );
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
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, channels: 'watch', thumbs: true }));
    state.image = null;
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, channels: 'watch', thumbs: false }));
    expect(logger.entries).toEqual([]);
  });

  it('sends thumbs off when the maker cannot be asked, and logs it as a switch that cannot be read', async () => {
    const logger = new RecordingLogger();
    const broken = new Error('the licence agreement does not parse');
    const read = switchesReader(sources({ thumbs: thumbnailsReady(hooksWith(() => Promise.reject(broken))) }), logger);
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, channels: 'watch', thumbs: false }, { unread: 64 }));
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
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, apps: false }, { unread: 16 }));
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, apps: false }, { unread: 16 }));
    expect(logger.entries).toEqual([
      { level: 'error', event: 'cloud.switches_unreadable', fields: { error: corrupt, switches: 'apps' } },
    ]);
    state.channels = 'bad';
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, apps: false, channels: 'off' }, { unread: 20 }));
    state.apps = 'ok';
    state.channels = 'ok';
    await expect(read()).resolves.toEqual(full(ALL_ON));
    state.apps = 'bad';
    await expect(read()).resolves.toEqual(full({ ...ALL_ON, apps: false }, { unread: 16 }));
    expect(logger.entries.map((each) => each.fields['switches'])).toEqual(['apps', 'channels,apps', 'apps']);
  });
});

/** A hook around a recording inner one, read from `now`, on a schedule the test fires. */
function hooked(readWith?: () => Promise<Switches>) {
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
      if (readWith !== undefined) return readWith();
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
      reads: () => new Set(),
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

const BOUND = 'host-aaaa';

/** host-facts.json as it answers `stored`: only a file written for the host id asked about is returned; the ids asked are kept. */
function factsFor(notice: number | null) {
  const ids: string[] = [];
  return {
    ids,
    stored: (id: string): Promise<HostFacts | undefined> => {
      ids.push(id);
      return Promise.resolve(id === BOUND ? { hostId: id, notice, usageText: null } : undefined);
    },
  };
}

/** A usage source over `text`, keeping the host ids the text was read for. */
function usageOf(telemetry: boolean, text: () => Promise<ReturnType<typeof storedAgreement> | null>) {
  const ids: string[] = [];
  const usage = usageInForce({
    telemetryOn: () => telemetry,
    hostId: () => Promise.resolve(BOUND),
    text: (id) => {
      ids.push(id);
      return text();
    },
  });
  return { ids, usage };
}

describe('hardware and usage (fleet-readings R14, A15)', () => {
  it.each([
    ['the current notice is stored for the bound host', BOUND, HARDWARE_NOTICE_NUMBER, true],
    ['no notice is stored (hardware off)', BOUND, null, false],
    ['another number is stored', BOUND, HARDWARE_NOTICE_NUMBER + 1, false],
    ['the file was written for another host id', 'host-bbbb', HARDWARE_NOTICE_NUMBER, false],
  ])('reads hardware as %s: %s', async (_, id, notice, expected) => {
    const files = factsFor(notice);
    await expect(hardwareAgreed(() => Promise.resolve(id), files)()).resolves.toBe(expected);
    expect(files.ids).toEqual([id]);
  });

  it('reads hardware off for an unbound server without reading the file, and lets a corrupt file reject', async () => {
    const files = factsFor(1);
    await expect(hardwareAgreed(() => Promise.resolve(undefined), files)()).resolves.toBe(false);
    expect(files.ids).toEqual([]);
    const corrupt = new Error('host-facts.json is corrupt');
    await expect(
      hardwareAgreed(() => Promise.resolve(BOUND), { stored: () => Promise.reject(corrupt) })(),
    ).rejects.toBe(corrupt);
  });

  it.each([
    [0, storedAgreement(2), true, 0],
    [3, storedAgreement(3), true, 3],
    [4, storedAgreement(4), true, 4],
    [5, storedAgreement(5), true, 5],
    [6, storedAgreement(6), true, 6],
    [0, null, true, 0],
  ])(
    'reads usage %s from a stored text %s with telemetry %s as the whole text in force, 0 for none, for the bound host id alone',
    async (_, text, on, expected) => {
      const read = usageOf(on, () => Promise.resolve(text));
      await expect(read.usage()).resolves.toBe(expected);
      expect(read.ids).toEqual([BOUND]);
    },
  );

  it('checks telemetry first: off, usage is 0, the text is not read, and a rejecting text sets no bit (R14, decided 2026-12-21)', async () => {
    const read = usageOf(false, () => Promise.reject(new Error('the text cannot be read')));
    await expect(read.usage()).resolves.toBe(0);
    expect(read.ids).toEqual([]);
    const logger = new RecordingLogger();
    await expect(switchesReader(sources({ usage: read.usage }), logger)()).resolves.toEqual({
      ...ALL_ON,
      channels: 'watch',
      hardware: true,
      usage: 0,
      unread: 0,
    });
    expect(logger.entries).toEqual([]);
    expect(read.ids).toEqual([]);
  });

  it('reads usage 0 with its bit set and logged where telemetry is on and the text cannot be read', async () => {
    const corrupt = new Error('channels.json is corrupt');
    const read = usageOf(true, () => Promise.reject(corrupt));
    const logger = new RecordingLogger();
    await expect(switchesReader(sources({ usage: read.usage }), logger)()).resolves.toEqual({
      ...ALL_ON,
      channels: 'watch',
      hardware: true,
      usage: 0,
      unread: 1024,
    });
    expect(read.ids).toEqual([BOUND]);
    expect(logger.entries).toEqual([
      { level: 'error', event: 'cloud.switches_unreadable', fields: { error: corrupt, switches: 'usage' } },
    ]);
  });

  it('reads usage 0 for an unbound server without reading a text', async () => {
    const asked: string[] = [];
    const usage = usageInForce({
      telemetryOn: () => true,
      hostId: () => Promise.resolve(undefined),
      text: (id) => {
        asked.push(id);
        return Promise.resolve(storedAgreement(5));
      },
    });
    await expect(usage()).resolves.toBe(0);
    expect(asked).toEqual([]);
  });

  it('numbers the eleven sources in the contract order, so a mask is 0 to 2,047', () => {
    expect(UNREAD_ORDER).toEqual([
      'telemetry',
      'sharing',
      'channels',
      'files',
      'apps',
      'inference',
      'thumbs',
      'manage',
      's3put',
      'hardware',
      'usage',
    ]);
    expect(unreadMask([])).toBe(0);
    expect(unreadMask(['telemetry'])).toBe(1);
    expect(unreadMask(['usage'])).toBe(1024);
    expect(unreadMask([...UNREAD_ORDER])).toBe(2047);
  });

  it.each(UNREAD_ORDER.map((name, bit) => [name, 2 ** bit] as const))(
    'a rejected %s sets exactly bit value %s, is logged, and leaves its legacy value false',
    async (name, bit) => {
      const logger = new RecordingLogger();
      const broken = new Error(`${name} cannot be read`);
      const read = await switchesReader(sources({ [name]: () => Promise.reject(broken) }), logger)();
      const off: Record<string, unknown> = { channels: 'off', usage: 0 };
      const legacy = { [name]: off[name] ?? false };
      expect(read).toEqual({ ...ALL_ON, channels: 'watch', hardware: true, usage: 4, ...legacy, unread: bit });
      expect(logger.entries).toEqual([
        { level: 'error', event: 'cloud.switches_unreadable', fields: { error: broken, switches: name } },
      ]);
    },
  );

  it('sets the bit of every source that rejects together, and logs them all by name', async () => {
    const logger = new RecordingLogger();
    const no = (): Promise<never> => Promise.reject(new Error('no'));
    const read = await switchesReader(sources({ hardware: no, usage: no, telemetry: no }), logger)();
    expect(read).toEqual({
      ...ALL_ON,
      channels: 'watch',
      telemetry: false,
      hardware: false,
      usage: 0,
      unread: 1 + 512 + 1024,
    });
    expect(logger.entries.map((each) => each.fields['switches'])).toEqual(['telemetry,hardware,usage']);
  });

  it.each<
    [
      boolean,
      'agreed' | 'none' | 'reject',
      'off' | 'watch' | 'on' | 'reject',
      { telemetry: boolean; hardware: boolean; usage: number; channels: 'off' | 'watch' | 'on'; unread: number },
    ]
  >([
    [true, 'agreed', 'off', { telemetry: true, hardware: true, usage: 4, channels: 'off', unread: 0 }],
    [true, 'agreed', 'watch', { telemetry: true, hardware: true, usage: 4, channels: 'watch', unread: 0 }],
    [true, 'agreed', 'on', { telemetry: true, hardware: true, usage: 4, channels: 'on', unread: 0 }],
    [true, 'none', 'off', { telemetry: true, hardware: false, usage: 4, channels: 'off', unread: 0 }],
    [true, 'none', 'watch', { telemetry: true, hardware: false, usage: 4, channels: 'watch', unread: 0 }],
    [true, 'none', 'on', { telemetry: true, hardware: false, usage: 4, channels: 'on', unread: 0 }],
    [false, 'agreed', 'off', { telemetry: false, hardware: true, usage: 0, channels: 'off', unread: 0 }],
    [false, 'agreed', 'watch', { telemetry: false, hardware: true, usage: 0, channels: 'watch', unread: 0 }],
    [false, 'agreed', 'on', { telemetry: false, hardware: true, usage: 0, channels: 'on', unread: 0 }],
    [false, 'none', 'off', { telemetry: false, hardware: false, usage: 0, channels: 'off', unread: 0 }],
    [false, 'none', 'watch', { telemetry: false, hardware: false, usage: 0, channels: 'watch', unread: 0 }],
    [false, 'none', 'on', { telemetry: false, hardware: false, usage: 0, channels: 'on', unread: 0 }],
    [true, 'reject', 'watch', { telemetry: true, hardware: false, usage: 4, channels: 'watch', unread: 512 }],
    [false, 'reject', 'on', { telemetry: false, hardware: false, usage: 0, channels: 'on', unread: 512 }],
    [true, 'agreed', 'reject', { telemetry: true, hardware: true, usage: 4, channels: 'off', unread: 4 }],
    [false, 'none', 'reject', { telemetry: false, hardware: false, usage: 0, channels: 'off', unread: 4 }],
    [true, 'reject', 'reject', { telemetry: true, hardware: false, usage: 4, channels: 'off', unread: 516 }],
  ])(
    'reads telemetry %s, hardware %s and channels %s independently of each other, as %j',
    async (telemetry, hardware, channels, expected) => {
      const broken = (what: string) => (): Promise<never> => Promise.reject(new Error(`${what} is corrupt`));
      const facts = factsFor(hardware === 'agreed' ? HARDWARE_NOTICE_NUMBER : null);
      const read = await switchesReader(
        sources({
          telemetry: () => telemetry,
          hardware:
            hardware === 'reject' ? broken('host-facts.json') : hardwareAgreed(() => Promise.resolve(BOUND), facts),
          usage: usageOf(telemetry, () => Promise.resolve(storedAgreement(4))).usage,
          channels: channels === 'reject' ? broken('channels.json') : () => Promise.resolve(channels),
        }),
        new RecordingLogger(),
      )();
      expect(read).toEqual({ ...ALL_ON, ...expected });
    },
  );
});

describe('the two sources as the composition root makes them (settingsSources, fleet-readings R14, A15)', () => {
  /** A home with the files the commands write: host-facts.json with the notice and `usageText`, and no channels.json. */
  async function home(usageText: number) {
    const dir = await mkdtemp(join(tmpdir(), 'asha-settings-'));
    const files = new HostFactsFile(dir);
    await files.write({ hostId: BOUND, notice: HARDWARE_NOTICE_NUMBER, usageText: storedAgreement(usageText) });
    const state = { telemetry: true };
    const logger = new RecordingLogger();
    const agreement = new UsageAgreement(files, new ChannelFiles(dir), logger, { elapsed: () => 0 });
    const made = settingsSources({
      telemetryOn: () => state.telemetry,
      hostId: () => Promise.resolve(BOUND),
      facts: files,
      texts: agreement,
    });
    return { dir, state, logger, made };
  }

  it('reads hardware true and usage 5 from the stored files with telemetry on, and usage 0 with it off', async () => {
    const w = await home(5);
    try {
      const read = switchesReader(sources(w.made), w.logger);
      await expect(read()).resolves.toEqual({ ...ALL_ON, channels: 'watch', hardware: true, usage: 5, unread: 0 });
      w.state.telemetry = false;
      await expect(read()).resolves.toEqual({ ...ALL_ON, channels: 'watch', hardware: true, usage: 0, unread: 0 });
      expect(w.logger.entries).toEqual([]);
    } finally {
      await rm(w.dir, { recursive: true });
    }
  });

  it('reads a corrupt host-facts.json as hardware and usage unread with telemetry on, and usage 0 without a bit with it off', async () => {
    const w = await home(5);
    try {
      await writeFile(join(w.dir, 'host-facts.json'), '{"hostId": ');
      const read = switchesReader(sources(w.made), w.logger);
      await expect(read()).resolves.toMatchObject({ hardware: false, usage: 0, unread: 512 + 1024 });
      w.state.telemetry = false;
      await expect(read()).resolves.toMatchObject({ hardware: false, usage: 0, unread: 512 });
    } finally {
      await rm(w.dir, { recursive: true });
    }
  });
});

describe('settings (fleet-readings R15, R16, A16)', () => {
  /** The eight flags false, `channels` watch, `hardware` false and `unread` 2043: the longest the frame is written. */
  const WIDEST: Switches = { ...ALL_OFF, channels: 'watch', hardware: false, usage: 0, unread: 2043 };
  const EXTENDED =
    '{"k":"switches","live":true,"telemetry":false,"sharing":false,"files":false,"apps":false,"inference":false,"thumbs":false,"manage":false,"s3put":false,"reuse":true,"channels":"watch","hardware":false,"usage":0,"unread":2043}';
  const TODAYS =
    '{"k":"switches","live":true,"telemetry":false,"sharing":false,"files":false,"apps":false,"inference":false,"thumbs":false,"manage":false,"s3put":false,"reuse":true,"channels":"watch"}';
  const bytes = (frame: HostFrame): string => writeHostFrame(frame).toString('utf8');

  it('is at most 224 bytes at its widest, which is 224, the limit of the contract table, inside the 256 of the kind', () => {
    const written = writeHostFrame({ kind: 'switches', switches: WIDEST });
    expect(written.toString('utf8')).toBe(EXTENDED);
    expect(written.length).toBeLessThanOrEqual(224);
    expect(written).toHaveLength(224);
    expect(kindOf('switches')?.maxBytes).toBe(256);
  });

  it('shapes the frame for a session that named settings with all three keys, and for any other with none', () => {
    const named = readsOf(['settings'], 'owner');
    expect(Object.keys(shapeSwitches(WIDEST, named))).toEqual(Object.keys(WIDEST));
    expect(shapeSwitches(WIDEST, named)).toBe(WIDEST);
    const plain = shapeSwitches(WIDEST, readsOf(['others', 'window', 'recent'], 'owner'));
    expect(Object.keys(plain)).toEqual([
      'live',
      'telemetry',
      'sharing',
      'files',
      'apps',
      'inference',
      'thumbs',
      'manage',
      's3put',
      'reuse',
      'channels',
    ]);
    expect(bytes({ kind: 'switches', switches: plain })).toBe(TODAYS);
  });

  it("sends an owner's session that named settings the three keys together, and one that did not today's frame byte for byte", async () => {
    const w = hooked();
    w.world.now = WIDEST;
    const named = w.session('s1', 'owner');
    const plain = w.session('s2', 'owner');
    named.told.reads = () => readsOf(['settings'], 'owner');
    w.hook.opened(named.told);
    w.hook.opened(plain.told);
    await w.settle();
    expect(named.sent.map(bytes)).toEqual([EXTENDED]);
    expect(plain.sent.map(bytes)).toEqual([TODAYS]);
    expect(w.world.reads).toBe(2);
    await w.tick();
    expect(named.sent).toHaveLength(1);
    expect(plain.sent.map(bytes)).toEqual([TODAYS]);
    expect(w.world.reads).toBe(3);
  });

  it('sends an operator beside an owner no frame at all, whatever it names and however often the settings change', async () => {
    const w = hooked();
    w.world.now = WIDEST;
    const owner = w.session('s1', 'owner');
    const operator = w.session('s2', 'operator');
    owner.told.reads = () => readsOf(['settings'], 'owner');
    operator.told.reads = () => readsOf(['settings'], 'operator');
    expect([...operator.told.reads()]).toEqual([]);
    w.hook.opened(owner.told);
    w.hook.opened(operator.told);
    await w.settle();
    w.world.now = { ...WIDEST, usage: 5, unread: 0 };
    await w.tick();
    w.world.now = { ...WIDEST, usage: 4, unread: 1024, hardware: true };
    await w.tick();
    expect(operator.sent).toEqual([]);
    expect(owner.sent).toEqual([
      { kind: 'switches', switches: WIDEST },
      { kind: 'switches', switches: { ...WIDEST, usage: 5, unread: 0 } },
      { kind: 'switches', switches: { ...WIDEST, usage: 4, unread: 1024, hardware: true } },
    ]);
    expect(w.calls).toEqual(['opened s1', 'opened s2']);
  });

  it('sends the extended frame at the next reading to a session that names settings after its first frame, and no more after', async () => {
    const w = hooked();
    w.world.now = WIDEST;
    const owner = w.session('s1', 'owner');
    const names: { value: readonly string[] } = { value: [] };
    owner.told.reads = () => readsOf(names.value, 'owner');
    w.hook.opened(owner.told);
    await w.settle();
    expect(owner.sent.map(bytes)).toEqual([TODAYS]);
    await w.tick();
    expect(owner.sent).toHaveLength(1);
    names.value = ['settings'];
    await w.tick();
    expect(owner.sent.map(bytes)).toEqual([TODAYS, EXTENDED]);
    await w.tick();
    expect(owner.sent).toHaveLength(2);
    names.value = [];
    await w.tick();
    expect(owner.sent.map(bytes)).toEqual([TODAYS, EXTENDED, TODAYS]);
  });

  it('sends a session that named settings a change of one of the three alone, and one that did not nothing', async () => {
    const w = hooked();
    w.world.now = WIDEST;
    const named = w.session('s1', 'owner');
    const plain = w.session('s2', 'owner');
    named.told.reads = () => readsOf(['settings'], 'owner');
    w.hook.opened(named.told);
    w.hook.opened(plain.told);
    await w.settle();
    w.world.now = { ...WIDEST, unread: 0, usage: 5 };
    await w.tick();
    expect(named.sent).toEqual([
      { kind: 'switches', switches: WIDEST },
      { kind: 'switches', switches: { ...WIDEST, unread: 0, usage: 5 } },
    ]);
    expect(plain.sent.map(bytes)).toEqual([TODAYS]);
  });

  it("sends a read error's unread bit to a session that named settings and to no other, the reader and the hook composed", async () => {
    const logger = new RecordingLogger();
    const read = switchesReader(
      sources({ hardware: () => Promise.reject(new Error('host-facts.json is corrupt')) }),
      logger,
    );
    const w = hooked(read);
    const named = w.session('s1', 'owner');
    const plain = w.session('s2', 'owner');
    named.told.reads = () => readsOf(['settings'], 'owner');
    w.hook.opened(named.told);
    w.hook.opened(plain.told);
    await w.settle();
    expect(named.sent).toEqual([
      { kind: 'switches', switches: { ...ALL_ON, channels: 'watch', hardware: false, usage: 4, unread: 512 } },
    ]);
    expect(plain.sent.map(bytes)).toEqual([
      '{"k":"switches","live":true,"telemetry":true,"sharing":true,"files":true,"apps":true,"inference":true,"thumbs":true,"manage":true,"s3put":true,"reuse":true,"channels":"watch"}',
    ]);
    expect(logger.entries).toHaveLength(1);
  });
});

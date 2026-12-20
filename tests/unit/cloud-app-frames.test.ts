// The console's applications and their jobs (docs/plans/archive/console-live-fields.md R1, R2, R4, R5, R12; A1, A2, A3): the
// `apps` and `app_job` frames' checks and registry entries, the installed modules' entries as the session lists them,
// and a job's progress held to one frame every 2 seconds.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  appJobOk,
  appsOk,
  checkPackApp,
  InstalledApps,
  JOB_ENDS,
  MAX_APPS,
  type AppEntry,
} from '../../src/daemon/cloud/app-frames.js';
import { APP_JOB_EVERY_MS, AppJobs, type AppJob, type JobView } from '../../src/daemon/cloud/app-jobs.js';
import { paddedSize } from '../../src/daemon/cloud/relay-crypto.js';
import {
  FRAME_KINDS,
  bucketOf,
  kindOf,
  registryProblems,
  writeHostFrame,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';
import { parseAnyModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { shipsPublicly } from '../helpers/oss-tree.js';

const TWO: readonly AppEntry[] = [
  { id: 'image_generation', name: 'Image Generation', page: 'image-generation' },
  { id: 'video_generation', name: 'Video Generation', page: 'video-generation' },
];

describe('the apps frame (R1, R5, R12, A1)', () => {
  it('takes a frame of two entries and writes it back equal', () => {
    const body = { k: 'apps', apps: TWO };
    expect(appsOk(body)).toBe(true);
    const written = writeHostFrame({ kind: 'apps', body: { apps: TWO } });
    expect(JSON.parse(written.toString('utf8'))).toEqual(body);
  });

  it('takes an empty list, which says the set changed to none', () => {
    expect(appsOk({ k: 'apps', apps: [] })).toBe(true);
  });

  it.each([
    ['a name of 65 characters', [{ ...TWO[0], name: 'n'.repeat(65) }]],
    ['a control character in a name', [{ ...TWO[0], name: 'a\u0007b' }]],
    ['a C1 control character in a name', [{ ...TWO[0], name: 'a\u009bb' }]],
    ['an empty name', [{ ...TWO[0], name: '' }]],
    ['a page holding a slash', [{ ...TWO[0], page: 'images/x' }]],
    ['a page holding a dot', [{ ...TWO[0], page: 'a.b' }]],
    ['an upper-case page', [{ ...TWO[0], page: 'Images' }]],
    ['a URL for a page', [{ ...TWO[0], page: 'https://example.com/x' }]],
    ['an id that is no module id', [{ ...TWO[0], id: 'Image-Generation' }]],
    ['an entry with a key more', [{ ...TWO[0], url: 'https://example.com' }]],
    ['an entry with a key fewer', [{ id: 'image_generation', name: 'Image Generation' }]],
    ['the same id twice', [TWO[0], TWO[0]]],
    [
      'a 33rd entry',
      Array.from({ length: 33 }, (_unused, index) => ({ id: `app_${String(index)}`, name: 'A', page: 'a' })),
    ],
  ])('refuses one with %s', (_label, apps) => {
    expect(appsOk({ k: 'apps', apps })).toBe(false);
  });

  it('refuses a frame with a key more, or without its list', () => {
    expect(appsOk({ k: 'apps', apps: TWO, more: 1 })).toBe(false);
    expect(appsOk({ k: 'apps' })).toBe(false);
  });

  it('takes 32 entries, and throws on writing a frame it refuses', () => {
    const most = Array.from({ length: MAX_APPS }, (_unused, index) => ({
      id: `app_${String(index)}`,
      name: 'A',
      page: 'a',
    }));
    expect([MAX_APPS, appsOk({ k: 'apps', apps: most })]).toEqual([32, true]);
    expect(() => writeHostFrame({ kind: 'apps', body: { apps: [{ ...TWO[0], page: 'a.b' }] } })).toThrow(
      'a apps frame is not of its form',
    );
  });
});

describe('the app_job frame (R4, R5, A3)', () => {
  const job = {
    k: 'app_job',
    app: 'image_generation',
    job: '0123456789abcdef0123456789abcdef',
    step: 3,
    total: 10,
    end: null,
  };

  it('takes a job part way and at its end, and refuses step > total, total 0, a key more and a bad job id', () => {
    expect([appJobOk(job), appJobOk({ ...job, step: 10 }), appJobOk({ ...job, step: 0 })]).toEqual([true, true, true]);
    expect(JOB_ENDS).toEqual(['succeeded', 'failed', 'timed_out', 'stopped_low_memory', 'cancelled', 'interrupted']);
    expect(JOB_ENDS.map((end) => appJobOk({ ...job, end }))).toEqual(JOB_ENDS.map(() => true));
    // The plan review's M6: `end` is always present, and only a job's terminal state.
    expect(appJobOk(Object.fromEntries(Object.entries(job).filter(([key]) => key !== 'end')))).toBe(false);
    expect([appJobOk({ ...job, end: 'running' }), appJobOk({ ...job, end: 'exploded' })]).toEqual([false, false]);
    expect(appJobOk({ ...job, step: 11 })).toBe(false);
    expect(appJobOk({ ...job, step: 0, total: 0 })).toBe(false);
    expect(appJobOk({ ...job, step: 1.5 })).toBe(false);
    expect(appJobOk({ ...job, prompt: 'a cat' })).toBe(false);
    expect(appJobOk({ ...job, job: '' })).toBe(false);
    expect(appJobOk({ ...job, job: 'j'.repeat(65) })).toBe(false);
    expect(appJobOk({ ...job, job: 'a/b' })).toBe(false);
    expect(appJobOk({ ...job, app: 'Image' })).toBe(false);
  });
});

describe('the registry with the two kinds (R5)', () => {
  it('registers apps and app_job from the host, each dropping its oldest, both within 3 KB once padded', () => {
    expect([kindOf('apps'), kindOf('app_job')]).toEqual([
      {
        kind: 'apps',
        direction: 'host>tab',
        burst: 2,
        everySeconds: 60,
        maxBytes: 3_000,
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
    ]);
    expect([paddedSize(3_000), paddedSize(256)]).toEqual([3_072, 1_024]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it("brings the host>tab kinds to 11.95 frames a second, and the applications' app_res to 11.98, inside 12 (the switches kind, added since, apart)", () => {
    // The kinds of a group are one bucket and add their rate once (an application's own API, the Part 2 list S1).
    const rate = (kinds: readonly FrameKind[]): number =>
      kinds
        .filter((each, at) => kinds.findIndex((other) => bucketOf(other) === bucketOf(each)) === at)
        .filter((each) => each.direction === 'host>tab')
        .reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    const then = FRAME_KINDS.filter((each) => each.kind !== 'switches');
    expect(rate(then.filter((each) => each.kind !== 'app_res'))).toBeCloseTo(11.95, 9);
    expect(rate(then)).toBeCloseTo(11.9833333333, 9);
  });
});

/** A manifest as the catalogue holds it: only the fields the listing reads, unchecked, as a fake catalogue gives them. */
function manifest(id: string, app?: unknown, kind = 'TeamPack'): ModuleManifest {
  return { id, kind, ...(app === undefined ? {} : { app }) } as unknown as ModuleManifest;
}

describe('the installed applications (R2, R12, A2)', () => {
  it('lists a module with app.page by its id, name and page, in id order, and leaves out one without', () => {
    const logger = new RecordingLogger();
    const apps = new InstalledApps(
      () => [
        manifest('video_generation', { page: 'video-generation', name: 'Video Generation' }),
        manifest('aws_cli'),
        manifest('image_generation', { page: 'image-generation', name: 'Image Generation' }),
      ],
      logger,
    );
    expect(apps.list()).toEqual(TWO);
    expect(logger.entries).toEqual([]);
  });

  it.each([
    ['a dot in its page', { page: 'a.b', name: 'A' }, 'app.page'],
    ['a path for its page', { page: 'images/x', name: 'A' }, 'app.page'],
    ['an upper-case page', { page: 'Images', name: 'A' }, 'app.page'],
    ['a page of 65 characters', { page: 'p'.repeat(65), name: 'A' }, 'app.page'],
    ['a name of 65 characters', { page: 'p', name: 'n'.repeat(65) }, 'app.name'],
    ['an empty name', { page: 'p', name: '' }, 'app.name'],
    ['a list', [], 'app'],
    ['null', null, 'app'],
  ])('finds an app with %s at fault, by its field', (_label, app, field) => {
    expect(checkPackApp(app)).toEqual(expect.objectContaining({ field }));
  });

  it('takes the longest page and name an app may have', () => {
    const longest = { page: 'p'.repeat(64), name: 'n'.repeat(64) };
    expect(checkPackApp(longest)).toEqual(longest);
  });

  it('keeps the first 32 by id and logs each one more; reads the set again when it changes', () => {
    const logger = new RecordingLogger();
    let source = Array.from({ length: 34 }, (_unused, index) =>
      manifest(`app_${String(index).padStart(2, '0')}`, { page: 'a', name: 'A' }),
    );
    const apps = new InstalledApps(() => source, logger);
    expect(apps.list().map((each) => each.id)).toEqual(source.slice(0, 32).map((each) => each.id));
    expect(logger.entries.map((each) => [each.fields['module'], each.fields['reason']])).toEqual([
      ['app_32', 'over_32'],
      ['app_33', 'over_32'],
    ]);
    source = [manifest('image_generation', { page: 'image-generation', name: 'Image Generation' })];
    expect(apps.list()).toEqual([TWO[0]]);
  });

  it('drops the last entries, logged, until the frame fits its 3,000 bytes', () => {
    const logger = new RecordingLogger();
    const name = 'é'.repeat(64);
    const source = Array.from({ length: 32 }, (_unused, index) =>
      manifest(`app_${String(index).padStart(2, '0')}`, { page: 'p'.repeat(64), name }),
    );
    const apps = new InstalledApps(() => source, logger);
    const listed = apps.list();
    expect(listed).toHaveLength(13);
    expect(Buffer.byteLength(JSON.stringify({ k: 'apps', apps: listed }))).toBeLessThanOrEqual(3_000);
    expect(logger.entries.map((each) => each.fields['reason'])).toEqual(Array.from({ length: 19 }, () => 'too_large'));
  });
});

describe("the tree's modules (R2, R10)", () => {
  // The modules the export ships, the image pack among them from 0.2.11; the one it leaves out, the video pack, is in
  // the internal twin, tests/unit/cloud-app-frames-tree.test.ts.
  it('list the image pack as the one application among the shipped modules, the Coding Team among them', () => {
    const root = join(import.meta.dirname, '..', '..', 'modules');
    const manifests = readdirSync(root)
      .filter((name) => shipsPublicly(`modules/${name}/`))
      .filter((name) => readdirSync(join(root, name)).includes('module.json'))
      .map((name) =>
        parseAnyModuleManifest(JSON.parse(readFileSync(join(root, name, 'module.json'), 'utf8')), 'module.json', name),
      )
      // An application module (docs/plans/archive/applications.md R54) carries a page, not a console app entry: the listing
      // reads the installable kinds' manifests.
      .filter((each): each is ModuleManifest => each.kind !== 'Application');
    const logger = new RecordingLogger();
    expect(new InstalledApps(() => manifests, logger).list()).toEqual([
      { id: 'image_generation', name: 'Image Generation', page: 'image-generation' },
    ]);
    expect([manifests.some((each) => each.id === 'coding_team'), logger.entries]).toEqual([true, []]);
  });
});

class ManualClock {
  at = 0;
  private timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.at + ms, run, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  advanceTo(at: number): void {
    for (;;) {
      const due = this.timers.filter((each) => !each.cancelled && each.at <= at).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.at = due.at;
      due.run();
    }
    this.at = at;
  }
}

function jobs(listed = new Set(['image_generation'])): {
  clock: ManualClock;
  logger: RecordingLogger;
  sent: { at: number; frame: AppJob }[];
  appJobs: AppJobs;
} {
  const clock = new ManualClock();
  const logger = new RecordingLogger();
  const sent: { at: number; frame: AppJob }[] = [];
  const appJobs = new AppJobs({
    clock,
    logger,
    listed: (module) => listed.has(module),
    send: (frame) => sent.push({ at: clock.now(), frame }),
  });
  return { clock, logger, sent, appJobs };
}

const JOB = '0123456789abcdef0123456789abcdef';

function view(over: Partial<JobView>): JobView {
  return { id: JOB, module: 'image_generation', state: 'running', progress: null, ...over };
}

describe("a job's progress (R4, A3)", () => {
  it('sends at most one frame in 2 seconds of 10 steps in 1, the newest after, and a last one, succeeded, at its total', () => {
    const w = jobs();
    for (let step = 1; step <= 10; step += 1) {
      w.clock.advanceTo((step - 1) * 100);
      w.appJobs.seen(view({ progress: { step, of: 10 } }));
    }
    w.clock.advanceTo(1_999);
    expect(w.sent).toEqual([{ at: 0, frame: { app: 'image_generation', job: JOB, step: 1, total: 10, end: null } }]);
    w.clock.advanceTo(2_100);
    w.appJobs.seen(view({ state: 'succeeded', progress: { step: 10, of: 10 } }));
    w.clock.advanceTo(10_000);
    expect(APP_JOB_EVERY_MS).toBe(2_000);
    expect(w.sent).toEqual([
      { at: 0, frame: { app: 'image_generation', job: JOB, step: 1, total: 10, end: null } },
      { at: 2_000, frame: { app: 'image_generation', job: JOB, step: 10, total: 10, end: null } },
      { at: 4_000, frame: { app: 'image_generation', job: JOB, step: 10, total: 10, end: 'succeeded' } },
    ]);
  });

  it.each(['failed', 'timed_out', 'stopped_low_memory', 'cancelled', 'interrupted'] as const)(
    'ends a job that %s with that state at the last step it reported, never as done (the plan review M6)',
    (state) => {
      const w = jobs();
      w.appJobs.seen(view({ progress: { step: 3, of: 10 } }));
      w.clock.advanceTo(3_000);
      w.appJobs.seen(view({ state, progress: { step: 3, of: 10 } }));
      expect(w.sent.map((each) => each.frame)).toEqual([
        { app: 'image_generation', job: JOB, step: 3, total: 10, end: null },
        { app: 'image_generation', job: JOB, step: 3, total: 10, end: state },
      ]);
    },
  );

  it("holds each job's newest frame, its last one until it leaves, for a session that starts while it runs (M3)", () => {
    const w = jobs();
    expect(w.appJobs.current()).toEqual([]);
    w.appJobs.seen(view({ progress: { step: 1, of: 4 } }));
    w.appJobs.seen(view({ progress: { step: 2, of: 4 } }));
    expect(w.appJobs.current()).toEqual([{ app: 'image_generation', job: JOB, step: 2, total: 4, end: null }]);
    w.appJobs.seen(view({ state: 'failed', progress: { step: 2, of: 4 } }));
    expect(w.appJobs.current()).toEqual([{ app: 'image_generation', job: JOB, step: 2, total: 4, end: 'failed' }]);
    w.clock.advanceTo(2_000);
    expect(w.sent.map((each) => each.frame.end)).toEqual([null, 'failed']);
    expect(w.appJobs.current()).toEqual([]);
  });

  it('ends a failed job as failed at its last step, sends nothing for a job before progress, nor for an unlisted module', () => {
    const w = jobs();
    w.appJobs.seen(view({ state: 'starting' }));
    w.appJobs.seen(view({ module: 'suite_jobs', progress: { step: 1, of: 4 } }));
    w.appJobs.seen(view({ module: 'suite_jobs', state: 'failed', progress: { step: 1, of: 4 } }));
    expect(w.sent).toEqual([]);
    w.appJobs.seen(view({ progress: { step: 2, of: 4 } }));
    w.clock.advanceTo(5_000);
    w.appJobs.seen(view({ state: 'failed', progress: { step: 2, of: 4 } }));
    w.clock.advanceTo(20_000);
    w.appJobs.seen(view({ state: 'failed', progress: { step: 2, of: 4 } }));
    expect(w.sent).toEqual([
      { at: 0, frame: { app: 'image_generation', job: JOB, step: 2, total: 4, end: null } },
      { at: 5_000, frame: { app: 'image_generation', job: JOB, step: 2, total: 4, end: 'failed' } },
    ]);
  });

  it('drops, and logs, a report whose step is over its total or whose id is not opaque, and sends no prompt or path', () => {
    const w = jobs();
    w.appJobs.seen(view({ progress: { step: 5, of: 4 } }));
    w.appJobs.seen(view({ id: '../etc/passwd', progress: { step: 1, of: 4 } }));
    expect(w.sent).toEqual([]);
    expect(w.logger.entries.map((each) => [each.level, each.event, each.fields['reason']])).toEqual([
      ['error', 'cloud.app_job_dropped', 'invalid'],
      ['error', 'cloud.app_job_dropped', 'invalid'],
    ]);
  });

  it('sends nothing more once stopped', () => {
    const w = jobs();
    w.appJobs.seen(view({ progress: { step: 1, of: 4 } }));
    w.appJobs.seen(view({ progress: { step: 2, of: 4 } }));
    w.appJobs.stop();
    w.clock.advanceTo(10_000);
    expect(w.sent.map((each) => each.frame.step)).toEqual([1]);
  });
});

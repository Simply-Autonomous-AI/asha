// An application's two frames on the console's session (docs/plans/archive/applications.md, Version 1, R62, R63, R78; A45):
// `app_req` read with its exact keys, `app_res` checked before it is queued, the capabilities a session is told, the
// launch switch read at every request, one launch at a time, the launch logged with its caller, and the channel of a
// ready application open to an owner's `subscribe` with no agent on it. The registry names both roles for `app_req`
// (an application's own API, the Part 2 list S1: an operator's tab may call an application's API, and what its
// `app_req` may ask is the host's rule), so the sessions hand an operator's `app_req` on; the channel relay answers its
// `state` of an application with an API alone, any other application `unknown-app`, and drops any other op of theirs,
// counted `app-forbidden` (T9). `api.call` is stated for an application with an API while the website's access is not
// off, and the owner's launch of one is refused, since its page starts it (R92).

import { describe, expect, it } from 'vitest';

import {
  APP_REQ_BYTES,
  APP_RES_BYTES,
  AppRequests,
  LAUNCH_BOUND_MS,
  STATE_BOUND_MS,
  appResOk,
  readAppRequest,
  type AppLaunchEnd,
  type AppsControl,
} from '../../src/daemon/cloud/app-requests.js';
import type { UploadsControl } from '../../src/daemon/cloud/app-uploads.js';
import { sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { FRAME_KINDS, readTabFrame, registryProblems } from '../../src/daemon/cloud/relay-frames.js';
import type { AppRunEvent, AppRunState, AppsResponse } from '../../src/shared/protocol.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';

const RUN: AppRunState = {
  app: 'image-generation',
  team: 'image_generation',
  channel: 'app-image-generation',
  up: false,
  roster: [
    { member: 'director', entry: true, model: 'qwen3-vl-8b-instruct-q4_k_m' },
    { member: 'analyst', entry: false, model: 'qwen3-vl-8b-instruct-q4_k_m' },
    { member: 'writer', entry: false, model: 'qwen3-vl-8b-instruct-q4_k_m' },
    { member: 'critic', entry: false, model: 'qwen3-vl-8b-instruct-q4_k_m' },
  ],
  tools: [
    {
      module: 'image_generation',
      tool: 'generate',
      model: 'hidream-i1-fast',
      rungs: ['flux-2-klein-4b', 'hidream-i1-fast'],
    },
    {
      module: 'image_generation',
      tool: 'edit',
      model: 'qwen-image-edit-2511-lightning',
      rungs: ['omnigen-v1', 'qwen-image-edit-2511-lightning'],
    },
  ],
  agents: [],
};
const UP: AppRunState = {
  ...RUN,
  up: true,
  agents: [
    { handle: 'director-1', member: 'director' },
    { handle: 'analyst-1', member: 'analyst' },
    { handle: 'writer-1', member: 'writer' },
    { handle: 'critic-1', member: 'critic' },
  ],
};
const BUNDLE = 'ab'.repeat(32);

function appsAnswer(state: AppsResponse['apps'][number]['state'] = 'ready'): AppsResponse {
  return {
    contract: { major: 1, minor: 0 },
    capabilities: ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'licences.agree', 'run.launch'],
    version: '0.2.9',
    build: 'build-1',
    apps: [
      {
        slug: 'image-generation',
        title: 'Image Generation',
        summary: 'Make a picture from words, or edit one, and watch the team work.',
        version: '0.1.0',
        bundle: BUNDLE,
        contract: { major: 1, minMinor: 0 },
        teams: ['image_generation'],
        state,
      },
    ],
  };
}

/** A fake daemon's application routes: every call recorded, a launch held open until the test ends it. */
class FakeApps implements AppsControl, UploadsControl {
  readonly calls: string[] = [];
  state: AppsResponse['apps'][number]['state'] = 'ready';
  run: AppRunState = RUN;
  /** Applications listed after Image Generation (T9: one with an API), and their runs by slug. */
  extra: AppsResponse['apps'] = [];
  readonly runs = new Map<string, AppRunState>();
  launches: { readonly onEvent: (event: AppRunEvent) => void; readonly onEnd: (end: AppLaunchEnd) => void }[] = [];

  apps(boundMs: number): Promise<AppsResponse> {
    this.calls.push(`apps ${String(boundMs)}`);
    const answered = appsAnswer(this.state);
    return Promise.resolve({ ...answered, apps: [...answered.apps, ...this.extra] });
  }

  appRun(slug: string, boundMs: number): Promise<{ readonly ok: true; readonly run: AppRunState }> {
    this.calls.push(`run ${slug} ${String(boundMs)}`);
    return Promise.resolve({ ok: true, run: this.runs.get(slug) ?? this.run });
  }

  launchApp(
    slug: string,
    boundMs: number,
    onEvent: (event: AppRunEvent) => void,
    onEnd: (end: AppLaunchEnd) => void,
  ): () => void {
    this.calls.push(`launch ${slug} ${String(boundMs)}`);
    this.launches.push({ onEvent, onEnd });
    return () => undefined;
  }

  /** No upload in these tests (cloud-app-uploads.test.ts has them). */
  space(): Promise<never> {
    return Promise.reject(new Error('no space in these tests'));
  }

  upload(): Promise<never> {
    return Promise.reject(new Error('no upload in these tests'));
  }

  /** No picture read in these tests (cloud-app-reads.test.ts has them). */
  file(): Promise<never> {
    return Promise.reject(new Error('no file in these tests'));
  }

  /** Ends the newest launch with these events, then the stream's end. */
  finish(events: readonly AppRunEvent[], end: AppLaunchEnd = { ok: true }): void {
    const launch = this.launches.at(-1);
    if (launch === undefined) throw new Error('no launch to finish');
    events.forEach((each) => {
      launch.onEvent(each);
    });
    launch.onEnd(end);
  }
}

interface AppsWorld extends World {
  readonly fake: FakeApps;
  on: boolean;
  files: undefined;
  filesOn: boolean;
  /** Whether reading the file storage setting fails, as a settings file that cannot be read. */
  filesFail: boolean;
}

async function appsWorld(): Promise<AppsWorld> {
  const base = world();
  const fake = new FakeApps();
  const w = Object.assign(base, { fake, on: true, filesOn: true, filesFail: false }) as AppsWorld;
  w.applications = {
    control: fake,
    launchOn: () => Promise.resolve(w.on),
    filesOn: () =>
      w.filesFail ? Promise.reject(new Error('the settings could not be read')) : Promise.resolve(w.filesOn),
  };
  await w.relay.start();
  return w;
}

async function request(w: World, sid: string, rid: string, op: string, app = 'image-generation', n = 0): Promise<void> {
  const read = readTabFrame(Buffer.from(JSON.stringify({ k: 'app_req', rid, op, app })));
  if (!read.ok || read.frame.kind !== 'app_req') throw new Error('the request did not read');
  w.relay.heard(sid);
  w.relay.frame(sid, read.frame, n);
  await w.clock.advance(0);
}

/** The relay's tick of the mode, and of the website's access with it. */
const MODE_TICK_MS = 2_000;
const COUNTER_BUNDLE = 'cd'.repeat(32);
const COUNTER_RUN: AppRunState = {
  app: 'counter',
  team: 'suite_counter',
  channel: 'app-counter',
  up: false,
  roster: [{ member: 'counter', entry: true, model: 'none' }],
  tools: [],
  agents: [],
};

/**
 * The owner's `state` of Image Generation as the relay sent it before an application could have an API (taken at the
 * Part 2 list's T9 from the code before it, with this file's fake daemon): what it sends now is the same bytes.
 */
const IMAGE_GENERATION_STATE_BEFORE = JSON.stringify([
  {
    k: 'app_res',
    rid: 'r2',
    ok: true,
    contract: { major: 1, minor: 0 },
    capabilities: ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'run.launch'],
    version: '0.2.9',
    bundle: 'ab'.repeat(32),
    run: RUN,
  },
]);

function counterAnswer(rid: string, capabilities: readonly string[]): Record<string, unknown> {
  return {
    k: 'app_res',
    rid,
    ok: true,
    contract: { major: 1, minor: 0 },
    capabilities,
    version: '0.2.9',
    bundle: COUNTER_BUNDLE,
    run: COUNTER_RUN,
  };
}

/** What a full session may do (R62, R82): every stated capability but `licences.agree`. */
const ALL_FIVE = ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'run.launch'];

function answer(rid: string, run: AppRunState, capabilities: readonly string[] = ALL_FIVE): Record<string, unknown> {
  return {
    k: 'app_res',
    rid,
    ok: true,
    contract: { major: 1, minor: 0 },
    capabilities,
    version: '0.2.9',
    bundle: BUNDLE,
    run,
  };
}

describe('the two kinds in the registry (R62)', () => {
  it('registers app_req from the owner and the operator and app_res from the host, with their figures, and the registry holds', () => {
    expect(FRAME_KINDS.filter((each) => each.kind === 'app_req' || each.kind === 'app_res')).toEqual([
      {
        kind: 'app_req',
        direction: 'tab>host',
        burst: 2,
        everySeconds: 30,
        maxBytes: 512,
        whenFull: 'drop-oldest',
        roles: ['owner', 'operator'],
      },
      {
        kind: 'app_res',
        direction: 'host>tab',
        // 3 until the web plan direct-uploads.md R3: a direct upload's check and ready each owe an answer.
        burst: 5,
        everySeconds: 30,
        maxBytes: 3_000,
        whenFull: 'drop-oldest',
        roles: null,
      },
    ]);
    expect([APP_REQ_BYTES, APP_RES_BYTES, STATE_BOUND_MS, LAUNCH_BOUND_MS]).toEqual([512, 3_000, 3_000, 900_000]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('reads an app_req of its exact keys', () => {
    expect(readAppRequest({ k: 'app_req', rid: 'R1z', op: 'launch', app: 'image-generation' })).toEqual({
      rid: 'R1z',
      op: 'launch',
      app: 'image-generation',
    });
    expect(readAppRequest({ k: 'app_req', rid: 'a'.repeat(32), op: 'state', app: `a${'b'.repeat(27)}` })).toEqual({
      rid: 'a'.repeat(32),
      op: 'state',
      app: `a${'b'.repeat(27)}`,
    });
  });

  it.each([
    ['an extra key', { k: 'app_req', rid: 'r1', op: 'state', app: 'image-generation', team: 'x' }],
    ['a missing key', { k: 'app_req', rid: 'r1', op: 'state' }],
    ['an empty rid', { k: 'app_req', rid: '', op: 'state', app: 'image-generation' }],
    ['a rid with a dash', { k: 'app_req', rid: 'r-1', op: 'state', app: 'image-generation' }],
    ['a rid of 33', { k: 'app_req', rid: 'a'.repeat(33), op: 'state', app: 'image-generation' }],
    ['a slug Bad', { k: 'app_req', rid: 'r1', op: 'state', app: 'Bad' }],
    ['a slug of 29', { k: 'app_req', rid: 'r1', op: 'state', app: 'a'.repeat(29) }],
    ['another op', { k: 'app_req', rid: 'r1', op: 'stop', app: 'image-generation' }],
  ])('drops a frame with %s as malformed, which the sessions count', (_name, value) => {
    expect(readTabFrame(Buffer.from(JSON.stringify(value)))).toEqual({ ok: false, why: 'malformed' });
  });

  it('checks an answer before it is queued: its exact keys and a reason of the set', () => {
    expect(appResOk(answer('r1', RUN))).toBe(true);
    expect(appResOk({ k: 'app_res', rid: 'r1', ok: false, reason: 'busy', detail: 'x' })).toBe(true);
    expect(appResOk({ k: 'app_res', rid: 'r1', ok: false, reason: 'nope', detail: 'x' })).toBe(false);
    expect(appResOk({ ...answer('r1', RUN), capabilities: ['licences.agree'] })).toBe(false);
    expect(appResOk({ ...answer('r1', RUN), extra: 1 })).toBe(false);
  });
});

describe("an operator's app_req and an application with an API (the Part 2 list S1, S2, N2; R92, R104, R116)", () => {
  /** An application with an API in the daemon's list, beside Image Generation, which has none. */
  function withCounter(w: AppsWorld): void {
    w.fake.extra = [
      {
        slug: 'counter',
        title: 'Counter',
        summary: 'Counts.',
        version: '0.1.0',
        bundle: COUNTER_BUNDLE,
        contract: { major: 1, minMinor: 0 },
        teams: ['suite_counter'],
        api: { member: 'counter', major: 1 },
        state: 'ready',
      },
    ];
    w.fake.runs.set('counter', COUNTER_RUN);
  }

  it.each([
    ['an application with an API', 'counter'],
    ['Image Generation', 'image-generation'],
    ['an unknown name', 'nosuch'],
  ])("drops and counts an operator's launch of %s unanswered, and makes no call to the daemon", async (_name, app) => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1', { role: 'operator', cal: 'c-op' });
    await request(w, 's1', 'r1', 'launch', app);
    expect(w.relay.counts.get('app-forbidden')).toBe(1);
    expect(w.frames('s1', 'app_res')).toEqual([]);
    expect(w.fake.calls).toEqual([]);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_dropped')).toEqual([
      {
        level: 'warn',
        event: 'cloud.channel_dropped',
        fields: { reason: 'app-forbidden', cal: 'c-op', session: sessionTag('s1'), kind: 'app_req', n: 0 },
      },
    ]);
  });

  it("answers an operator's state of an application with an API as the owner's, api.call among its capabilities", async () => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1', { role: 'operator', cal: 'c-op' });
    w.open('s2');
    await request(w, 's1', 'r1', 'state', 'counter');
    await request(w, 's2', 'r2', 'state', 'counter');
    const withCalls = ['api.call', ...ALL_FIVE];
    expect(w.frames('s1', 'app_res')).toEqual([counterAnswer('r1', withCalls)]);
    expect(w.frames('s2', 'app_res')).toEqual([counterAnswer('r2', withCalls)]);
    expect(w.relay.counts.get('app-forbidden')).toBeUndefined();
  });

  it.each([
    ['Image Generation', 'image-generation'],
    ['an unknown name', 'nosuch'],
  ])("answers an operator's state of %s unknown-app, its run never read", async (_name, app) => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1', { role: 'operator', cal: 'c-op' });
    await request(w, 's1', 'r1', 'state', app);
    expect(w.frames('s1', 'app_res')).toEqual([
      {
        k: 'app_res',
        rid: 'r1',
        ok: false,
        reason: 'unknown-app',
        detail: 'No application of that name is installed.',
      },
    ]);
    expect(w.fake.calls).toEqual(['apps 3000']);
  });

  it("answers the owner's state of Image Generation byte for byte as before, in the same world", async () => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1', { role: 'operator', cal: 'c-op' });
    w.open('s2');
    await request(w, 's1', 'r1', 'state');
    await request(w, 's2', 'r2', 'state');
    expect(JSON.stringify(w.frames('s2', 'app_res'))).toBe(IMAGE_GENERATION_STATE_BEFORE);
  });

  it("refuses the owner's launch of an application with an API, which its page starts (R92), and starts nothing", async () => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1');
    await request(w, 's1', 'r1', 'launch', 'counter');
    expect(w.frames('s1', 'app_res')).toEqual([
      {
        k: 'app_res',
        rid: 'r1',
        ok: false,
        reason: 'failed',
        detail: 'This application is started from its own page.',
      },
    ]);
    expect(w.fake.launches).toEqual([]);
    expect(w.fake.calls).toEqual(['apps 3000']);
  });

  it('states api.call only for an application with an API, and only while the apps switch is on and the mode is not off (S2)', async () => {
    const w = await appsWorld();
    withCounter(w);
    w.open('s1');
    const capabilitiesOf = async (rid: string, app: string): Promise<unknown> => {
      await request(w, 's1', rid, 'state', app);
      return w.frames('s1', 'app_res').find((each) => each['rid'] === rid)?.['capabilities'];
    };
    expect(await capabilitiesOf('r1', 'counter')).toEqual(['api.call', ...ALL_FIVE]);
    expect(await capabilitiesOf('r2', 'image-generation')).toEqual(ALL_FIVE);
    // Watch: the calls are still stated (a GET passes); say is not.
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await w.clock.advance(MODE_TICK_MS);
    expect(await capabilitiesOf('r3', 'counter')).toEqual(['api.call', 'channels.watch', 'files.view', 'run.launch']);
    // The apps switch off: no call stated, nor a launch.
    w.settings = { ...present(w.settings, 'the settings'), mode: 'on' };
    w.on = false;
    await w.clock.advance(MODE_TICK_MS);
    expect(await capabilitiesOf('r4', 'counter')).toEqual(ALL_FIVE.filter((each) => each !== 'run.launch'));
    // The mode off, the switch on again.
    w.on = true;
    w.settings = { ...present(w.settings, 'the settings'), mode: 'off' };
    await w.clock.advance(MODE_TICK_MS);
    const off = await capabilitiesOf('r5', 'counter');
    expect(off).not.toContain('api.call');
  });

  it('an old page reads what a new server answers for an application without an API, and a new page what an old server answered (frozen tables)', async () => {
    // The capabilities an answer could state before the API (app-requests.ts's STATED at the Part 2 list's start), and
    // the old page's rule for them: every name one of these.
    const OLD_STATED = ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'run.launch'];
    const oldPageTakes = (frame: Record<string, unknown>): boolean =>
      frame['ok'] !== true ||
      ((frame['capabilities'] as readonly string[]).every((each) => OLD_STATED.includes(each)) && appResOk(frame));
    const w = await appsWorld();
    withCounter(w);
    w.open('s1');
    await request(w, 's1', 'r1', 'state');
    await request(w, 's1', 'r2', 'launch');
    w.fake.finish([{ type: 'run', run: UP }]);
    await w.clock.advance(0);
    const answers = w.frames('s1', 'app_res');
    expect(answers).toHaveLength(2);
    expect(answers.every(oldPageTakes)).toBe(true);
    // An old server's answers, as it sent them, read by the reader as it is now.
    expect((JSON.parse(IMAGE_GENERATION_STATE_BEFORE) as Readonly<Record<string, unknown>>[]).every(appResOk)).toBe(
      true,
    );
    expect(appResOk(answer('r9', UP))).toBe(true);
  });
});

describe("an owner's state (R62's capabilities, R63)", () => {
  it('is answered with the run and the five capabilities, from the two reads bounded at 3 s', async () => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'state');
    expect(w.frames('s1', 'app_res')).toEqual([answer('r1', RUN)]);
    expect(w.fake.calls).toEqual(['apps 3000', 'run image-generation 3000']);
  });

  it.each([
    ['the switch off', switchOff, ['channels.say', 'channels.watch', 'files.attach', 'files.view']],
    ['the channels watched', withSettings({ mode: 'watch' }), ['channels.watch', 'files.view', 'run.launch']],
    ['no user stored', withSettings({ user: '' }), ['channels.watch', 'files.view', 'run.launch']],
    // Version 1.3, R105: the read stores nothing in the cloud, so file storage alone never takes files.view away.
    ['file storage off', storageOff, ALL_FIVE],
    [
      'file storage and the switch off',
      (w: AppsWorld) => {
        storageOff(w);
        switchOff(w);
      },
      ['channels.say', 'channels.watch', 'files.attach'],
    ],
    ['the channels off', withSettings({ mode: 'off' }), ['run.launch']],
  ])('leaves out what %s takes away', async (_name, change, capabilities) => {
    const w = await appsWorld();
    change(w);
    // The stored mode is read again every 2 s.
    await w.clock.advance(2_000);
    w.open('s1');
    await request(w, 's1', 'r1', 'state');
    expect(w.frames('s1', 'app_res')).toEqual([answer('r1', RUN, capabilities)]);
  });

  it('answers unknown-app and not-ready', async () => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'state', 'nope');
    w.fake.state = 'files changed';
    await request(w, 's1', 'r2', 'state');
    expect(w.frames('s1', 'app_res')).toEqual([
      {
        k: 'app_res',
        rid: 'r1',
        ok: false,
        reason: 'unknown-app',
        detail: 'No application of that name is installed.',
      },
      { k: 'app_res', rid: 'r2', ok: false, reason: 'not-ready', detail: 'files changed' },
    ]);
  });
});

// AppSync promises no order: the frames' counters say which of the two the page sent last (cloud-frame-order.test.ts).
describe('a launch and a stop of its team, in any order', () => {
  const CHANNEL = 'app-image-generation';
  const stale = (w: World): unknown[] =>
    w.logger.entries
      .filter((each) => each.event === 'cloud.frame_stale')
      .map(({ fields }) => [fields['kind'], fields['channel'], fields['n'], fields['newest']]);
  async function up(): Promise<AppsWorld> {
    const w = await appsWorld();
    w.daemon.agents = [{ handle: 'lead-1', channel: CHANNEL, recipe: 'lead', image: 'i' }];
    w.open('s1');
    return w;
  }

  it('a stop sent before the launch and arriving after it stops nothing, and says so', async () => {
    const w = await up();
    await request(w, 's1', 'r1', 'launch', 'image-generation', 12);
    await w.act('s1', 1, { a: 'stop', channel: CHANNEL }, 10);
    expect(w.daemon.requests.filter((each) => each.startsWith('stop'))).toEqual([]);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 1, ok: false, why: 'refused', detail: 'launched_since' },
    ]);
    expect(stale(w)).toEqual([['stop', CHANNEL, 10, 12]]);
    await w.act('s1', 2, { a: 'stop', channel: CHANNEL }, 14);
    expect(w.daemon.requests.filter((each) => each.startsWith('stop'))).toEqual([`stop ${CHANNEL}`]);
  });

  it('a launch sent before the stop and arriving after it starts nothing, and says so; the next one starts', async () => {
    const w = await up();
    await w.act('s1', 1, { a: 'stop', channel: CHANNEL }, 12);
    await request(w, 's1', 'r1', 'launch', 'image-generation', 10);
    expect(w.fake.launches).toHaveLength(0);
    expect(w.frames('s1', 'app_res')).toEqual([
      {
        k: 'app_res',
        rid: 'r1',
        ok: false,
        reason: 'failed',
        detail: 'A stop asked for after this start came first, so the team was not started.',
      },
    ]);
    expect(stale(w)).toEqual([['launch', CHANNEL, 10, 12]]);
    await request(w, 's1', 'r2', 'launch', 'image-generation', 14);
    expect(w.fake.launches).toHaveLength(1);
  });

  // "Stop the team, then start it", says a server whose team is half up: the stop must not be lost to a launch refused.
  it.each([
    ['after it', [12, 10]],
    ['before it', [10, 12]],
  ])('a launch that was refused undoes no stop, the stop arriving %s', async (_name, came) => {
    const w = await up();
    switchOff(w);
    for (const n of came)
      if (n === 12) await request(w, 's1', 'r1', 'launch', 'image-generation', n);
      else await w.act('s1', 1, { a: 'stop', channel: CHANNEL }, n);
    expect(w.frames('s1', 'app_res').map((each) => each['reason'])).toEqual(['switch-off']);
    expect(w.daemon.requests.filter((each) => each.startsWith('stop'))).toEqual([`stop ${CHANNEL}`]);
    expect(stale(w)).toEqual([]);
  });

  it('a stop that came first is done, though it waits its turn as a later launch begins', async () => {
    const w = await up();
    // The session's actions wait for each other: the stop for the list the one before it reads.
    w.relay.frame('s1', { kind: 'ch_action', id: 1, action: { a: 'subscribe', channel: 'chat', details: false } }, 8);
    w.relay.frame('s1', { kind: 'ch_action', id: 2, action: { a: 'stop', channel: CHANNEL } }, 10);
    await request(w, 's1', 'r1', 'launch', 'image-generation', 12);
    await w.clock.advance(1_000);
    expect(w.daemon.requests.filter((each) => each.startsWith('stop'))).toEqual([`stop ${CHANNEL}`]);
    expect([w.fake.launches.length, stale(w)]).toEqual([1, []]);
  });

  it('of two stops that come swapped the later one counts', async () => {
    const w = await up();
    await w.act('s1', 2, { a: 'stop', channel: CHANNEL }, 14);
    await w.act('s1', 1, { a: 'stop', channel: CHANNEL }, 10);
    await request(w, 's1', 'r1', 'launch', 'image-generation', 12);
    expect([w.fake.launches.length, stale(w)]).toEqual([0, [['launch', CHANNEL, 12, 14]]]);
  });

  it("another channel's stop, or another session's, is neither", async () => {
    const w = await up();
    w.open('s2');
    await w.act('s1', 1, { a: 'stop', channel: 'chat' }, 20);
    await w.act('s2', 1, { a: 'stop', channel: CHANNEL }, 22);
    await request(w, 's1', 'r1', 'launch', 'image-generation', 10);
    expect([w.fake.launches.length, stale(w)]).toEqual([1, []]);
  });
});

describe("an owner's state under a high-resolution clock (Prod, 2026-12-04)", () => {
  // The relay's now() is a high-resolution clock, so the bound left for the second read is fractional, and Node's
  // AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fractional delay: every website open of an application failed.
  // The other tests' clocks give whole milliseconds, so they never saw it.
  function requests(control: AppsControl, logger = new RecordingLogger()): AppRequests {
    const times = [0.15, 4.85];
    return new AppRequests({
      logger,
      now: () => times.shift() ?? 4.85,
      control,
      launchOn: () => Promise.resolve(true),
      granted: () => Promise.resolve(['channels.say', 'channels.watch', 'files.attach', 'files.view']),
      apiOn: () => false,
    });
  }
  const OWNER = { cal: 'cal-1', role: 'owner' } as const;
  const STATE_ANSWER = {
    rid: 'r1',
    ok: true,
    contract: { major: 1, minor: 0 },
    capabilities: ALL_FIVE,
    version: '0.2.9',
    bundle: BUNDLE,
    run: RUN,
  };

  it('bounds the second read by the whole milliseconds left, rounded up: 3,000 - 4.7 is 2,996', async () => {
    const fake = new FakeApps();
    const answers: unknown[] = [];
    await requests(fake).handle(OWNER, { rid: 'r1', op: 'state', app: 'image-generation' }, (each) =>
      answers.push(each),
    );
    expect(fake.calls).toEqual(['apps 3000', 'run image-generation 2996']);
    expect(answers).toEqual([STATE_ANSWER]);
  });

  it("answers through the daemon's own loopback client, as Prod's failed open did, and logs no failure", async () => {
    const urls: string[] = [];
    const replies = [
      new Response(JSON.stringify(appsAnswer()), { status: 200 }),
      new Response(JSON.stringify({ run: RUN, history: [] }), { status: 200 }),
    ];
    const control = new LoopbackControl({
      port: () => 7300,
      credential: 'cred',
      fetch: (input) => {
        urls.push(input instanceof Request ? input.url : input.toString());
        const next = replies.shift();
        if (next === undefined) throw new Error('no answer left');
        return Promise.resolve(next);
      },
    });
    const logger = new RecordingLogger();
    const answers: unknown[] = [];
    await requests(control, logger).handle(OWNER, { rid: 'r1', op: 'state', app: 'image-generation' }, (each) =>
      answers.push(each),
    );
    expect(logger.entries).toEqual([]);
    expect(urls).toEqual(['http://127.0.0.1:7300/v1/apps', 'http://127.0.0.1:7300/v1/apps/run?app=image-generation']);
    expect(answers).toEqual([STATE_ANSWER]);
  });
});

function fail(): never {
  throw new Error('the world has no settings');
}

function switchOff(w: AppsWorld): void {
  Object.assign(w, { on: false });
}

function storageOff(w: AppsWorld): void {
  Object.assign(w, { filesOn: false });
}

function withSettings(change: { readonly mode?: 'watch' | 'off'; readonly user?: string }): (w: AppsWorld) => void {
  return (w) => {
    Object.assign(w, { settings: { ...(w.settings ?? fail()), ...change } });
    // File storage needs the channels on or watched (cloud-connect-artifacts R3), so it is off with them.
    if (change.mode === 'off') storageOff(w);
  };
}

describe("an owner's launch (R63)", () => {
  it('starts the team through POST /v1/apps/run within 15 minutes and answers its run, logged with the caller', async () => {
    const w = await appsWorld();
    w.open('s1', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's1', 'r1', 'launch');
    expect(w.fake.calls).toEqual(['apps 3000', 'launch image-generation 900000']);
    w.fake.finish([
      { type: 'member', name: 'director', recipe: 'director' },
      { type: 'run', run: UP },
    ]);
    await w.clock.advance(0);
    expect(w.frames('s1', 'app_res')).toEqual([answer('r1', UP)]);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.app_launch')).toEqual([
      {
        level: 'info',
        event: 'cloud.app_launch',
        fields: { cal: 'cal-owner', role: 'owner', app: 'image-generation', outcome: 'ok' },
      },
    ]);
  });

  it('answers switch-off and calls nothing with the switch off', async () => {
    const w = await appsWorld();
    w.on = false;
    w.open('s1');
    await request(w, 's1', 'r1', 'launch');
    expect(w.frames('s1', 'app_res')).toEqual([
      {
        k: 'app_res',
        rid: 'r1',
        ok: false,
        reason: 'switch-off',
        detail: 'Launches from the website are off on this server.',
      },
    ]);
    expect(w.fake.calls).toEqual([]);
  });

  it('reads the switch at every request: switched off between two launches, the second is refused', async () => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'launch');
    w.fake.finish([{ type: 'run', run: UP }]);
    await w.clock.advance(0);
    w.on = false;
    await request(w, 's1', 'r2', 'launch');
    expect(w.frames('s1', 'app_res').map((each) => [each['rid'], each['ok'], each['reason']])).toEqual([
      ['r1', true, undefined],
      ['r2', false, 'switch-off'],
    ]);
    expect(w.fake.calls.filter((each) => each.startsWith('launch'))).toEqual(['launch image-generation 900000']);
  });

  it('the same launch asked again by its caller, from the session that took the first one’s place: one start, its answer to the newest alone (the web plan live-resilience R27)', async () => {
    const w = await appsWorld();
    w.open('s1', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's1', 'r1', 'launch');
    w.open('s2', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's2', 'r1', 'launch');
    expect([w.fake.launches.length, w.frames('s2', 'app_res')]).toEqual([1, []]);
    w.fake.finish([{ type: 'run', run: UP }]);
    await w.clock.advance(0);
    expect([w.frames('s1', 'app_res'), w.frames('s2', 'app_res')]).toEqual([[], [answer('r1', UP)]]);
    // Asked once more after it ended, its answer lost on the way: the same answer, and no second start.
    w.open('s3', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's3', 'r1', 'launch');
    expect(w.frames('s3', 'app_res')).toEqual([answer('r1', UP)]);
    expect(w.fake.launches).toHaveLength(1);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.app_launch')).toHaveLength(1);
  });

  it('a launch that fails in the daemon once its page has moved to another session says so there, and is remembered (the review, L1)', async () => {
    const w = await appsWorld();
    w.open('s1', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's1', 'r1', 'launch');
    w.open('s2', { role: 'owner', cal: 'cal-owner' });
    await request(w, 's2', 'r1', 'launch');
    w.filesFail = true;
    w.fake.finish([{ type: 'run', run: UP }]);
    await w.clock.advance(0);
    const failed = { k: 'app_res', rid: 'r1', ok: false, reason: 'failed', detail: 'the server could not answer' };
    expect([w.frames('s1', 'app_res'), w.frames('s2', 'app_res')]).toEqual([[], [failed]]);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.app_request_failed')).toHaveLength(1);
  });

  it('is the same launch only for the same caller and the same id', async () => {
    const w = await appsWorld();
    w.open('s1', { role: 'owner', cal: 'cal-owner' });
    w.open('s2', { role: 'owner', cal: 'cal-other' });
    await request(w, 's1', 'r1', 'launch');
    await request(w, 's2', 'r1', 'launch');
    expect(w.frames('s2', 'app_res').map((each) => each['reason'])).toEqual(['busy']);
    w.fake.finish([{ type: 'run', run: UP }]);
    await w.clock.advance(0);
    await request(w, 's2', 'r1', 'launch');
    expect(w.fake.launches).toHaveLength(2);
  });

  it('remembers the last eight launches’ answers, a refused one’s among them, and no more', async () => {
    const w = await appsWorld();
    w.on = false;
    w.open('s1', { role: 'owner', cal: 'cal-owner' });
    // An `app_res` leaves every 30 s at most: each is given its time.
    for (let n = 1; n <= 9; n += 1) {
      await request(w, 's1', `r${String(n)}`, 'launch');
      await w.clock.advance(30_000);
    }
    w.on = true;
    await request(w, 's1', 'r2', 'launch');
    expect(w.frames('s1', 'app_res').at(-1)).toMatchObject({ rid: 'r2', ok: false, reason: 'switch-off' });
    expect(w.fake.launches).toHaveLength(0);
    await request(w, 's1', 'r1', 'launch');
    expect(w.fake.launches).toHaveLength(1);
  });

  it('answers busy to a second launch while one runs, from another session too', async () => {
    const w = await appsWorld();
    w.open('s1');
    w.open('s2');
    await request(w, 's1', 'r1', 'launch');
    await request(w, 's2', 'r2', 'launch');
    expect(w.frames('s2', 'app_res')).toEqual([
      { k: 'app_res', rid: 'r2', ok: false, reason: 'busy', detail: 'Another launch is under way on this server.' },
    ]);
    expect(w.fake.launches).toHaveLength(1);
  });

  it.each([
    [
      'licences_not_agreed',
      {
        type: 'error',
        reason: 'licences_not_agreed',
        detail: 'not agreed',
        agreement: { licences: [], notices: [], digest: 'd' },
      },
      'licences',
    ],
    ['partly_up', { type: 'error', reason: 'partly_up', detail: 'two of four' }, 'partly-up'],
    ['a launch error', { type: 'error', reason: 'image_missing', detail: 'no image' }, 'failed'],
  ] as const)('maps an end in %s to %s', async (_name, event, reason) => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'launch');
    w.fake.finish([event as AppRunEvent]);
    await w.clock.advance(0);
    expect(w.frames('s1', 'app_res').map((each) => each['reason'])).toEqual([reason]);
    expect(w.logger.entries.find((each) => each.event === 'cloud.app_launch')?.fields['outcome']).toBe(reason);
  });

  it('says, of a launch refused for licences, the exact command that agrees to them for this application (R282)', async () => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'launch');
    w.fake.finish([
      {
        type: 'error',
        reason: 'licences_not_agreed',
        detail: 'not agreed',
        agreement: { licences: [], notices: [], digest: 'd' },
      },
    ]);
    await w.clock.advance(0);
    expect(w.frames('s1', 'app_res').map((each) => each['detail'])).toEqual([
      'Its licences are not agreed yet. On the server, run asha --app image-generation once, press Agree there, then start it here again.',
    ]);
  });

  it('answers failed, logged, when the stream ends with an error or with no end event', async () => {
    const w = await appsWorld();
    w.open('s1');
    await request(w, 's1', 'r1', 'launch');
    w.fake.finish([], { ok: false, error: new Error('cut') });
    await w.clock.advance(31_000);
    await request(w, 's1', 'r2', 'launch');
    w.fake.finish([{ type: 'member', name: 'director', recipe: 'director' }]);
    await w.clock.advance(0);
    expect(w.frames('s1', 'app_res').map((each) => [each['rid'], each['reason']])).toEqual([
      ['r1', 'failed'],
      ['r2', 'failed'],
    ]);
    expect(w.logger.events('error').filter((each) => each === 'cloud.app_launch_failed')).toHaveLength(2);
  });
});

describe("a ready application's channel with no agent on it (R78)", () => {
  it("answers an owner's subscribe with its history, and refuses a say there as today", async () => {
    const w = await appsWorld();
    w.history.set('app-image-generation', [
      { type: 'message', ...message({ id: 'm-9', channel: 'app-image-generation', text: 'a blue mug' }) },
    ]);
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'app-image-generation', details: true });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 1, ok: true }]);
    expect(w.events('s1').map((each) => [each['history'], (each['message'] as { id: string }).id])).toEqual([
      [true, 'm-9'],
    ]);
    await w.act('s1', 2, { a: 'say', channel: 'app-image-generation', text: 'hi' });
    expect(w.frames('s1', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: false, why: 'unknown_channel' });
  });

  it("refuses an operator's subscribe to it, and an application not ready", async () => {
    const w = await appsWorld();
    w.open('s1', { role: 'operator', cal: 'c-op' });
    await w.act('s1', 1, { a: 'subscribe', channel: 'app-image-generation', details: true });
    w.fake.state = 'team image_generation not installed';
    await w.clock.advance(5_000);
    w.open('s2');
    await w.act('s2', 2, { a: 'subscribe', channel: 'app-image-generation', details: true });
    expect([w.frames('s1', 'ch_reply'), w.frames('s2', 'ch_reply')]).toEqual([
      [{ k: 'ch_reply', id: 1, ok: false, why: 'unknown_channel' }],
      [{ k: 'ch_reply', id: 2, ok: false, why: 'unknown_channel' }],
    ]);
    expect(w.historyReads).toEqual([]);
  });

  it('reads the applications for each subscribe: one made ready a moment after a refusal is subscribed to, and one no longer ready a moment after is refused (R30)', async () => {
    const w = await appsWorld();
    w.fake.state = 'team image_generation not installed';
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'app-image-generation', details: true });
    w.fake.state = 'ready';
    await w.clock.advance(1);
    await w.act('s1', 2, { a: 'subscribe', channel: 'app-image-generation', details: true });
    await w.act('s1', 3, { a: 'unsubscribe', channel: 'app-image-generation' });
    w.fake.state = 'files changed';
    await w.clock.advance(1);
    await w.act('s1', 4, { a: 'subscribe', channel: 'app-image-generation', details: true });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 1, ok: false, why: 'unknown_channel' },
      { k: 'ch_reply', id: 2, ok: true },
      { k: 'ch_reply', id: 3, ok: true },
      { k: 'ch_reply', id: 4, ok: false, why: 'unknown_channel' },
    ]);
    expect(w.fake.calls).toEqual(['apps 3000', 'apps 3000', 'apps 3000']);
  });

  it("answers an owner's subscribe failed, logged, when the applications' read fails, and subscribes once it succeeds", async () => {
    const w = await appsWorld();
    const apps = w.fake.apps.bind(w.fake);
    w.fake.apps = (boundMs) => {
      w.fake.apps = apps;
      w.fake.calls.push(`apps ${String(boundMs)}`);
      return Promise.reject(new Error('/v1/apps answered 500'));
    };
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'app-image-generation', details: true });
    await w.act('s1', 2, { a: 'subscribe', channel: 'app-image-generation', details: true });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 1, ok: false, why: 'failed' },
      { k: 'ch_reply', id: 2, ok: true },
    ]);
    expect(w.fake.calls).toEqual(['apps 3000', 'apps 3000']);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_action_failed')).toEqual([
      {
        level: 'error',
        event: 'cloud.channel_action_failed',
        fields: { action: 'subscribe', error: new Error('/v1/apps answered 500') },
      },
    ]);
  });

  it('leaves the channel list a tab is sent unchanged', async () => {
    const w = await appsWorld();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    const list = w.frames('s1', 'ch_list')[0] as { channels: { name: string }[] };
    expect(list.channels.map((each) => each.name)).toEqual(['chat', 'work']);
  });
});

// An application's two frames on the console's session (docs/plans/applications.md, Version 1, R62, R63, R78; A45):
// `app_req` read with its exact keys, `app_res` checked before it is queued, the capabilities a session is told, the
// launch switch read at every request, one launch at a time, the launch logged with its caller, and the channel of a
// ready application open to an owner's `subscribe` with no agent on it. The operator's `app_req` is counted
// `role-may-not-send` by the sessions (cloud-relay-roles-owner.test.ts).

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
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { FRAME_KINDS, readTabFrame, registryProblems } from '../../src/daemon/cloud/relay-frames.js';
import type { AppRunEvent, AppRunState, AppsResponse } from '../../src/shared/protocol.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';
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
  launches: { readonly onEvent: (event: AppRunEvent) => void; readonly onEnd: (end: AppLaunchEnd) => void }[] = [];

  apps(boundMs: number): Promise<AppsResponse> {
    this.calls.push(`apps ${String(boundMs)}`);
    return Promise.resolve(appsAnswer(this.state));
  }

  appRun(slug: string, boundMs: number): Promise<{ readonly ok: true; readonly run: AppRunState }> {
    this.calls.push(`run ${slug} ${String(boundMs)}`);
    return Promise.resolve({ ok: true, run: this.run });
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
}

async function appsWorld(): Promise<AppsWorld> {
  const base = world();
  const fake = new FakeApps();
  const w = Object.assign(base, { fake, on: true, filesOn: true }) as AppsWorld;
  w.applications = {
    control: fake,
    launchOn: () => Promise.resolve(w.on),
    filesOn: () => Promise.resolve(w.filesOn),
  };
  await w.relay.start();
  return w;
}

async function request(w: World, sid: string, rid: string, op: string, app = 'image-generation'): Promise<void> {
  const read = readTabFrame(Buffer.from(JSON.stringify({ k: 'app_req', rid, op, app })));
  if (!read.ok || read.frame.kind !== 'app_req') throw new Error('the request did not read');
  w.relay.heard(sid);
  w.relay.frame(sid, read.frame);
  await w.clock.advance(0);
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
  it('registers app_req from the owner alone and app_res from the host, with their figures, and the registry holds', () => {
    expect(FRAME_KINDS.filter((each) => each.kind === 'app_req' || each.kind === 'app_res')).toEqual([
      {
        kind: 'app_req',
        direction: 'tab>host',
        burst: 2,
        everySeconds: 30,
        maxBytes: 512,
        whenFull: 'drop-oldest',
        roles: ['owner'],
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

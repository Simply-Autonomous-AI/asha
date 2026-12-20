// The applications' control routes (docs/plans/archive/applications.md, Version 1, R58 to R60; A43): `GET /v1/apps`,
// `GET /v1/apps/run` and `POST /v1/apps/run` through the daemon's server, with an injected launcher, agents online and
// history; `rosterOf`, whose reading of the image team's own roster from the tree is in its internal twin,
// tests/unit/apps-run-tree.test.ts; and `apiMemberProblem`, the check that the member an application with an API names
// is one of its team's (docs/plans/chat.md, step 5), whose refusal is a 409 `api_member_missing` as a team not
// installed is (step 7, R23), as is a team that lists the member more than once (R33); `teamRuns`, whether an
// application's team has members on its channel, online or suspended for a restart; and `memberHandles`, which handles
// of an application's API member are members of that channel, online or suspended, and none once they have left (R35);
// and the server test harness's own API registry, which reads the harness's own channels with those two (chat step 8). The
// local host's contract is 1.6 with eight capabilities (step 9; "Capabilities"), and the relay's answer about Image Generation is byte for
// byte what it was at 1.4 but for the contract's minor, with no `api.call`.

import { describe, expect, it, onTestFinished } from 'vitest';

import type { LoadedApp } from '../../src/daemon/apps/index.js';
import {
  apiMemberProblem,
  AppRuns,
  historyMessage,
  memberHandles,
  rosterOf,
  teamRuns,
  type AppRunsDeps,
} from '../../src/daemon/apps/run.js';
import { AppRequests, type AppsControl } from '../../src/daemon/cloud/app-requests.js';
import type { AgreementOffer, LaunchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ROSTER } from '../helpers/apps-roster.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness } from '../helpers/server-harness.js';

const CHANNEL = 'app-image-generation';

const APP: LoadedApp = {
  application: {
    slug: 'image-generation',
    title: 'Image Generation',
    summary: 'Make a picture from words, or edit one, and watch the team work.',
    entry: 'app.js',
    teams: ['image_generation'],
    contract: { major: 1, minMinor: 0 },
  },
  version: '0.1.0',
  bundle: 'b'.repeat(64),
  intact: true,
};

const ALL_UP = ['director-1', 'analyst-1', 'writer-1', 'critic-1'].map((handle) => ({ handle }));

const AGREEMENT: AgreementOffer = { licences: [], notices: [], digest: 'd'.repeat(64) };

/** The fixture launcher's three events: a member, its phase, the team launched. */
const LAUNCH_EVENTS: readonly LaunchEvent[] = [
  { type: 'member', name: 'director', recipe: 'director' },
  { type: 'phase', phase: 'container_runtime', detail: 'director-1' },
  { type: 'team_launched', team: 'image_generation', agents: [] },
];

interface Fixture {
  online: { handle: string }[];
  readonly launches: { team: string; channel: string }[];
  /** What the launcher does: its events, and the agents online once it ends. */
  launch: (write: (event: LaunchEvent) => void) => Promise<void>;
  history: readonly unknown[];
}

function fixture(): Fixture {
  const f: Fixture = {
    online: [],
    launches: [],
    history: [],
    launch: (write) => {
      LAUNCH_EVENTS.forEach(write);
      f.online = ALL_UP;
      return Promise.resolve();
    },
  };
  return f;
}

function deps(f: Fixture): AppRunsDeps {
  return {
    apps: () => [APP],
    teamInstalled: (id) => Promise.resolve(id === 'image_generation'),
    roster: (team) => (team === 'image_generation' ? Promise.resolve(ROSTER) : Promise.reject(new Error(team))),
    online: (channel) => (channel === CHANNEL ? f.online : []),
    history: (channel) => Promise.resolve(channel === CHANNEL ? f.history : []),
    launch: async (team, channel, write) => {
      f.launches.push({ team, channel });
      await f.launch(write);
    },
    stopping: () => undefined,
    version: '9.9.9',
    build: 'build-1',
  };
}

async function harness(f: Fixture) {
  const h = await serverHarness({}, { appRuns: new AppRuns(deps(f)) });
  onTestFinished(() => h.close());
  return h;
}

/** A POST's status and, for a stream, its events in order. */
async function post(
  h: Awaited<ReturnType<typeof harness>>,
  body: unknown,
): Promise<{ readonly status: number; readonly events: unknown[] }> {
  const response = await h.request('/v1/apps/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.headers.get('content-type')?.startsWith('text/event-stream') !== true)
    return { status: response.status, events: [JSON.parse(text) as unknown] };
  return { status: response.status, events: new SseDecoder().push(text) };
}

const DOWN_RUN = {
  app: 'image-generation',
  team: 'image_generation',
  channel: CHANNEL,
  up: false,
  roster: ROSTER.members,
  tools: ROSTER.tools,
  agents: [],
};

const UP_RUN = {
  ...DOWN_RUN,
  up: true,
  agents: [
    { handle: 'director-1', member: 'director' },
    { handle: 'analyst-1', member: 'analyst' },
    { handle: 'writer-1', member: 'writer' },
    { handle: 'critic-1', member: 'critic' },
  ],
};

describe('GET /v1/apps (R58, A43)', () => {
  it('answers the contract, the eight capabilities sorted, the version, the build and each application', async () => {
    const h = await harness(fixture());
    const response = await h.request('/v1/apps');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contract: { major: 1, minor: 6 },
      capabilities: [
        'api.call',
        'channels.say',
        'channels.watch',
        'files.attach',
        'files.view',
        'licences.agree',
        'modules.setup',
        'run.launch',
      ],
      version: '9.9.9',
      build: 'build-1',
      apps: [
        {
          slug: 'image-generation',
          title: 'Image Generation',
          summary: 'Make a picture from words, or edit one, and watch the team work.',
          version: '0.1.0',
          bundle: 'b'.repeat(64),
          contract: { major: 1, minMinor: 0 },
          teams: ['image_generation'],
          state: 'ready',
        },
      ],
    });
  });
});

/**
 * What the relay answers a page that asks for the state of Image Generation (R62), as the daemon's own routes give it
 * the relay: recorded at contract 1.4, before chat step 9 raised the minor to 5. The relay states a capability only
 * from what the website was granted, so `api.call`, which the local host states for an application with an API, is in
 * no answer of the relay's until step 14.
 */
const RELAY_ANSWER_AT_1_4 =
  '{"rid":"r1","ok":true,"contract":{"major":1,"minor":4},"capabilities":["channels.say","channels.watch","files.attach","files.view","run.launch"],"version":"9.9.9","bundle":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","run":{"app":"image-generation","team":"image_generation","channel":"app-image-generation","up":true,"roster":[{"member":"director","entry":true,"model":"qwen3-vl-8b-instruct-q4_k_m"},{"member":"analyst","entry":false,"model":"qwen3-vl-8b-instruct-q4_k_m"},{"member":"writer","entry":false,"model":"qwen3-vl-8b-instruct-q4_k_m"},{"member":"critic","entry":false,"model":"qwen3.8-27b-q8_0"}],"tools":[{"module":"image_generation","tool":"generate","model":"hidream-i1-fast","rungs":["flux-2-klein-4b","z-image-turbo","hidream-i1-fast","z-image","chroma1-hd","qwen-image-2512","hidream-o1","hidream-i1-full"]},{"module":"image_generation","tool":"edit","model":"qwen-image-edit-2511-lightning","rungs":["omnigen-v1","longcat-image-edit","hidream-o1","joyai-image-edit","firered-image-edit-1-1","qwen-image-edit-2511-lightning","qwen-image-edit-2511"]}],"agents":[{"handle":"director-1","member":"director"},{"handle":"analyst-1","member":"analyst"},{"handle":"writer-1","member":"writer"},{"handle":"critic-1","member":"critic"}]}}';

describe('what the relay says of an application (chat step 9)', () => {
  /** The relay's answer to a `state` request for Image Generation, over the real runs, with the website's grants. */
  async function stated(): Promise<string> {
    const f = fixture();
    f.online = ALL_UP;
    const runs = new AppRuns(deps(f));
    const control: AppsControl = {
      apps: () => runs.list(),
      appRun: async (slug) => {
        const answer = await runs.run(slug);
        return 'run' in answer
          ? { ok: true, run: answer.run }
          : { ok: false, status: answer.refused.status, reason: answer.refused.body.reason };
      },
      launchApp: () => {
        throw new Error('a state request launches nothing');
      },
    };
    const requests = new AppRequests({
      logger: new RecordingLogger(),
      now: () => 0,
      control,
      launchOn: () => Promise.resolve(true),
      granted: () => Promise.resolve(['channels.say', 'channels.watch', 'files.attach', 'files.view']),
      apiOn: () => false,
    });
    const answers: unknown[] = [];
    await requests.handle(
      { cal: 'owner', role: 'owner' },
      { rid: 'r1', op: 'state', app: 'image-generation' },
      (answer) => answers.push(answer),
    );
    expect(answers).toHaveLength(1);
    return JSON.stringify(answers[0]);
  }

  it('is, for Image Generation, byte for byte what it was at 1.4 but for the contract’s minor, and states no api.call', async () => {
    const now = await stated();
    expect(now).toBe(RELAY_ANSWER_AT_1_4.replace('"minor":4', '"minor":6'));
    expect(now).not.toContain('api.call');
    expect(now).not.toContain('thread');
    expect(now).not.toContain('"text"');
  });
});

describe('rosterOf (R59, A43)', () => {
  it('throws for a grant of a module it does not know', () => {
    expect(() =>
      rosterOf(
        { entry: 'a', members: [{ name: 'a', recipe: { model: 'm', modelLadder: null, modules: ['nope/tool'] } }] },
        () => undefined,
      ),
    ).toThrow('the grant nope/tool names a module the daemon does not hold');
  });

  it('shows a member whose recipe names no model as none, a laddered one by its ladder (stage-e2e G3)', () => {
    const roster = rosterOf(
      {
        entry: 'stage',
        members: [
          { name: 'stage', recipe: { model: null, modelLadder: null, modules: [] } },
          { name: 'coder', recipe: { model: null, modelLadder: 'coding', modules: [] } },
        ],
      },
      () => undefined,
    );
    expect(roster).toEqual({
      members: [
        { member: 'stage', entry: true, model: 'none' },
        { member: 'coder', entry: false, model: 'coding' },
      ],
      tools: [],
    });
  });
});

describe('the member an application names to serve its API (chat step 5)', () => {
  const withApi = (member: string): LoadedApp => ({
    ...APP,
    application: { ...APP.application, api: { member, major: 1 } },
  });

  it('is fine for an application with no API, and for one that names a member of the roster', () => {
    expect(apiMemberProblem(APP.application, ROSTER)).toBeUndefined();
    expect(apiMemberProblem(withApi('analyst').application, ROSTER)).toBeUndefined();
  });

  it('is a problem naming the application and the member when the roster has no such member', () => {
    expect(apiMemberProblem(withApi('artist').application, ROSTER)).toBe(
      'the application image-generation names api member artist, which is not a member of its team',
    );
    // A name every object inherits is no member.
    expect(apiMemberProblem(withApi('constructor').application, ROSTER)).toContain('constructor');
  });

  it("refuses the run and the check of an application whose member the team lacks in ready()'s manner, 409 with its reason, launching nothing (R23)", async () => {
    const f = fixture();
    const runs = new AppRuns({ ...deps(f), apps: () => [withApi('artist')] });
    const refusal = {
      status: 409,
      body: {
        error: 'the application image-generation names api member artist, which is not a member of its team',
        reason: 'api_member_missing',
      },
    };
    expect(await runs.run('image-generation')).toEqual({ refused: refusal });
    expect(await runs.check('image-generation')).toEqual(refusal);
    // A start of an application that was not checked first is a defect, and says so: it throws.
    await expect(runs.start(withApi('artist'), () => undefined)).rejects.toThrow('names api member artist');
    expect(f.launches).toEqual([]);
  });

  it("refuses, in the same manner, an application whose API member the roster lists more than once: two copies would each hold part of a user's data (R33)", async () => {
    const f = fixture();
    const critic = ROSTER.members.filter((each) => each.member === 'critic');
    expect(critic).toHaveLength(1);
    const twice = { ...ROSTER, members: [...ROSTER.members, ...critic] };
    expect(apiMemberProblem(withApi('critic').application, twice)).toBe(
      'the application image-generation names api member critic, which its team lists 2 times; exactly one agent must serve it',
    );
    const runs = new AppRuns({ ...deps(f), apps: () => [withApi('critic')], roster: () => Promise.resolve(twice) });
    const refusal = {
      status: 409,
      body: {
        error:
          'the application image-generation names api member critic, which its team lists 2 times; exactly one agent must serve it',
        reason: 'api_member_missing',
      },
    };
    expect(await runs.run('image-generation')).toEqual({ refused: refusal });
    expect(await runs.check('image-generation')).toEqual(refusal);
    expect(f.launches).toEqual([]);
    // Exactly once is the one that runs, and a member named by another application is not counted.
    expect(apiMemberProblem(withApi('critic').application, ROSTER)).toBeUndefined();
    expect(apiMemberProblem(withApi('analyst').application, twice)).toBeUndefined();
  });

  it('checks an application with no API as it always did: ready, whatever its roster', async () => {
    const f = fixture();
    const runs = new AppRuns({ ...deps(f), apps: () => [APP] });
    expect(await runs.check('image-generation')).toEqual(APP);
  });

  it('serves the run of an application whose member the team has', async () => {
    const f = fixture();
    const runs = new AppRuns({ ...deps(f), apps: () => [withApi('critic')] });
    const answered = await runs.run('image-generation');
    expect('run' in answered && answered.run.team).toBe('image_generation');
  });
});

describe('teamRuns: whether the team of an application has members on its channel (chat step 7, finding 6)', () => {
  it('is false for a channel nothing opened and for one with no member, and true while one is there, online or suspended for its restart', async () => {
    const h = await serverHarness({});
    onTestFinished(() => h.close());
    expect(teamRuns(h.channels, 'chat')).toBe(false);
    const channel = h.channels.get('app-chat');
    expect(teamRuns(h.channels, 'chat')).toBe(false);
    const handle = channel.join('chat', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    expect(teamRuns(h.channels, 'chat')).toBe(true);
    // Another application's channel is not this one's.
    expect(teamRuns(h.channels, 'other')).toBe(false);
    channel.suspend(handle);
    expect(teamRuns(h.channels, 'chat')).toBe(true);
    channel.leave(handle, 'the team stopped');
    expect(teamRuns(h.channels, 'chat')).toBe(false);
  });
});

describe("memberHandles: the handles of an application's API member that are members of its channel (chat step 7, R35)", () => {
  it('lists the member by the base of its handle, online or suspended for its restart, and no longer once it has left; another member and another application are not it', async () => {
    const h = await serverHarness({});
    onTestFinished(() => h.close());
    const member = { deliver: () => undefined, deliveryTimeoutMs: 60_000 };
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([]);
    const channel = h.channels.get('app-chat');
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([]);
    const first = channel.join('chat', member);
    const helper = channel.join('chat-helper', member);
    channel.join('critic', member);
    h.channels.get('app-other').join('chat', member);
    // `chat-helper-1` is the member `chat-helper`, not `chat`'s: a name that begins with another's is not another's handle.
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([first]);
    expect(memberHandles(h.channels, 'chat', 'chat-helper')).toEqual([helper]);
    // Suspended for its restart, it is on the channel still; a restart rejoins the handle it had.
    channel.suspend(first);
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([first]);
    channel.rejoin(first, member);
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([first]);
    // Left, it is none; the next to join is numbered anew, and is the one.
    channel.leave(first, 'the team stopped');
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([]);
    const second = channel.join('chat', member);
    expect(second).not.toBe(first);
    expect(memberHandles(h.channels, 'chat', 'chat')).toEqual([second]);
  });
});

describe("the server test harness's own registry of an application's API calls (chat step 8)", () => {
  it("reads the harness's own channels with the real teamRuns and memberHandles: a member that joined `app-chat` is a handle that serves, and a lower one is refused for", async () => {
    const h = await serverHarness({});
    onTestFinished(() => h.close());
    const member = { deliver: () => undefined, deliveryTimeoutMs: 60_000 };
    const first = h.channels.get('app-chat').join('chat', member);
    const second = h.channels.get('app-chat').join('chat', member);
    const agent = (handle: string): Parameters<typeof h.apiCalls.attach>[1] => ({
      slug: 'chat',
      channel: 'app-chat',
      handle,
      member: 'chat',
      major: 1,
      write: () => undefined,
    });
    // `chat-1` is a member and the lower: `chat-2` is refused for it, and `chat-1` is refused for none.
    expect(h.apiCalls.attach('a'.repeat(64), agent(second))).toBe(`the application chat is served by ${first} already`);
    expect(h.apiCalls.attach('b'.repeat(64), agent(first))).toBeUndefined();
    // A call finds the team running, and an application that has no channel not.
    expect(h.apiCalls.serving('chat')).toMatchObject({ code: 'not_running', retryable: true });
    expect(h.apiCalls.serving('other')).toMatchObject({ code: 'not_running', retryable: false });
  });
});

describe('GET /v1/apps/run (R59, A43)', () => {
  it('gives the run on app-image-generation, down with no agents, then up with four once they are online', async () => {
    const f = fixture();
    const h = await harness(f);
    const down = await h.request('/v1/apps/run?app=image-generation');
    expect([down.status, await down.json()]).toEqual([200, { run: DOWN_RUN, history: [] }]);
    f.online = [...ALL_UP, { handle: 'stranger-1' }];
    const up = await h.request('/v1/apps/run?app=image-generation');
    expect([up.status, await up.json()]).toEqual([200, { run: UP_RUN, history: [] }]);
  });

  it("gives the channel's newest 50 messages, oldest first, and no other line", async () => {
    const f = fixture();
    const message = (n: number) => ({
      type: 'message',
      id: `m${String(n)}`,
      channel: CHANNEL,
      from: 'user-1',
      to: null,
      kind: 'input',
      text: `text ${String(n)}`,
      at: '2026-12-03T00:00:00.000Z',
      conversation: 'c1',
      user: 'u1',
    });
    f.history = [
      { type: 'agent_joined', agent: 'director-1' },
      null,
      ...Array.from({ length: 52 }, (_, i) => message(i + 1)),
      {
        type: 'message',
        id: 'r1',
        from: 'director-1',
        to: 'u1',
        kind: 'output',
        text: 'here',
        at: '2026-12-03T00:01:00.000Z',
        conversation: 'c1',
        user: 'u1',
        files: [{ id: 'f1', name: 'b1.png', size: 10, sha256: 'a'.repeat(64) }, { name: 'no-id.png' }],
      },
    ];
    const h = await harness(f);
    const answer = (await (await h.request('/v1/apps/run?app=image-generation')).json()) as {
      history: { id: string }[];
    };
    expect(answer.history.map((each) => each.id)).toEqual([
      ...Array.from({ length: 49 }, (_, i) => `m${String(i + 4)}`),
      'r1',
    ]);
    expect(answer.history.at(-1)).toEqual({
      id: 'r1',
      from: 'director-1',
      to: 'u1',
      kind: 'output',
      text: 'here',
      at: '2026-12-03T00:01:00.000Z',
      conversation: 'c1',
      user: 'u1',
      asks: false,
      files: [{ id: 'f1', name: 'b1.png', size: 10, sha256: 'a'.repeat(64) }],
    });
  });

  it('answers 404 unknown_app for app=nope', async () => {
    const h = await harness(fixture());
    const response = await h.request('/v1/apps/run?app=nope');
    expect([response.status, await response.json()]).toEqual([
      404,
      { error: 'no application "nope"', reason: 'unknown_app' },
    ]);
  });

  it('answers 409 with the state of an application not ready', async () => {
    const f = fixture();
    const h = await serverHarness(
      {},
      { appRuns: new AppRuns({ ...deps(f), teamInstalled: () => Promise.resolve(false) }) },
    );
    onTestFinished(() => h.close());
    const response = await h.request('/v1/apps/run?app=image-generation');
    expect([response.status, await response.json()]).toEqual([
      409,
      {
        error: 'the application image-generation is team image_generation not installed',
        reason: 'team image_generation not installed',
      },
    ]);
  });
});

describe('POST /v1/apps/run (R60, A43)', () => {
  it('calls the launcher once with the team and channel, streams its three events in order, and ends in run', async () => {
    const f = fixture();
    const h = await harness(f);
    expect(await post(h, { app: 'image-generation' })).toEqual({
      status: 200,
      events: [...LAUNCH_EVENTS, { type: 'run', run: UP_RUN }],
    });
    expect(f.launches).toEqual([{ team: 'image_generation', channel: CHANNEL }]);
  });

  it('calls it not at all when every member is online, answering the run at once', async () => {
    const f = fixture();
    f.online = ALL_UP;
    const h = await harness(f);
    expect(await post(h, { app: 'image-generation' })).toEqual({
      status: 200,
      events: [{ type: 'run', run: UP_RUN }],
    });
    expect(f.launches).toEqual([]);
  });

  it('with two of four members online ends in partly_up and starts nothing', async () => {
    const f = fixture();
    f.online = [{ handle: 'director-1' }, { handle: 'writer-1' }];
    const h = await harness(f);
    expect(await post(h, { app: 'image-generation' })).toEqual({
      status: 200,
      events: [
        {
          type: 'error',
          reason: 'partly_up',
          detail: '2 of 4 members are online on app-image-generation: stop the team, then start it',
        },
      ],
    });
    expect(f.launches).toEqual([]);
  });

  it('two requests at once call the launcher once, and both streams end alike', async () => {
    const f = fixture();
    let release = (): void => undefined;
    f.launch = async (write) => {
      write(LAUNCH_EVENTS[0] as LaunchEvent);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      write(LAUNCH_EVENTS[1] as LaunchEvent);
      write(LAUNCH_EVENTS[2] as LaunchEvent);
      f.online = ALL_UP;
    };
    const h = await harness(f);
    const first = post(h, { app: 'image-generation' });
    const second = post(h, { app: 'image-generation' });
    await expect.poll(() => f.launches.length).toBe(1);
    // Both requests are in before the launch ends: the second has followed the first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const expected = { status: 200, events: [...LAUNCH_EVENTS, { type: 'run', run: UP_RUN }] };
    expect(await Promise.all([first, second])).toEqual([expected, expected]);
    expect(f.launches).toEqual([{ team: 'image_generation', channel: CHANNEL }]);
  });

  it('a launch a page asks again on its next session starts one team: while the first is at it, while another start is, and once the team is up (the web plan live-resilience R27)', async () => {
    const f = fixture();
    let release = (): void => undefined;
    f.launch = async (write) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      LAUNCH_EVENTS.forEach(write);
      f.online = ALL_UP;
    };
    const runs = new AppRuns(deps(f));
    const control: AppsControl = {
      apps: () => runs.list(),
      appRun: () => Promise.reject(new Error('no state is read here')),
      launchApp: (_slug, _bound, onEvent, onEnd) => {
        void runs.start(APP, onEvent).then(() => {
          onEnd({ ok: true });
        });
        return () => undefined;
      },
    };
    /** A daemon's answers to its pages' requests: another one after a restart, which remembers no launch. */
    const daemon = (): AppRequests =>
      new AppRequests({
        logger: new RecordingLogger(),
        now: () => 0,
        control,
        launchOn: () => Promise.resolve(true),
        granted: () => Promise.resolve([]),
        apiOn: () => false,
      });
    const asker = { cal: 'owner', role: 'owner' } as const;
    const launch = { rid: 'r1', op: 'launch', app: 'image-generation' } as const;
    const answers: string[] = [];
    const ask = (from: AppRequests, page: string): Promise<void> =>
      from.handle(asker, launch, (answer) => {
        answers.push(`${page} ${answer.ok ? 'run' : answer.reason}`);
      });
    const first = daemon();
    void ask(first, 'lost session');
    await expect.poll(() => f.launches.length).toBe(1);
    void ask(first, 'next session');
    // The same launch asked of a daemon that does not know it, the team's start under way by someone else's hand.
    const second = daemon();
    void ask(second, 'after a restart');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([f.launches.length, answers]).toEqual([1, []]);
    release();
    await expect.poll(() => new Set(answers)).toEqual(new Set(['next session run', 'after a restart run']));
    expect(answers).toHaveLength(2);
    await ask(daemon(), 'once it is up');
    expect(answers.at(-1)).toBe('once it is up run');
    expect(f.launches).toEqual([{ team: 'image_generation', channel: CHANNEL }]);
  });

  it('a licence refusal ends the stream with licences_not_agreed and its agreement, and no run', async () => {
    const f = fixture();
    const refusal = {
      type: 'error',
      reason: 'licences_not_agreed',
      detail: 'agree first',
      agreement: AGREEMENT,
    } as const;
    f.launch = (write) => {
      write(LAUNCH_EVENTS[0] as LaunchEvent);
      write(refusal);
      return Promise.resolve();
    };
    const h = await harness(f);
    expect(await post(h, { app: 'image-generation' })).toEqual({ status: 200, events: [LAUNCH_EVENTS[0], refusal] });
  });

  it('refuses a body with channel or user, or any other key, with 400, calling nothing', async () => {
    const f = fixture();
    const h = await harness(f);
    for (const body of [
      { app: 'image-generation', channel: 'x' },
      { app: 'image-generation', user: 'u1' },
      { app: 'image-generation', team: 'image_generation' },
      {},
    ]) {
      const answer = await post(h, body);
      expect({ body, status: answer.status }).toEqual({ body, status: 400 });
    }
    expect(f.launches).toEqual([]);
  });

  it('answers 404 unknown_app for app nope, before any stream', async () => {
    const h = await harness(fixture());
    expect(await post(h, { app: 'nope' })).toEqual({
      status: 404,
      events: [{ error: 'no application "nope"', reason: 'unknown_app' }],
    });
  });
});

describe('the control credential (A43)', () => {
  it('answers 401 to each route without it', async () => {
    const f = fixture();
    const h = await harness(f);
    const requests: readonly (readonly [string, RequestInit])[] = [
      ['/v1/apps', {}],
      ['/v1/apps/run?app=image-generation', {}],
      ['/v1/apps/run', { method: 'POST', body: JSON.stringify({ app: 'image-generation' }) }],
    ];
    for (const [path, init] of requests) {
      const response = await fetch(`${h.base}${path}`, init);
      expect({ path, status: response.status }).toEqual({ path, status: 401 });
    }
    expect(f.launches).toEqual([]);
  });
});

describe('historyMessage (R59)', () => {
  it('takes a message line with no conversation, its to null, and leaves out any other shape', () => {
    expect(
      historyMessage({
        type: 'message',
        id: 's1',
        from: 'director-1',
        to: null,
        kind: 'status',
        text: 'online',
        at: '2026-12-03T00:00:00.000Z',
        conversation: null,
      }),
    ).toEqual({
      id: 's1',
      from: 'director-1',
      to: null,
      kind: 'status',
      text: 'online',
      at: '2026-12-03T00:00:00.000Z',
      conversation: null,
      user: null,
      asks: false,
      files: [],
    });
    const base = { type: 'message', id: 'x', from: 'a', to: null, kind: 'input', text: 't', at: 'now' };
    expect(historyMessage({ ...base, kind: 'shout', conversation: null })).toBeUndefined();
    expect(historyMessage({ ...base, conversation: 'c1' })).toBeUndefined();
    expect(historyMessage({ ...base, conversation: null, user: 'u1' })).toBeUndefined();
    expect(historyMessage({ ...base, conversation: 'c1', user: 'u1', asks: true })?.asks).toBe(true);
  });

  // chat step 9 (R17): a message of a conversation that has a thread gives it back; one that has none gives none, and a
  // transcript line whose thread is no label is read without it, as the daemon trusts a line no more than it did.
  it('gives the thread of a message of a conversation, and none where there is none or where it is no label', () => {
    const line = { type: 'message', id: 'x', from: 'a', to: null, kind: 'input', text: 't', at: 'now' };
    const inConversation = { ...line, conversation: 'c1', user: 'u1' };
    expect(historyMessage({ ...inConversation, thread: 'week-42' })?.thread).toBe('week-42');
    expect(historyMessage(inConversation)).not.toHaveProperty('thread');
    for (const thread of ['', 'a b', 'a'.repeat(65), 7, null]) {
      expect(historyMessage({ ...inConversation, thread })).not.toHaveProperty('thread');
    }
    // Never the key, which no transcript line holds; were one there it is not carried.
    expect(historyMessage({ ...inConversation, key: 'send-7' })).not.toHaveProperty('key');
  });
});

// The applications' control routes (docs/plans/applications.md, Version 1, R58 to R60; A43): `GET /v1/apps`,
// `GET /v1/apps/run` and `POST /v1/apps/run` through the daemon's server, with an injected launcher, agents online and
// history; and `rosterOf`, whose reading of the image team's own roster from the tree is in its internal twin,
// tests/unit/apps-run-tree.test.ts.

import { describe, expect, it, onTestFinished } from 'vitest';

import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { AppRuns, historyMessage, rosterOf, type AppRunsDeps } from '../../src/daemon/apps/run.js';
import type { AgreementOffer, LaunchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ROSTER } from '../helpers/apps-roster.js';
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
  it('answers the contract, the six capabilities sorted, the version, the build and each application', async () => {
    const h = await harness(fixture());
    const response = await h.request('/v1/apps');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contract: { major: 1, minor: 3 },
      capabilities: ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'licences.agree', 'run.launch'],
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
});

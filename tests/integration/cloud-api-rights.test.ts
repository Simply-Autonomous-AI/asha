// Who may use an application with an API from the website, and the end of that right (docs/plans/chat.md, Part 2, T9;
// R50, R57, R92, R131, R135, R136, R183, R195, R220), against the real daemon and the real test application: a
// fixture tree holding Counter, whose member is a real `node` process running its image's compiled agent, its home
// bound to a stand-in cloud, its relay's socket on a stand-in AppSync, and tabs in the test that ring, check the host's
// `hello`, and seal and open every frame as the website's console does, for the owner and for a shared person at once
// (relay-world.ts). Every wait is for a frame published or a line logged, never for time.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import { present } from '../../src/shared/assert-present.js';
import { API_CALL_MAX_MS } from '../../src/shared/protocol.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import {
  LOGIN_USER,
  OTHER_CAL,
  RelayWorld,
  SHARED_CAL,
  apiUserOf,
  type ApiCall,
  type RelayTab,
} from '../helpers/relay-world.js';
import { imageOfTestApp, slugOfTestApp } from '../helpers/test-apps.js';

const COUNTER = 'counter';
/** Counter's slug, which its routes, its channel and the website's frames name: not the folder's name (R248). */
const SLUG = slugOfTestApp(COUNTER);
const CHANNEL = `app-${SLUG}`;
const API = `/v1/apps/${SLUG}/api`;
/** Counter's team and member, where its persisted agent keeps what it has not saved. */
const MEMBER = { channel: CHANNEL, team: 'suite_counter', member: 'counter' } as const;
/** Each test's budget: a world's start, its daemon's and its team's, and the waits of one case. */
const CASE_MS = 180_000;
const CLOSE_MS = 60_000;
const OK = 200;
const FORBIDDEN = 403;
/** The guard's own fixed refusal, the words a refused key is given (key-routes.ts `Forbidden`). */
const GUARD_FORBIDDEN = 'forbidden: this credential does not reach that';
/** Two prompts held: the owner's and the shared person's. */
const BOTH = 2;
/** What a write in flight is told when the website's input, or its switch, goes: it may have run (R237). */
const INPUT_OFF_IN_FLIGHT = {
  code: 'input_off',
  message: "The website's input was turned off while the call ran: what it asked may already have been done.",
  retryable: false,
};
const SWITCH_OFF_IN_FLIGHT = {
  code: 'switch_off',
  message:
    "The website's switch was turned off, so the call was ended: if it had reached the application, what it asked may already have been done.",
  retryable: false,
};

let agents: BuiltAgents | undefined;
let world: RelayWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents([imageOfTestApp(COUNTER)]);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, CLOSE_MS);

/** A world holding Counter (and Image Generation, when asked), shared with SHARED_CAL, its daemon started. */
async function started(options: { readonly imageGeneration?: boolean } = {}): Promise<RelayWorld> {
  const made = await RelayWorld.make(present(agents, 'the built agents'), [COUNTER], options);
  world = made;
  made.share(SHARED_CAL);
  await made.start();
  // The relay reads the switches at its first tick: until then the website's access is off and every call refused.
  await made.logger.next('cloud.web_access', (fields) => fields['access'] === 'on');
  return made;
}

/** `GET /v1/apps/run?app=counter` over the session: the run, the person's history, prompts and user. */
async function runOf(tab: RelayTab): Promise<Record<string, unknown>> {
  const { status, body } = await tab.api('GET', `/v1/apps/run?app=${SLUG}`).json();
  expect(status).toBe(OK);
  return body as Record<string, unknown>;
}

/** The team started over the session (`POST /v1/apps/run`), read to its end. */
async function startTeam(tab: RelayTab): Promise<ApiCall> {
  const call = tab.api('POST', '/v1/apps/run', { body: { app: SLUG } });
  await call.done('the start');
  return call;
}

/** A prompt as the page sends it (R92): `POST /v1/conversations` in an `api_req`, its user the daemon's for the session. */
function say(tab: RelayTab, message: string, key: string, extra: { readonly start?: true } = {}): ApiCall {
  return tab.api('POST', '/v1/conversations', { body: { channel: CHANNEL, user: tab.user, message, key, ...extra } });
}

/**
 * One send: the prompt sent, its stream read until it says `posted`, then cancelled, as a page that has its answer lets
 * go (a send's stream lasts until its caller goes; a session key's carries only the start and the post, the
 * conversation's own events being the channel stream's).
 */
async function exchange(tab: RelayTab, message: string, key: string): Promise<void> {
  const call = say(tab, message, key);
  await call.event(`the post of ${key}`, (event) => event.type === 'posted');
  call.cancel();
  expect(await endCode(call)).toBe('hung_up');
}

/**
 * A prompt that starts the team, sent and taken: its stream has opened, so the prompt is the daemon's alone and a closed
 * tab no longer takes it back (R50). Before that point its request is still being checked, and a session that ends
 * there lets it go (R131).
 */
async function heldStart(tab: RelayTab, message: string, key: string): Promise<ApiCall> {
  const call = say(tab, message, key, { start: true });
  await tab.waitOn(`the stream of ${key}`, () => (call.parts().length > 0 ? true : undefined));
  return call;
}

/** The prompts a reloaded page reads for its person: a new session's `GET /v1/apps/run`. */
async function promptsOnReload(w: RelayWorld, role: 'owner' | 'operator'): Promise<unknown> {
  return (await runOf(await w.tab(role)))['prompts'];
}

/** The person's own counter, made and saved: its id. */
async function counterOf(tab: RelayTab): Promise<string> {
  const { status, body } = await tab.api('POST', `${API}/counters`, { body: { name: 'mine' } }).json();
  expect(status).toBe(OK);
  return (body as { id: string }).id;
}

/** A write to the person's counter, which waits for its checkpoint before it is answered (R12). */
function change(tab: RelayTab, id: string): ApiCall {
  return tab.api('PATCH', `${API}/counters/${id}`, { body: { add: 1 } });
}

/** The failure of a call's end, whole. */
async function failureOf(call: ApiCall): Promise<unknown> {
  return (await call.done()).failure;
}

/** The failure code of a call's end. */
async function endCode(call: ApiCall): Promise<string | undefined> {
  return (await call.done()).failure?.code;
}

/** Waits for the `count`th line of `event` logged from `from` on that `matches`. */
async function lines(
  w: RelayWorld,
  event: string,
  count: number,
  from: number,
  matches: (fields: Record<string, unknown>) => boolean = () => true,
): Promise<void> {
  await w.logger.next(event, () => w.logger.of(event, from).filter(matches).length >= count, from);
}

describe("each person's own chats over the relay (attack 1)", () => {
  it(
    "the owner and a shared person each get their own chats; the shared person's live stream holds none of the owner's",
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      // N5: each page learns its person from the daemon, the owner this Mac's account, the shared person their own.
      expect([(await runOf(owner))['user'], (await runOf(shared))['user']]).toEqual([
        LOGIN_USER,
        apiUserOf('operator', SHARED_CAL),
      ]);
      await startTeam(owner);
      const live = shared.api('GET', `/v1/channel?name=${CHANNEL}`);
      // The shared person's own message first, seen on their live stream: the stream is open and carries their events.
      await exchange(shared, 'shared-marker-1 one', 's1');
      await live.event('the shared message', (event) => JSON.stringify(event).includes('shared-marker-1'));
      // The owner and the shared person at the same moment, then the shared person again: had the owner's events been
      // carried, they would be on the live stream before the shared person's second.
      await Promise.all([
        exchange(owner, 'owner-marker one two', 'o1'),
        exchange(shared, 'shared-marker-2 three', 's2'),
      ]);
      await exchange(shared, 'shared-marker-3', 's3');
      await live.event('the last shared message', (event) => JSON.stringify(event).includes('shared-marker-3'));
      const own = (await runOf(owner))['history'] as { text: string; user: string | null }[];
      const others = (await runOf(shared))['history'] as { text: string; user: string | null }[];
      expect(new Set(own.map((each) => each.user))).toEqual(new Set([LOGIN_USER]));
      expect(new Set(others.map((each) => each.user))).toEqual(new Set([shared.user]));
      expect(JSON.stringify(own)).toContain('owner-marker');
      expect(JSON.stringify(own)).not.toContain('shared-marker');
      // Every frame the shared person was sent: nothing of the owner's chat, nor the owner's user.
      expect(JSON.stringify(shared.frames())).not.toContain('owner-marker');
      expect(JSON.stringify(shared.frames())).not.toContain(LOGIN_USER);
    },
    CASE_MS,
  );

  it(
    "a reloaded page of the owner and of a shared person reads its own held and not-sent prompts, never the other's (R57)",
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const held = w.logger.mark();
      // `attached: true` is held in apps-held-route and cloud-session-content: an attachment over the relay is a direct
      // upload under the channel's person, not the API's, so it cannot be had here (part2-t9-report.md).
      await heldStart(owner, 'owner held', 'oh1');
      await heldStart(shared, 'shared held', 'sh1');
      await lines(w, 'apps.prompt_held', BOTH, held);
      expect(await promptsOnReload(w, 'owner')).toEqual([{ key: 'oh1', text: 'owner held', state: 'held' }]);
      expect(await promptsOnReload(w, 'operator')).toEqual([{ key: 'sh1', text: 'shared held', state: 'held' }]);
      // The input turned off: both taken back, not sent; a reload under watch (a GET passes) reads its own alone.
      const off = w.logger.mark();
      await w.set({ mode: 'watch' });
      await lines(w, 'apps.prompt_not_sent', BOTH, off, (fields) => fields['reason'] === 'switch_off');
      expect(await promptsOnReload(w, 'owner')).toMatchObject([
        { key: 'oh1', text: 'owner held', state: 'not_sent', reason: 'switch_off' },
      ]);
      expect(await promptsOnReload(w, 'operator')).toMatchObject([
        { key: 'sh1', text: 'shared held', state: 'not_sent', reason: 'switch_off' },
      ]);
      release();
    },
    CASE_MS,
  );
});

describe('a share that ends, and a tab that closes (attack 3; R50, R136)', () => {
  it(
    "no share: refused at the ring; a removed share: refused, its session and keys ended, that person's held prompts dropped, the owner's kept",
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      // No share: the ring is refused, no hello.
      const stranger = w.ring('operator', OTHER_CAL);
      const rang = w.logger.mark();
      stranger.ring();
      expect(
        await w.logger.next(
          'cloud.frame_dropped',
          (fields) => fields['kind'] === 'ring' && fields['cal'] === OTHER_CAL,
          rang,
        ),
      ).toMatchObject({ reason: 'role-not-granted' });
      expect(stranger.published()).toBe(0);
      // A removed share: the shared person and the owner each hold a prompt.
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const held = w.logger.mark();
      await heldStart(owner, 'owner keeps', 'ok1');
      await heldStart(shared, 'shared loses', 'sl1');
      await lines(w, 'apps.prompt_held', BOTH, held);
      const removed = w.logger.mark();
      w.unshare(SHARED_CAL);
      // The session closed by the end, its keys ended as it closed (ApiRelay's line follows its endSession).
      expect(await shared.next('the host bye', (frame) => frame['k'] === 'host_bye')).toEqual({
        k: 'host_bye',
        why: 'end',
      });
      expect(await w.logger.next('cloud.api_session_closed', () => true, removed)).toMatchObject({
        cal: SHARED_CAL,
        reason: 'revoked',
      });
      // Once the mint's list no longer names them: their prompt dropped, not remembered; the owner's still held.
      await w.logger.next('apps.prompt_not_sent', (fields) => fields['reason'] === 'stopped', removed);
      const theirs = await w.world.keyOf(COUNTER, apiUserOf('operator', SHARED_CAL));
      expect((await w.world.runState(COUNTER, theirs)).body['prompts']).toEqual([]);
      expect(await promptsOnReload(w, 'owner')).toEqual([{ key: 'ok1', text: 'owner keeps', state: 'held' }]);
      // Their ring again: refused.
      const again = w.ring('operator', SHARED_CAL);
      const ringAgain = w.logger.mark();
      again.ring();
      await w.logger.next(
        'cloud.frame_dropped',
        (fields) => fields['kind'] === 'ring' && fields['cal'] === SHARED_CAL,
        ringAgain,
      );
      expect(again.published()).toBe(0);
      release();
    },
    CASE_MS,
  );

  it(
    "a closed tab keeps its held prompts, the owner's and a shared person's, and they post when the team is up (R50)",
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const held = w.logger.mark();
      await heldStart(owner, 'owner kept', 'ok2');
      await heldStart(shared, 'shared kept', 'sk2');
      await lines(w, 'apps.prompt_held', BOTH, held);
      const closed = w.logger.mark();
      owner.bye();
      shared.bye();
      await lines(w, 'cloud.api_session_closed', BOTH, closed);
      expect(await promptsOnReload(w, 'owner')).toEqual([{ key: 'ok2', text: 'owner kept', state: 'held' }]);
      expect(await promptsOnReload(w, 'operator')).toEqual([{ key: 'sk2', text: 'shared kept', state: 'held' }]);
      const posted = w.logger.mark();
      release();
      await lines(w, 'apps.prompt_posted', BOTH, posted);
    },
    CASE_MS,
  );
});

describe('the switches at the machine (attack 4; R183, R195)', () => {
  it(
    'apps off mid-stream: the stream ends api_end switch_off at the tick that reads it, and a call after is ended before any key',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      await startTeam(owner);
      const stream = owner.api('GET', `${API}/changes`);
      await owner.api('POST', `${API}/counters`, { body: { name: 'one' } }).done();
      await stream.event('the change', (event) => JSON.stringify(event.data).includes('one'));
      const off = w.logger.mark();
      await w.set({ apps: false });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', off);
      expect(await endCode(stream)).toBe('switch_off');
      const after = w.logger.mark();
      expect(await endCode(owner.api('GET', `${API}/counters`))).toBe('switch_off');
      // Ended here, no key made, nothing asked of the daemon: no call line of the relay's.
      expect(w.logger.of('cloud.api_refused', after)).toEqual([{ cal: owner.cal, access: 'off' }]);
      expect(w.logger.of('cloud.api_call', after)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'watch: GET passes, the rest input_off, for the owner and a shared person; a damaged settings file: off',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch');
      const each = async (tab: RelayTab): Promise<unknown[]> => [
        (await tab.api('GET', `${API}/counters`).json()).status,
        await endCode(tab.api('POST', `${API}/counters`, { body: { name: 'x' } })),
        await endCode(tab.api('DELETE', `${API}/counters/c1`)),
        await endCode(say(tab, 'hello', `w-${tab.role}`)),
      ];
      expect(await Promise.all([each(owner), each(shared)])).toEqual([
        [OK, 'input_off', 'input_off', 'input_off'],
        [OK, 'input_off', 'input_off', 'input_off'],
      ]);
      const damaged = w.logger.mark();
      await w.damageChannels();
      await w.logger.next('cloud.channel_settings_unreadable', () => true, damaged);
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', damaged);
      expect(await endCode(owner.api('GET', `${API}/counters`))).toBe('switch_off');
    },
    CASE_MS,
  );

  it(
    "an unbind: every session closed, the access off at the next tick, the owner's held prompt taken back and the shared person's dropped",
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const held = w.logger.mark();
      await heldStart(owner, 'owner held', 'ou1');
      await heldStart(shared, 'shared held', 'su1');
      await lines(w, 'apps.prompt_held', BOTH, held);
      const unbound = w.logger.mark();
      await w.unbind();
      // The host learns it at its next token ask: here the one a ring of a person the list does not name asks (R16),
      // which comes at once; with no ring, the renewal every 240 s while a session is open.
      w.ring('operator', OTHER_CAL).ring();
      await w.logger.next('cloud.relay_unbound', () => true, unbound);
      await lines(w, 'cloud.api_session_closed', BOTH, unbound);
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', unbound);
      await w.logger.next('apps.prompt_not_sent', (fields) => fields['reason'] === 'switch_off', unbound);
      const theirs = await w.world.keyOf(COUNTER, apiUserOf('operator', SHARED_CAL));
      expect((await w.world.runState(COUNTER, theirs)).body['prompts']).toEqual([]);
      const mine = await w.world.keyOf(COUNTER);
      expect((await w.world.runState(COUNTER, mine)).body['prompts']).toMatchObject([
        { key: 'ou1', state: 'not_sent', reason: 'switch_off' },
      ]);
      release();
    },
    CASE_MS,
  );

  it(
    'watch with a write in flight from each person: both end input_off at that tick, their daemon calls ended, told they may have run; a stream that reads goes on; a new write is refused (R183, R237)',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      const [mine, theirs] = await Promise.all([counterOf(owner), counterOf(shared)]);
      const changes = owner.api('GET', `${API}/changes`);
      const release = w.holdCheckpoints();
      const writes = [change(owner, mine), change(shared, theirs)];
      await w.timersOf(API_CALL_MAX_MS, BOTH, 'both writes in flight');
      const watched = w.logger.mark();
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch', watched);
      expect(await Promise.all(writes.map(failureOf))).toEqual([INPUT_OFF_IN_FLIGHT, INPUT_OFF_IN_FLIGHT]);
      // The daemon's own count of calls in flight: none, so neither write goes on there.
      await w.timersOf(API_CALL_MAX_MS, 0, 'the writes ended in the daemon');
      expect(changes.ended()).toBeUndefined();
      expect(await endCode(change(owner, mine))).toBe('input_off');
      release();
    },
    CASE_MS,
  );

  it(
    'apps off with a write in flight: it ends switch_off at that tick, told it may have run (R195, R237)',
    async () => {
      const w = await started();
      const shared = await w.tab('operator');
      await startTeam(shared);
      const theirs = await counterOf(shared);
      const release = w.holdCheckpoints();
      const write = change(shared, theirs);
      await w.timersOf(API_CALL_MAX_MS, 1, 'the write in flight');
      await w.set({ apps: false });
      expect(await failureOf(write)).toEqual(SWITCH_OFF_IN_FLIGHT);
      await w.timersOf(API_CALL_MAX_MS, 0, 'the write ended in the daemon');
      release();
    },
    CASE_MS,
  );

  it(
    'watch with a team start in flight in its launch: the page is told input_off, that it may have run, and the launch goes on (R237)',
    async () => {
      const w = await started();
      const shared = await w.tab('operator');
      const { release, reached } = w.holdRuntime();
      const start = shared.api('POST', '/v1/apps/run', { body: { app: SLUG } });
      await reached;
      const watched = w.logger.mark();
      await w.set({ mode: 'watch' });
      expect(await failureOf(start)).toEqual(INPUT_OFF_IN_FLIGHT);
      release();
      // A start that reached its launch is not taken back; one cut before it never launches (daemon-session-key).
      await w.logger.next('team.launched', () => true, watched);
      expect(w.logger.of('apps.start_unsent', watched)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "sharing off: the shared person's held prompt is dropped at once and the owner's kept; the owner's start posts the owner's alone (R50, R237)",
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const held = w.logger.mark();
      await heldStart(owner, 'owner stays', 'os1');
      await heldStart(shared, 'shared-gone-marker', 'sg1');
      await lines(w, 'apps.prompt_held', BOTH, held);
      const off = w.logger.mark();
      await w.set({ sharing: false });
      await shared.next('the host bye', (frame) => frame['k'] === 'host_bye');
      await w.logger.next('apps.prompt_not_sent', (fields) => fields['reason'] === 'stopped', off);
      const theirs = await w.world.keyOf(COUNTER, apiUserOf('operator', SHARED_CAL));
      expect((await w.world.runState(COUNTER, theirs)).body['prompts']).toEqual([]);
      expect(await promptsOnReload(w, 'owner')).toEqual([{ key: 'os1', text: 'owner stays', state: 'held' }]);
      const posted = w.logger.mark();
      release();
      await w.logger.next('apps.prompt_posted', () => true, posted);
      const mine = await w.world.keyOf(COUNTER);
      await w.logger.next('channel.posted', (fields) => fields['kind'] === 'output', posted);
      expect(JSON.stringify((await w.world.runState(COUNTER, mine)).body['history'])).toContain('owner stays');
      expect(JSON.stringify((await w.world.runState(COUNTER, theirs)).body['history'])).not.toContain(
        'shared-gone-marker',
      );
      expect(w.logger.of('apps.prompt_posted', posted)).toHaveLength(1);
    },
    CASE_MS,
  );

  it(
    'after mode off, an again naming a kept api_res publishes nothing',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      await owner.api('GET', `/v1/apps/run?app=${SLUG}`).done();
      const counter = owner.counterOf((frame) => frame['k'] === 'api_res');
      const off = w.logger.mark();
      await w.set({ mode: 'off' });
      await w.logger.next('cloud.channel_mode', (fields) => fields['mode'] === 'off', off);
      await owner.next('the list off', (frame) => frame['k'] === 'ch_list' && frame['mode'] === 'off');
      const before = owner.published();
      owner.send({ k: 'again', missing: [counter], after: null });
      // A frame after it, answered: whatever the again published would have come first.
      expect(await owner.act(1, { a: 'list' })).toMatchObject({ ok: false, why: 'relay_off' });
      expect(owner.published()).toBe(before + 1);
    },
    CASE_MS,
  );
});

describe('what an operator may ask, and the old path on an API channel (attacks 2 and 5; N2, R92)', () => {
  it(
    "an operator's app_req launch of an API application, of Image Generation and of an unknown name is dropped and counted; their state is answered for the API application and unknown-app for the others; the owner's launch of an API application is refused",
    async () => {
      const w = await started({ imageGeneration: true });
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const asked = w.logger.mark();
      shared.appReq('l1', 'launch', SLUG);
      shared.appReq('l2', 'launch', 'image-generation');
      shared.appReq('l3', 'launch', 'nosuch');
      shared.appReq('s1', 'state', SLUG);
      expect(
        await shared.next('the state', (frame) => frame['k'] === 'app_res' && frame['rid'] === 's1'),
      ).toMatchObject({
        ok: true,
        capabilities: expect.arrayContaining(['api.call']) as unknown,
      });
      // Each drop names the session's tag, the frame's kind and its counter, never the frame (16c0adebc).
      expect(w.logger.of('cloud.channel_dropped', asked)).toEqual(
        ['l1', 'l2', 'l3'].map((_, i) => ({
          reason: 'app-forbidden',
          cal: SHARED_CAL,
          channel: undefined,
          session: sessionTag(shared.sid),
          kind: 'app_req',
          n: i + 1,
        })),
      );
      shared.appReq('s2', 'state', 'image-generation');
      shared.appReq('s3', 'state', 'nosuch');
      const unknown = (rid: string): Record<string, unknown> => ({
        k: 'app_res',
        rid,
        ok: false,
        reason: 'unknown-app',
        detail: 'No application of that name is installed.',
      });
      expect(await shared.next('s2', (frame) => frame['k'] === 'app_res' && frame['rid'] === 's2')).toEqual(
        unknown('s2'),
      );
      expect(await shared.next('s3', (frame) => frame['k'] === 'app_res' && frame['rid'] === 's3')).toEqual(
        unknown('s3'),
      );
      expect(shared.frames().filter((frame) => frame['k'] === 'app_res')).toMatchObject([
        { rid: 's1', ok: true },
        unknown('s2'),
        unknown('s3'),
      ]);
      owner.appReq('o1', 'launch', SLUG);
      expect(await owner.next('the launch', (frame) => frame['k'] === 'app_res' && frame['rid'] === 'o1')).toEqual({
        k: 'app_res',
        rid: 'o1',
        ok: false,
        reason: 'failed',
        detail: 'This application is started from its own page.',
      });
      expect(w.world.runtime.names).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "an api_req naming Image Generation ends no_api for both roles, and POST /v1/agents is out of every session key's reach",
    async () => {
      const w = await started({ imageGeneration: true });
      const each = async (tab: RelayTab): Promise<(string | undefined)[]> => [
        await endCode(tab.api('POST', '/v1/apps/run', { body: { app: 'image-generation' } })),
        await endCode(
          tab.api('POST', '/v1/conversations', {
            body: { channel: 'app-image-generation', user: tab.user, message: 'x', key: 'k1' },
          }),
        ),
        await endCode(tab.api('GET', '/v1/apps/image-generation/api/x')),
        await endCode(tab.api('POST', '/v1/agents', { body: { recipe: 'x', channel: CHANNEL } })),
      ];
      const [owner, shared] = [await w.tab('owner'), await w.tab('operator')];
      expect(await Promise.all([each(owner), each(shared)])).toEqual([
        ['no_api', 'no_api', 'no_api', 'forbidden'],
        ['no_api', 'no_api', 'no_api', 'forbidden'],
      ]);
      expect(w.world.runtime.names).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'ch_action say, answer, stop and subscribe on an API channel are refused for both roles, and nothing is posted or stopped',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      const actions = [
        { a: 'subscribe', channel: CHANNEL, details: false },
        { a: 'say', channel: CHANNEL, text: 'old path' },
        { a: 'answer', channel: CHANNEL, conversation: 'm-1', text: 'yes' },
        { a: 'stop', channel: CHANNEL },
      ];
      const refused = (id: number): Record<string, unknown> => ({
        k: 'ch_reply',
        id,
        ok: false,
        why: 'refused',
        detail: 'This application is used through its own page.',
      });
      const each = (tab: RelayTab): Promise<Record<string, unknown>[]> =>
        Promise.all(actions.map((action, at) => tab.act(at + 1, action)));
      expect(await Promise.all([each(owner), each(shared)])).toEqual([
        actions.map((_, at) => refused(at + 1)),
        actions.map((_, at) => refused(at + 1)),
      ]);
      const run = await runOf(owner);
      expect([run['history'], (run['run'] as { up: boolean }).up]).toEqual([[], true]);
    },
    CASE_MS,
  );
});

describe("the team's stop is the owner's alone (R255)", () => {
  it(
    "a shared person's stop over the relay is refused while the owner's prompt is answered at the same moment, and the team runs on; the owner's own stop over the relay then stops it",
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      const from = w.logger.mark();
      // Two people at once: the owner's prompt, and the shared person's stop of the team.
      const prompt = say(owner, 'owner-while-shared-stops', 'ow1');
      const refused = await shared
        .api('POST', '/v1/channel/stop', { body: { channel: CHANNEL, source: 'portal' } })
        .json();
      expect([refused.status, refused.body]).toEqual([FORBIDDEN, { error: GUARD_FORBIDDEN }]);
      // The owner's prompt is posted and Counter answers it: the team was not stopped under it.
      await prompt.event('the post of ow1', (event) => event.type === 'posted');
      await w.logger.next(
        'channel.posted',
        (fields) => fields['kind'] === 'output' && fields['to'] === LOGIN_USER,
        from,
      );
      prompt.cancel();
      expect(await endCode(prompt)).toBe('hung_up');
      expect((await runOf(owner))['run']).toMatchObject({ up: true });
      expect((await runOf(shared))['run']).toMatchObject({ up: true });
      // The owner's own stop, over the relay too: the team stops.
      const stop = owner.api('POST', '/v1/channel/stop', { body: { channel: CHANNEL, source: 'portal' } });
      const stopped = await stop.done('the stop');
      expect([stopped.status, stopped.failure]).toEqual([OK, undefined]);
      expect((await runOf(owner))['run']).toMatchObject({ up: false });
    },
    CASE_MS,
  );
});

describe("a shared person's start after a restart that re-sends the owner's conversation (attack 1; O2, R131, R135)", () => {
  it(
    "the shared person's start stream holds no event of it, though the launch really re-sent it, and the owner's own history does",
    async () => {
      const w = await started();
      const marker = 'owner-resent-marker';
      await w.world.stop();
      await w.plantResend(MEMBER, LOGIN_USER, marker);
      const restarted = w.logger.mark();
      await w.start();
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'on', restarted);
      const shared = await w.tab('operator');
      const resent = w.logger.mark();
      const start = await startTeam(shared);
      const live = shared.api('GET', `/v1/channel?name=${CHANNEL}`);
      // The launch really re-sent it: logged, and Counter's reply to it posted in the owner's conversation.
      await w.logger.next('state.redelivered', () => true, resent);
      const reply = await w.logger.next(
        'channel.posted',
        (fields) => fields['kind'] === 'output' && fields['to'] === LOGIN_USER,
        resent,
      );
      const conversation = String(reply['conversation']);
      // A message of the shared person's own after it, seen on their live stream: what it carried came before.
      await exchange(shared, 'shared-after-marker', 'sa1');
      await live.event('the shared message', (event) => JSON.stringify(event).includes('shared-after-marker'));
      // The start stream itself: nothing of the re-sent conversation, which it would name had it carried any of it.
      expect(JSON.stringify(start.events())).not.toContain(conversation);
      expect(JSON.stringify(shared.frames())).not.toContain(conversation);
      expect(JSON.stringify(shared.frames())).not.toContain(marker);
      expect(JSON.stringify((await runOf(shared))['history'])).not.toContain(conversation);
      // The owner's own, through a local key: the re-sent conversation, Counter's reply in it, is theirs. The owner's
      // start stream carries no re-sent event either: the application's launch passes none (part2-t9-report.md).
      const local = await w.world.keyOf(COUNTER);
      expect(JSON.stringify((await w.world.runState(COUNTER, local)).body['history'])).toContain(conversation);
    },
    CASE_MS,
  );

  it(
    "a failed start a shared person started carries the fixed sentence, never the container's log (R135)",
    async () => {
      const w = await started();
      const marker = 'container-log-marker';
      w.failStarts(marker);
      const shared = await w.tab('operator');
      const call = shared.api('POST', '/v1/apps/run', { body: { app: SLUG } });
      await call.done('the failed start');
      expect(call.events().find((event) => event.type === 'error')).toBeDefined();
      expect(JSON.stringify(shared.frames())).not.toContain(marker);
    },
    CASE_MS,
  );
});

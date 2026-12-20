// The relay's calls in against the real daemon and the real test applications (docs/plans/chat.md, Part 2, T8b's
// integration test, moved to T9 by R220; the six points of T8b's review, part2-t8b-findings-1.md): a page's API calls
// made on loopback under its own session's relay key through the real guard, the daemon's bounds under relay keys, a
// cancel and a close that end the work in the agent's container, a held secret redacted, a repeated start key joined,
// sixteen ends in one session with nothing dropped, a route outside the list refused and a log line with nothing of the
// call's values in it. Counter and Notes run as real `node` processes on their images' compiled agents; the tabs are
// the test's own (relay-world.ts). Every wait is for a frame published or a line logged, never for time; the daemon's
// 15 s bound on a call is fired on its own timers (the daemon's `schedule`, as apps-api.test.ts fires it), not waited.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { API_CALL_MAX_MS } from '../../src/shared/protocol.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { LOGIN_USER, RelayWorld, SHARED_CAL, apiUserOf, type ApiCall, type RelayTab } from '../helpers/relay-world.js';
import { imageOfTestApp, slugOfTestApp } from '../helpers/test-apps.js';

const COUNTER = 'counter';
const NOTES = 'notes';
/** The slugs the routes, the channels and the website's frames name: not the folders' names (R248). */
const COUNTER_SLUG = slugOfTestApp(COUNTER);
const NOTES_SLUG = slugOfTestApp(NOTES);
const COUNTERS = `/v1/apps/${COUNTER_SLUG}/api/counters`;
const NOTES_API = `/v1/apps/${NOTES_SLUG}/api`;
const CASE_MS = 240_000;
const CLOSE_MS = 60_000;
const OK = 200;
/** The daemon's bounds (design 5.9): calls of one page in flight, and of one application. */
const PAGE_CALLS = 8;
const APP_CALLS = 32;
/** The relay's own bound: calls of one session in flight (N24). */
const SESSION_CALLS = 16;
/** The sessions that fill an application's 32: four pages of eight. */
const FULL_PAGES = APP_CALLS / PAGE_CALLS;
/** The notes the sixteen calls write over and over: fewer than the five a person may keep. */
const NOTE_KEYS = 4;

let agents: BuiltAgents | undefined;
let world: RelayWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents([imageOfTestApp(COUNTER), imageOfTestApp(NOTES)]);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, CLOSE_MS);

/** A world holding Counter and Notes, shared with SHARED_CAL, its daemon started and the teams of `up` started. */
async function started(
  up: readonly string[] = [COUNTER, NOTES],
): Promise<{ readonly w: RelayWorld; readonly owner: RelayTab }> {
  const made = await RelayWorld.make(present(agents, 'the built agents'), [COUNTER, NOTES]);
  world = made;
  made.share(SHARED_CAL);
  await made.start();
  // The relay reads the switches at its first tick: until then the website's access is off and every call refused.
  await made.logger.next('cloud.web_access', (fields) => fields['access'] === 'on');
  const owner = await made.tab('owner');
  await Promise.all(
    up.map((app) =>
      owner.api('POST', '/v1/apps/run', { body: { app: slugOfTestApp(app) } }).done(`the start of ${app}`),
    ),
  );
  return { w: made, owner };
}

/** The failure of a call's end, or undefined for one that ended well. */
async function failureOf(call: ApiCall): Promise<{ readonly code: string; readonly retryable: boolean } | undefined> {
  return (await call.done()).failure;
}

/** A change of the person's one counter, which waits for its checkpoint before it is answered (R12). */
function change(tab: RelayTab, id: string, add: number): ApiCall {
  return tab.api('PATCH', `${COUNTERS}/${id}`, { body: { add } });
}

/** The person's first counter, made and saved. */
async function counterOf(tab: RelayTab): Promise<string> {
  const { status, body } = await tab.api('POST', COUNTERS, { body: { name: 'held' } }).json();
  expect(status).toBe(OK);
  return (body as { id: string }).id;
}

/** Waits until the daemon has `count` calls in flight: each holds its 15 s timer while it does. */
async function inFlight(w: RelayWorld, count: number): Promise<void> {
  await w.timersOf(API_CALL_MAX_MS, count, `${String(count)} calls in flight`);
}

describe("the relay's calls through the real guard (T8b's review, points 1 and 6)", () => {
  it(
    'an owner and an operator write at the same moment, each landing under its own person, through the real guard behind callAs',
    async () => {
      const { w, owner } = await started();
      const shared = await w.tab('operator');
      const [mine, theirs] = await Promise.all([
        owner.api('POST', `${NOTES_API}/notes/k1`, { body: { text: 'the owner wrote this' } }).json(),
        shared.api('POST', `${NOTES_API}/notes/k1`, { body: { text: 'the shared person wrote this' } }).json(),
      ]);
      expect([mine.status, theirs.status]).toEqual([OK, OK]);
      const read = async (tab: RelayTab): Promise<unknown> =>
        (await tab.api('GET', `${NOTES_API}/notes/k1`).json()).body;
      expect(await read(owner)).toMatchObject({ text: 'the owner wrote this' });
      expect(await read(shared)).toMatchObject({ text: 'the shared person wrote this' });
      // The user is userOfSession's: the owner this Mac's account, the shared person their own, as the local keys see it.
      const local = await w.world.keyOf(NOTES);
      const theirsLocally = await w.world.keyOf(NOTES, apiUserOf('operator', SHARED_CAL));
      expect([local.user, theirsLocally.user]).toEqual([LOGIN_USER, shared.user]);
      expect((await w.world.call(NOTES, theirsLocally, 'GET', '/notes/k1')).body).toMatchObject({
        text: 'the shared person wrote this',
      });
      // Its own channel's live stream passes the guard; a conversation on a channel of no application is the relay's to
      // refuse; a route outside the list is forbidden and reaches nothing.
      const live = owner.api('GET', `/v1/channel?name=app-${NOTES_SLUG}`);
      await owner.api('GET', `/v1/apps/run?app=${NOTES_SLUG}`).done();
      expect(live.ended()).toBeUndefined();
      expect(
        await failureOf(
          owner.api('POST', '/v1/conversations', { body: { channel: 'main', user: LOGIN_USER, message: 'x' } }),
        ),
      ).toMatchObject({ code: 'forbidden' });
      expect(await failureOf(owner.api('GET', '/v1/state'))).toMatchObject({ code: 'forbidden' });
      live.cancel();
      await live.done();
    },
    CASE_MS,
  );
});

describe("the daemon's bounds under relay keys (point 2)", () => {
  it(
    '8 calls a page as session:<sid>:<slug>, two sessions counted apart, 32 an application: the 33rd, from a fifth session, is busy, and an ended call frees a place',
    async () => {
      const { w, owner } = await started();
      const id = await counterOf(owner);
      // The fifth session is the shared person's: a caller has at most four (MAX_PER_CALLER), its own counter made first.
      const fifth = await w.tab('operator');
      const theirs = await counterOf(fifth);
      const release = w.holdCheckpoints();
      const pages = [owner, ...(await Promise.all(Array.from({ length: FULL_PAGES - 1 }, () => w.tab('owner'))))];
      const first = Array.from({ length: PAGE_CALLS }, (_, at) => change(owner, id, at + 1));
      await inFlight(w, PAGE_CALLS);
      // The ninth of the page is busy, retryable; the same calls of a second session are its own eight.
      expect(await failureOf(change(owner, id, PAGE_CALLS + 1))).toMatchObject({ code: 'busy', retryable: true });
      const rest = pages.slice(1).flatMap((tab) => Array.from({ length: PAGE_CALLS }, (_, at) => change(tab, id, at)));
      await inFlight(w, APP_CALLS);
      expect(await failureOf(change(fifth, theirs, 1))).toMatchObject({ code: 'busy', retryable: true });
      // One call ends, by its cancel: a place is free, and the fifth session's next call is taken.
      const cancelled = present(first[0], 'the first call');
      cancelled.cancel();
      expect(await failureOf(cancelled)).toMatchObject({ code: 'hung_up' });
      await inFlight(w, APP_CALLS - 1);
      const taken = change(fifth, theirs, PAGE_CALLS);
      await inFlight(w, APP_CALLS);
      release();
      const ends = await Promise.all([...first.slice(1), ...rest, taken].map(failureOf));
      expect(ends).toEqual(ends.map(() => undefined));
    },
    CASE_MS,
  );

  it(
    "a call past 15 s ends timeout, retryable, on the daemon's own timer",
    async () => {
      const { w, owner } = await started();
      const id = await counterOf(owner);
      const release = w.holdCheckpoints();
      const call = change(owner, id, 1);
      await inFlight(w, 1);
      w.world.timers.fire(API_CALL_MAX_MS);
      expect(await failureOf(call)).toMatchObject({ code: 'timeout', retryable: true });
      release();
    },
    CASE_MS,
  );
});

describe('a cancel and a close end the work in the container (point 3)', () => {
  /** Notes' own count of the person's waits: started, answered and cancelled, as the agent keeps them. */
  async function waits(tab: RelayTab): Promise<Record<string, unknown>> {
    return (await tab.api('GET', `${NOTES_API}/notes-wait/status`).json()).body as Record<string, unknown>;
  }

  /** The person's wait as the agent holds it: asked until it says so, each ask a call of its own. */
  async function waitingIs(tab: RelayTab, waiting: boolean): Promise<Record<string, unknown>> {
    const asked = await waits(tab);
    return asked['waiting'] === waiting ? asked : waitingIs(tab, waiting);
  }

  it(
    "a page's cancel and a closed tab each end the agent's own wait, not the socket alone",
    async () => {
      const { w, owner } = await started();
      const shared = await w.tab('operator');
      const ownerWait = owner.api('GET', `${NOTES_API}/notes-wait`);
      const sharedWait = shared.api('GET', `${NOTES_API}/notes-wait`);
      await waitingIs(owner, true);
      await waitingIs(shared, true);
      ownerWait.cancel();
      expect(await failureOf(ownerWait)).toMatchObject({ code: 'hung_up' });
      expect(await waitingIs(owner, false)).toMatchObject({ started: 1, cancelled: 1, answered: 0 });
      const closed = w.logger.mark();
      shared.bye();
      await w.logger.next('cloud.api_session_closed', (fields) => fields['cal'] === SHARED_CAL, closed);
      expect(sharedWait.ended()).toBeUndefined();
      // The shared person's next page: their wait was ended in the agent when their tab went.
      expect(await waitingIs(await w.tab('operator'), false)).toMatchObject({ started: 1, cancelled: 1, answered: 0 });
    },
    CASE_MS,
  );
});

describe('the rest of the list through the real composed path (point 5)', () => {
  it(
    'a held secret in an answer arrives redacted',
    async () => {
      const { w, owner } = await started();
      const local = await w.world.keyOf(NOTES);
      const secret = w.world.relay;
      expect((await w.world.call(NOTES, local, 'POST', '/notes/s1', { body: { text: secret } })).status).toBe(OK);
      const { status } = await owner.api('GET', `${NOTES_API}/notes/s1`).json();
      expect(status).toBe(OK);
      expect(JSON.stringify(owner.frames())).not.toContain(secret);
    },
    CASE_MS,
  );

  it(
    'a repeated start key joins its held prompt: one held, one posted',
    async () => {
      const { w, owner } = await started([NOTES]);
      const release = w.holdLaunches();
      const body = {
        channel: `app-${COUNTER_SLUG}`,
        user: owner.user,
        message: 'once only',
        key: 'start-1',
        start: true,
      };
      const held = w.logger.mark();
      const sent = owner.api('POST', '/v1/conversations', { body });
      await w.logger.next('apps.prompt_held', () => true, held);
      const repeat = owner.api('POST', '/v1/conversations', { body });
      // The repeat's stream has begun while the prompt is held: it follows that prompt rather than posting its own.
      await owner.waitOn('the repeat begun', () => (repeat.parts().length > 0 ? true : undefined));
      const posted = w.logger.mark();
      release();
      await w.logger.next('apps.prompt_posted', () => true, posted);
      await Promise.all(
        [sent, repeat].map((call) =>
          call.event('the post', (event) => event.type === 'posted' || event.type === 'start'),
        ),
      );
      sent.cancel();
      repeat.cancel();
      await Promise.all([sent.done(), repeat.done()]);
      expect([w.logger.of('apps.prompt_held', held).length, w.logger.of('apps.prompt_posted', held).length]).toEqual([
        1, 1,
      ]);
    },
    CASE_MS,
  );

  it(
    "sixteen calls of a session end in one turn: sixteen ends, nothing dropped, and the 17th is the relay's busy",
    async () => {
      const { w, owner } = await started();
      const id = await counterOf(owner);
      const release = w.holdCheckpoints();
      const begun = w.logger.mark();
      const calls = [
        ...Array.from({ length: PAGE_CALLS }, (_, at) => change(owner, id, at + 1)),
        ...Array.from({ length: SESSION_CALLS - PAGE_CALLS }, (_, at) =>
          owner.api('POST', `${NOTES_API}/notes/n${String(at % NOTE_KEYS)}`, { body: { text: `note ${String(at)}` } }),
        ),
      ];
      await inFlight(w, SESSION_CALLS);
      const busy = owner.api('GET', COUNTERS);
      expect(await failureOf(busy)).toMatchObject({ code: 'busy', retryable: true });
      release();
      const ends = await Promise.all(calls.map(failureOf));
      expect(ends).toEqual(ends.map(() => undefined));
      const ids = new Set([...calls.map((call) => call.id), busy.id]);
      expect(owner.frames().filter((frame) => frame['k'] === 'api_end' && ids.has(String(frame['id'])))).toHaveLength(
        SESSION_CALLS + 1,
      );
      expect(w.logger.of('cloud.channel_dropped', begun)).toEqual([]);
      const closed = w.logger.mark();
      owner.bye();
      expect(await w.logger.next('cloud.session_published', () => true, closed)).toMatchObject({ lost: 0 });
    },
    CASE_MS,
  );

  it(
    "one line a call at its end: the session's cal and the route's pattern, never a body, a key, a query or a path's value",
    async () => {
      const { w, owner } = await started();
      const marker = 'logged-body-marker';
      const begun = w.logger.mark();
      await owner.api('POST', `${NOTES_API}/notes/path-value-marker`, { body: { text: marker } }).done();
      await owner.api('GET', `/v1/apps/run?app=${NOTES_SLUG}&q=query-marker`).done();
      const logged = JSON.stringify(w.logger.entries.slice(begun));
      ['logged-body-marker', 'path-value-marker', 'query-marker', w.world.relay].forEach((each) => {
        expect(logged).not.toContain(each);
      });
      expect(w.logger.of('cloud.api_call', begun).map((fields) => fields['route'])).toEqual([
        `POST /v1/apps/${NOTES_SLUG}/api/*`,
        'GET /v1/apps/run',
      ]);
    },
    CASE_MS,
  );
});

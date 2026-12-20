// An application's API behaves the same for a page on the owner's own machine and for a page of the website over the sealed
// relay, for the owner and for a person the server is shared with (docs/plans/chat.md, A11; design 5.1 and 5.15; Part 2, T23;
// R18 to R20, R59, R112), against the real daemon, the real relay sessions and the real test applications: a fixture tree
// holding Counter and Notes, each member a real `node` process running its image's compiled agent, the home bound to a
// stand-in cloud, its relay's socket on a stand-in AppSync, and tabs in the test that do the website's handshake and seal
// and open every frame as the console does (relay-world.ts). One sequence of calls and a stream of changes are played by
// the owner and by a shared person at the same time, once on the local route (an application key, the daemon's own port)
// and once over the relay, each in a world made fresh, so that the two start alike; what comes of them is compared as it is:
// every call's status and the exact text of its answer, or the failure the daemon gave, and every line of the stream, its
// positions counted. A person with no share is refused at the ring, and a share removed while its stream is open ends the
// stream and refuses the person's next ring, with the owner's stream going on. Every wait is for a frame published, a
// chunk read or a line logged, never for time, and the relay's own timers run on the wall clock as they do in a release.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import {
  localPage,
  relayPage,
  type ApiPage,
  type Feed,
  type Line,
  type Outcome,
  type Step,
} from '../helpers/api-pages.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { OTHER_CAL, RelayWorld, SHARED_CAL, apiUserOf } from '../helpers/relay-world.js';
import { imageOfTestApp, type TestApp } from '../helpers/test-apps.js';

const COUNTER = 'counter';
const NOTES = 'notes';
/** A played world's budget: its start, its daemon's and its team's, two people's calls and their streams. */
const CASE_MS = 240_000;
const OK = 200;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;
/** What Counter's c1 is given, and taken, and the count it comes to after each; and a take that would leave it below zero. */
const ADDED = 5;
const TAKEN = -2;
const TOO_MUCH = -9;
const AFTER_TAKE = ADDED + TAKEN;
/** Each person's name in the names they give: words no sentence of the daemon holds, so that one person's names are not found in another's. */
const NAMES = { owner: 'omar', guest: 'gita' } as const;
/** The owner and a shared person. */
const PEOPLE = 2;
/** The calls a person makes besides their sequence: its marker and its stream. */
const CALLS_BESIDES = 2;

let agents: BuiltAgents | undefined;

beforeAll(async () => {
  agents = await buildAgents([COUNTER, NOTES].map((app) => imageOfTestApp(app)));
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

/** A call and what it comes to as the application's own code gives it: its status, or the code of the daemon's failure. */
type Call = readonly [step: Step, answer: number | string];

/** One application's calls, written once for a person's name `p` and played over either route. */
interface Kit {
  readonly app: TestApp;
  readonly title: string;
  /** The application's stream of the person's changes. */
  readonly feed: string;
  /** Every call a person makes, in order, the ones the application refuses and the ones the daemon refuses among them. */
  calls(p: string): readonly Call[];
  /** The call that follows them all: one change more, told on the stream after the others. */
  marker(p: string): Step;
  /** The stream of the person at the end: a line for each change the calls make, and the marker's last. */
  lines(p: string): readonly Line[];
}

const counter: Kit = {
  app: COUNTER,
  title: 'Counter',
  feed: '/changes',
  calls: (p) => [
    [{ method: 'GET', path: '/counters' }, OK],
    [{ method: 'POST', path: '/counters', body: { name: `${p}-alpha` } }, OK],
    // A name of more than one byte a character: cut nowhere on its way.
    [{ method: 'POST', path: '/counters', body: { name: `${p}-café-日本` } }, OK],
    [{ method: 'GET', path: '/counters/c2' }, OK],
    [{ method: 'PATCH', path: '/counters/c1', body: { add: ADDED } }, OK],
    [{ method: 'PATCH', path: '/counters/c1', body: { add: TAKEN, name: `${p}-alpha-2` } }, OK],
    [{ method: 'GET', path: '/counters', query: { limit: '1' } }, OK],
    [{ method: 'GET', path: '/counters' }, OK],
    // What the application refuses, each in its own words.
    [{ method: 'POST', path: '/counters', body: { name: `${p}-café-日本` } }, CONFLICT],
    [{ method: 'GET', path: '/counters/c9' }, NOT_FOUND],
    [{ method: 'PATCH', path: '/counters/c1', body: {} }, BAD_REQUEST],
    [{ method: 'PATCH', path: '/counters/c1', body: { add: TOO_MUCH } }, CONFLICT],
    // What the daemon refuses for itself: a body its check of the API's document refuses, and an operation that is none.
    [{ method: 'POST', path: '/counters', body: {} }, 'bad_request'],
    [{ method: 'GET', path: '/nothing' }, 'unknown_operation'],
    [{ method: 'DELETE', path: '/counters/c1' }, OK],
    [{ method: 'GET', path: '/counters/c1' }, NOT_FOUND],
    [{ method: 'GET', path: '/counters' }, OK],
    [{ method: 'POST', path: '/counters', body: { name: `${p}-alpha` } }, OK],
  ],
  marker: (p) => ({ method: 'POST', path: '/counters', body: { name: `${p}-marker` } }),
  lines: (p) => [
    { type: 'event', at: '#1', event: { kind: 'created', id: 'c1', name: `${p}-alpha`, count: 0 } },
    { type: 'event', at: '#2', event: { kind: 'created', id: 'c2', name: `${p}-café-日本`, count: 0 } },
    { type: 'event', at: '#3', event: { kind: 'changed', id: 'c1', name: `${p}-alpha`, count: ADDED } },
    { type: 'event', at: '#4', event: { kind: 'changed', id: 'c1', name: `${p}-alpha-2`, count: AFTER_TAKE } },
    { type: 'event', at: '#5', event: { kind: 'deleted', id: 'c1' } },
    { type: 'event', at: '#6', event: { kind: 'created', id: 'c3', name: `${p}-alpha`, count: 0 } },
    { type: 'event', at: '#7', event: { kind: 'created', id: 'c4', name: `${p}-marker`, count: 0 } },
  ],
};

const notes: Kit = {
  app: NOTES,
  title: 'Notes',
  feed: '/notes-feed',
  calls: (p) => [
    [{ method: 'GET', path: '/notes' }, OK],
    [{ method: 'POST', path: `/notes/${p}-one`, body: { text: `the text of ${p} one`, tag: 'work' } }, OK],
    // A tag and a text of more than one byte a character: cut nowhere on their way, in a body, a path and a query.
    [{ method: 'POST', path: `/notes/${p}-two`, body: { text: 'two', tag: 'café' } }, OK],
    [{ method: 'POST', path: `/notes/${p}-three`, body: { text: 'café 日本' } }, OK],
    [{ method: 'GET', path: `/notes/${p}-one` }, OK],
    [{ method: 'POST', path: `/notes/${p}-one`, body: { text: 'one again', tag: 'work', revision: 1 } }, OK],
    // A save over a revision that is no longer the note's.
    [{ method: 'POST', path: `/notes/${p}-one`, body: { text: 'stale', revision: 1 } }, CONFLICT],
    [{ method: 'GET', path: '/tags' }, OK],
    // A path of two parameters, the second written as a page writes a tag of more than one byte a character.
    [{ method: 'GET', path: `/tags/work/notes/${p}-one` }, OK],
    [{ method: 'GET', path: `/tags/${encodeURIComponent('café')}/notes/${p}-two` }, OK],
    [{ method: 'GET', path: `/tags/play/notes/${p}-one` }, NOT_FOUND],
    [{ method: 'GET', path: '/notes', query: { tag: 'café' } }, OK],
    [{ method: 'GET', path: '/notes', query: { limit: '2' } }, OK],
    [
      {
        method: 'POST',
        path: '/import',
        body: {
          text: JSON.stringify([
            { key: `${p}-i1`, text: 'i1' },
            { key: `${p}-i2`, text: 'i2', tag: 'work' },
          ]),
        },
      },
      OK,
    ],
    [{ method: 'POST', path: '/import', body: { text: '{"not": "a list"}' } }, BAD_REQUEST],
    [{ method: 'POST', path: '/notes/Bad_Key', body: { text: 'a key that is none' } }, BAD_REQUEST],
    [{ method: 'GET', path: '/nothing' }, 'unknown_operation'],
    [{ method: 'DELETE', path: `/notes/${p}-two` }, OK],
    [{ method: 'GET', path: `/notes/${p}-two` }, NOT_FOUND],
    [{ method: 'GET', path: '/notes' }, OK],
  ],
  marker: (p) => ({ method: 'POST', path: `/notes/${p}-marker`, body: { text: 'marker' } }),
  lines: (p) => [
    { type: 'event', at: '#1', event: { op: 'saved', key: `${p}-one`, tag: 'work' } },
    { type: 'event', at: '#2', event: { op: 'saved', key: `${p}-two`, tag: 'café' } },
    { type: 'event', at: '#3', event: { op: 'saved', key: `${p}-three` } },
    { type: 'event', at: '#4', event: { op: 'saved', key: `${p}-one`, tag: 'work' } },
    { type: 'event', at: '#5', event: { op: 'saved', key: `${p}-i1` } },
    { type: 'event', at: '#6', event: { op: 'saved', key: `${p}-i2`, tag: 'work' } },
    { type: 'event', at: '#7', event: { op: 'removed', key: `${p}-two` } },
    { type: 'event', at: '#8', event: { op: 'saved', key: `${p}-marker` } },
  ],
};

/** What one person's page came to: each call's outcome, and the stream's lines at the end. */
interface Played {
  readonly outcomes: readonly Outcome[];
  readonly lines: readonly Line[];
}

/** What a world's play came to: each of the two people, and how many calls of an API the relay carried. */
interface Run {
  readonly owner: Played;
  readonly guest: Played;
  readonly relayed: number;
}

/** What a call came to as a kit's calls say it: the status of an answer, the code of the daemon's failure. */
function answerOf(outcome: Outcome): number | string | undefined {
  return outcome.failure?.code ?? outcome.status;
}

/**
 * The words of the daemon's own refusals, on each route. A page of the website is never told the daemon's own words, for
 * the owner's page either (R116, R135, R147): the code, `retryable` and `retryAfterMs` are the same on both routes, and the
 * message is a sentence fixed by the code (src/daemon/apps/session-rules.ts, `FAILURE_SENTENCES`), where the local page is
 * told why: the schema's path, what was not found.
 */
const REFUSAL_WORDS: Readonly<Record<string, Readonly<Record<'local' | 'relay', string>>>> = {
  bad_request: {
    local: '/name: is required',
    relay:
      "The request does not match the application's API; whoever made the application can find out why in the server's own log.",
  },
  unknown_operation: {
    local: 'no operation of this application answers this request',
    relay:
      "No operation of the application's API answers this request; whoever made the application can find out why in the server's own log.",
  },
};

/** What one person came to without the daemon's words of its refusals: each call's status, text and failure code. */
function alike(played: Played): unknown {
  return {
    lines: played.lines,
    outcomes: played.outcomes.map(({ status, text, failure }) => ({
      status,
      text,
      failure:
        failure === undefined
          ? undefined
          : { code: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs },
    })),
  };
}

/** The words of the daemon's own refusals among one person's calls, with their codes, in order. */
function refusals(played: Played): readonly (readonly [string, string])[] {
  return played.outcomes.flatMap(({ failure }) =>
    failure === undefined ? [] : [[failure.code, failure.message] as const],
  );
}

/** Each person's calls played in turn, the people at the same time. */
async function playedBy(
  kit: Kit,
  pages: { readonly owner: ApiPage; readonly guest: ApiPage },
): Promise<Pick<Run, 'owner' | 'guest'>> {
  await pages.owner.start();
  const feeds: Record<'owner' | 'guest', Feed> = {
    owner: await pages.owner.feed(kit.feed),
    guest: await pages.guest.feed(kit.feed),
  };
  const run = (who: 'owner' | 'guest'): Promise<Outcome[]> =>
    kit
      .calls(NAMES[who])
      .reduce<Promise<Outcome[]>>(
        async (done, [step]) => [...(await done), await pages[who].call(step)],
        Promise.resolve([]),
      );
  const [owner, guest] = await Promise.all([run('owner'), run('guest')]);
  // On either route each call comes to what the application's own code gives (and the daemon's, for what it refuses itself):
  // so that two routes that agreed in a wrong answer fail, and a call that went wrong fails here and not at a wait for an
  // event it would have made.
  const answers = kit.calls(NAMES.owner).map(([, answer]) => answer);
  expect([owner.map(answerOf), guest.map(answerOf)]).toEqual([answers, answers]);
  // Each stream told its person's last change, so every change of both has been made; then a marker of each person's, the
  // owner's first, told on its own stream, so that what the other person's stream would have held of it has had its turn.
  const changes = kit.lines(NAMES.owner).length - 1;
  const told = (who: 'owner' | 'guest', at: number): Promise<Line> =>
    feeds[who].line(`the ${String(at)}th line of ${who}`, (line) => line['at'] === `#${String(at)}`);
  await Promise.all([told('owner', changes), told('guest', changes)]);
  await pages.owner.call(kit.marker(NAMES.owner));
  await told('owner', changes + 1);
  await pages.guest.call(kit.marker(NAMES.guest));
  await told('guest', changes + 1);
  const lines = { owner: [...feeds.owner.lines()], guest: [...feeds.guest.lines()] };
  await Promise.all([feeds.owner.close(), feeds.guest.close()]);
  return { owner: { outcomes: owner, lines: lines.owner }, guest: { outcomes: guest, lines: lines.guest } };
}

/** One route's play of a kit in a world of its own, made fresh, and closed when the play is over. */
async function played(kit: Kit, route: 'local' | 'relay'): Promise<Run> {
  const w = await RelayWorld.started(present(agents, 'the built agents'), [COUNTER, NOTES]);
  try {
    const both =
      route === 'relay'
        ? await playedBy(kit, {
            owner: relayPage(await w.tab('owner'), kit.app),
            guest: relayPage(await w.tab('operator'), kit.app),
          })
        : await playedBy(kit, {
            owner: localPage(w, kit.app, await w.world.keyOf(kit.app)),
            // A shared person has no local key in life (theirs is the direct path, T11's): this one is made with the relay's
            // credential, as T9's tests make one, and stands for the person on the daemon's own route.
            guest: localPage(w, kit.app, await w.world.keyOf(kit.app, apiUserOf('operator', SHARED_CAL))),
          });
    // The calls of an API the relay carried, each logged at its end without its path's values: none on the local route.
    const relayed = w.logger.of('cloud.api_call').filter((fields) => String(fields['route']).includes('/api/')).length;
    return { ...both, relayed };
  } finally {
    await w.close();
  }
}

describe('the same calls, the same answers and events: the local route and the relay (A11; R18 to R20, R59, R112)', () => {
  [counter, notes].forEach((kit) => {
    it(
      `${kit.title}: the owner and a shared person, each at the same time, get equal results and equal events locally and over the relay, each only their own`,
      async () => {
        const local = await played(kit, 'local');
        const relayed = await played(kit, 'relay');
        // Each route is the one it says: the local play sent nothing over the relay, and the relayed one carried each call of
        // each person, their marker and their stream.
        const calls = kit.calls(NAMES.owner);
        expect([local.relayed, relayed.relayed]).toEqual([0, PEOPLE * (calls.length + CALLS_BESIDES)]);
        // What the application's own code tells, on the local route: so that two routes that agreed in a wrong stream fail.
        expect(local.owner.lines).toEqual(kit.lines(NAMES.owner));
        expect(local.guest.lines).toEqual(kit.lines(NAMES.guest));
        // The relay's, call for call and line for line: the text of every answer, every failure's code, every position.
        expect(alike(relayed.owner)).toEqual(alike(local.owner));
        expect(alike(relayed.guest)).toEqual(alike(local.guest));
        // The one difference, the daemon's own words of its refusals (R135, R147): told on the local route, a fixed sentence
        // over the relay.
        const words = (route: 'local' | 'relay'): (readonly [string, string])[] =>
          calls
            .map(([, answer]) => answer)
            .filter((answer) => typeof answer === 'string')
            .map((code) => [code, present(REFUSAL_WORDS[code], `words of ${code}`)[route]]);
        expect([refusals(local.owner), refusals(local.guest)]).toEqual([words('local'), words('local')]);
        expect([refusals(relayed.owner), refusals(relayed.guest)]).toEqual([words('relay'), words('relay')]);
        // Each saw only their own: nothing of the other's names is in what they were told or answered.
        expect(JSON.stringify(relayed.owner)).not.toContain(NAMES.guest);
        expect(JSON.stringify(relayed.guest)).not.toContain(NAMES.owner);
      },
      CASE_MS,
    );
  });
});

describe('no share, and a share removed with a stream open (A11; R19, R136)', () => {
  it(
    'a person with no share is refused at the ring; a share removed ends the stream and refuses the next ring, and the owner is untouched',
    async () => {
      const w = await RelayWorld.started(present(agents, 'the built agents'), [COUNTER]);
      try {
        // No share: the ring is refused, and nothing is sent to the tab, not a hello. The person the server is shared with, who
        // rings after, is let in: the refusal is the missing share's.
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

        const ownerTab = await w.tab('owner');
        const guestTab = await w.tab('operator');
        const [owner, guest] = [relayPage(ownerTab, COUNTER), relayPage(guestTab, COUNTER)];
        await owner.start();

        const [ownerFeed, guestFeed] = await Promise.all([owner.feed('/changes'), guest.feed('/changes')]);
        const create = (page: ApiPage, name: string): Promise<Outcome> =>
          page.call({ method: 'POST', path: '/counters', body: { name } });
        await Promise.all([create(owner, `${NAMES.owner}-before`), create(guest, `${NAMES.guest}-before`)]);
        const [ownersLine, guestsLine] = await Promise.all([
          ownerFeed.line('the owner’s change', (line) => line['at'] === '#1'),
          guestFeed.line('the shared person’s change', (line) => line['at'] === '#1'),
        ]);
        expect([ownersLine, guestsLine]).toMatchObject([
          { event: { kind: 'created', name: `${NAMES.owner}-before` } },
          { event: { kind: 'created', name: `${NAMES.guest}-before` } },
        ]);

        // The share is removed with the stream open: the session is closed at the end notice, the stream's call ended in the
        // daemon, and nothing is sent to the tab after its bye.
        const removed = w.logger.mark();
        w.unshare(SHARED_CAL);
        // The end notice closed it, and not the grants renewal that follows (which the host may hold back for its floor of
        // 10 s, the person's calls answered all that while): the daemon's own reason is `end`, where the API's five-way
        // reason (`cloud.api_session_closed`, below) is `revoked` for both.
        expect(
          await w.logger.next('cloud.session_closed', (fields) => fields['cal'] === SHARED_CAL, removed),
        ).toMatchObject({
          reason: 'end',
        });
        expect(await guestTab.next('the host bye', (frame) => frame['k'] === 'host_bye')).toEqual({
          k: 'host_bye',
          why: 'end',
        });
        expect(await w.logger.next('cloud.api_session_closed', () => true, removed)).toMatchObject({
          cal: SHARED_CAL,
          reason: 'revoked',
        });
        expect(
          await w.logger.next(
            'cloud.api_call',
            (fields) => fields['cal'] === SHARED_CAL && fields['ended'] === 'closed',
            removed,
          ),
        ).toMatchObject({ cal: SHARED_CAL, ended: 'closed' });
        // The host's unsubscribe reaches the stand-in over its socket: waited for, as every other event is.
        await guestTab.waitOn('the host to leave the session’s channel', () =>
          w.appsync.subscribed(guestTab.in) ? undefined : true,
        );
        const sent = guestTab.frames().length;

        // The person's own data is theirs still: it is read through the daemon's own route with a key made with the relay's
        // credential, as T9 does (a removed person has no key of their own), and what they change there never reaches the
        // closed stream. The owner's stream and calls go on, and the owner's change after the removal is told on it before
        // the check.
        const theirs = localPage(w, COUNTER, await w.world.keyOf(COUNTER, apiUserOf('operator', SHARED_CAL)));
        expect(await theirs.call({ method: 'GET', path: '/counters' })).toMatchObject({
          status: OK,
          text: `{"counters":[{"id":"c1","name":"${NAMES.guest}-before","count":0}]}`,
        });
        await create(theirs, `${NAMES.guest}-after`);
        expect(await create(owner, `${NAMES.owner}-after`)).toMatchObject({ status: OK });
        expect(
          await ownerFeed.line('the owner’s change after the removal', (line) => line['at'] === '#2'),
        ).toMatchObject({ event: { kind: 'created', name: `${NAMES.owner}-after` } });
        expect(guestTab.frames()).toHaveLength(sent);
        expect(JSON.stringify(ownerFeed.lines())).not.toContain(NAMES.guest);

        // The next ring of the person is refused, as that of an account whose end the host has taken, and nothing is sent to it.
        const again = w.ring('operator', SHARED_CAL);
        const ringAgain = w.logger.mark();
        again.ring();
        expect(
          await w.logger.next(
            'cloud.frame_dropped',
            (fields) => fields['kind'] === 'ring' && fields['cal'] === SHARED_CAL,
            ringAgain,
          ),
        ).toMatchObject({ reason: 'cal-ended' });
        expect(again.published()).toBe(0);
        await ownerFeed.close();
      } finally {
        await w.close();
      }
    },
    CASE_MS,
  );
});

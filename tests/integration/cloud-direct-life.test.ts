// The website's direct path from its hand-over to its end (docs/plans/chat.md, design 5.8a; Part 2, T11; S3, N2, N9,
// R50, R131, R183, R193, R205, R237), against the real daemon, the real relay sessions and the real test application:
// a fixture tree holding Counter, whose member is a real `node` process running its image's compiled agent, its home
// bound to a stand-in cloud, its relay's socket on a loopback AppSync, and tabs in the test that ring, check the host's
// `hello`, and seal and open every frame as the website's console does, for the owner and for a shared person at once
// (relay-world.ts). A tab asks the hand-over over its session (`POST /v1/apps/direct`), proves the port with a challenge
// of its own, trades the code for a page key at the binding's website origin, and then calls the daemon's loopback
// port itself, over real sockets with real `Host` and `Origin` headers, as the page does.
//
// Every way the right ends (the switch off, watch, sharing off, a share removed, a sign-out, an unbinding, a session
// closed or silent) ends the direct keys and codes the moment it ends the relay's, for the owner and a shared person at
// once. Every wait is for a frame published, a line logged or a stream's own end, never for time: the 150,000 ms of a
// silent session is the relay's own timer of that length, seen armed and run.

import { request as httpRequest, type IncomingHttpHeaders, type ClientRequest } from 'node:http';
import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { answerOf } from '../../src/daemon/apps/direct-proof.js';
import { INPUT_OFF_IN_FLIGHT, SWITCH_OFF_IN_FLIGHT } from '../../src/daemon/apps/session-rules.js';
import { HEARTBEAT_SILENCE_MS } from '../../src/daemon/cloud/relay-sessions.js';
import { present } from '../../src/shared/assert-present.js';
import { API_CALL_MAX_MS } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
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
/** Counter's slug, which its routes, its channel and the hand-over name: not the folder's name (R248). */
const SLUG = slugOfTestApp(COUNTER);
const CHANNEL = `app-${SLUG}`;
const API = `/v1/apps/${SLUG}/api`;
const HAND_OVER = '/v1/apps/direct';
/** Each test's budget: a world's start, its daemon's and its team's, and the waits of one case. */
const CASE_MS = 180_000;
const CLOSE_MS = 60_000;
/** The most any wait of this file takes before it fails naming what it waited for: far past a loopback's milliseconds. */
const WAIT_MS = 60_000;
const OK = 200;
const UNAUTHENTICATED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const BUSY = 429;
const SERVICE_UNAVAILABLE = 503;
/** Two of each: the owner's and the shared person's. */
const BOTH = 2;
/** The calls one page may have in flight at once (design 5.9): the relay's key and the page's key count together. */
const PAGE_CALLS = 8;
const HALF = PAGE_CALLS / BOTH;
/** A code's life, as the hand-over says it. */
const CODE_LIFE_MS = 60_000;
const CHALLENGE_BYTES = 32;

let agents: BuiltAgents | undefined;
let world: RelayWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents([imageOfTestApp(COUNTER)]);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  vi.restoreAllMocks();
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

/** The website's origin, as the daemon reads it from the binding: the stand-in cloud's own (cloud/client.ts webOrigin). */
function siteOf(w: RelayWorld): string {
  return w.cloud.base;
}

/** Waits until `check` gives a value, looked at again each time `subscribe`'s wake is called; fails naming `what`. */
function waitFor<T>(what: string, subscribe: (wake: () => void) => () => void, check: () => T | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let unsubscribe: () => void = () => undefined;
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`no ${what} within ${String(WAIT_MS)} ms`));
    }, WAIT_MS);
    const look = (): boolean => {
      const found = check();
      if (found === undefined) return false;
      unsubscribe();
      clearTimeout(timer);
      resolve(found);
      return true;
    };
    if (look()) return;
    unsubscribe = subscribe(() => {
      look();
    });
  });
}

/** A request to the daemon's port as the page makes it: the website's `Origin`, a bearer when it has one. */
interface Asked {
  readonly method: 'GET' | 'POST' | 'PATCH';
  readonly path: string;
  readonly bearer?: string;
  readonly body?: unknown;
  /** No `Origin` header, as the relay and the command line call: the website's own by default. */
  readonly local?: true;
}

/** What the daemon's port answered: its status, its headers, and its body read whole. */
interface Answered {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

/** One request straight to the daemon's port, at the website's origin, as the page sends it. */
function sent(w: RelayWorld, asked: Asked): ClientRequest {
  const text = asked.body === undefined ? undefined : JSON.stringify(asked.body);
  const request = httpRequest({
    host: '127.0.0.1',
    port: w.world.port,
    method: asked.method,
    path: asked.path,
    headers: {
      ...(asked.local === true ? {} : { origin: siteOf(w) }),
      ...(asked.bearer === undefined ? {} : { authorization: `Bearer ${asked.bearer}` }),
      ...(text === undefined ? {} : { 'content-type': 'application/json' }),
    },
  });
  request.end(text);
  return request;
}

/** A call straight to the port, read to its end. */
function direct(w: RelayWorld, asked: Asked): Promise<Answered> {
  return new Promise((resolve, reject) => {
    const request = sent(w, asked);
    request.on('error', reject);
    request.on('response', (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('end', () => {
        resolve({
          status: present(response.statusCode, 'a status'),
          headers: response.headers,
          body: text === '' ? undefined : (JSON.parse(text) as unknown),
        });
      });
    });
  });
}

/** A stream straight from the port (an SSE answer): its events as they come, and its end. */
class DirectStream {
  readonly events: Record<string, unknown>[] = [];
  status: number | undefined;
  ended = false;
  /** Whether the server ended it whole: false for a connection it cut, which a page reads as "may have run". */
  complete = false;
  private readonly listeners = new Set<() => void>();
  private readonly request: ClientRequest;

  constructor(w: RelayWorld, asked: Asked) {
    const decoder = new SseDecoder();
    this.request = sent(w, asked);
    this.request.on('error', () => {
      this.end();
    });
    this.request.on('response', (response) => {
      this.status = response.statusCode;
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        this.events.push(...(decoder.push(chunk) as Record<string, unknown>[]));
        this.tell();
      });
      response.on('close', () => {
        this.complete = response.complete;
        this.end();
      });
      this.tell();
    });
  }

  private end(): void {
    this.ended = true;
    this.tell();
  }

  private tell(): void {
    [...this.listeners].forEach((listener) => {
      listener();
    });
  }

  wait<T>(what: string, check: () => T | undefined): Promise<T> {
    return waitFor(
      what,
      (wake) => {
        this.listeners.add(wake);
        return () => this.listeners.delete(wake);
      },
      check,
    );
  }

  /** The first event that `matches`, waited for. */
  event(what: string, matches: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    return this.wait(what, () => this.events.find(matches));
  }

  /** Its end: the events it had, once its connection has closed. */
  async closed(what: string): Promise<readonly Record<string, unknown>[]> {
    await this.wait(what, () => (this.ended ? true : undefined));
    return this.events;
  }

  /** The page lets it go. */
  cancel(): void {
    this.request.destroy();
  }
}

interface HandOver {
  readonly port: number;
  readonly code: string;
  readonly proof: string;
  readonly secret: string;
  readonly expiresInMs: number;
}

/** The hand-over asked over the tab's session: its answer's status and body, and the call's end. */
async function askHandOver(
  tab: RelayTab,
  app = SLUG,
): Promise<{ readonly status?: number; readonly body: unknown; readonly failure?: string }> {
  const { status, body, result } = await tab.api('POST', HAND_OVER, { body: { app } }).json();
  return {
    ...(status === undefined ? {} : { status }),
    body,
    ...(result.failure === undefined ? {} : { failure: result.failure.code }),
  };
}

/** A hand-over that is given: its five fields. */
async function handOver(tab: RelayTab): Promise<HandOver> {
  const { status, body } = await askHandOver(tab);
  expect(status).toBe(OK);
  return body as HandOver;
}

/** The port proved as the page proves it: a challenge of its own, the answer worked out with the secret it was given. */
async function proved(w: RelayWorld, given: HandOver): Promise<boolean> {
  const challenge = randomBytes(CHALLENGE_BYTES).toString('hex');
  const { status, body } = await direct(w, {
    method: 'POST',
    path: '/v1/apps/proof',
    body: { proof: given.proof, challenge },
  });
  return (
    status === OK &&
    (body as { answer: string }).answer === answerOf(given.secret, given.proof, challenge, siteOf(w), w.world.port)
  );
}

/** The code traded at the port for a page key: the answer's status and body. */
function trade(w: RelayWorld, code: string): Promise<Answered> {
  return direct(w, { method: 'POST', path: '/v1/apps/key', bearer: code });
}

/** The whole path for a tab: hand-over, proof, trade. The page key's secret, and what the hand-over gave. */
async function goDirect(w: RelayWorld, tab: RelayTab): Promise<{ readonly key: string; readonly given: HandOver }> {
  const given = await handOver(tab);
  expect(given.port).toBe(w.world.port);
  expect(await proved(w, given)).toBe(true);
  const traded = await trade(w, given.code);
  expect(traded.status).toBe(OK);
  expect(traded.body).toMatchObject({ app: SLUG, user: tab.user });
  return { key: (traded.body as { key: string }).key, given };
}

/** A read of the person's counters over the page key: its status. */
async function readDirect(w: RelayWorld, key: string): Promise<number> {
  return (await direct(w, { method: 'GET', path: `${API}/counters`, bearer: key })).status;
}

/** Counter's stream of changes over the page key, open: its head is in. */
async function changesDirect(w: RelayWorld, key: string): Promise<DirectStream> {
  const stream = new DirectStream(w, { method: 'GET', path: `${API}/changes`, bearer: key });
  await stream.wait('the head of the direct stream', () => stream.status);
  expect(stream.status).toBe(OK);
  return stream;
}

/** The failure a direct stream's last frame names, once it has closed. */
async function streamEnd(stream: DirectStream): Promise<unknown> {
  const events = await stream.closed('the end of the direct stream');
  return (events.at(-1) as { failure?: { code?: string } } | undefined)?.failure?.code;
}

/** `GET /v1/apps/run?app=counter` over the session: the run, the person's history, prompts and user. */
async function runOf(tab: RelayTab): Promise<Record<string, unknown>> {
  const { status, body } = await tab.api('GET', `/v1/apps/run?app=${SLUG}`).json();
  expect(status).toBe(OK);
  return body as Record<string, unknown>;
}

/** The team started over the session (`POST /v1/apps/run`), read to its end. */
async function startTeam(tab: RelayTab): Promise<void> {
  await tab.api('POST', '/v1/apps/run', { body: { app: SLUG } }).done('the start');
}

/** A prompt as the page sends it over the relay (R92). */
function say(tab: RelayTab, message: string, key: string, extra: { readonly start?: true } = {}): ApiCall {
  return tab.api('POST', '/v1/conversations', { body: { channel: CHANNEL, user: tab.user, message, key, ...extra } });
}

/** The same prompt straight to the port under the page key. */
function sayDirect(
  w: RelayWorld,
  tab: RelayTab,
  key: string,
  message: string,
  sendKey: string,
  extra: { readonly start?: true } = {},
): DirectStream {
  return new DirectStream(w, {
    method: 'POST',
    path: '/v1/conversations',
    bearer: key,
    body: { channel: CHANNEL, user: tab.user, message, key: sendKey, ...extra },
  });
}

/** The person's own counter, made over the relay: its id. */
async function counterOf(tab: RelayTab): Promise<string> {
  const { status, body } = await tab.api('POST', `${API}/counters`, { body: { name: 'mine' } }).json();
  expect(status).toBe(OK);
  return (body as { id: string }).id;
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

/** The owner's and a shared person's sessions, each gone direct for Counter, its team up. */
async function bothDirect(w: RelayWorld): Promise<{
  readonly owner: RelayTab;
  readonly shared: RelayTab;
  readonly ownerKey: string;
  readonly sharedKey: string;
  /** What each hand-over gave: its proof is still held while its session is. */
  readonly ownerGiven: HandOver;
  readonly sharedGiven: HandOver;
}> {
  const owner = await w.tab('owner');
  const shared = await w.tab('operator');
  await startTeam(owner);
  const [mine, theirs] = await Promise.all([goDirect(w, owner), goDirect(w, shared)]);
  expect([await readDirect(w, mine.key), await readDirect(w, theirs.key)]).toEqual([OK, OK]);
  return {
    owner,
    shared,
    ownerKey: mine.key,
    sharedKey: theirs.key,
    ownerGiven: mine.given,
    sharedGiven: theirs.given,
  };
}

/**
 * A hand-over each tab holds and has not traded: its proof proves the port now. `ended` says, once the right has ended,
 * whether its code is refused at the trade and its proof no longer proves, for each (S3; the review's M2).
 */
async function pendingOf(
  w: RelayWorld,
  tabs: readonly RelayTab[],
): Promise<{ readonly ended: () => Promise<{ readonly traded: number[]; readonly proved: boolean[] }> }> {
  const pending = await Promise.all(tabs.map((tab) => handOver(tab)));
  expect(await proofsHeld(w, pending)).toEqual(tabs.map(() => true));
  return {
    ended: async () => ({
      traded: (await Promise.all(pending.map((each) => trade(w, each.code)))).map((each) => each.status),
      proved: await proofsHeld(w, pending),
    }),
  };
}

/** A direct write to a counter under `key`: `PATCH`, which waits for its checkpoint before it is answered (R12). */
function patchDirect(w: RelayWorld, key: string, id: string): Promise<Answered> {
  return direct(w, { method: 'PATCH', path: `${API}/counters/${id}`, bearer: key, body: { add: 1 } });
}

/** Whether each hand-over's proof still proves the port: once its session has ended, none does (S3). */
async function proofsHeld(w: RelayWorld, given: readonly HandOver[]): Promise<boolean[]> {
  return Promise.all(given.map((each) => proved(w, each)));
}

describe('the hand-over and the direct path (design 5.8a; S3)', () => {
  it(
    'the owner and a shared person each go direct as themselves; nothing logged holds a code, a proof, its secret or a page key; the hand-over over HTTP is 403',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      const [mine, theirs] = await Promise.all([goDirect(w, owner), goDirect(w, shared)]);
      expect(mine.given.expiresInMs).toBe(CODE_LIFE_MS);
      // Each key acts as its own person: a counter made over one is not the other's.
      const made = await direct(w, {
        method: 'POST',
        path: `${API}/counters`,
        bearer: theirs.key,
        body: { name: 'x' },
      });
      expect(made.status).toBe(OK);
      const id = (made.body as { id: string }).id;
      expect((await direct(w, { method: 'GET', path: `${API}/counters/${id}`, bearer: mine.key })).status).not.toBe(OK);
      expect((await direct(w, { method: 'GET', path: `${API}/counters/${id}`, bearer: theirs.key })).status).toBe(OK);
      // The hand-over travels by the relay alone: the port refuses it to a page key, 403, and has no such route for the
      // relay's credential or the main key, 404.
      const overHttp = await Promise.all([
        ...[mine.key, theirs.key].map((bearer) =>
          direct(w, { method: 'POST', path: HAND_OVER, bearer, body: { app: SLUG } }),
        ),
        direct(w, { method: 'POST', path: HAND_OVER, bearer: w.world.relay, body: { app: SLUG }, local: true }),
      ]);
      const main = await w.world.controlFetch(HAND_OVER, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app: SLUG }),
      });
      expect([...overHttp.map((each) => each.status), main.status]).toEqual([
        FORBIDDEN,
        FORBIDDEN,
        NOT_FOUND,
        NOT_FOUND,
      ]);
      const logged = JSON.stringify(w.logger.entries);
      [mine, theirs].forEach(({ key, given }) => {
        [given.code, given.proof, given.secret, key].forEach((secret) => {
          expect(logged).not.toContain(secret);
        });
      });
      expect(w.logger.of('cloud.direct_handover')).toEqual([
        { cal: owner.cal, app: SLUG, outcome: 'given' },
        { cal: shared.cal, app: SLUG, outcome: 'given' },
      ]);
    },
    CASE_MS,
  );
});

describe('every end of the right ends the direct keys the moment it ends the relay’s (S3; R183, R237)', () => {
  it(
    "a removed share: the shared person's direct key is 401 and their direct stream ends at the end notice, within a heartbeat; the owner's goes on",
    async () => {
      const w = await started();
      const { shared, ownerKey, sharedKey, ownerGiven } = await bothDirect(w);
      const theirs = await changesDirect(w, sharedKey);
      const pending = await pendingOf(w, [shared]);
      const removed = w.logger.mark();
      w.unshare(SHARED_CAL);
      expect(await w.logger.next('cloud.api_session_closed', () => true, removed)).toMatchObject({
        cal: SHARED_CAL,
        reason: 'revoked',
      });
      expect(await streamEnd(theirs)).toBe('unauthenticated');
      expect(await readDirect(w, sharedKey)).toBe(UNAUTHENTICATED);
      expect(await readDirect(w, ownerKey)).toBe(OK);
      expect(await pending.ended()).toEqual({ traded: [UNAUTHENTICATED], proved: [false] });
      expect(await proofsHeld(w, [ownerGiven])).toEqual([true]);
    },
    CASE_MS,
  );

  it(
    "heartbeats stop: both sessions' direct keys are refused once the relay's own 150,000 ms timer runs, not before",
    async () => {
      const w = await started();
      const silences = armedSilences();
      const { owner, shared, ownerKey, sharedKey } = await bothDirect(w);
      const pending = await pendingOf(w, [owner, shared]);
      owner.stop();
      shared.stop();
      // Not before the silence: both keys still read.
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([OK, OK]);
      const fired = w.logger.mark();
      expect(silences.run()).toBe(BOTH);
      await lines(w, 'cloud.api_session_closed', BOTH, fired, (fields) => fields['reason'] === 'silence');
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([
        UNAUTHENTICATED,
        UNAUTHENTICATED,
      ]);
      expect(await pending.ended()).toEqual({
        traded: [UNAUTHENTICATED, UNAUTHENTICATED],
        proved: [false, false],
      });
    },
    CASE_MS,
  );

  it(
    'apps off: an open direct stream of each ends switch_off at the tick that reads it, both keys end, and a code given before the off is refused after it and after the next on',
    async () => {
      const w = await started();
      const { owner, shared, ownerKey, sharedKey } = await bothDirect(w);
      const streams = [await changesDirect(w, ownerKey), await changesDirect(w, sharedKey)];
      // A code each, given and not yet traded.
      const [ownerCode, sharedCode] = [await handOver(owner), await handOver(shared)];
      const off = w.logger.mark();
      await w.set({ apps: false });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', off);
      expect(await Promise.all(streams.map(streamEnd))).toEqual(['switch_off', 'switch_off']);
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([
        UNAUTHENTICATED,
        UNAUTHENTICATED,
      ]);
      // While off: the hand-over is switch_off, and a code given before is refused.
      expect(await askHandOver(owner)).toMatchObject({ failure: 'switch_off' });
      expect((await trade(w, ownerCode.code)).status).toBe(UNAUTHENTICATED);
      expect(await proved(w, ownerCode)).toBe(false);
      const on = w.logger.mark();
      await w.set({ apps: true });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'on', on);
      // After the next on: the other code, never traded, is refused too; a new hand-over works.
      expect((await trade(w, sharedCode.code)).status).toBe(UNAUTHENTICATED);
      expect(await proved(w, sharedCode)).toBe(false);
      expect(await readDirect(w, (await goDirect(w, shared)).key)).toBe(OK);
    },
    CASE_MS,
  );

  it(
    'mode off: the hand-over is switch_off for both; watch: it is given, and the key it leads to reads only, for both',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      const watched = w.logger.mark();
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch', watched);
      const keys = [(await goDirect(w, owner)).key, (await goDirect(w, shared)).key];
      const writes = await Promise.all(
        keys.map((key) => direct(w, { method: 'POST', path: `${API}/counters`, bearer: key, body: { name: 'x' } })),
      );
      expect(writes.map((each) => [each.status, (each.body as { code: string }).code])).toEqual([
        [FORBIDDEN, 'input_off'],
        [FORBIDDEN, 'input_off'],
      ]);
      expect(await Promise.all(keys.map((key) => readDirect(w, key)))).toEqual([OK, OK]);
      // A sign-out under watch ends its direct stream as any key's end: `unauthenticated`, never `switch_off` (P14).
      const third = await w.tab('owner');
      const stream = await changesDirect(w, (await goDirect(w, third)).key);
      w.end({ scp: 'sid', sid: third.sid });
      expect(await streamEnd(stream)).toBe('unauthenticated');
      const off = w.logger.mark();
      await w.set({ mode: 'off' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', off);
      expect([await askHandOver(owner), await askHandOver(shared)]).toMatchObject([
        { failure: 'switch_off' },
        { failure: 'switch_off' },
      ]);
      expect(await Promise.all(keys.map((key) => readDirect(w, key)))).toEqual([UNAUTHENTICATED, UNAUTHENTICATED]);
    },
    CASE_MS,
  );

  it(
    "sharing off: the shared person's direct key ends with their session; the owner's goes on",
    async () => {
      const w = await started();
      const { ownerKey, sharedKey, ownerGiven, sharedGiven } = await bothDirect(w);
      const off = w.logger.mark();
      await w.set({ sharing: false });
      expect(await w.logger.next('cloud.api_session_closed', () => true, off)).toMatchObject({
        cal: SHARED_CAL,
        reason: 'sharing-off',
      });
      expect([await readDirect(w, sharedKey), await readDirect(w, ownerKey)]).toEqual([UNAUTHENTICATED, OK]);
      expect(await proofsHeld(w, [sharedGiven, ownerGiven])).toEqual([false, true]);
    },
    CASE_MS,
  );

  it(
    "a sign-out (an end of one session): that session's direct key ends with it, the owner's and the shared person's alike; another session's goes on",
    async () => {
      const w = await started();
      const { owner, shared, ownerKey, sharedKey } = await bothDirect(w);
      const second = await w.tab('owner');
      const secondKey = (await goDirect(w, second)).key;
      const pending = await pendingOf(w, [owner, shared]);
      const out = w.logger.mark();
      w.end({ scp: 'sid', sid: owner.sid });
      w.end({ scp: 'sid', sid: shared.sid });
      await lines(w, 'cloud.api_session_closed', BOTH, out, (fields) => fields['reason'] === 'revoked');
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey), await readDirect(w, secondKey)]).toEqual([
        UNAUTHENTICATED,
        UNAUTHENTICATED,
        OK,
      ]);
      expect(await pending.ended()).toEqual({
        traded: [UNAUTHENTICATED, UNAUTHENTICATED],
        proved: [false, false],
      });
    },
    CASE_MS,
  );

  it(
    'an unbinding: every session closed and both direct keys ended, and the access off at the next tick',
    async () => {
      const w = await started();
      const { ownerKey, sharedKey, ownerGiven } = await bothDirect(w);
      const unbound = w.logger.mark();
      await w.unbind();
      // The host learns it at its next token ask: here the one a ring of a person the list does not name asks (R16).
      w.ring('operator', OTHER_CAL).ring();
      await w.logger.next('cloud.relay_unbound', () => true, unbound);
      await lines(w, 'cloud.api_session_closed', BOTH, unbound);
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([
        UNAUTHENTICATED,
        UNAUTHENTICATED,
      ]);
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', unbound);
      // Unbound, the binding's website origin is gone with it: an ask from it is no longer the website's (403).
      const asked = await direct(w, {
        method: 'POST',
        path: '/v1/apps/proof',
        body: { proof: ownerGiven.proof, challenge: '5c'.repeat(CHALLENGE_BYTES) },
      });
      expect(asked.status).toBe(FORBIDDEN);
    },
    CASE_MS,
  );

  it(
    "a closed tab (bye): that session's direct key ends with it, the owner's and the shared person's",
    async () => {
      const w = await started();
      const { owner, shared, ownerKey, sharedKey, ownerGiven, sharedGiven } = await bothDirect(w);
      const closed = w.logger.mark();
      owner.bye();
      shared.bye();
      await lines(w, 'cloud.api_session_closed', BOTH, closed);
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([
        UNAUTHENTICATED,
        UNAUTHENTICATED,
      ]);
      expect(await proofsHeld(w, [ownerGiven, sharedGiven])).toEqual([false, false]);
    },
    CASE_MS,
  );
});

describe('a direct write in flight when the right to write ends (R237; the review’s I1)', () => {
  it(
    'watch: a direct write of each person and a relayed one, all in flight, end input_off at that tick, told they may have run, and are ended in the daemon',
    async () => {
      const w = await started();
      const { owner, shared, ownerKey, sharedKey } = await bothDirect(w);
      const [mine, theirs] = await Promise.all([counterOf(owner), counterOf(shared)]);
      const release = w.holdCheckpoints();
      const directly = [patchDirect(w, ownerKey, mine), patchDirect(w, sharedKey, theirs)];
      const relayed = shared.api('PATCH', `${API}/counters/${theirs}`, { body: { add: 1 } });
      await w.timersOf(API_CALL_MAX_MS, BOTH + 1, 'three writes in flight');
      const watched = w.logger.mark();
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch', watched);
      expect((await Promise.all(directly)).map((each) => [each.status, each.body])).toEqual([
        [FORBIDDEN, INPUT_OFF_IN_FLIGHT],
        [FORBIDDEN, INPUT_OFF_IN_FLIGHT],
      ]);
      expect((await relayed.done()).failure).toEqual(INPUT_OFF_IN_FLIGHT);
      await w.timersOf(API_CALL_MAX_MS, 0, 'the writes ended in the daemon');
      release();
      // The keys read on: only the writes in flight were cut.
      expect([await readDirect(w, ownerKey), await readDirect(w, sharedKey)]).toEqual([OK, OK]);
    },
    CASE_MS,
  );

  it(
    'apps off: a direct write of each person in flight ends switch_off at that tick, told it may have run, and is ended in the daemon',
    async () => {
      const w = await started();
      const { owner, shared, ownerKey, sharedKey } = await bothDirect(w);
      const [mine, theirs] = await Promise.all([counterOf(owner), counterOf(shared)]);
      const release = w.holdCheckpoints();
      const directly = [patchDirect(w, ownerKey, mine), patchDirect(w, sharedKey, theirs)];
      await w.timersOf(API_CALL_MAX_MS, BOTH, 'both writes in flight');
      await w.set({ apps: false });
      expect((await Promise.all(directly)).map((each) => [each.status, each.body])).toEqual([
        [SERVICE_UNAVAILABLE, SWITCH_OFF_IN_FLIGHT],
        [SERVICE_UNAVAILABLE, SWITCH_OFF_IN_FLIGHT],
      ]);
      await w.timersOf(API_CALL_MAX_MS, 0, 'the writes ended in the daemon');
      release();
    },
    CASE_MS,
  );
});

describe('a direct send or start in flight when the right to write ends (R237, R241, R245)', () => {
  it(
    'watch: a held direct start of each person is told not_sent and ended whole, nothing posted; a direct send already posted is cut, its message kept once',
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const [mine, theirs] = [(await goDirect(w, owner)).key, (await goDirect(w, shared)).key];
      const held = w.logger.mark();
      const starts = [
        sayDirect(w, owner, mine, 'owner-held-direct', 'oh9', { start: true }),
        sayDirect(w, shared, theirs, 'shared-held-direct', 'sh9', { start: true }),
      ];
      await lines(w, 'apps.prompt_held', BOTH, held);
      await Promise.all(starts.map((stream) => stream.wait('the head of a held start', () => stream.status)));
      const watched = w.logger.mark();
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch', watched);
      const told = await Promise.all(
        starts.map(async (stream) => {
          const events = await stream.closed('the end of a held start');
          return [stream.complete, events.at(-1)?.['type'], events.at(-1)?.['reason']];
        }),
      );
      expect(told).toEqual([
        [true, 'not_sent', 'switch_off'],
        [true, 'not_sent', 'switch_off'],
      ]);
      const posted = w.logger.mark();
      release();
      await w.logger.next('team.launched', () => true, posted);
      expect(w.logger.of('apps.prompt_posted', posted)).toEqual([]);
      // A send that has reached the team: its message is posted, and the stream still open is cut at the next switch.
      const on = w.logger.mark();
      await w.set({ mode: 'on' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'on', on);
      const sends = [
        sayDirect(w, owner, mine, 'owner-posted-direct', 'op9'),
        sayDirect(w, shared, theirs, 'shared-posted-direct', 'sp9'),
      ];
      await Promise.all(sends.map((send) => send.event('the post', (event) => event['type'] === 'posted')));
      const again = w.logger.mark();
      await w.set({ mode: 'watch' });
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'watch', again);
      await Promise.all(sends.map((send) => send.closed('the cut of a posted send')));
      expect(sends.map((send) => send.complete)).toEqual([false, false]);
      const once = async (tab: RelayTab, text: string): Promise<number> =>
        ((await runOf(tab))['history'] as { text: string }[]).filter((each) => each.text === text).length;
      expect([await once(owner, 'owner-posted-direct'), await once(shared, 'shared-posted-direct')]).toEqual([1, 1]);
    },
    CASE_MS,
  );

  it.each([
    ['mode off', { mode: 'off' as const }, { mode: 'on' as const }],
    ['apps off', { apps: false }, { apps: true }],
  ])(
    "%s: a held direct start of each person is told not_sent before its stream ends, ended whole, and nothing is posted (the second review's I2)",
    async (_name, off, on) => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const [mine, theirs] = [(await goDirect(w, owner)).key, (await goDirect(w, shared)).key];
      const held = w.logger.mark();
      const starts = [
        sayDirect(w, owner, mine, 'owner-held-off', 'ho9', { start: true }),
        sayDirect(w, shared, theirs, 'shared-held-off', 'hs9', { start: true }),
      ];
      await lines(w, 'apps.prompt_held', BOTH, held);
      // The owner's page sends the same prompt again: a repeat that follows the one held.
      starts.push(sayDirect(w, owner, mine, 'owner-held-off', 'ho9', { start: true }));
      await Promise.all(starts.map((stream) => stream.wait('the head of a held start', () => stream.status)));
      const switched = w.logger.mark();
      await w.set(off);
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'off', switched);
      const told = await Promise.all(
        starts.map(async (stream) => {
          const events = await stream.closed('the end of a held start');
          return [stream.complete, events.at(-1)?.['type'], events.at(-1)?.['reason']];
        }),
      );
      expect(told).toEqual([
        [true, 'not_sent', 'switch_off'],
        [true, 'not_sent', 'switch_off'],
        [true, 'not_sent', 'switch_off'],
      ]);
      await lines(w, 'apps.prompt_not_sent', BOTH, switched);
      const back = w.logger.mark();
      await w.set(on);
      await w.logger.next('cloud.web_access', (fields) => fields['access'] === 'on', back);
      release();
      expect(w.logger.of('apps.prompt_posted', switched)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'apps off: a direct start of each person inside its launch is cut, read as may have run, and its launch goes on (R241)',
    async () => {
      const w = await started();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const [mine, theirs] = [(await goDirect(w, owner)).key, (await goDirect(w, shared)).key];
      const { release, reached } = w.holdRuntime();
      const starts = [mine, theirs].map(
        (key) => new DirectStream(w, { method: 'POST', path: '/v1/apps/run', bearer: key, body: { app: SLUG } }),
      );
      await reached;
      await Promise.all(starts.map((stream) => stream.wait('the head of a start', () => stream.status)));
      const off = w.logger.mark();
      await w.set({ apps: false });
      await Promise.all(starts.map((stream) => stream.closed('the cut of a start')));
      expect(starts.map((stream) => [stream.status, stream.complete])).toEqual([
        [OK, false],
        [OK, false],
      ]);
      release();
      await w.logger.next('team.launched', () => true, off);
      expect(w.logger.of('apps.start_unsent', off)).toEqual([]);
    },
    CASE_MS,
  );
});

describe("the hand-over's refusals (N9; N2)", () => {
  it(
    'Image Generation is no_api for both roles; a second hand-over replaces the code and the proof and leaves the live page key; a person the server is not shared with has no session to ask',
    async () => {
      const w = await started({ imageGeneration: true });
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      await startTeam(owner);
      expect([
        await askHandOver(owner, 'image-generation'),
        await askHandOver(shared, 'image-generation'),
      ]).toMatchObject([{ failure: 'no_api' }, { failure: 'no_api' }]);
      const { key } = await goDirect(w, shared);
      const second = await handOver(shared);
      const third = await handOver(shared);
      expect(await proved(w, second)).toBe(false);
      expect((await trade(w, second.code)).status).toBe(UNAUTHENTICATED);
      expect(await proved(w, third)).toBe(true);
      expect(await readDirect(w, key)).toBe(OK);
      // No share: the ring is refused, no hello, so no session in which to ask.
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
    },
    CASE_MS,
  );
});

describe('one person, one session, two ways in (S3; R50, R131)', () => {
  it(
    'a start over direct, then the same over the relay with the same key, for the owner and a shared person: one held prompt each, one posted each, each as its own person',
    async () => {
      const w = await started();
      const release = w.holdLaunches();
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const [mine, theirs] = [(await goDirect(w, owner)).key, (await goDirect(w, shared)).key];
      const held = w.logger.mark();
      const streams = [
        sayDirect(w, owner, mine, 'owner-across', 'oa1', { start: true }),
        sayDirect(w, shared, theirs, 'shared-across', 'sa1', { start: true }),
      ];
      await lines(w, 'apps.prompt_held', BOTH, held);
      // Each stream has opened, so the prompt is the daemon's alone (R50; before that a request still being checked lets
      // it go with its caller, R131).
      await Promise.all(streams.map((stream) => stream.wait('the head of a direct start', () => stream.status)));
      // The direct path drops: the page goes to the relay and sends the same prompt with the same key.
      streams.forEach((stream) => {
        stream.cancel();
      });
      const again = [
        say(owner, 'owner-across', 'oa1', { start: true }),
        say(shared, 'shared-across', 'sa1', { start: true }),
      ];
      await Promise.all(
        again.map((call, index) =>
          present([owner, shared][index], 'a tab').waitOn('the stream of the second send', () =>
            call.parts().length > 0 ? true : undefined,
          ),
        ),
      );
      expect((await runOf(owner))['prompts']).toEqual([{ key: 'oa1', text: 'owner-across', state: 'held' }]);
      expect((await runOf(shared))['prompts']).toEqual([{ key: 'sa1', text: 'shared-across', state: 'held' }]);
      const posted = w.logger.mark();
      release();
      await lines(w, 'apps.prompt_posted', BOTH, posted);
      const history = async (tab: RelayTab, text: string): Promise<unknown[]> =>
        ((await runOf(tab))['history'] as { text: string; user: string | null }[])
          .filter((each) => each.text === text)
          .map((each) => each.user);
      expect(await history(owner, 'owner-across')).toEqual([LOGIN_USER]);
      expect(await history(shared, 'shared-across')).toEqual([apiUserOf('operator', SHARED_CAL)]);
      expect(w.logger.of('apps.prompt_posted', posted)).toHaveLength(BOTH);
    },
    CASE_MS,
  );

  it(
    'a conversation started over direct is read by the same person over the relay, and by no other',
    async () => {
      const w = await started();
      w.share(OTHER_CAL);
      const owner = await w.tab('owner');
      const shared = await w.tab('operator');
      const other = await w.tab('operator', OTHER_CAL);
      await startTeam(owner);
      const { key } = await goDirect(w, shared);
      const sent = sayDirect(w, shared, key, 'direct-marker hello', 'd1');
      await sent.event('the post', (event) => event['type'] === 'posted');
      sent.cancel();
      const theirs = JSON.stringify((await runOf(shared))['history']);
      expect(theirs).toContain('direct-marker');
      expect(JSON.stringify((await runOf(owner))['history'])).not.toContain('direct-marker');
      expect(JSON.stringify((await runOf(other))['history'])).not.toContain('direct-marker');
      expect(JSON.stringify(owner.frames())).not.toContain('direct-marker');
      expect(JSON.stringify(other.frames())).not.toContain('direct-marker');
    },
    CASE_MS,
  );

  it(
    'a call over the relay key and a call over the page key of one session count against the same 8: the 9th is busy either way',
    async () => {
      const w = await started();
      const shared = await w.tab('operator');
      await startTeam(shared);
      const id = await counterOf(shared);
      const { key } = await goDirect(w, shared);
      const release = w.holdCheckpoints();
      const change = { body: { add: 1 } };
      const relayed = Array.from({ length: HALF }, () => shared.api('PATCH', `${API}/counters/${id}`, change));
      const directly = Array.from({ length: HALF }, () =>
        direct(w, { method: 'PATCH', path: `${API}/counters/${id}`, bearer: key, body: change.body }),
      );
      await w.timersOf(API_CALL_MAX_MS, PAGE_CALLS, 'eight calls of the page in flight');
      const ninth = await direct(w, { method: 'PATCH', path: `${API}/counters/${id}`, bearer: key, body: change.body });
      expect([ninth.status, (ninth.body as { code: string }).code]).toEqual([BUSY, 'busy']);
      const ninthRelayed = await shared.api('PATCH', `${API}/counters/${id}`, change).done();
      expect(ninthRelayed.failure?.code).toBe('busy');
      release();
      expect((await Promise.all(directly)).map((each) => each.status)).toEqual(Array.from({ length: HALF }, () => OK));
      expect((await Promise.all(relayed.map((call) => call.done()))).map((each) => each.status)).toEqual(
        Array.from({ length: HALF }, () => OK),
      );
    },
    CASE_MS,
  );
});

/**
 * The relay's own timers of {@link HEARTBEAT_SILENCE_MS}, each session's silence, seen as they are armed and cleared:
 * `run` runs those still armed at once, as their time would, and says how many it ran. The timer and what it runs are
 * the relay's own; only the wait for its 150,000 ms is not.
 */
function armedSilences(): { readonly run: () => number } {
  const armed = new Map<unknown, () => void>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const timer = realSet(
      (...given: unknown[]) => {
        armed.delete(timer);
        callback(...given);
      },
      ms,
      ...args,
    );
    if (ms === HEARTBEAT_SILENCE_MS)
      armed.set(timer, () => {
        callback(...args);
      });
    return timer;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer?: Parameters<typeof clearTimeout>[0]) => {
    armed.delete(timer);
    realClear(timer);
  });
  return {
    run: () => {
      const due = [...armed.entries()];
      armed.clear();
      due.forEach(([timer, run]) => {
        realClear(timer as Parameters<typeof clearTimeout>[0]);
        run();
      });
      return due.length;
    },
  };
}

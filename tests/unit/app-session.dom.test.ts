// The application page's own key (src/app-shell/app-session.ts, src/app-shell/shell.ts; docs/plans/chat.md R3, step 4),
// against a fake window and a stubbed fetch: `asha --app` opens the page with a one-time code in the fragment
// (`#o=<code>`), the page takes it out of the address before anything else can fail, trades it once (POST
// /v1/apps/key, the code as the bearer, no body) for its application key, keeps the key in the tab under
// `asha.app.<slug>` and sends nothing else the code; a reload finds the key there and trades nothing; the portal's
// credential and user, and every other application's key (one origin: one bundle must not read another's), are taken
// out of the tab; a key that ended (the Mac slept) is a 401 the page answers once with
// `Open this application again with asha --app <slug>.`, never retried, and the key is dropped so a reload asks for
// nothing bound to fail; and neither the code nor the key is in any
// line the page shows or any text it stores or sends elsewhere.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { forgetAppSession, reopenLine, takeAppSession } from '../../src/app-shell/app-session.js';
import { LocalHost, type LocalHostProps } from '../../src/app-shell/local-host.js';
import { openApplication } from '../../src/app-shell/shell.js';
import { DaemonClient, PageLeaving, PortalFailure } from '../../src/portal/client.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { sseEvent } from '../../src/shared/sse.js';
import type { AppKeyResponse, AppsResponse } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { until } from '../helpers/until.js';

const OK = 200;
const UNAUTHORIZED = 401;
const SERVER_ERROR = 500;
const HOLD_MS = 3_000;
/** A secret's bytes: 64 hex characters. */
const BYTES = 32;
const CODE = 'a1'.repeat(BYTES);
const KEY = 'b2'.repeat(BYTES);
const OLD_KEY = 'd4'.repeat(BYTES);
const NEWER_KEY = 'e5'.repeat(BYTES);
/** The daemon's main key and a portal's: what no application page may ever hold. */
const MAIN = 'c3'.repeat(BYTES);
/** The requests of two rounds of the watch (its stream and its history each), and the events after the second. */
const REQUESTS_OF_TWO_ROUNDS = 4;
const EVENTS_AFTER_RETRY = 2;
const SLUG = 'chat';
const REOPEN = `Open this application again with asha --app ${SLUG}.`;
const TRADE: AppKeyResponse = { key: KEY, app: SLUG, user: 'mac-user', expiresAt: '2026-12-16T10:00:00.000Z' };

interface Request {
  readonly path: string;
  readonly method: string | undefined;
  readonly headers: unknown;
  readonly body: unknown;
}

/** One answer of the stubbed fetch: a response, or an error thrown as a network failure is. */
type Answer = Response | Error;

const json = (body: unknown, status = OK): Response => new Response(JSON.stringify(body), { status });
const refusal = (status: number): Response => json({ error: 'refused' }, status);

/** What `GET /v1/apps` answers for an application that is not ready, so the page says why instead of mounting a bundle. */
const APPS: AppsResponse = {
  contract: { major: 1, minor: 1 },
  capabilities: ['channels.say', 'channels.watch'],
  version: '0.2.9',
  build: 'b',
  apps: [
    {
      slug: SLUG,
      title: 'Chat',
      summary: 's',
      version: '0.1.0',
      bundle: 'e'.repeat(BYTES * 2),
      contract: { major: 1, minMinor: 0 },
      teams: ['chat_team'],
      api: { member: 'chat', major: 1 },
      state: 'files changed',
    },
  ],
};
const NOT_READY = 'Chat cannot open here: files changed.';

/** The requests the stub saw, in order, and what it answers: `answers` in turn, the last repeated. */
function network(...answers: Answer[]): { readonly requests: Request[]; readonly log: string[] } {
  const requests: Request[] = [];
  const log: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init: RequestInit = {}) => {
      requests.push({ path, method: init.method, headers: init.headers, body: init.body });
      log.push(`${init.method ?? 'GET'} ${path}`);
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      if (answer === undefined) return Promise.reject(new Error('no answer scripted'));
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer.clone());
    }),
  );
  return { requests, log };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A tab: its address, its history, its session storage over a Map, and the one element the shell shows a sentence in. */
function tab(hash: string, stored: Readonly<Record<string, string>> = {}, log: string[] = []) {
  const items = new Map(Object.entries(stored));
  const shown: string[] = [];
  const replaceState = vi.fn((_data: unknown, _unused: string, url: string) => {
    log.push(`replaceState ${url}`);
  });
  const element = {
    dataset: { entry: 'app.js' },
    ownerDocument: { createElement: () => ({ className: '', textContent: '' }) },
    replaceChildren: (child: { textContent: string }) => {
      shown.push(child.textContent);
    },
  };
  const win = {
    location: { hash, pathname: `/apps/${SLUG}/`, search: '?x=1' },
    history: { replaceState },
    sessionStorage: {
      get length(): number {
        return items.size;
      },
      key: (index: number): string | null => [...items.keys()][index] ?? null,
      getItem: (key: string): string | null => items.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        items.set(key, value);
      },
      removeItem: (key: string): void => {
        items.delete(key);
      },
    },
    document: { getElementById: (id: string) => (id === 'app' ? element : null), baseURI: `http://x/apps/${SLUG}/` },
    addEventListener: () => undefined,
    setTimeout: () => 0,
  };
  return { win: win as unknown as Window, items, shown, replaceState };
}

/** What the tab keeps for the application: its key and user, as this module writes them. */
const kept = (key: string, user = 'mac-user'): string => JSON.stringify({ key, user });

describe('takeAppSession: the opening code in the fragment', () => {
  it('removes the fragment first, trades the code once for the key, and keeps the key in the tab and nothing else', async () => {
    const net = network(json(TRADE));
    const t = tab(`#o=${CODE}`, {}, net.log);
    expect(await takeAppSession(t.win, SLUG)).toEqual({ key: KEY, user: 'mac-user' });
    // The address was cleaned before the trade went out; the trade is the code as the bearer and no body.
    expect(net.log).toEqual([`replaceState /apps/${SLUG}/?x=1`, 'POST /v1/apps/key']);
    expect(net.requests).toEqual([
      { path: '/v1/apps/key', method: 'POST', headers: { authorization: `Bearer ${CODE}` }, body: undefined },
    ]);
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(KEY) });
    expect(JSON.stringify([...t.items])).not.toContain(CODE);
  });

  it('removes the portal’s credential and user from the tab, and every other application’s key too (they share one origin)', async () => {
    network(json(TRADE));
    const t = tab(`#o=${CODE}`, {
      'asha.credential': MAIN,
      'asha.user': 'alice',
      'asha.app.other': kept(OLD_KEY),
      'asha.app.third': kept(OLD_KEY),
      'unrelated.item': 'kept',
    });
    await takeAppSession(t.win, SLUG);
    // This application's key, and what is none of the sessions', are all that is left.
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(KEY), 'unrelated.item': 'kept' });
  });

  it('a fragment that holds the portal’s credential is no session: nothing traded, nothing kept, the fragment still removed', async () => {
    const net = network(json(TRADE));
    const t = tab(`#c=${MAIN}&u=alice`);
    expect(await takeAppSession(t.win, SLUG)).toBeUndefined();
    expect([net.requests, t.replaceState.mock.calls, t.items.size]).toEqual([
      [],
      [[null, '', `/apps/${SLUG}/?x=1`]],
      0,
    ]);
  });

  it.each([
    ['not hex', `#o=${'zz'.repeat(BYTES)}`],
    ['uppercase hex', `#o=${CODE.toUpperCase()}`],
    ['63 characters', `#o=${CODE.slice(1)}`],
    ['65 characters', `#o=${CODE}a`],
    ['empty', '#o='],
  ])('a code that is %s: never sent, the tab’s own key returned, the fragment still removed', async (_, hash) => {
    const net = network(json(TRADE));
    const t = tab(hash, { [`asha.app.${SLUG}`]: kept(OLD_KEY) });
    expect(await takeAppSession(t.win, SLUG)).toEqual({ key: OLD_KEY, user: 'mac-user' });
    expect([net.requests, t.replaceState.mock.calls.length]).toEqual([[], 1]);
  });
});

describe('takeAppSession: a trade that fails', () => {
  const failures: readonly [string, Answer, 'unauthorized' | 'report', string][] = [
    ['a refused code (spent, expired or unknown)', refusal(UNAUTHORIZED), 'unauthorized', REOPEN],
    ['an answer of another status', refusal(SERVER_ERROR), 'report', '✗ bad_status: /v1/apps/key answered HTTP 500'],
    [
      'a request that fails',
      new TypeError(`connect failed for ${CODE}`),
      'report',
      '✗ request_failed: /v1/apps/key could not be sent (TypeError)',
    ],
    [
      'a key for another application',
      json({ ...TRADE, app: 'other' }),
      'report',
      `✗ bad_status: /v1/apps/key did not answer a key for ${SLUG}`,
    ],
    [
      'a key that is not 64 lowercase hex',
      json({ ...TRADE, key: KEY.toUpperCase() }),
      'report',
      `✗ bad_status: /v1/apps/key did not answer a key for ${SLUG}`,
    ],
    [
      'a user that is no user ID',
      json({ ...TRADE, user: 'Bad User' }),
      'report',
      `✗ bad_status: /v1/apps/key did not answer a key for ${SLUG}`,
    ],
  ];

  it.each(failures)(
    '%s: the fragment was removed first, no key kept (an older one dropped), a PortalFailure whose line holds neither code nor key',
    async (_name, answer, kind, line) => {
      const net = network(answer);
      const t = tab(
        `#o=${CODE}`,
        { [`asha.app.${SLUG}`]: kept(OLD_KEY), 'asha.app.other': kept(OLD_KEY), 'asha.credential': MAIN },
        net.log,
      );
      const failure: unknown = await takeAppSession(t.win, SLUG).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PortalFailure);
      const failed = failure as PortalFailure;
      expect([failed.kind, failed.line.trim()]).toEqual([kind, line]);
      const text = `${failed.line} ${failed.message} ${failed.detail ?? ''}`.toLowerCase();
      expect([text.includes(CODE), text.includes(KEY)]).toEqual([false, false]);
      expect(net.log[0]).toBe(`replaceState /apps/${SLUG}/?x=1`);
      expect(Object.fromEntries(t.items)).toEqual({});
    },
  );
});

describe('takeAppSession: a reload', () => {
  it.each([[''], ['#']])('with the fragment %j: the tab’s own key, no trade, the address left alone', async (hash) => {
    const net = network(json(TRADE));
    const t = tab(hash, { [`asha.app.${SLUG}`]: kept(KEY) });
    expect(await takeAppSession(t.win, SLUG)).toEqual({ key: KEY, user: 'mac-user' });
    expect([net.requests, t.replaceState.mock.calls]).toEqual([[], []]);
  });

  it('the portal’s credential and user are taken out of the tab on a reload too', async () => {
    network(json(TRADE));
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY), 'asha.credential': MAIN, 'asha.user': 'alice' });
    await takeAppSession(t.win, SLUG);
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(KEY) });
  });

  it('another application’s key is taken out of the tab on a reload too, and this one’s stays', async () => {
    network(json(TRADE));
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY), 'asha.app.other': kept(OLD_KEY) });
    expect(await takeAppSession(t.win, SLUG)).toEqual({ key: KEY, user: 'mac-user' });
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(KEY) });
  });

  it('a tab that kept nothing has no session', async () => {
    expect(await takeAppSession(tab('').win, SLUG)).toBeUndefined();
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '7'],
    ['a key that is not 64 lowercase hex', kept('nope')],
    ['a user that is no user ID', kept(KEY, 'Bad User')],
    ['no user', JSON.stringify({ key: KEY })],
  ])('what the tab holds that is %s is no session, and is dropped', async (_, value) => {
    const net = network(json(TRADE));
    const t = tab('', { [`asha.app.${SLUG}`]: value });
    expect(await takeAppSession(t.win, SLUG)).toBeUndefined();
    expect([net.requests, t.items.size]).toEqual([[], 0]);
  });
});

describe('the shell page (openApplication)', () => {
  it('trades the code, then asks GET /v1/apps with the application key and never the code', async () => {
    const net = network(json(TRADE), json(APPS));
    const t = tab(`#o=${CODE}`);
    await openApplication(t.win);
    expect(net.requests.map((r) => [r.method, r.path, r.headers])).toEqual([
      ['POST', '/v1/apps/key', { authorization: `Bearer ${CODE}` }],
      ['GET', '/v1/apps', { authorization: `Bearer ${KEY}` }],
    ]);
    expect(t.shown).toEqual([NOT_READY]);
    expect(JSON.stringify(net.requests)).not.toContain(MAIN);
  });

  it('a reload asks with the stored key and sends no second trade', async () => {
    const net = network(json(TRADE), json(APPS));
    const first = tab(`#o=${CODE}`);
    await openApplication(first.win);
    const again = tab('', Object.fromEntries(first.items));
    await openApplication(again.win);
    expect(net.log).toEqual(['POST /v1/apps/key', 'GET /v1/apps', 'GET /v1/apps']);
    expect(net.requests[2]?.headers).toEqual({ authorization: `Bearer ${KEY}` });
    expect(again.shown).toEqual([NOT_READY]);
  });

  it('a key that ended while the Mac slept: the page says to open the application again, once, and asks nothing more', async () => {
    const net = network(refusal(UNAUTHORIZED));
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY) });
    await openApplication(t.win);
    expect(t.shown).toEqual([REOPEN]);
    expect(net.log).toEqual(['GET /v1/apps']);
  });

  it('a key answered 401 is dropped from the tab, so a reload sends no request that is bound to fail', async () => {
    const net = network(refusal(UNAUTHORIZED));
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY) });
    await openApplication(t.win);
    expect(Object.fromEntries(t.items)).toEqual({});
    const reloaded = tab('', Object.fromEntries(t.items));
    await openApplication(reloaded.win);
    expect(reloaded.shown).toEqual([`Open this application with asha --app ${SLUG}.`]);
    expect(net.log).toEqual(['GET /v1/apps']);
  });

  it('a key answered 401 is dropped only when it is still the one the tab holds: a newer key, kept meanwhile, stays', async () => {
    // The refused request was sent with KEY; while it was in flight the tab traded for NEWER (another opening).
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY) });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        t.items.set(`asha.app.${SLUG}`, kept(NEWER_KEY));
        return Promise.resolve(refusal(UNAUTHORIZED));
      }),
    );
    await openApplication(t.win);
    expect(t.shown).toEqual([REOPEN]);
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(NEWER_KEY) });
  });

  it('a refused code says the same, asks for nothing else, and reports nothing', async () => {
    const net = network(refusal(UNAUTHORIZED));
    const t = tab(`#o=${CODE}`);
    await openApplication(t.win);
    expect([t.shown, net.log]).toEqual([[REOPEN], ['POST /v1/apps/key']]);
  });

  it('with no code and no key, the page says how to open the application', async () => {
    const net = network(json(APPS));
    const t = tab('');
    await openApplication(t.win);
    expect([t.shown, net.requests]).toEqual([[`Open this application with asha --app ${SLUG}.`], []]);
  });
});

describe('forgetAppSession: the key the daemon refused, and no other', () => {
  it('lets go of the key that was sent when the tab still holds it', () => {
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY), 'asha.app.other': kept(OLD_KEY) });
    forgetAppSession(t.win, SLUG, KEY);
    expect(Object.fromEntries(t.items)).toEqual({ 'asha.app.other': kept(OLD_KEY) });
  });

  it('leaves a newer key the tab holds', () => {
    const t = tab('', { [`asha.app.${SLUG}`]: kept(NEWER_KEY) });
    forgetAppSession(t.win, SLUG, KEY);
    expect(Object.fromEntries(t.items)).toEqual({ [`asha.app.${SLUG}`]: kept(NEWER_KEY) });
  });

  it('a tab that holds nothing stays as it is, and what it holds that is no session is dropped as a read drops it', () => {
    const empty = tab('');
    forgetAppSession(empty.win, SLUG, KEY);
    expect(empty.items.size).toBe(0);
    const damaged = tab('', { [`asha.app.${SLUG}`]: 'not json' });
    forgetAppSession(damaged.win, SLUG, KEY);
    expect(damaged.items.size).toBe(0);
  });
});

describe('the host over a key that ended (R13)', () => {
  const RUN = {
    app: SLUG,
    team: 'chat_team',
    channel: `app-${SLUG}`,
    up: true,
    roster: [],
    tools: [],
    agents: [],
  };

  function host(onUnauthorized?: () => void, capabilities: LocalHostProps['capabilities'] = ['channels.watch']) {
    const timers: { handler: () => void; ms: number }[] = [];
    const client = new DaemonClient({
      credential: KEY,
      leaving: new PageLeaving({ win: { addEventListener: () => undefined, setTimeout: () => 0 }, holdMs: HOLD_MS }),
      unauthorizedLine: reopenLine(SLUG),
      ...(onUnauthorized === undefined ? {} : { onUnauthorized }),
    });
    const local = new LocalHost({
      client,
      app: SLUG,
      user: 'mac-user',
      capabilities,
      serverMinor: 7,
      objectUrl: () => 'blob:x',
      saveBlob: () => undefined,
      setTimeout: (handler, ms) => timers.push({ handler, ms }),
      clearTimeout: () => undefined,
    });
    return { local, timers };
  }

  it('the stream and the history both refused: one line, the stream let go and heard, nothing retried', async () => {
    const net = network(refusal(UNAUTHORIZED));
    const { local, timers } = host();
    const events: unknown[] = [];
    local.watch((e) => events.push(e));
    await until(() => {
      expect(events).toHaveLength(1);
    });
    expect(events).toEqual([{ type: 'error', reason: 'failed', detail: REOPEN }]);
    expect(net.log.toSorted(byCodeUnit)).toEqual([`GET /v1/apps/run?app=${SLUG}`, `GET /v1/channel?name=app-${SLUG}`]);
    expect(timers).toEqual([]);
  });

  it('a key refused on any call the page makes is dropped from the tab', async () => {
    network(refusal(UNAUTHORIZED));
    const t = tab('', { [`asha.app.${SLUG}`]: kept(KEY) });
    const { local } = host(() => {
      forgetAppSession(t.win, SLUG, KEY);
    });
    const events: unknown[] = [];
    local.watch((e) => events.push(e));
    await until(() => {
      expect(events).toHaveLength(1);
    });
    expect(Object.fromEntries(t.items)).toEqual({});
  });

  it('a stream the daemon ended with the key, and then the key refused: a gap, one retry, one line, no more', async () => {
    // Round one: the live stream opens and ends, the history reads. Round two, after the retry: both refused.
    const net = network(
      new Response('', { status: OK, headers: { 'content-type': 'text/event-stream' } }),
      json({ run: RUN, history: [] }),
      refusal(UNAUTHORIZED),
    );
    const { local, timers } = host();
    const events: unknown[] = [];
    local.watch((e) => events.push(e));
    await until(() => {
      expect(timers).toHaveLength(1);
    });
    expect(events).toEqual([{ type: 'gap' }]);
    timers[0]?.handler();
    await until(() => {
      expect(events).toHaveLength(EVENTS_AFTER_RETRY);
    });
    expect(events[1]).toEqual({ type: 'error', reason: 'failed', detail: REOPEN });
    expect(net.requests).toHaveLength(REQUESTS_OF_TWO_ROUNDS);
    expect(timers).toHaveLength(1);
  });

  it('a key that ended in the middle of an API stream: the stream asks to be opened again as any call does, the key dropped once and the page told once (R43)', async () => {
    // The daemon writes the key's end as the stream's last frame; the host takes it for a dropped connection, and the
    // marked 401 of the connection it makes next is what says the key is gone.
    const ended = { code: 'unauthenticated', message: 'the key ended', retryable: false };
    const lastFrame = { type: 'end', failure: ended };
    // Not `network()`: a cloned body is a tee, and closing one branch of it waits for the other, which nobody reads.
    const log: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((path: string, init: RequestInit = {}) => {
        log.push(`${init.method ?? 'GET'} ${path}`);
        return Promise.resolve(
          log.length === 1
            ? new Response(sseEvent(lastFrame), { status: OK, headers: { 'content-type': 'text/event-stream' } })
            : refusal(UNAUTHORIZED),
        );
      }),
    );
    const forgotten = vi.fn();
    const { local, timers } = host(forgotten, ['api.call']);
    const told: unknown[] = [];
    present(local.api, 'the host’s api').stream(
      '/changes',
      {},
      () => undefined,
      (failure) => told.push(failure),
    );
    await until(() => {
      expect(timers).toHaveLength(1);
    });
    expect([told, forgotten.mock.calls.length]).toEqual([[], 0]);
    timers[0]?.handler();
    await until(() => {
      expect(told).toHaveLength(1);
    });
    expect(told).toEqual([{ code: 'unauthenticated', message: REOPEN, retryable: false }]);
    expect(forgotten).toHaveBeenCalledTimes(1);
    expect(log).toEqual([`GET /v1/apps/${SLUG}/api/changes`, `GET /v1/apps/${SLUG}/api/changes`]);
    // Nothing is left running: no timer was set after the end, and nothing asks again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([log.length, told.length, timers.length]).toEqual([2, 1, 1]);
  });
});

// Chat part 2 (docs/plans/chat.md, "Routes an application key may use", the direct column): the table of
// routes a session key may use, and `admits` choosing it for a key that carries a session. The table is written out
// here again, apart from the code, and compared whole: a route added to it without a line here fails. The local key's
// table is held unchanged, row for row, beside it.

import { describe, expect, it } from 'vitest';

import {
  APP_API_ROUTE,
  APP_KEY_ROUTES,
  Forbidden,
  RETURNED_FILE_ROUTE,
  SESSION_KEY_ROUTES,
  admits,
  ownApp,
  ownChannel,
  ownUser,
  type Caller,
} from '../../src/daemon/apps/key-routes.js';
import type { AppKey } from '../../src/daemon/apps/keys.js';
import { byCodeUnit } from '../../src/shared/order.js';

/** The lengths of a key's id, a session's id and an account's `cal`, in hex digits. */
const ID_LENGTH = 32;
const SID_LENGTH = 32;
const CAL_LENGTH = 40;
const SID = 'b'.repeat(SID_LENGTH);
const CAL = 'c'.repeat(CAL_LENGTH);

const LOCAL: AppKey = Object.freeze({ id: 'a'.repeat(ID_LENGTH), slug: 'chat', user: 'alice', expiresAt: 1 });
const SESSION: AppKey = Object.freeze({
  ...LOCAL,
  session: Object.freeze({ sid: SID, cal: CAL, origin: 'https://beta.example.org' }),
});
const RELAY_KEY: AppKey = Object.freeze({
  ...LOCAL,
  session: Object.freeze({ sid: SID, cal: CAL, origin: null }),
});

const local: Caller = { kind: 'app', key: LOCAL };
const session: Caller = { kind: 'app', key: SESSION };
const relayKey: Caller = { kind: 'app', key: RELAY_KEY };

/** The routes a session key may use, as the plan gives them: the scope each is held to is the local table's. */
const SESSION_TABLE = {
  'GET /v1/health': 'any',
  'GET /v1/apps': 'own-app',
  'GET /v1/apps/run': 'own-app',
  'POST /v1/apps/run': 'own-app',
  'POST /v1/licences': 'offered-licence',
  // An application's optional modules (docs/plans/chat.md, "Capabilities"): the handler refuses a shared person's POST.
  'GET /v1/modules/setup': 'own-app',
  'POST /v1/modules/setup': 'own-app',
  'POST /v1/modules/test': 'own-app',
  'GET /v1/channel': 'own-channel',
  'POST /v1/channel/stop': 'own-channel',
  'POST /v1/conversations': 'own-channel',
  'POST /v1/portal/errors': 'any',
  'GET /v1/apps/<slug>/api/*': 'own-app',
  'POST /v1/apps/<slug>/api/*': 'own-app',
  'PATCH /v1/apps/<slug>/api/*': 'own-app',
  'DELETE /v1/apps/<slug>/api/*': 'own-app',
};

/** What a session key is refused, which the local key may use or the daemon serves to others. */
const REFUSED = ['POST /v1/channel/space', 'POST /v1/channel/files', 'GET /v1/channel/files/<id>'];

/** The local key's table as it was before part 2, row for row. */
const LOCAL_TABLE = {
  ...SESSION_TABLE,
  'POST /v1/channel/space': 'files',
  'POST /v1/channel/files': 'files',
  'GET /v1/channel/files/<id>': 'files',
};

describe('SESSION_KEY_ROUTES', () => {
  it('is the table of the plan, and nothing else', () => {
    expect(SESSION_KEY_ROUTES).toEqual(SESSION_TABLE);
  });

  it('names no file route, which a session key is refused', () => {
    REFUSED.forEach((route) => {
      expect(Object.hasOwn(SESSION_KEY_ROUTES, route), route).toBe(false);
      expect(admits(session, route), route).toBe(false);
      expect(admits(relayKey, route), route).toBe(false);
    });
  });

  it('holds each route to the scope the local table holds it to, and every route is the local table’s too', () => {
    Object.entries(SESSION_KEY_ROUTES).forEach(([route, scope]) => {
      expect(APP_KEY_ROUTES[route], route).toBe(scope);
    });
  });

  it('names the prefix routes as the local table does', () => {
    expect(APP_API_ROUTE).toBe('/v1/apps/<slug>/api/*');
    expect(RETURNED_FILE_ROUTE).toBe('/v1/channel/files/<id>');
    expect(
      Object.keys(SESSION_KEY_ROUTES)
        .filter((route) => route.endsWith(APP_API_ROUTE))
        .toSorted(byCodeUnit),
    ).toEqual([`DELETE ${APP_API_ROUTE}`, `GET ${APP_API_ROUTE}`, `PATCH ${APP_API_ROUTE}`, `POST ${APP_API_ROUTE}`]);
  });
});

describe('the local key’s table', () => {
  it('is as it was, row for row', () => {
    expect(APP_KEY_ROUTES).toEqual(LOCAL_TABLE);
  });
});

describe('admits', () => {
  it.each(Object.keys(SESSION_TABLE))('lets a session key, with an origin or without, use %s', (route) => {
    expect(admits(session, route)).toBe(true);
    expect(admits(relayKey, route)).toBe(true);
  });

  it.each(Object.keys(LOCAL_TABLE))('lets a local key use %s, as before', (route) => {
    expect(admits(local, route)).toBe(true);
  });

  it('chooses the table by whether the key carries a session, and by nothing else it carries', () => {
    expect(admits(local, 'POST /v1/channel/files')).toBe(true);
    expect(admits({ kind: 'app', key: { ...LOCAL, session: SESSION.session } }, 'POST /v1/channel/files')).toBe(false);
    expect(admits({ kind: 'app', key: { ...SESSION, session: undefined } }, 'POST /v1/channel/files')).toBe(true);
  });

  it.each([
    'POST /v1/apps/key',
    'POST /v1/apps/direct',
    'POST /v1/apps/proof',
    'POST /v1/apps/open',
    'GET /v1/nothing',
    'DELETE /v1/channel',
    'PATCH /v1/apps/run',
    'GET /agent/anything',
    'GET /',
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
    '',
  ])('refuses a session key %j, and a local key too', (route) => {
    expect(admits(session, route)).toBe(false);
    expect(admits(relayKey, route)).toBe(false);
    expect(admits(local, route)).toBe(false);
  });

  it('leaves the other callers as they were', () => {
    const control: Caller = { kind: 'control' };
    const relay: Caller = { kind: 'relay' };
    const opening: Caller = { kind: 'opening', traded: { secret: 'x', key: LOCAL } };
    expect(admits(control, 'POST /v1/licences')).toBe(true);
    expect(admits(control, 'POST /v1/apps/key')).toBe(false);
    expect(admits(relay, 'POST /v1/apps/run')).toBe(true);
    expect(admits(opening, 'POST /v1/apps/key')).toBe(true);
    expect(admits(opening, 'GET /v1/health')).toBe(false);
    expect(admits({ kind: 'static' }, 'GET /anything')).toBe(true);
    expect(admits({ kind: 'agent', token: 't' }, 'POST /agent/anything')).toBe(true);
  });
});

describe('what a session key names inside a route', () => {
  it('is its own application, channel and user, as a local key’s is', () => {
    expect(() => {
      ownApp(session, 'chat');
    }).not.toThrow();
    expect(() => {
      ownApp(session, 'notes');
    }).toThrow(Forbidden);
    expect(() => {
      ownChannel(session, 'app-chat');
    }).not.toThrow();
    expect(() => {
      ownChannel(session, 'app-notes');
    }).toThrow(Forbidden);
    expect(ownUser(session, undefined)).toBe('alice');
    expect(ownUser(session, 'alice')).toBe('alice');
    expect(() => ownUser(session, 'bob')).toThrow(Forbidden);
  });
});

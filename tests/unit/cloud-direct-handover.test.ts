// The relay's hand-over of the website's direct path (docs/plans/chat.md, design 5.8a steps 2 and 4; Part 2, T11; S3, N2,
// N9, R131, R183, R193): `POST /v1/apps/direct {app}`, answered by the relay itself inside the sealed session, with this
// daemon's port, a one-time opening code tied to the binding's website origin, and a proof with its secret. Real
// `SessionKeys` and `DirectProofs` behind it; the session is the relay's (its sid, account and role), never one a page
// names. What these tests hold it to: the answer's exact five fields; the code trades only at the binding's origin, for
// the person the session is (the store's `userOfSession`), and the proof answers under the secret given; an application
// without an API is `no_api` for both roles and makes nothing; no binding is `switch_off`; a second hand-over replaces
// the code and the proof and leaves the live page key; a body of any other shape is `bad_request`; no log line holds the
// code, the proof or the secret. Time and randomness come in from outside; no test waits.

import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DirectProofs, answerOf } from '../../src/daemon/apps/direct-proof.js';
import { SessionKeys } from '../../src/daemon/apps/session-keys.js';
import type { ApiSession } from '../../src/daemon/cloud/api-frames.js';
import type { DaemonResponse } from '../../src/daemon/cloud/api-out.js';
import { HAND_OVER_ROUTE, handOverRoute } from '../../src/daemon/cloud/direct-handover.js';
import { sharedUserOf } from '../../src/shared/shared-user.js';
import { RecordingLogger } from '../helpers/fakes.js';

const PORT = 50_123;
const ORIGIN = 'https://test.simplyautonomous.ai';
const LOGIN_USER = 'mac-user';
/** A session's id is 32 hex digits, an account's `cal` 40, a challenge 64 (32 pairs). */
const SID_DIGITS = 32;
const CAL_DIGITS = 40;
const CHALLENGE_PAIRS = 32;
const OWNER: ApiSession = { sid: 'a'.repeat(SID_DIGITS), cal: '1'.repeat(CAL_DIGITS), role: 'owner' };
const OPERATOR: ApiSession = { sid: 'b'.repeat(SID_DIGITS), cal: '2'.repeat(CAL_DIGITS), role: 'operator' };
const CHALLENGE = '5c'.repeat(CHALLENGE_PAIRS);
const START_MS = 1_000_000;
/** A code's life (keys.ts OPENING_CODE_MS), and the wait a busy page is told: written out, not imported. */
const CODE_LIFE_MS = 60_000;
const BUSY_WAIT_MS = 2_000;
const NOT_A_STRING = 7;
/** A code and a secret: 64 lowercase hex digits; matches `a1` x32, rejects `A1` x32 (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24). */
const HEX_64 = /^[0-9a-f]{64}$/;
/** A proof: 32 lowercase hex digits; matches `a1` x16, rejects `a1` x32 (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24). */
const HEX_32 = /^[0-9a-f]{32}$/;
const WITH_API = new Set(['counter', 'notes']);
const OK = 200;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const BUSY = 429;
const UNAVAILABLE = 503;

interface Setup {
  readonly keys: SessionKeys;
  readonly proofs: DirectProofs;
  readonly logger: RecordingLogger;
  readonly site: { current: string | undefined };
  readonly route: ReturnType<typeof handOverRoute>;
  readonly clock: { now: number };
}

function setup(): Setup {
  const clock = { now: START_MS };
  const keys = new SessionKeys({
    now: () => clock.now,
    random: (bytes) => randomBytes(bytes),
    setTimer: () => () => undefined,
    onError: (error) => {
      throw error;
    },
    hasApi: (slug) => WITH_API.has(slug),
    loginUser: LOGIN_USER,
  });
  const proofs = new DirectProofs({ now: () => clock.now, random: (bytes) => randomBytes(bytes) });
  const logger = new RecordingLogger();
  const site: { current: string | undefined } = { current: ORIGIN };
  const route = handOverRoute({ port: () => PORT, site, codes: keys, proofs, logger });
  return { keys, proofs, logger, site, route, clock };
}

/** The route's answer to `session` asking with `body`: its status, head and text. */
async function ask(
  s: Setup,
  session: ApiSession,
  body: Readonly<Record<string, unknown>> | undefined,
): Promise<{ readonly status: number; readonly head: Readonly<Record<string, string>>; readonly text: string }> {
  const response: DaemonResponse = await s.route({ session, body, signal: new AbortController().signal });
  if (!('text' in response)) throw new Error('the hand-over answered with a stream');
  return response;
}

interface HandOver {
  readonly port: number;
  readonly code: string;
  readonly proof: string;
  readonly secret: string;
  readonly expiresInMs: number;
}

async function handedOver(s: Setup, session: ApiSession, app = 'counter'): Promise<HandOver> {
  const answer = await ask(s, session, { app });
  expect(answer.status).toBe(OK);
  return JSON.parse(answer.text) as HandOver;
}

describe('the route the relay answers itself', () => {
  it('is POST /v1/apps/direct', () => {
    expect(HAND_OVER_ROUTE).toBe('POST /v1/apps/direct');
  });
});

describe('a hand-over (design 5.8a steps 2 and 4)', () => {
  it('answers exactly the port, a code, a proof, its secret and 60,000 ms, in that order, as JSON that is not stored', async () => {
    const s = setup();
    const answer = await ask(s, OWNER, { app: 'counter' });
    expect(answer.status).toBe(OK);
    expect(answer.head).toEqual({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    const fields = JSON.parse(answer.text) as Record<string, unknown>;
    expect(Object.keys(fields)).toEqual(['port', 'code', 'proof', 'secret', 'expiresInMs']);
    expect(fields['port']).toBe(PORT);
    expect(fields['code']).toMatch(HEX_64);
    expect(fields['proof']).toMatch(HEX_32);
    expect(fields['secret']).toMatch(HEX_64);
    expect(fields['expiresInMs']).toBe(CODE_LIFE_MS);
    expect(s.keys.counts()).toEqual({ keys: 0, codes: 1 });
    expect(s.proofs.count()).toBe(1);
  });

  it.each([
    ['the owner', OWNER, LOGIN_USER],
    ['a shared person', OPERATOR, sharedUserOf(OPERATOR.cal)],
  ])(
    "gives %s a code that trades only at the binding's origin, for the person the session is, and a proof answered under its secret",
    async (_who, session, user) => {
      const s = setup();
      const given = await handedOver(s, session);
      expect(s.keys.trade(given.code, 'https://example.org')).toMatchObject({ ok: false, code: 'invalid' });
      const again = await handedOver(s, session);
      const traded = s.keys.trade(again.code, ORIGIN);
      expect(traded).toMatchObject({
        ok: true,
        key: { slug: 'counter', user, session: { sid: session.sid, cal: session.cal, origin: ORIGIN } },
      });
      expect(s.proofs.answer({ proof: again.proof, challenge: CHALLENGE, origin: ORIGIN, port: PORT })).toEqual({
        kind: 'answer',
        answer: answerOf(again.secret, again.proof, CHALLENGE, ORIGIN, PORT),
      });
    },
  );

  it('ties the code to the origin the binding has now, read at each hand-over, never one the page names', async () => {
    const s = setup();
    s.site.current = 'https://simplyautonomous.ai';
    const given = await handedOver(s, OWNER);
    expect(s.keys.trade(given.code, 'https://simplyautonomous.ai')).toMatchObject({ ok: true });
    expect(await ask(s, OWNER, { app: 'counter', origin: 'https://example.org' })).toMatchObject({
      status: BAD_REQUEST,
    });
  });

  it('replaces the code and the proof at a second hand-over, and leaves the page key already traded', async () => {
    const s = setup();
    const first = await handedOver(s, OWNER);
    const traded = s.keys.trade(first.code, ORIGIN);
    if (!traded.ok) throw new Error('the first code did not trade');
    const second = await handedOver(s, OWNER);
    const third = await handedOver(s, OWNER);
    expect(s.keys.trade(second.code, ORIGIN)).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.proofs.answer({ proof: second.proof, challenge: CHALLENGE, origin: ORIGIN, port: PORT })).not.toEqual({
      kind: 'answer',
      answer: answerOf(second.secret, second.proof, CHALLENGE, ORIGIN, PORT),
    });
    expect(s.proofs.answer({ proof: third.proof, challenge: CHALLENGE, origin: ORIGIN, port: PORT })).toEqual({
      kind: 'answer',
      answer: answerOf(third.secret, third.proof, CHALLENGE, ORIGIN, PORT),
    });
    expect(s.keys.find(traded.secret)?.id).toBe(traded.key.id);
    expect(s.keys.counts()).toEqual({ keys: 1, codes: 1 });
    expect(s.proofs.count()).toBe(1);
  });
});

describe('what a hand-over is refused (N2, N9)', () => {
  /** The failure of an answer that is one, as ApiOut reads it: marked, and in design 5.11's form. */
  function failureOf(answer: { readonly head: Readonly<Record<string, string>>; readonly text: string }): unknown {
    expect(answer.head['asha-failure']).toBe('1');
    return JSON.parse(answer.text);
  }

  it.each([OWNER, OPERATOR])(
    'refuses an application without an API, or none, as no_api, for each role, making no code and no proof',
    async (session) => {
      const s = setup();
      const answers = await Promise.all(
        ['image-generation', 'nothing-here', 'NOT A NAME'].map((app) => ask(s, session, { app })),
      );
      answers.forEach((answer) => {
        expect(answer.status).toBe(NOT_FOUND);
        expect(failureOf(answer)).toEqual({
          code: 'no_api',
          message:
            "The application serves no API; whoever made the application can find out why in the server's own log.",
          retryable: false,
        });
      });
      expect(s.keys.counts()).toEqual({ keys: 0, codes: 0 });
      expect(s.proofs.count()).toBe(0);
    },
  );

  it.each(['', 'NOT A NAME', '../counter'])(
    "refuses %j as no_api before the store is asked (the review's P6)",
    async (app) => {
      const s = setup();
      const asked: string[] = [];
      const route = handOverRoute({
        port: () => PORT,
        site: s.site,
        codes: {
          openingCode: (binding, slug) => {
            asked.push(slug);
            return s.keys.openingCode(binding, slug);
          },
        },
        proofs: s.proofs,
        logger: s.logger,
      });
      const answer = await route({ session: OWNER, body: { app }, signal: new AbortController().signal });
      if (!('text' in answer)) throw new Error('the hand-over answered with a stream');
      expect([answer.status, (JSON.parse(answer.text) as { code: string }).code, asked]).toEqual([
        NOT_FOUND,
        'no_api',
        [],
      ]);
    },
  );

  it('refuses a server with no binding as switch_off, making nothing', async () => {
    const s = setup();
    s.site.current = undefined;
    const answer = await ask(s, OWNER, { app: 'counter' });
    expect(answer.status).toBe(UNAVAILABLE);
    expect(failureOf(answer)).toEqual({
      code: 'switch_off',
      message: "The website's access to this server is off; the owner can switch it on with asha --cloud.",
      retryable: false,
    });
    expect([s.keys.counts(), s.proofs.count()]).toEqual([{ keys: 0, codes: 0 }, 0]);
  });

  it.each([
    ['no body', undefined],
    ['no app', {}],
    ['an app that is no string', { app: NOT_A_STRING }],
    ['a field more', { app: 'counter', port: 1 }],
  ])('refuses %s as bad_request', async (_name, body) => {
    const s = setup();
    const answer = await ask(s, OWNER, body);
    expect(answer.status).toBe(BAD_REQUEST);
    expect(failureOf(answer)).toMatchObject({ code: 'bad_request', retryable: false });
    expect([s.keys.counts(), s.proofs.count()]).toEqual([{ keys: 0, codes: 0 }, 0]);
  });

  it('refuses a session that has ended as busy, retryable after 2 s, making nothing (the page asks once more, never in a loop)', async () => {
    const s = setup();
    s.keys.endSession(OWNER.sid);
    s.proofs.endSession(OWNER.sid);
    const answer = await ask(s, OWNER, { app: 'counter' });
    expect(answer.status).toBe(BUSY);
    expect(answer.head['retry-after']).toBe('2');
    expect(failureOf(answer)).toEqual({
      code: 'busy',
      message: 'Too many calls are in progress; try again in a moment.',
      retryable: true,
      retryAfterMs: BUSY_WAIT_MS,
    });
    expect([s.keys.counts(), s.proofs.count()]).toEqual([{ keys: 0, codes: 0 }, 0]);
  });
});

describe('what the hand-over logs', () => {
  it('names the account, the application and the outcome, and never the code, the proof or the secret', async () => {
    const s = setup();
    const given = await handedOver(s, OPERATOR);
    await ask(s, OWNER, { app: 'image-generation' });
    expect(s.logger.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.direct_handover',
        fields: { cal: OPERATOR.cal, app: 'counter', outcome: 'given' },
      },
      {
        level: 'info',
        event: 'cloud.direct_handover',
        fields: { cal: OWNER.cal, app: 'image-generation', outcome: 'no_api', reason: 'no_api' },
      },
    ]);
    const logged = JSON.stringify(s.logger.entries);
    [given.code, given.proof, given.secret].forEach((secret) => {
      expect(logged).not.toContain(secret);
    });
  });
});

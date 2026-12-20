// The host's checks of the cloud's signed notices and of the tab's relay token, and its four states (Cloud Connect 2,
// the web plan's R2, R15, R19, R38, R42; A8, A9, A20's notice clause). The notices and tokens are signed here as
// `infra`'s `lib/relay-token.ts` signs them (9cfc9df): RS256 over `base64url(header).base64url(claims)`, under a test
// RSA key made for this file.

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { newHostSessionKey } from '../../src/daemon/cloud/relay-crypto.js';
import {
  checkNotice,
  checkRelayTabToken,
  checkSessionProof,
  checkTabToken,
  noticeIat,
  relayKeys,
  type Own,
} from '../../src/daemon/cloud/relay-notice.js';
import { HOST_EVENTS, HOST_STATES, reported, transition } from '../../src/daemon/cloud/relay-state.js';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 });
const OTHER = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = KEY.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const KEYS = relayKeys([{ kid: 'k1', publicKey: PEM }]);
const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const IAT = NOW / 1000;
const OWN: Own = { stage: 'beta', acct: 'a1'.repeat(20), hst: '0f'.repeat(16) };
const SID = '5e'.repeat(16);
const CAL = 'ca'.repeat(20);
const JTI = '77'.repeat(16);
const TPK = newHostSessionKey().publicKey.toString('base64url');

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

function compact(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  key: typeof KEY.privateKey = KEY.privateKey,
): string {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(key).toString('base64url')}`;
}

const NOTICE_HEADER = { alg: 'RS256', typ: 'sa-relay-notice+jwt', kid: 'k1' };
const TOKEN_HEADER = { alg: 'RS256', typ: 'sa-relay+jwt', kid: 'k1' };
const BASE = { aud: 'sa-relay-notice', stg: 'beta', acct: OWN.acct, hst: OWN.hst, iat: IAT, exp: IAT + 30, jti: JTI };
const RING = { ...BASE, knd: 'ring', sid: SID, cal: CAL, srol: 'owner', tpk: TPK };

describe('a doorbell notice (R38, R42)', () => {
  it('is read when signed, of its type, audience and stage, unexpired and for this host', () => {
    expect(checkNotice(compact(NOTICE_HEADER, RING), KEYS, OWN, NOW)).toEqual({
      knd: 'ring',
      jti: JTI,
      sid: SID,
      cal: CAL,
      srol: 'owner',
      tpk: Buffer.from(TPK, 'base64url'),
      exp: IAT + 30,
    });
    expect(checkNotice(compact(NOTICE_HEADER, { ...RING, spur: 'inference' }), KEYS, OWN, NOW)).toEqual({
      knd: 'ring',
      jti: JTI,
      sid: SID,
      cal: CAL,
      srol: 'owner',
      tpk: Buffer.from(TPK, 'base64url'),
      exp: IAT + 30,
      spur: 'inference',
    });
    expect(checkNotice(compact(NOTICE_HEADER, { ...BASE, knd: 'end', scp: 'all' }), KEYS, OWN, NOW)).toEqual({
      knd: 'end',
      jti: JTI,
      exp: IAT + 30,
      scp: 'all',
    });
    expect(
      checkNotice(compact(NOTICE_HEADER, { ...BASE, knd: 'end', scp: 'cal', cal: CAL }), KEYS, OWN, NOW),
    ).toMatchObject({ scp: 'cal', cal: CAL });
    expect(
      checkNotice(compact(NOTICE_HEADER, { ...BASE, knd: 'end', scp: 'sid', sid: SID }), KEYS, OWN, NOW),
    ).toMatchObject({ scp: 'sid', sid: SID });
  });

  it.each([
    ['unsigned', `${b64({ alg: 'none', typ: 'sa-relay-notice+jwt', kid: 'k1' })}.${b64(RING)}.`, 'wrong-type'],
    ['unsigned, with the right header and an empty signature', `${b64(NOTICE_HEADER)}.${b64(RING)}.`, 'malformed'],
    ['signed by another key', compact(NOTICE_HEADER, RING, OTHER.privateKey), 'bad-signature'],
    ['of an unknown key id', compact({ ...NOTICE_HEADER, kid: 'k2' }, RING), 'unknown-key'],
    ['of the relay token type', compact(TOKEN_HEADER, RING), 'wrong-type'],
    ['with a jwk header', compact({ ...NOTICE_HEADER, jwk: {} }, RING), 'malformed'],
    ['of another audience', compact(NOTICE_HEADER, { ...RING, aud: 'sa-relay' }), 'wrong-audience'],
    ['of another stage', compact(NOTICE_HEADER, { ...RING, stg: 'prod' }), 'wrong-stage'],
    ['expired', compact(NOTICE_HEADER, { ...RING, iat: IAT - 36, exp: IAT - 6 }), 'expired'],
    ['issued in the future', compact(NOTICE_HEADER, { ...RING, iat: IAT + 6, exp: IAT + 36 }), 'bad-claims'],
    ['living longer than 30 seconds', compact(NOTICE_HEADER, { ...RING, exp: IAT + 31 }), 'bad-claims'],
    ['for another acct', compact(NOTICE_HEADER, { ...RING, acct: 'b2'.repeat(20) }), 'not-mine'],
    ['for another hst', compact(NOTICE_HEADER, { ...RING, hst: '1f'.repeat(16) }), 'not-mine'],
    ['with an extra claim', compact(NOTICE_HEADER, { ...RING, extra: 1 }), 'bad-claims'],
    [
      'with a tab key off the curve',
      compact(NOTICE_HEADER, { ...RING, tpk: Buffer.alloc(65, 4).toString('base64url') }),
      'bad-claims',
    ],
    ['of a role that is not a word', compact(NOTICE_HEADER, { ...RING, srol: 'Owner' }), 'bad-claims'],
    ['with a spur that is not inference (CC6 R34)', compact(NOTICE_HEADER, { ...RING, spur: 'console' }), 'bad-claims'],
    ['with a spur that is not a string (CC6 R34)', compact(NOTICE_HEADER, { ...RING, spur: true }), 'bad-claims'],
    ['of the kind ping', compact(NOTICE_HEADER, { ...BASE, knd: 'ping' }), 'bad-claims'],
    ['an end of no scope', compact(NOTICE_HEADER, { ...BASE, knd: 'end', scp: 'one' }), 'bad-claims'],
    [
      'an end of scope all with a cal',
      compact(NOTICE_HEADER, { ...BASE, knd: 'end', scp: 'all', cal: CAL }),
      'bad-claims',
    ],
    ['two segments', 'a.b', 'malformed'],
    ['not a string', 42, 'malformed'],
  ])('is refused when %s', (_name, notice, problem) => {
    expect(checkNotice(notice, KEYS, OWN, NOW)).toEqual({ problem });
  });

  it("reads a later project's role, which the session manager decides on (R16)", () => {
    expect(checkNotice(compact(NOTICE_HEADER, { ...RING, srol: 'viewer' }), KEYS, OWN, NOW)).toMatchObject({
      srol: 'viewer',
    });
  });

  it("gives a checked notice's iat back from its exp, which carries it (CC5's R44)", () => {
    const notice = checkNotice(compact(NOTICE_HEADER, RING), KEYS, OWN, NOW);
    if ('problem' in notice) throw new Error(notice.problem);
    expect(noticeIat(notice)).toBe(IAT);
  });

  it('allows five seconds of skew at its expiry', () => {
    const notice = compact(NOTICE_HEADER, { ...RING, iat: IAT - 34, exp: IAT - 4 });
    expect(checkNotice(notice, KEYS, OWN, NOW)).toMatchObject({ knd: 'ring' });
    expect(checkNotice(notice, KEYS, OWN, NOW + 1_000)).toEqual({ problem: 'expired' });
  });
});

describe('the key list the mint gives', () => {
  it('refuses a key that is not RSA of 2,048 bits or more', () => {
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
    expect(() => relayKeys([{ kid: 's', publicKey: small.toString() }])).toThrow('the relay public key s is not');
    expect(() => relayKeys([{ kid: 'e', publicKey: ec.toString() }])).toThrow('the relay public key e is not');
    expect([...relayKeys([{ kid: 'k1', publicKey: PEM }]).keys()]).toEqual(['k1']);
  });
});

describe("the tab's relay token, in open and each heartbeat (R19)", () => {
  const SESSION = { ...OWN, sid: SID, cal: CAL };
  const TAB = {
    aud: 'sa-relay',
    rol: 'tab',
    acct: OWN.acct,
    hst: OWN.hst,
    stg: 'beta',
    iat: IAT,
    exp: IAT + 300,
    sid: SID,
    cal: CAL,
  };

  it("is accepted for this session, its expiry returned, and a test account's 20-second token too", () => {
    expect(checkTabToken(compact(TOKEN_HEADER, TAB), KEYS, SESSION, NOW)).toEqual({ exp: IAT + 300 });
    expect(checkTabToken(compact(TOKEN_HEADER, { ...TAB, exp: IAT + 20 }), KEYS, SESSION, NOW)).toEqual({
      exp: IAT + 20,
    });
  });

  it.each([
    ['expired', { ...TAB, iat: IAT - 306, exp: IAT - 6 }, 'expired'],
    ['for another session', { ...TAB, sid: '6e'.repeat(16) }, 'not-mine'],
    ['for another caller', { ...TAB, cal: 'cb'.repeat(20) }, 'not-mine'],
    ['for another host', { ...TAB, hst: '1f'.repeat(16) }, 'not-mine'],
    [
      'a host token',
      { aud: 'sa-relay', rol: 'host', acct: OWN.acct, hst: OWN.hst, stg: 'beta', iat: IAT, exp: IAT + 300 },
      'bad-claims',
    ],
    ['of another stage', { ...TAB, stg: 'prod' }, 'wrong-stage'],
    ['living past 300 seconds', { ...TAB, exp: IAT + 301 }, 'bad-claims'],
    ['of the notice audience', { ...TAB, aud: 'sa-relay-notice' }, 'wrong-audience'],
  ])('is refused when %s', (_name, claims, problem) => {
    expect(checkTabToken(compact(TOKEN_HEADER, claims), KEYS, SESSION, NOW)).toEqual({ problem });
  });

  it('refuses a notice presented as a token, and a token presented as a notice', () => {
    expect(checkTabToken(compact(NOTICE_HEADER, RING), KEYS, SESSION, NOW)).toEqual({ problem: 'wrong-type' });
    expect(checkNotice(compact(TOKEN_HEADER, TAB), KEYS, OWN, NOW)).toEqual({ problem: 'wrong-type' });
  });
});

// The security review's M1 (2026-11-30): the tab shows the host a proof of its session, never AppSync's credential.
describe("the tab's session proof, in open and each heartbeat (R19, M1)", () => {
  const SESSION = { ...OWN, sid: SID, cal: CAL };
  const PROOF_HEADER = { alg: 'RS256', typ: 'sa-relay-proof+jwt', kid: 'k1' };
  const PROOF = {
    aud: 'sa-relay-proof',
    acct: OWN.acct,
    hst: OWN.hst,
    sid: SID,
    cal: CAL,
    stg: 'beta',
    iat: IAT,
    exp: IAT + 300,
  };
  const TAB = { ...PROOF, aud: 'sa-relay', rol: 'tab' };

  it("is accepted for this session, its expiry returned, and a test account's 20-second proof too", () => {
    expect(checkSessionProof(compact(PROOF_HEADER, PROOF), KEYS, SESSION, NOW)).toEqual({ exp: IAT + 300 });
    expect(checkSessionProof(compact(PROOF_HEADER, { ...PROOF, exp: IAT + 20 }), KEYS, SESSION, NOW)).toEqual({
      exp: IAT + 20,
    });
  });

  it.each([
    ['expired', { ...PROOF, iat: IAT - 306, exp: IAT - 6 }, 'expired'],
    ['for another session', { ...PROOF, sid: '6e'.repeat(16) }, 'not-mine'],
    ['for another caller', { ...PROOF, cal: 'cb'.repeat(20) }, 'not-mine'],
    ['for another host', { ...PROOF, hst: '1f'.repeat(16) }, 'not-mine'],
    ['for another account', { ...PROOF, acct: 'a2'.repeat(20) }, 'not-mine'],
    ['of another stage', { ...PROOF, stg: 'prod' }, 'wrong-stage'],
    ['living past 300 seconds', { ...PROOF, exp: IAT + 301 }, 'bad-claims'],
    ['of the relay audience', { ...PROOF, aud: 'sa-relay' }, 'wrong-audience'],
    ['carrying a role', { ...PROOF, rol: 'tab' }, 'bad-claims'],
    ['missing its cal', { ...PROOF, cal: undefined }, 'bad-claims'],
  ])('is refused when %s', (_name, claims, problem) => {
    expect(checkSessionProof(compact(PROOF_HEADER, claims), KEYS, SESSION, NOW)).toEqual({ problem });
  });

  it('refuses a relay token or a notice presented as a proof, and a proof presented as either', () => {
    expect(checkSessionProof(compact(TOKEN_HEADER, TAB), KEYS, SESSION, NOW)).toEqual({ problem: 'wrong-type' });
    expect(checkSessionProof(compact(NOTICE_HEADER, RING), KEYS, SESSION, NOW)).toEqual({ problem: 'wrong-type' });
    expect(checkRelayTabToken(compact(PROOF_HEADER, PROOF), KEYS, SESSION, NOW)).toEqual({ problem: 'wrong-type' });
    expect(checkNotice(compact(PROOF_HEADER, PROOF), KEYS, OWN, NOW)).toEqual({ problem: 'wrong-type' });
  });

  it("checkTabToken, the session manager's check, takes a proof, and until every tab sends one a tab's relay token (D316), and nothing else", () => {
    expect(checkTabToken(compact(PROOF_HEADER, PROOF), KEYS, SESSION, NOW)).toEqual({ exp: IAT + 300 });
    expect(checkTabToken(compact(TOKEN_HEADER, TAB), KEYS, SESSION, NOW)).toEqual({ exp: IAT + 300 });
    expect(checkTabToken(compact(PROOF_HEADER, { ...PROOF, sid: '6e'.repeat(16) }), KEYS, SESSION, NOW)).toEqual({
      problem: 'not-mine',
    });
    expect(checkTabToken(compact(NOTICE_HEADER, RING), KEYS, SESSION, NOW)).toEqual({ problem: 'wrong-type' });
    expect(checkTabToken('garbage', KEYS, SESSION, NOW)).toEqual({ problem: 'malformed' });
  });
});

describe('the four states (R15, R22)', () => {
  const EXPECTED: Record<string, string> = {
    'unbound bound': 'standing_by open_doorbell,checkin',
    'off live_on': 'standing_by open_doorbell,checkin',
    'off token_refused': 'unbound checkin',
    'standing_by ring': 'in_session open_session',
    'standing_by live_off': 'off close_doorbell,checkin',
    'standing_by token_refused': 'unbound close_doorbell,checkin',
    'in_session ring': 'in_session open_session',
    'in_session sessions_closed': 'standing_by ',
    'in_session end_all': 'standing_by close_sessions',
    'in_session live_off': 'off close_sessions,close_doorbell,checkin',
    'in_session token_refused': 'unbound close_sessions,close_doorbell,checkin',
  };

  it('cover every (state, event) pair: the table above, and every other pair changes nothing', () => {
    const pairs = HOST_STATES.flatMap((state) => HOST_EVENTS.map((event) => [state, event] as const));
    expect(pairs).toHaveLength(28);
    for (const [state, event] of pairs) {
      const next = transition(state, event);
      expect(`${next.state} ${next.actions.join(',')}`).toBe(EXPECTED[`${state} ${event}`] ?? `${state} `);
    }
  });

  it('report listening while the doorbell is the state, off when live is off, and nothing unbound', () => {
    expect(HOST_STATES.map(reported)).toEqual([undefined, 'off', 'listening', 'listening']);
  });
});

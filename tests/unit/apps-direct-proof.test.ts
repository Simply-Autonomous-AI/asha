// Chat part 2 (docs/plans/chat.md, design 5.8a): how the daemon proves to a
// page that it is the same server, before the page sends it anything secret. `answerOf` is the one rule, held to a
// file of vectors the website's own code is held to as well; `DirectProofs` keeps one proof and secret for each
// session and application until the session ends, answers a challenge for a proof it does not know in the same shape
// and with the same work, and answers at most 60 asks a minute for each proof it knows and 60 more for every ask that
// names none it knows. What these tests hold it to: every field of the
// message changes the answer; a refused input is refused before any work and without naming a secret; an unknown proof,
// an ended session's proof and a replaced one cannot be told from a live one, by the answer or by the work done; a
// secret is held only inside a key object and appears in no field, no JSON form, no inspection and no error; one
// session cannot take another's share of the proofs. Time and randomness come in from outside; no test waits.

import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { MAX_PROOFS, PROOFS_PER_SESSION, DirectProofs, answerOf } from '../../src/daemon/apps/direct-proof.js';
import { SESSIONS, SLUGS_PER_SESSION } from '../../src/daemon/apps/session-keys.js';
import { present } from '../../src/shared/assert-present.js';
import { drawing } from '../helpers/fakes.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { heldStrings } from '../helpers/held-strings.js';

/** How many times the code under test asked node:crypto for a hash and for an HMAC. */
const work = vi.hoisted(() => ({ hashes: 0, hmacs: 0 }));

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      work.hashes += 1;
      return actual.createHash(...args);
    },
    createHmac: (...args: Parameters<typeof actual.createHmac>) => {
      work.hmacs += 1;
      return actual.createHmac(...args);
    },
  };
});

interface Case {
  readonly name: string;
  readonly secret: string;
  readonly proof: string;
  readonly challenge: string;
  readonly origin: string;
  readonly port: number;
  readonly messageHex: string;
  readonly answer: string;
}

interface Refused {
  readonly name: string;
  readonly secret: unknown;
  readonly proof: unknown;
  readonly challenge: unknown;
  readonly origin: unknown;
  readonly port: unknown;
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'direct-proof-vectors.json'), 'utf8'),
) as { readonly cases: readonly Case[]; readonly refused: readonly Refused[] };

/** An arbitrary start for the clock, in milliseconds. */
const START = 1_800_000_000_000;
const MINUTE_MS = 60_000;
const ASKS_PER_MINUTE = 60;
const ORIGIN = 'https://beta.example.org';
const PORT = 49_152;
const SECRET_BYTES = 32;
const PROOF_BYTES = 16;
const SID_LENGTH = 32;
const FORTY = 40;
const FLOOD = 500;
const LAST_OF_FIVE = 4;
const TWO = 2;
/** Hex digits to a byte, the bits that turn one random source into another, and ports one over the top and in pieces. */
const HEX_PER_BYTE = 2;
const FLIP_BITS = 0x5a;
const PORT_ONE_TOO_HIGH = 65_536;
const FRACTIONAL_PORT = 1.5;

/**
 * A secret or a challenge: exactly 64 lowercase hex digits. Matches `a1` repeated 32 times; rejects `A1` repeated 32
 * times and `a1` repeated 31 times.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_64 = /^[0-9a-f]{64}$/;
/**
 * A proof: exactly 32 lowercase hex digits. Matches `a1` repeated 16 times; rejects a secret's 64 digits.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_32 = /^[0-9a-f]{32}$/;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const sid = (name: string): string => sha256(`session ${name}`).slice(0, SID_LENGTH);
const challengeOf = (name: string): string => sha256(`challenge ${name}`);

/** The answer by the rule written out again, with no help from the code under test. */
function expectedAnswer(secret: string, proof: string, challenge: string, origin: string, port: number): string {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`asha-direct-proof/1\n${proof}\n${challenge}\n${origin}\n${String(port)}`, 'utf8')
    .digest('hex');
}

const NAMES = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'owner'];
const OWNER = NAMES.at(-1) ?? 'owner';
const GREEDY = NAMES[0] ?? 'alice';
const OTHERS = NAMES.slice(1, -1);
const NINTH = 'ninth';
const SLUGS = Array.from({ length: SLUGS_PER_SESSION }, (_, index) => `app-${String(index)}`);

/** A store over a clock the test moves and a random source of distinct bytes; `during.draw` runs inside each draw. */
function world(): {
  readonly proofs: DirectProofs;
  readonly drawn: number[];
  readonly during: { draw?: () => void };
  sleepTo: (offset: number) => void;
} {
  let time = START;
  let counter = 0;
  const drawn: number[] = [];
  const during: { draw?: () => void } = {};
  const proofs = new DirectProofs({
    now: () => time,
    random: (bytes) => {
      drawn.push(bytes);
      counter += 1;
      during.draw?.();
      return createHash('sha256')
        .update(`draw ${String(counter)}`)
        .digest()
        .subarray(0, bytes);
    },
  });
  return {
    proofs,
    drawn,
    during,
    sleepTo: (offset) => {
      time = START + offset;
    },
  };
}

type World = ReturnType<typeof world>;

/** A proof and secret for the session `name` and application, which the test requires to be made. */
function issued(w: World, name: string, slug = 'chat'): { proof: string; secret: string } {
  const result = w.proofs.issue(sid(name), slug);
  if (!result.ok) throw new Error(`the proof was refused: ${result.code}`);
  return result;
}

/** The daemon's answer to a challenge, which the test requires to be one. */
function answered(w: World, proof: string, challenge: string, origin = ORIGIN, port = PORT): string {
  const result = w.proofs.answer({ proof, challenge, origin, port });
  if (result.kind !== 'answer') throw new Error(`no answer was given: ${result.kind}`);
  return result.answer;
}

/** What `fn` costs in calls of node:crypto's hash and HMAC. */
function costOf(fn: () => unknown): { hashes: number; hmacs: number } {
  work.hashes = 0;
  work.hmacs = 0;
  fn();
  return { hashes: work.hashes, hmacs: work.hmacs };
}

describe('the vectors file', () => {
  it('varies each field of the message alone, so a website that ignores one fails', () => {
    const [base, ...others] = VECTORS.cases;
    if (base === undefined) throw new Error('the vectors file has no base case');
    const fields = ['secret', 'proof', 'challenge', 'origin', 'port'] as const;
    fields.forEach((field) => {
      const alone = others.filter((each) =>
        fields.every((other) => (other === field ? each[other] !== base[other] : each[other] === base[other])),
      );
      expect(alone.length, field).toBeGreaterThan(0);
    });
  });

  it('holds answers that are all different, 64 hex digits each', () => {
    const answers = VECTORS.cases.map((each) => each.answer);
    answers.forEach((each) => {
      expect(each).toMatch(HEX_64);
    });
    expect(new Set(answers).size).toBe(answers.length);
  });
});

describe('answerOf', () => {
  it.each(VECTORS.cases.map((each) => [each.name, each] as const))('reproduces the vector: %s', (_name, each) => {
    const message = `asha-direct-proof/1\n${each.proof}\n${each.challenge}\n${each.origin}\n${String(each.port)}`;
    expect(Buffer.from(message, 'utf8').toString('hex')).toBe(each.messageHex);
    expect(
      createHmac('sha256', Buffer.from(each.secret, 'hex')).update(Buffer.from(each.messageHex, 'hex')).digest('hex'),
    ).toBe(each.answer);
    expect(answerOf(each.secret, each.proof, each.challenge, each.origin, each.port)).toBe(each.answer);
  });

  it.each(VECTORS.refused.map((each) => [each.name, each] as const))(
    'refuses before any work, naming no value: %s',
    (_name, each) => {
      let message = '';
      const cost = costOf(() => {
        try {
          answerOf(
            each.secret as string,
            each.proof as string,
            each.challenge as string,
            each.origin as string,
            each.port as number,
          );
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
      });
      expect(message).not.toBe('');
      expect(cost).toEqual({ hashes: 0, hmacs: 0 });
      [each.secret, each.proof, each.challenge].forEach((value) => {
        expect(message).not.toContain(String(value));
      });
    },
  );

  it('throws a RangeError for a refused input', () => {
    const [base] = VECTORS.cases;
    if (base === undefined) throw new Error('the vectors file has no base case');
    expect(() => answerOf('00', base.proof, base.challenge, base.origin, base.port)).toThrow(RangeError);
  });
});

describe('issue', () => {
  it('gives a proof of 32 hex from 16 random bytes and a secret of 64 hex from 32, once, and draws the unknown key first', () => {
    const w = world();
    const { proof, secret } = issued(w, 'alice');
    expect(proof).toMatch(HEX_32);
    expect(secret).toMatch(HEX_64);
    expect(w.drawn).toEqual([SECRET_BYTES, PROOF_BYTES, SECRET_BYTES]);
    expect(w.proofs.count()).toBe(1);
  });

  it('answers a challenge as answerOf and the rule written out again do, for the proof it issued', () => {
    const w = world();
    const { proof, secret } = issued(w, 'alice');
    const challenge = challengeOf('one');
    const answer = answered(w, proof, challenge);
    expect(answer).toBe(expectedAnswer(secret, proof, challenge, ORIGIN, PORT));
    expect(answer).toBe(answerOf(secret, proof, challenge, ORIGIN, PORT));
  });

  it('is bound to the origin and the port the ask names: another of either gives another answer', () => {
    const w = world();
    const { proof, secret } = issued(w, 'alice');
    const challenge = challengeOf('one');
    expect(answered(w, proof, challenge, 'https://example.org')).toBe(
      expectedAnswer(secret, proof, challenge, 'https://example.org', PORT),
    );
    expect(answered(w, proof, challenge, ORIGIN, PORT + 1)).toBe(
      expectedAnswer(secret, proof, challenge, ORIGIN, PORT + 1),
    );
    expect(answered(w, proof, challenge, ORIGIN, PORT + 1)).not.toBe(answered(w, proof, challenge));
  });

  it('is one a session and application: a second ask replaces the first, whose proof then answers as an unknown one', () => {
    const w = world();
    const first = issued(w, 'alice');
    const other = issued(w, 'alice', 'notes');
    const second = issued(w, 'alice');
    const challenge = challengeOf('one');
    expect(w.proofs.count()).toBe(2);
    expect(answered(w, second.proof, challenge)).toBe(
      expectedAnswer(second.secret, second.proof, challenge, ORIGIN, PORT),
    );
    expect(answered(w, other.proof, challenge)).toBe(
      expectedAnswer(other.secret, other.proof, challenge, ORIGIN, PORT),
    );
    expect(answered(w, first.proof, challenge)).not.toBe(
      expectedAnswer(first.secret, first.proof, challenge, ORIGIN, PORT),
    );
  });

  it.each([
    ['a session id that is not 32 lowercase hex', 'A'.repeat(SID_LENGTH), 'chat', 'session id'],
    ['an empty application', sid('alice'), '', 'application'],
  ])('throws for %s, naming no secret', (_what, session, slug, words) => {
    const w = world();
    expect(() => w.proofs.issue(session, slug)).toThrow(words);
    expect(w.drawn).toEqual([SECRET_BYTES]);
  });
});

describe('an unknown proof', () => {
  it('answers in the same shape as a known one, with the same work, and stably', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    const unknown = sha256('a proof nobody issued').slice(0, SID_LENGTH);
    const challenge = challengeOf('one');
    let known = '';
    let stranger = '';
    const knownCost = costOf(() => {
      known = answered(w, proof, challenge);
    });
    const unknownCost = costOf(() => {
      stranger = answered(w, unknown, challenge);
    });
    expect(known).toMatch(HEX_64);
    expect(stranger).toMatch(HEX_64);
    expect(unknownCost).toEqual(knownCost);
    expect(knownCost).toEqual({ hashes: 1, hmacs: 1 });
    expect(answered(w, unknown, challenge)).toBe(stranger);
    expect(answered(w, unknown, challengeOf('two'))).not.toBe(stranger);
  });

  it('answers under a key of the process’s own: another process gives another answer, and none a secret of an issued proof gives', () => {
    const first = world();
    const second = new DirectProofs({
      now: () => START,
      random: (bytes) =>
        Buffer.from(
          createHash('sha256')
            .update('another process')
            .digest()
            .subarray(0, bytes)
            .map((each) => each ^ FLIP_BITS),
        ),
    });
    const unknown = sha256('a proof nobody issued').slice(0, SID_LENGTH);
    const challenge = challengeOf('one');
    const here = answered(first, unknown, challenge);
    const there = second.answer({ proof: unknown, challenge, origin: ORIGIN, port: PORT });
    expect(there.kind === 'answer' && there.answer).not.toBe(here);
    const { secret } = issued(first, 'alice');
    expect(here).not.toBe(expectedAnswer(secret, unknown, challenge, ORIGIN, PORT));
  });

  it('is what a proof becomes when its session ends, when it is replaced or when everything ends: same shape, same work', () => {
    const w = world();
    const challenge = challengeOf('one');
    const ended = issued(w, 'alice');
    const replaced = issued(w, 'bob');
    const kept = issued(w, 'carol');
    const everything = issued(w, 'dave');
    const live = costOf(() => answered(w, kept.proof, challenge));
    w.proofs.endSession(sid('alice'));
    issued(w, 'bob');
    const results = [ended, replaced].map((each) => {
      let answer = '';
      const cost = costOf(() => {
        answer = answered(w, each.proof, challenge);
      });
      return { answer, cost, rule: expectedAnswer(each.secret, each.proof, challenge, ORIGIN, PORT) };
    });
    results.forEach((each) => {
      expect(each.cost).toEqual(live);
      expect(each.answer).toMatch(HEX_64);
      expect(each.answer).not.toBe(each.rule);
    });
    expect(answered(w, kept.proof, challenge)).toBe(expectedAnswer(kept.secret, kept.proof, challenge, ORIGIN, PORT));
    w.proofs.endAll();
    expect(answered(w, everything.proof, challenge)).not.toBe(
      expectedAnswer(everything.secret, everything.proof, challenge, ORIGIN, PORT),
    );
    expect(w.proofs.count()).toBe(0);
  });

  it('is looked up by the digest of the proof, so a near proof takes the path of a far one', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    const near = `${proof.slice(0, -1)}${proof.endsWith('0') ? '1' : '0'}`;
    const far = '0'.repeat(SID_LENGTH);
    const challenge = challengeOf('one');
    const get = vi.spyOn(Map.prototype, 'get');
    const has = vi.spyOn(Map.prototype, 'has');
    let lookups: unknown[];
    try {
      [near, far, proof].forEach((each) => {
        w.proofs.answer({ proof: each, challenge, origin: ORIGIN, port: PORT });
      });
      lookups = [...get.mock.calls, ...has.mock.calls].map((call): unknown => call[0]);
    } finally {
      get.mockRestore();
      has.mockRestore();
    }
    const strings = lookups.filter((each): each is string => typeof each === 'string');
    expect(strings.toSorted(byCodeUnit)).toEqual([sha256(near), sha256(far), sha256(proof)].toSorted(byCodeUnit));
  });
});

describe('a malformed ask', () => {
  it.each([
    ['a proof of 31 digits', { proof: 'a'.repeat(SID_LENGTH - 1) }],
    ['a proof in capitals', { proof: 'A'.repeat(SID_LENGTH) }],
    ['a proof that is no text', { proof: 7 as unknown as string }],
  ])('is %s: malformed, with no hash and no HMAC made, as it names no proof', (_what, change) => {
    const w = world();
    issued(w, 'alice');
    const challenge = challengeOf('one');
    let result: ReturnType<DirectProofs['answer']> | undefined;
    const cost = costOf(() => {
      result = w.proofs.answer({ challenge, origin: ORIGIN, port: PORT, ...change });
    });
    expect(result).toEqual({ kind: 'malformed' });
    expect(cost).toEqual({ hashes: 0, hmacs: 0 });
  });

  it.each([
    ['a challenge of 63 digits', { challenge: 'a'.repeat(SECRET_BYTES * HEX_PER_BYTE - 1) }],
    ['a challenge in capitals', { challenge: 'C'.repeat(SECRET_BYTES * HEX_PER_BYTE) }],
    ['an origin with a newline', { origin: `${ORIGIN}\n${String(PORT)}` }],
    ['an origin with a path', { origin: `${ORIGIN}/app` }],
    ['port 0', { port: 0 }],
    ['port 65536', { port: PORT_ONE_TOO_HIGH }],
    ['a port with a fraction', { port: FRACTIONAL_PORT }],
  ])('is %s: malformed, put to its proof by one hash and answered by no HMAC', (_what, change) => {
    const w = world();
    const { proof } = issued(w, 'alice');
    const challenge = challengeOf('one');
    let result: ReturnType<DirectProofs['answer']> | undefined;
    const cost = costOf(() => {
      result = w.proofs.answer({ proof, challenge, origin: ORIGIN, port: PORT, ...change });
    });
    expect(result).toEqual({ kind: 'malformed' });
    expect(cost).toEqual({ hashes: 1, hmacs: 0 });
  });
});

describe('the rate', () => {
  /** An ask for a proof nobody holds: it is charged to the one limit all such asks share. */
  const unknownAsk = (w: World): ReturnType<DirectProofs['answer']> =>
    w.proofs.answer({ proof: '0'.repeat(SID_LENGTH), challenge: challengeOf('one'), origin: ORIGIN, port: PORT });
  /** An ask for the proof `proof`, which the store holds. */
  const knownAsk = (w: World, proof: string): ReturnType<DirectProofs['answer']> =>
    w.proofs.answer({ proof, challenge: challengeOf('one'), origin: ORIGIN, port: PORT });
  /** An ask whose proof is no proof at all. */
  const malformedAsk = (w: World): ReturnType<DirectProofs['answer']> =>
    w.proofs.answer({ proof: 'x', challenge: 'y', origin: ORIGIN, port: PORT });

  it('answers a proof 60 asks in a minute and refuses its 61st, telling how long until a place is free', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    const answers = Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, proof));
    expect(answers.every((each) => each.kind === 'answer')).toBe(true);
    expect(knownAsk(w, proof)).toEqual({ kind: 'limited', retryAfterMs: MINUTE_MS, reason: 'proof_limit' });
    w.sleepTo(MINUTE_MS - 1);
    expect(knownAsk(w, proof)).toEqual({ kind: 'limited', retryAfterMs: 1, reason: 'proof_limit' });
  });

  it('frees every place of a proof’s first ask at exactly 60,000 ms, to the millisecond', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, proof));
    w.sleepTo(MINUTE_MS - 1);
    expect(knownAsk(w, proof).kind).toBe('limited');
    w.sleepTo(MINUTE_MS);
    expect(knownAsk(w, proof).kind).toBe('answer');
    expect(knownAsk(w, proof).kind).toBe('answer');
  });

  it('gives each proof its own 60 a minute: one that is spent takes nothing from another, of its session or of another', () => {
    const w = world();
    const spent = issued(w, 'alice');
    const sameSession = issued(w, 'alice', 'notes');
    const otherSession = issued(w, 'bob');
    Array.from({ length: ASKS_PER_MINUTE + FORTY }, () => knownAsk(w, spent.proof));
    expect(knownAsk(w, spent.proof).kind).toBe('limited');
    [sameSession, otherSession].forEach((each) => {
      const answers = Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, each.proof));
      expect(answers.every((one) => one.kind === 'answer')).toBe(true);
      expect(knownAsk(w, each.proof)).toEqual({ kind: 'limited', retryAfterMs: MINUTE_MS, reason: 'proof_limit' });
    });
  });

  it('answers 60 asks a minute for proofs it does not hold, malformed ones included, and refuses the 61st for all of them together', () => {
    const w = world();
    const asks = Array.from({ length: ASKS_PER_MINUTE }, (_, index) =>
      index % TWO === 0 ? unknownAsk(w) : malformedAsk(w),
    );
    expect(asks.map((each) => each.kind)).toEqual(
      Array.from({ length: ASKS_PER_MINUTE }, (_, index) => (index % TWO === 0 ? 'answer' : 'malformed')),
    );
    expect(unknownAsk(w)).toEqual({ kind: 'limited', retryAfterMs: MINUTE_MS, reason: 'shared_limit' });
    expect(malformedAsk(w)).toEqual({ kind: 'limited', retryAfterMs: MINUTE_MS, reason: 'shared_limit' });
    w.sleepTo(MINUTE_MS);
    expect(unknownAsk(w).kind).toBe('answer');
  });

  it('never costs a proof it holds one answer, whatever flood of unknown or malformed asks comes', () => {
    const w = world();
    const mine = issued(w, 'alice');
    const theirs = issued(w, 'bob');
    Array.from({ length: FLOOD }, (_, index) => (index % TWO === 0 ? unknownAsk(w) : malformedAsk(w)));
    expect(unknownAsk(w).kind).toBe('limited');
    [mine, theirs].forEach((each) => {
      const answers = Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, each.proof));
      expect(answers.every((one) => one.kind === 'answer')).toBe(true);
    });
  });

  it('does not let the asks of one proof, spent to the last, take from the asks for proofs it does not hold', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE + FORTY }, () => knownAsk(w, proof));
    const asks = Array.from({ length: ASKS_PER_MINUTE }, () => unknownAsk(w));
    expect(asks.every((each) => each.kind === 'answer')).toBe(true);
  });

  it('charges an ask that is malformed in all but its proof to that proof, and not to the share of the proofs it does not hold', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    const bad = (): ReturnType<DirectProofs['answer']> =>
      w.proofs.answer({ proof, challenge: 'y', origin: ORIGIN, port: PORT });
    expect(Array.from({ length: ASKS_PER_MINUTE }, bad).every((each) => each.kind === 'malformed')).toBe(true);
    expect(bad()).toEqual({ kind: 'limited', retryAfterMs: MINUTE_MS, reason: 'proof_limit' });
    expect(Array.from({ length: ASKS_PER_MINUTE }, () => unknownAsk(w)).every((each) => each.kind === 'answer')).toBe(
      true,
    );
  });

  it('does not count an ask it refused, in either limit, so keeping on asking does not push the end of the wait out', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, proof));
    Array.from({ length: ASKS_PER_MINUTE }, () => unknownAsk(w));
    w.sleepTo(MINUTE_MS / TWO);
    Array.from({ length: FORTY }).forEach(() => {
      knownAsk(w, proof);
      unknownAsk(w);
    });
    w.sleepTo(MINUTE_MS);
    expect(knownAsk(w, proof).kind).toBe('answer');
    expect(unknownAsk(w).kind).toBe('answer');
  });

  it('counts the asks of a minute together, whatever their number: a place at a time is freed', () => {
    const w = world();
    const { proof } = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE }, (_, index) => {
      w.sleepTo(index);
      return knownAsk(w, proof);
    });
    w.sleepTo(MINUTE_MS - 1);
    expect(knownAsk(w, proof)).toEqual({ kind: 'limited', retryAfterMs: 1, reason: 'proof_limit' });
    w.sleepTo(MINUTE_MS);
    expect(knownAsk(w, proof).kind).toBe('answer');
    expect(knownAsk(w, proof)).toEqual({ kind: 'limited', retryAfterMs: 1, reason: 'proof_limit' });
  });

  it('begins again when the clock goes back, in each limit, as it cannot tell how long the wait is', () => {
    const w = world();
    w.sleepTo(MINUTE_MS * TWO);
    const { proof } = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, proof));
    Array.from({ length: ASKS_PER_MINUTE }, () => unknownAsk(w));
    expect(knownAsk(w, proof).kind).toBe('limited');
    expect(unknownAsk(w).kind).toBe('limited');
    w.sleepTo(0);
    expect(knownAsk(w, proof).kind).toBe('answer');
    expect(unknownAsk(w).kind).toBe('answer');
  });

  it('gives a replaced proof’s successor its own count, and charges the replaced one, now unknown, to the share of the unknown', () => {
    const w = world();
    const first = issued(w, 'alice');
    Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, first.proof));
    const second = issued(w, 'alice');
    expect(knownAsk(w, second.proof).kind).toBe('answer');
    expect(knownAsk(w, first.proof).kind).toBe('answer');
    expect(Array.from({ length: ASKS_PER_MINUTE }, () => knownAsk(w, first.proof)).at(-1)).toEqual({
      kind: 'limited',
      retryAfterMs: MINUTE_MS,
      reason: 'shared_limit',
    });
  });
});

describe('the limits', () => {
  it('are 4 proofs a session and 32 in all: 8 sessions of 4 applications, so no session takes another’s share', () => {
    expect(PROOFS_PER_SESSION).toBe(SLUGS_PER_SESSION);
    expect(MAX_PROOFS).toBe(SESSIONS * PROOFS_PER_SESSION);
  });

  it('refuse a 33rd in all as busy and end none, and a replacement still goes through', () => {
    const w = world();
    const held = NAMES.flatMap((name) => SLUGS.map((slug) => ({ name, slug, ...issued(w, name, slug) })));
    expect(held).toHaveLength(MAX_PROOFS);
    expect(w.proofs.issue(sid(NINTH), 'chat')).toEqual({ ok: false, code: 'busy', reason: 'store_full' });
    const again = issued(w, GREEDY, SLUGS[0]);
    const challenge = challengeOf('one');
    held.slice(1).forEach((each) => {
      expect(answered(w, each.proof, challenge)).toBe(expectedAnswer(each.secret, each.proof, challenge, ORIGIN, PORT));
    });
    expect(answered(w, again.proof, challenge)).toBe(
      expectedAnswer(again.secret, again.proof, challenge, ORIGIN, PORT),
    );
    expect(w.proofs.count()).toBe(MAX_PROOFS);
  });

  it('still give the owner’s session its proofs when one session asks for 40 and the others hold theirs', () => {
    const w = world();
    const greedy = Array.from({ length: FORTY }, (_, index) => w.proofs.issue(sid(GREEDY), `greedy-${String(index)}`));
    // Each ask beyond its own limit ends its own oldest proof and takes its place: none is refused.
    expect(greedy.every((each) => each.ok)).toBe(true);
    expect(w.proofs.count()).toBe(PROOFS_PER_SESSION);
    OTHERS.forEach((name) => {
      SLUGS.forEach((slug) => issued(w, name, slug));
    });
    const owner = SLUGS.map((slug) => issued(w, OWNER, slug));
    expect(owner).toHaveLength(PROOFS_PER_SESSION);
    expect(w.proofs.count()).toBe(MAX_PROOFS);
  });
});

describe('a session at its own limit', () => {
  const challenge = challengeOf('one');
  const live = (w: World, each: { proof: string; secret: string }): boolean =>
    answered(w, each.proof, challenge) === expectedAnswer(each.secret, each.proof, challenge, ORIGIN, PORT);

  it('ends its own proof used longest ago to make room for an application, and no other session’s', () => {
    const w = world();
    const mine = SLUGS.map((slug) => issued(w, 'alice', slug));
    const theirs = SLUGS.map((slug) => issued(w, 'bob', slug));
    const fresh = issued(w, 'alice', 'one-more');
    expect(mine.map((each) => live(w, each))).toEqual([false, true, true, true]);
    expect(live(w, fresh)).toBe(true);
    expect(theirs.every((each) => live(w, each))).toBe(true);
    expect(w.proofs.count()).toBe(PROOFS_PER_SESSION * TWO);
  });

  it('takes an answer as a use, and keeps the proof a page is using', () => {
    const w = world();
    const mine = SLUGS.map((slug) => issued(w, 'alice', slug));
    answered(w, present(mine[0], 'the first proof').proof, challenge);
    issued(w, 'alice', 'one-more');
    expect(mine.map((each) => live(w, each))).toEqual([true, false, true, true]);
  });

  it('takes the issuing as a use too: a proof answered before the others were issued is the oldest', () => {
    const w = world();
    const mine = SLUGS.map((slug, index) => {
      const each = issued(w, 'alice', slug);
      if (index === 0) answered(w, each.proof, challenge);
      return each;
    });
    issued(w, 'alice', 'one-more');
    expect(mine.map((each) => live(w, each))).toEqual([false, true, true, true]);
  });

  it('gives an ask for a proof that was ended for room the answer of an unknown one, in the same work', () => {
    const w = world();
    const mine = SLUGS.map((slug) => issued(w, 'alice', slug));
    issued(w, 'alice', 'one-more');
    const ended = present(mine[0], 'the first proof');
    const cost = costOf(() => answered(w, ended.proof, challenge));
    expect(cost).toEqual({ hashes: 1, hmacs: 1 });
  });
});

describe('a session that ends', () => {
  it('takes only its own proofs, and is refused a new one afterwards', () => {
    const w = world();
    const mine = issued(w, 'alice');
    const theirs = issued(w, 'bob');
    const challenge = challengeOf('one');
    w.proofs.endSession(sid('alice'));
    expect(answered(w, mine.proof, challenge)).not.toBe(
      expectedAnswer(mine.secret, mine.proof, challenge, ORIGIN, PORT),
    );
    expect(answered(w, theirs.proof, challenge)).toBe(
      expectedAnswer(theirs.secret, theirs.proof, challenge, ORIGIN, PORT),
    );
    expect(w.proofs.issue(sid('alice'), 'chat')).toEqual({ ok: false, code: 'busy', reason: 'session_ended' });
    expect(w.proofs.issue(sid('bob'), 'notes').ok).toBe(true);
  });

  it('is refused a proof when it ends while the proof is being made', () => {
    const w = world();
    w.during.draw = () => {
      w.during.draw = undefined;
      w.proofs.endSession(sid('alice'));
    };
    expect(w.proofs.issue(sid('alice'), 'chat')).toEqual({ ok: false, code: 'busy', reason: 'session_ended' });
    expect(w.proofs.count()).toBe(0);
  });

  it('is refused a proof even if it never held one, and endAll does not forget the sessions', () => {
    const w = world();
    w.proofs.endSession(sid('never-held'));
    expect(w.proofs.issue(sid('never-held'), 'chat')).toEqual({ ok: false, code: 'busy', reason: 'session_ended' });
    issued(w, 'alice');
    w.proofs.endAll();
    expect(w.proofs.issue(sid('alice'), 'chat').ok).toBe(true);
  });
});

describe('what the store keeps and says', () => {
  it('holds no proof and no secret in any field, only digests, inside a key object', () => {
    const w = world();
    const live = issued(w, 'alice');
    const ended = issued(w, 'bob');
    w.proofs.endSession(sid('bob'));
    const held = heldStrings(w.proofs);
    [live.proof, live.secret, ended.proof, ended.secret].forEach((hidden) => {
      expect(held.filter((each) => each.includes(hidden))).toEqual([]);
    });
    expect(held).toContain(sha256(live.proof));
    expect(held).not.toContain(sha256(ended.proof));
  });

  it('shows no proof or secret in its string, JSON, inspected or cloned form', () => {
    const w = world();
    const first = issued(w, 'alice');
    const second = issued(w, 'bob');
    let cloned: string;
    try {
      cloned = JSON.stringify(structuredClone(w.proofs));
    } catch (error) {
      cloned = error instanceof Error ? error.message : String(error);
    }
    const forms = [
      Object.prototype.toString.call(w.proofs),
      JSON.stringify(w.proofs),
      inspect(w.proofs, { depth: null, showHidden: true }),
      cloned,
    ];
    forms.forEach((form) => {
      [first.proof, first.secret, second.proof, second.secret].forEach((hidden) => {
        expect(form).not.toContain(hidden);
      });
    });
  });

  it('says no secret or proof in an error: a short or repeating random source, a refused input', () => {
    const repeated = 'ab';
    const draws = drawing(
      '01'.repeat(SECRET_BYTES), // the unknown key
      repeated.repeat(PROOF_BYTES), // the first proof
      '02'.repeat(SECRET_BYTES), // its secret
      repeated.repeat(PROOF_BYTES), // the second proof: a repeat
      '03'.repeat(SECRET_BYTES),
    );
    const proofs = new DirectProofs({ now: () => START, random: (bytes) => Buffer.from(draws(bytes), 'hex') });
    const first = proofs.issue(sid('alice'), 'chat');
    if (!first.ok) throw new Error('the first proof was refused');
    let message = '';
    try {
      proofs.issue(sid('bob'), 'chat');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('repeated a proof');
    expect(message).not.toContain(repeated.repeat(PROOF_BYTES));
    expect(message).not.toContain(first.secret);
    expect(proofs.count()).toBe(1);
    const challenge = challengeOf('one');
    expect(proofs.answer({ proof: first.proof, challenge, origin: ORIGIN, port: PORT })).toEqual({
      kind: 'answer',
      answer: expectedAnswer(first.secret, first.proof, challenge, ORIGIN, PORT),
    });
    expect(() => new DirectProofs({ now: () => START, random: () => Buffer.alloc(LAST_OF_FIVE, 1) })).toThrow(
      'asked for 32 random bytes and got 4',
    );
  });
});

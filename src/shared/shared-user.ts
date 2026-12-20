// A shared person's daemon user (CC5 R12; the web plan's "Whose conversations"): `c` and the first 31 characters of
// their 40 hex `cal`. Pure functions, no I/O.

/** The characters of a grant's `cal` that a shared person's daemon user carries after its `c`. */
export const USER_CAL_CHARS = 31;

/**
 * Another account's daemon user (Whose conversations): `c` and 31 lower-case hex characters. Matches
 * `"c0123456789abcdef0123456789abcde"`; rejects 30 or 32 hex characters and an upper-case digit.
 * https://regex101.com/?regex=%5Ec%5B0-9a-f%5D%7B31%7D%24&testString=c0123456789abcdef0123456789abcde
 */
const SHARED_USER = /^c[0-9a-f]{31}$/;

/**
 * A `cal` as the ring carries it: 40 lower-case hex characters. Matches 40 `"b"`s; rejects 39 and `"B"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
 */
const CAL = /^[0-9a-f]{40}$/;

/** Whether a daemon user is a shared person's: `c` and 31 lower-case hex characters, and nothing else. */
export function isSharedUser(user: string): boolean {
  return SHARED_USER.test(user);
}

/** An invited person's daemon user (CC5 R12): `c` and the first 31 characters of their 40 hex `cal`. */
export function sharedUserOf(cal: string): string {
  // The ring's reader admits only such a `cal`; anything else is a defect, never an id to post under.
  if (!CAL.test(cal)) throw new Error('a session cal is not 40 lower-case hex characters');
  return `c${cal.slice(0, USER_CAL_CHARS)}`;
}

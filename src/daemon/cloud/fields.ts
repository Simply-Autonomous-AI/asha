// The field checks Cloud Connect's client, binding store and command line share (docs/plans/archive/cloud-connect-binding.md):
// one JSON-object reader, one strict time, one token form, and one rule for a string the cloud gives that reaches a
// terminal. Every string the cloud sends is untrusted: one that holds a control character, an escape or a direction
// override, or that is longer than any the contract names, is outside the contract, never printed.

import { hasInvisible } from '../../shared/visible.js';

export const MS_PER_SECOND = 1_000;

/** A JSON text's object, or undefined for anything else: never the parser's message, which quotes the text. */
export function objectOf(text: string): Readonly<Record<string, unknown>> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}

/** Whether a parsed JSON value is an object (not an array, not null). */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * An ISO 8601 UTC-or-offset time, to the second, with an optional fraction. Matches `"2026-12-26T12:00:00.000Z"` and
 * `"2026-12-26T00:00:00+01:00"`; rejects `"tomorrow"`, `"2026-12-26"` and `"2026-12-26T00:00:00Z\u001b[2J"`, which
 * `Date.parse` alone would read.
 * https://regex101.com/?regex=%5E%5Cd%7B4%7D-%5Cd%7B2%7D-%5Cd%7B2%7DT%5Cd%7B2%7D%3A%5Cd%7B2%7D%3A%5Cd%7B2%7D(%3F%3A%5C.%5Cd%7B1%2C9%7D)%3F(%3F%3AZ%7C%5B%2B-%5D%5Cd%7B2%7D%3A%5Cd%7B2%7D)%24&testString=2026-12-26T12%3A00%3A00.000Z
 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** An ISO 8601 time the clock can read, as given, or undefined. */
export function isoTime(value: unknown): string | undefined {
  return typeof value === 'string' && ISO_TIME.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/**
 * A host token as the contract issues it, a header value no `fetch` refuses: 16 to 1,024 of base64's, base64url's
 * and a JWT's characters. Matches `"host.token.value"`; rejects `"short"`, `"tok\nen-0123456789"` and one with a NUL.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9._~%2B%2F%3D-%5D%7B16%2C1024%7D%24&testString=host.token.value
 */
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,1024}$/;

/** A token of the contract's form, or undefined. */
export function hostToken(value: unknown): string | undefined {
  return typeof value === 'string' && TOKEN.test(value) ? value : undefined;
}

/** The longest host id the harness accepts: the contract's are 22 and at most 32 characters. */
const MAX_NAME_LENGTH = 64;

/**
 * A string the cloud gives that a terminal will show: 1 to `max` characters and none invisible or direction-changing
 * (shared/visible.ts: every control character, escape included), or undefined.
 */
export function shown(value: unknown, max: number = MAX_NAME_LENGTH): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= max && !hasInvisible(value) ? value : undefined;
}

/** The longest user name accepted, in characters: the account pool's names are not held to a host id's length. */
const MAX_USER_NAME_LENGTH = 128;

/**
 * A control character: C0 (U+0000–U+001F), DEL, or C1 (U+0080–U+009F). Matches `"\u001b"` and `"\u009b"`; rejects `"a"`
 * and `"sam❤\uFE0F"`.
 * https://regex101.com/?regex=%5Cp%7BCc%7D&flags=gu&testString=sam%E2%9D%A4%EF%B8%8F
 */
const CONTROL = /\p{Cc}/u;

/**
 * The account's user name as the cloud gives it: 1 to 128 characters (code points), none a control character, or
 * undefined. The account pool may accept names `shown` refuses (an emoji with its variation selector, `sam❤\uFE0F`, or a
 * name over 64 characters), and the cloud has bound the host by the time the name is read, so a name the pool accepts is
 * never refused here; every print of it goes through `visible()`, which shows any invisible or direction-changing
 * character as its escape.
 */
export function accountName(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value !== '' &&
    Array.from(value).length <= MAX_USER_NAME_LENGTH &&
    !CONTROL.test(value)
    ? value
    : undefined;
}

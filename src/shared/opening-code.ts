// What an opening code looks like (docs/plans/chat.md R3): the one-time secret `POST /v1/apps/open` answers, which an
// application's page trades once for a key of its own. Shared by the portal's client, which refuses an answer that is
// none, so that no page ever draws an address from something else. Not a regular expression: a page's source holds no
// remote address (tests/unit/portal-guards.test.ts), where a pattern's tester link would be one.

/** How many characters an opening code has: 32 random bytes in hex (src/daemon/apps/keys.ts). */
const CODE_LENGTH = 64;

/** The digits of a code: lower-case hex. */
const HEX_DIGITS = '0123456789abcdef';

/** Whether `code` is an opening code as the daemon makes one: 64 lower-case hex characters, nothing else. */
export function isOpeningCode(code: unknown): code is string {
  return (
    typeof code === 'string' &&
    code.length === CODE_LENGTH &&
    Array.from(code).every((digit) => HEX_DIGITS.includes(digit))
  );
}

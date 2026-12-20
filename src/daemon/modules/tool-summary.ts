// A module tool call's arguments in a few words, for the watch and conversation streams' `tool_start`
// (docs/plans/archive/portal-agent-activity.md R4): each argument as `<key> <value>`, short, a string cut to
// SUMMARY_STRING_MAX characters, a key that names a secret hidden, the whole at most TOOL_SUMMARY_MAX characters. It
// is shown to the channel's watchers, never to an agent and never logged; a consequential call's summary is empty
// (extension-modules R12 (a): its arguments stay off the channel), which the caller decides.

import { TOOL_SUMMARY_MAX } from '../../shared/protocol.js';

/** The most characters of one string argument the summary shows, its `…` included. */
export const SUMMARY_STRING_MAX = 80;

/** The most characters of one key the summary shows. */
const SUMMARY_KEY_MAX = 32;

/** What closes a summary that left arguments out. */
const MORE = '…';

/**
 * A key that names a secret: one holding `secret`, `token`, `password`, `passwd`, `credential` or `auth`, or `api`
 * then `key` with nothing, `_` or `-` between, in any case. Matches "api_key", "AUTH_HEADER", "github_token";
 * not "prompt", "aspect" or "keyword". Tester: https://regex101.com/?regex=secret%7Ctoken%7Cpassw%28%3F%3Aor%29%3Fd%7Ccredential%7Cauth%7Capi%5B_-%5D%3Fkey&testString=api_key%0AAUTH_HEADER%0Agithub_token%0Aprompt%0Akeyword&flags=i
 */
const SECRET_KEY = /secret|token|passw(?:or)?d|credential|auth|api[_-]?key/i;

/**
 * A string shown bare: word characters and `.:/@+-` only. Matches "square", "a/b.png"; not "two words" or "".
 * Tester: https://regex101.com/?regex=%5E%5B%5Cw.%3A%2F%40%2B-%5D%2B%24&testString=square%0Aa%2Fb.png%0Atwo%20words
 */
const BARE = /^[\w.:/@+-]+$/;

/** A string with each run of whitespace or control characters made one space, trimmed, cut to `max` with `…`. */
function cut(text: string, max: number): string {
  // Each run of whitespace or control characters: matches "  " in "two  words" and "\t" in "a\tb"; nothing in "ab".
  // Tester: https://regex101.com/?regex=%5B%5Cs%5Cp%7BCc%7D%5D%2B&testString=two%20%20words%0Aa%09b&flags=gu
  const flat = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** One argument's value in the summary (R4). */
function valueWords(value: unknown): string {
  if (typeof value === 'string') {
    const shown = cut(value, SUMMARY_STRING_MAX);
    return BARE.test(shown) ? shown : JSON.stringify(shown);
  }
  if (Array.isArray(value)) return `[${String(value.length)} items]`;
  if (typeof value === 'object' && value !== null) return '{…}';
  // A number, a boolean or null, as JSON writes it; arguments are parsed JSON, so nothing else reaches here.
  return JSON.stringify(value);
}

/**
 * The arguments of a call, in the order sent, as `<key> <value>, …`, at most TOOL_SUMMARY_MAX characters (R4). Each key
 * and each string shown is given to `redacted` first, whole, before anything flattens, quotes or cuts it: a secret with a
 * quote, a backslash, a line break or a run of spaces, or one the cut would split, is no longer findable after (chat part
 * 2, T7; R192), and a number, boolean or null as the summary writes it. A list or an object shows only its size, so
 * nothing nested in it is ever shown.
 */
export function argumentSummary(args: Readonly<Record<string, unknown>>, redacted: (text: string) => string): string {
  const parts = Object.entries(args).map(([key, value]) => {
    const name = cut(redacted(key), SUMMARY_KEY_MAX);
    if (SECRET_KEY.test(key)) return `${name} (hidden)`;
    // A string before it is cut or quoted; anything else as the summary writes it, so a secret of digits alone that
    // comes as a number is taken out too (security review 3).
    return `${name} ${typeof value === 'string' ? valueWords(redacted(value)) : redacted(valueWords(value))}`;
  });
  const whole = parts.join(', ');
  if (whole.length <= TOOL_SUMMARY_MAX) return whole;
  // The arguments that fit whole, then `…` for the rest: never a cut inside an argument's words. Each prefix is longer
  // than the one before it, so the parts that fit are a prefix of them — never none: one argument is at most a cut
  // key, a space and a quoted cut string, 115 characters.
  const room = TOOL_SUMMARY_MAX - `, ${MORE}`.length;
  const kept = parts.filter((_, i) => parts.slice(0, i + 1).join(', ').length <= room);
  return `${kept.join(', ')}, ${MORE}`;
}

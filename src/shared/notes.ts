// Team notes' rules (docs/plans/archive/team-notes.md R2, R3, R6, R7): the scopes offered, the bounds, and the checks of a
// read's and a write's body, each answering `<field>: <rule>` — the detail of an `invalid_arguments` refusal. One
// implementation for the daemon's routes, the team.json parser and the CLI. Browser-safe: it imports types alone.

import type { NoteScope, NotesReadRequest, NotesWriteRequest } from './protocol.js';

/**
 * The scopes a team may declare a kind in (R2): the owner's answer to `team-notes-scope` (2026-12-07, `shared-facts`):
 * model and method facts shared per server, preferences per user. The composition root passes this one value to the
 * team.json parser, the store and the routes; a test passes `['user']` for the `per-user` answer.
 */
export const TEAM_NOTE_SCOPES: readonly NoteScope[] = ['server', 'user'];

/** A team declares 1 to this many kinds (R3). */
export const NOTE_KINDS_MAX = 16;
/** A kind names 1 to this many writers (R3). */
export const NOTE_WRITERS_MAX = 20;
/**
 * A kind's name (R3): 1 to 32 lowercase letters, digits and hyphens, starting with a letter. Matches "rung-outcome", not
 * "Rung" (https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C31%7D%24&testString=rung-outcome%0ARung).
 */
export const NOTE_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * A note's key (R7): 1 to 120 lowercase letters, digits and `. _ : + -`, starting with a letter or digit. Matches
 * "edit.rung-x", not "Bad" (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._%3A%2B-%5D%7B0%2C119%7D%24&testString=edit.rung-x%0ABad).
 */
const NOTE_KEY_PATTERN = /^[a-z0-9][a-z0-9._:+-]{0,119}$/;
/**
 * One evidence item (R7): 1 to 120 letters, digits and `. _ : + -`, starting with a letter or digit; no `/`, so never a
 * path, and `.` and `..` cannot match. Matches "build-7.json", not "../x"
 * (https://regex101.com/?regex=%5E%5BA-Za-z0-9%5D%5BA-Za-z0-9._%3A%2B-%5D%7B0%2C119%7D%24&testString=build-7.json%0A..%2Fx).
 */
const NOTE_EVIDENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,119}$/;
/**
 * A server note's token name (R7), the `<name>` of `<name>=<value>`: as a kind's name. Matches "outcome", not "Outcome"
 * (https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C31%7D%24&testString=outcome%0AOutcome).
 */
const NOTE_SERVER_TOKEN_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * A server note's token value (R7): 1 to 64 lowercase letters, digits and `. _ : + -`, starting with a letter or digit.
 * Matches "qwen-image-edit", not "Missed"
 * (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._%3A%2B-%5D%7B0%2C63%7D%24&testString=qwen-image-edit%0AMissed).
 */
const NOTE_SERVER_TOKEN_VALUE = /^[a-z0-9][a-z0-9._:+-]{0,63}$/;
/** A server note's text holds 1 to this many tokens (R7). */
const NOTE_SERVER_TOKENS_MAX = 8;
/** A note's text is 1 to this many UTF-16 code units (R7). */
const NOTE_TEXT_MAX = 300;
/** A note carries 0 to this many evidence items (R7). */
const NOTE_EVIDENCE_MAX = 8;
/** A notes file holds at most this many notes, and this many bytes as written (R8). */
export const NOTES_FILE_MAX_NOTES = 500;
export const NOTES_FILE_MAX_BYTES = 262_144;
/** A team holds at most this many user files (R9). */
export const NOTES_USERS_MAX = 256;
/** A read's `limit` (R6): absent, the default; at most the maximum. */
const NOTES_READ_LIMIT_DEFAULT = 20;
const NOTES_READ_LIMIT_MAX = 50;
/** A read names at most this many keys (R6). */
const NOTES_READ_KEYS_MAX = 32;

/** Each `invalid_arguments` rule, as its detail says it after `<field>: `. */
const NOTE_RULES = {
  kinds: `a list of 1 to ${String(NOTE_KINDS_MAX)} distinct kinds`,
  keys: `a list of 1 to ${String(NOTES_READ_KEYS_MAX)} distinct keys, each 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit`,
  limit: `a whole number from 1 to ${String(NOTES_READ_LIMIT_MAX)}`,
  conversation: 'a non-empty string',
  kind: 'a string',
  key: '1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit',
  text: `1 to ${String(NOTE_TEXT_MAX)} characters on one line`,
  blank: 'not only whitespace',
  tokens: `1 to ${String(NOTE_SERVER_TOKENS_MAX)} space-separated tokens <name>=<value>, <name> 1 to 32 lowercase letters, digits and hyphens starting with a letter, <value> 1 to 64 lowercase letters, digits and . _ : + - starting with a letter or digit: a server note holds no sentence of a request`,
  evidence: `a list of 0 to ${String(NOTE_EVIDENCE_MAX)} distinct strings, each 1 to 120 letters, digits and . _ : + -, starting with a letter or digit`,
} as const;

/** The keys of a write's body and of a read's, closed (R6). */
const WRITE_KEYS = ['conversation', 'kind', 'key', 'text', 'evidence'] as const;
const READ_KEYS = ['conversation', 'kinds', 'keys', 'scopes', 'limit'] as const;

/** A check's outcome: the value, or `<field>: <rule>`. */
type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

/** A closed object of `keys`, or the problem with the first field that is not one (R6 step 1). */
function closed(body: unknown, keys: readonly string[], route: string): Checked<Readonly<Record<string, unknown>>> {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return { ok: false, detail: `body: a JSON object of ${keys.join(', ')}` };
  const extra = Object.keys(body).find((k) => !keys.includes(k));
  if (extra !== undefined)
    return { ok: false, detail: `${extra}: not a field of a notes ${route}; its fields: ${keys.join(', ')}` };
  return { ok: true, value: body as Readonly<Record<string, unknown>> };
}

/** A list of 1 to `max` distinct strings, each passing `each`, or undefined. */
function distinctStrings(
  raw: unknown,
  min: number,
  max: number,
  each: (s: string) => boolean,
): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) return undefined;
  if (!raw.every((s): s is string => typeof s === 'string' && each(s))) return undefined;
  return new Set(raw).size === raw.length ? raw : undefined;
}

/**
 * A write's body's shape and types (R6 step 1): a closed object `{conversation, kind, key, text, evidence?}`, each a
 * string but `evidence`, a list of strings. The values' own rules are {@link noteValueProblem}'s (step 7).
 */
export function writeShape(body: unknown): Checked<NotesWriteRequest> {
  const o = closed(body, WRITE_KEYS, 'write');
  if (!o.ok) return o;
  const { conversation, kind, key, text, evidence } = o.value;
  if (typeof conversation !== 'string' || conversation === '')
    return { ok: false, detail: `conversation: ${NOTE_RULES.conversation}` };
  if (typeof kind !== 'string') return { ok: false, detail: `kind: ${NOTE_RULES.kind}` };
  if (typeof key !== 'string') return { ok: false, detail: `key: ${NOTE_RULES.key}` };
  if (typeof text !== 'string') return { ok: false, detail: `text: ${NOTE_RULES.text}` };
  if (evidence !== undefined && (!Array.isArray(evidence) || evidence.some((e) => typeof e !== 'string')))
    return { ok: false, detail: `evidence: ${NOTE_RULES.evidence}` };
  return {
    ok: true,
    value: { conversation, kind, key, text, ...(evidence === undefined ? {} : { evidence: evidence as string[] }) },
  };
}

/** Whether `text` is one server note's token form (R7). */
function isTokenForm(text: string): boolean {
  const tokens = text.split(' ');
  if (tokens.length < 1 || tokens.length > NOTE_SERVER_TOKENS_MAX) return false;
  return tokens.every((token) => {
    const eq = token.indexOf('=');
    return (
      eq > 0 && NOTE_SERVER_TOKEN_NAME.test(token.slice(0, eq)) && NOTE_SERVER_TOKEN_VALUE.test(token.slice(eq + 1))
    );
  });
}

/** The first code unit a note's text may hold (U+0020), and the one it never holds above it (U+007F, R7). */
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;

/** Whether `text` holds a character below U+0020 or U+007F (R7). */
function hasControl(text: string): boolean {
  return Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)).some(
    (code) => code < FIRST_PRINTABLE || code === DELETE,
  );
}

/** A write's values against R7, for a kind of `scope`: undefined, or `<field>: <rule>` for the first that breaks it. */
export function noteValueProblem(request: NotesWriteRequest, scope: NoteScope): string | undefined {
  if (!NOTE_KEY_PATTERN.test(request.key)) return `key: ${NOTE_RULES.key}`;
  const { evidence } = request;
  if (
    evidence !== undefined &&
    distinctStrings(evidence, 0, NOTE_EVIDENCE_MAX, (e) => NOTE_EVIDENCE_PATTERN.test(e)) === undefined
  )
    return `evidence: ${NOTE_RULES.evidence}`;
  const { text } = request;
  if (text.length < 1 || text.length > NOTE_TEXT_MAX || hasControl(text)) return `text: ${NOTE_RULES.text}`;
  if (text.trim() === '') return `text: ${NOTE_RULES.blank}`;
  if (scope === 'server' && !isTokenForm(text)) return `text: ${NOTE_RULES.tokens}`;
  return undefined;
}

/** A read's body, checked whole (R6 step 1): its kinds, keys, scopes among `offered`, and limit, with the default. */
export function readShape(
  body: unknown,
  offered: readonly NoteScope[],
): Checked<Required<Omit<NotesReadRequest, 'keys'>> & Pick<NotesReadRequest, 'keys'>> {
  const o = closed(body, READ_KEYS, 'read');
  if (!o.ok) return o;
  const { conversation, kinds, keys, scopes, limit } = o.value;
  if (typeof conversation !== 'string' || conversation === '')
    return { ok: false, detail: `conversation: ${NOTE_RULES.conversation}` };
  const k = distinctStrings(kinds, 1, NOTE_KINDS_MAX, () => true);
  if (k === undefined) return { ok: false, detail: `kinds: ${NOTE_RULES.kinds}` };
  const ks =
    keys === undefined ? undefined : distinctStrings(keys, 1, NOTES_READ_KEYS_MAX, (s) => NOTE_KEY_PATTERN.test(s));
  if (keys !== undefined && ks === undefined) return { ok: false, detail: `keys: ${NOTE_RULES.keys}` };
  const sc =
    scopes === undefined
      ? offered
      : distinctStrings(scopes, 1, offered.length, (s) => (offered as readonly string[]).includes(s));
  if (sc === undefined)
    return { ok: false, detail: `scopes: a non-empty list of distinct scopes from ${offered.join(', ')}` };
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > NOTES_READ_LIMIT_MAX)
  )
    return { ok: false, detail: `limit: ${NOTE_RULES.limit}` };
  return {
    ok: true,
    value: {
      conversation,
      kinds: k,
      ...(ks === undefined ? {} : { keys: ks }),
      scopes: sc as readonly NoteScope[],
      limit: limit ?? NOTES_READ_LIMIT_DEFAULT,
    },
  };
}

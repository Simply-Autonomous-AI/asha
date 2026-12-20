// An application's facts (docs/plans/chat.md R25, design 5.14): the rules for the `title`, `summary`, `teams` and
// `stageStandIn` of an Application manifest, the facts the website's application list is made from, written once.
// The manifest's reader (src/shared/modules.ts) turns a problem found here into its refusal, and the bundler
// (tools/apps/bundle.mts) into its own, so neither holds a copy. The bundler runs as stripped types and so cannot import
// modules.ts, whose Reader is a class with a parameter property: this file is plain functions and constants, nothing
// that needs more than type stripping. The website cannot import it either, and holds a copy of the rules it is held
// to by the same cases (tests/fixtures/apps/facts-vectors.json, byte for byte in both repositories).

import { hasInvisible } from './visible.js';

/**
 * A module's id: it names `ASHA_HOME/modules/<id>/`, and is the first part of every wire name (R2, moduleToolWireName).
 * Matches `"image_generation"`; rejects `"Image-Generation"`, `"../x"` and a name with a trailing line break.
 * https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z%5D%5Ba-z0-9_%5D%7B0%2C31%7D%24&testString=image_generation%0AImage-Generation%0A..%2Fx
 */
export const MODULE_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** The longest title, summary and list of teams (R54). */
export const APP_TITLE_MAX = 40;
export const APP_SUMMARY_MAX = 200;
export const APP_TEAMS_MAX = 8;
/** The keys of an Application's `application` object, and the two it may leave out (R54, chat R6 and R25). */
export const APPLICATION_KEYS = [
  'slug',
  'title',
  'summary',
  'entry',
  'teams',
  'contract',
  'api',
  'stageStandIn',
] as const;
export const APPLICATION_OPTIONAL = ['api', 'stageStandIn'] as const;

/**
 * A control character: C0 (U+0000–U+001F), DEL, or C1 (U+0080–U+009F), which no title or summary holds. Matches
 * `"\u0007"` and `"\u009b"`; rejects `"Image Generation"`.
 * https://regex101.com/?regex=%5Cp%7BCc%7D&flags=u&testString=Image%20Generation
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** What is wrong with a value: the field it is at and the words, which a reader puts after its own prefix. */
export interface FactProblem {
  readonly field: string;
  readonly detail: string;
}

type Obj = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `field.key`, or `key` alone when `field` is the top level (`''`). */
function at(field: string, key: string): string {
  return field === '' ? key : `${field}.${key}`;
}

/**
 * Whether `raw` is an object holding exactly `keys`, but for those in `optional`, which may be left out: the first
 * unknown key (in the object's order), else the first missing one (in `keys`' order), else a value that is no object.
 * The manifest reader's own `closed`, the one place this is written.
 */
export function closedProblem(
  raw: unknown,
  field: string,
  keys: readonly string[],
  optional: readonly string[],
): FactProblem | undefined {
  if (!isObject(raw)) return { field, detail: 'must be an object' };
  const unknown = Object.keys(raw).find((key) => !keys.includes(key));
  if (unknown !== undefined) return { field: at(field, unknown), detail: 'unknown field' };
  const missing = keys.find((key) => !(key in raw) && !optional.includes(key));
  return missing === undefined ? undefined : { field: at(field, missing), detail: 'missing' };
}

/**
 * Why `value` is no title or summary of 1 to `max` characters: it is not text, is empty, is too long or holds a control
 * character; or it holds a character a reader cannot see or that changes how the text around it is shown (a direction
 * override, a zero-width character, a no-break space), as `visible.ts` defines them. `<`, `>` and `&` are text.
 */
export function appTextProblem(value: unknown, field: string, max: number): FactProblem | undefined {
  if (typeof value !== 'string' || value === '' || value.length > max || CONTROL_CHARACTER.test(value))
    return { field, detail: `must be 1 to ${String(max)} characters with no control character` };
  return hasInvisible(value) ? { field, detail: 'holds an invisible or direction-changing character' } : undefined;
}

/** Why `value` is no list of 1 to {@link APP_TEAMS_MAX} module ids, none twice. */
export function teamsProblem(value: unknown, field: string): FactProblem | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > APP_TEAMS_MAX)
    return { field, detail: `must be 1 to ${String(APP_TEAMS_MAX)} module ids` };
  const teams: readonly unknown[] = value;
  const bad = teams.findIndex((each) => typeof each !== 'string' || !MODULE_ID_PATTERN.test(each));
  if (bad >= 0)
    return {
      field: `${field}[${String(bad)}]`,
      detail: `${JSON.stringify(teams[bad])} does not match ${String(MODULE_ID_PATTERN)}`,
    };
  return new Set(teams).size === teams.length ? undefined : { field, detail: 'names a module twice' };
}

/** Why `value` is no module id, at `field`, in the manifest reader's words for a string with a pattern. */
function idProblem(value: unknown, field: string): FactProblem | undefined {
  if (typeof value !== 'string' || value === '') return { field, detail: 'must be a non-empty string' };
  return MODULE_ID_PATTERN.test(value)
    ? undefined
    : { field, detail: `"${value}" does not match ${String(MODULE_ID_PATTERN)}` };
}

/**
 * Why `value` is no `stageStandIn`: exactly `{ module, as }`, each a module id, `as` one of the application's `teams`
 * (it names the team the staging suite replaces with `module`; one that is no team of the application stands in for
 * nothing and, placed, would overwrite a module of another).
 */
export function stageStandInProblem(value: unknown, field: string, teams: readonly string[]): FactProblem | undefined {
  const closed = closedProblem(value, field, ['module', 'as'], []);
  if (closed !== undefined) return closed;
  const stand = value as Obj;
  const as = stand['as'] as string;
  return (
    idProblem(stand['module'], at(field, 'module')) ??
    idProblem(as, at(field, 'as')) ??
    (teams.includes(as) ? undefined : { field: at(field, 'as'), detail: `"${as}" is not one of its teams` })
  );
}

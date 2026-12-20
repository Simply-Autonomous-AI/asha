// The run's facts, read at the director's start (docs/plans/archive/model-training-team.md R9, R16, R18, R25, R33; the plan's
// Answered 55, the lead's call under the owner's 2026-11-26 instruction): the turns are built over the pack's base
// profile, its profiles' ids, which of its commands are resumable, the `train` block's defaults, the served base's peak,
// the base's licence and `licences/compatible.json` — none of which the director's image holds, since the twin and the
// real pack share it. The pack gives them as one document of the director's recipe, `run-facts.md`, which the
// harness places in the director's /workspace: a recipe's document is a `.md` file (DOCUMENT_PATH in
// src/daemon/definitions/index.ts), so the facts are its one fenced block labelled `json` (Answered 79, the lead's
// call); the recipe's `chatTimeoutMs` comes from its welcome. Pure: the document's text is passed in, and a fact out
// of its form is refused naming it.

import { BLOCKS, type Block } from './blocks.js';
import { parseCompatible } from './card-prose.js';
import { parseProfile } from './profile.js';
import type { RunFacts } from './turns.js';
import { RECIPE_FIELDS, WEIGHTS, type Trained } from './vocabulary.js';

/** Where the harness places the recipe's document (its path relative to the recipe's folder, under /workspace). */
export const RUN_FACTS_PATH = '/workspace/run-facts.md';

const KEYS = ['module', 'profile', 'profiles', 'resumable', 'defaults', 'servedPeakGiB', 'baseLicence', 'compatible'];

type Json = Readonly<Record<string, unknown>>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (field: string, why: string): never => {
  throw new Error(`run-facts.md: ${field} ${why}`);
};
const text = (v: unknown, field: string): string =>
  typeof v === 'string' && v !== '' ? v : fail(field, 'is not a string');
const texts = (v: unknown, field: string): readonly string[] =>
  Array.isArray(v) ? v.map((x, i) => text(x, `${field}[${String(i)}]`)) : fail(field, 'is not a list');

/** The `train` block's defaults: every recipe field a number, and one of the weights. */
function defaultsOf(v: unknown): Trained {
  if (!isObject(v) || !isObject(v['recipe'])) return fail('defaults', 'is not {recipe, weights}');
  const recipe = v['recipe'];
  const stray = Object.keys(recipe).find((k) => !(RECIPE_FIELDS as readonly string[]).includes(k));
  if (stray !== undefined) fail(`defaults.recipe.${stray}`, 'is no recipe field');
  RECIPE_FIELDS.forEach((f) => {
    if (typeof recipe[f] !== 'number' || !Number.isFinite(recipe[f])) fail(`defaults.recipe.${f}`, 'is not a number');
  });
  const weights = v['weights'];
  if (!(WEIGHTS as readonly unknown[]).includes(weights))
    fail('defaults.weights', `is not one of ${WEIGHTS.join(', ')}`);
  return v as unknown as Trained;
}

/**
 * A fenced block labelled `json`, its text: in "```json\n{}\n```" the group is "{}\n"; "```js\n{}\n```" holds no match.
 * Tester:
 * https://regex101.com/?regex=%5E%60%60%60json%5Cn(%5B%5Cs%5CS%5D*%3F)%5E%60%60%60%24&flags=gm&testString=%60%60%60json%0A%7B%7D%0A%60%60%60
 */
const JSON_BLOCK = /^```json\n([\s\S]*?)^```$/gmu;

/** The text of the document's one `json` block, or the refusal naming how many it holds. */
function factsText(markdown: string): string {
  const blocks = [...markdown.matchAll(JSON_BLOCK)].map((m) => m[1] ?? '');
  const [only] = blocks;
  if (blocks.length !== 1 || only === undefined)
    throw new Error(`run-facts.md: holds ${String(blocks.length)} json blocks, not one`);
  return only;
}

/** `run-facts.md` read with the recipe's `chatTimeoutMs`, or an error naming the fact out of its form. */
export function parseRunFacts(markdown: string, chatTimeoutMs: number | undefined): RunFacts {
  let value: unknown;
  try {
    value = JSON.parse(factsText(markdown));
  } catch (error) {
    if (error instanceof SyntaxError) return fail('its json block', 'is not JSON');
    throw error;
  }
  if (!isObject(value)) return fail('', 'is not an object');
  const stray = Object.keys(value).find((k) => !KEYS.includes(k));
  if (stray !== undefined) fail(stray, 'is no fact');
  const missing = KEYS.find((k) => !(k in value));
  if (missing !== undefined) fail(missing, 'is missing');
  const profile = parseProfile(value['profile']);
  if (!profile.ok) return fail(`profile.${profile.field}`, profile.message);
  const profiles = texts(value['profiles'], 'profiles');
  if (!profiles.includes(profile.profile.id)) fail('profiles', `does not list the profile ${profile.profile.id}`);
  const resumable = texts(value['resumable'], 'resumable');
  const unknown = resumable.find((b) => !(BLOCKS as readonly string[]).includes(b));
  if (unknown !== undefined) fail('resumable', `names ${unknown}, which is no block`);
  const peak = value['servedPeakGiB'];
  if (typeof peak !== 'number' || peak <= 0) fail('servedPeakGiB', 'is not a number above 0');
  if (chatTimeoutMs === undefined)
    return fail('chatTimeoutMs', "is not in the director's welcome: its recipe names none");
  return {
    module: text(value['module'], 'module'),
    profile: profile.profile,
    profiles,
    resumable: (block: Block) => resumable.includes(block),
    defaults: defaultsOf(value['defaults']),
    chatTimeoutMs,
    servedPeakGiB: peak as number,
    baseLicence: text(value['baseLicence'], 'baseLicence'),
    compatible: parseCompatible(value['compatible']),
  };
}

// The card's prose, checked and filled by the director before `card` starts (docs/plans/archive/model-training-team.md R18;
// A5; the owner's Answered 25). The release-engineer writes figures only as `{{<number key>}}` placeholders; this
// fills each with the release candidate's number on that key as the ledger holds it, refuses a figure of the prose's
// own, checks every licence involved against the release's in licences/compatible.json and makes the NOTICE lines.
// `card` is then given the finished text. Pure: the ledger's events and the pack's file are passed in.

import type { LedgerEvent } from './ledger.js';
import { datasetsUsed } from './public.js';
import { numbersOf } from './stall.js';

/** licences/compatible.json: a release licence, what may be released under it, and the NOTICE line of each that requires attribution. */
export type Compatible = Readonly<
  Record<string, { readonly accepts: readonly string[]; readonly attribution: Readonly<Record<string, string>> }>
>;

export interface CardInputs {
  /** The release-engineer's prose. */
  readonly prose: string;
  readonly events: readonly LedgerEvent[];
  /** The release candidate's iteration: its numbers are its verdict's and every later reading of its files (R32). */
  readonly candidate: number;
  readonly release: { readonly name: string; readonly licence: string };
  readonly base: { readonly id: string; readonly licence: string };
  /** The licence the specification declares for its own data. */
  readonly dataLicence: string;
  /** The licence of every `training` dataset the run used (R20a). */
  readonly trainingDatasets: readonly string[];
  readonly compatible: Compatible;
}

export type CardProse =
  | { readonly ok: true; readonly text: string; readonly notice: readonly string[] }
  | { readonly ok: false; readonly refusal: string };

/**
 * A placeholder, `{{` and `}}` around anything without a brace. In "scores {{tool-gate.score@select.0}}." it matches
 * "{{tool-gate.score@select.0}}" with the group "tool-gate.score@select.0"; "{tool-gate.score}" holds no match. Tester:
 * https://regex101.com/?regex=%5C%7B%5C%7B%28%5B%5E%7B%7D%5D*%29%5C%7D%5C%7D&flags=g&testString=scores%20%7B%7Btool-gate.score%40select.0%7D%7D.
 */
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/**
 * A figure: a run of digits, with any decimal or thousands part. In "by 93.5 points" it matches "93.5"; in "1,196 keys"
 * "1,196"; "no figure" holds no match. Tester:
 * https://regex101.com/?regex=%5Cd%2B%28%3F%3A%5B.%2C%5D%5Cd%2B%29*&testString=by%2093.5%20points%2C%201%2C196%20keys
 */
const FIGURE = /\d+(?:[.,]\d+)*/;

/** licences/compatible.json, read, or an error naming what is wrong. */
export function parseCompatible(value: unknown): Compatible {
  const file = 'licences/compatible.json';
  const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(value)) throw new Error(`${file} is not an object`);
  return Object.fromEntries(
    Object.entries(value).map(([release, entry]) => {
      if (!isObject(entry)) throw new Error(`${file} ${release} is not an object`);
      const stray = Object.keys(entry).find((k) => k !== 'accepts' && k !== 'attribution');
      if (stray !== undefined) throw new Error(`${file} ${release} holds the key ${stray}`);
      const { accepts, attribution } = entry;
      if (!Array.isArray(accepts) || !accepts.every((a) => typeof a === 'string' && a !== ''))
        throw new Error(`${file} ${release}.accepts is not a list of licence ids`);
      if (!isObject(attribution)) throw new Error(`${file} ${release}.attribution is not an object`);
      for (const [licence, line] of Object.entries(attribution)) {
        if (typeof line !== 'string' || line === '')
          throw new Error(`${file} ${release}.attribution.${licence} is not a NOTICE line`);
        if (!accepts.includes(licence))
          throw new Error(`${file} ${release}.attribution.${licence} is a licence ${release} does not accept`);
      }
      return [release, { accepts: accepts as string[], attribution: attribution as Record<string, string> }];
    }),
  );
}

/** Every licence involved, each with what it is the licence of, in the order base, the job's data, the datasets. */
function parties(inputs: CardInputs): readonly (readonly [string, string])[] {
  return [
    [inputs.base.licence, 'the base'],
    [inputs.dataLicence, "the job's data"],
    ...inputs.trainingDatasets.map((l) => [l, 'a training dataset'] as const),
  ];
}

/** The prose with every placeholder filled, or the first key the ledger holds no number on. */
function filled(inputs: CardInputs): { readonly text: string } | { readonly missing: string } {
  const numbers = numbersOf(inputs.events, inputs.candidate);
  const keys = [...inputs.prose.matchAll(PLACEHOLDER)].map((m) => m[1] ?? '');
  const missing = keys.find((key) => numbers[key] === undefined);
  if (missing !== undefined) return { missing };
  return { text: inputs.prose.replaceAll(PLACEHOLDER, (_whole, key: string) => String(numbers[key])) };
}

/**
 * The prose checked and filled (R18): a placeholder the ledger holds no number on, a figure outside a placeholder that
 * is not part of the release's name, the base's id, a licence id or a public dataset's repository, revision or set, and a licence the release's does not accept each
 * refuse it; otherwise the finished text and the NOTICE lines, each once.
 */
export function checkCardProse(inputs: CardInputs): CardProse {
  const fill = filled(inputs);
  if ('missing' in fill) return { ok: false, refusal: `${fill.missing} is not in the ledger` };
  const licences = parties(inputs).map(([licence]) => licence);
  // R20a: the card names every dataset used and its licence, so a figure inside either is not the prose's own.
  const datasets = datasetsUsed(inputs.events).flatMap((d) => [d.repo, d.revision, d.set, d.licence]);
  const names = [inputs.release.name, inputs.base.id, inputs.release.licence, ...licences, ...datasets].toSorted(
    (a, b) => b.length - a.length,
  );
  const own = names.reduce((rest, name) => rest.replaceAll(name, ' '), inputs.prose.replaceAll(PLACEHOLDER, ' '));
  const figure = FIGURE.exec(own);
  if (figure !== null) return { ok: false, refusal: `the prose holds ${figure[0]}, a figure of its own` };
  const entry = inputs.compatible[inputs.release.licence];
  const refused = parties(inputs).find(([licence]) => entry?.accepts.includes(licence) !== true);
  if (refused !== undefined)
    return {
      ok: false,
      refusal: `${refused[0]} (${refused[1]}) may not be released under ${inputs.release.licence}`,
    };
  const notice = [...new Set(licences)].flatMap((l) => {
    const line = entry?.attribution[l];
    return line === undefined ? [] : [line];
  });
  return { ok: true, text: fill.text, notice };
}

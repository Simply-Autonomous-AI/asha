// The vocabulary of a change (docs/plans/archive/model-training-team.md R13, R3c, R35; its build notes "The vocabulary of a
// change"): closed — a pre-registration names nothing else — with what reverses what, and a finding's key, the one
// form an iteration's finding and an imported one share.

const OPERATIONS = ['add-rows', 'remove-rows', 'replace-rows'] as const;
const SHAPES = ['call', 'answer-at-start', 'answer-after-result', 'text-and-call', 'other'] as const;
export const RECIPE_FIELDS = [
  'learningRate',
  'rank',
  'alpha',
  'dropout',
  'epochs',
  'stopAfter',
  'maxSeqTokens',
  'gradAccum',
] as const;
export const WEIGHTS = ['attention', 'mlp', 'attention+mlp'] as const;

export type Kind = 'data' | 'recipe' | 'weights';
type RecipeField = (typeof RECIPE_FIELDS)[number];
type Weights = (typeof WEIGHTS)[number];
type Direction = 'up' | 'down';

/** The 26 targets, by kind: 15 of data, 8 of recipe, 3 of weights. */
export const TARGETS: ReadonlyMap<Kind, readonly string[]> = new Map<Kind, readonly string[]>([
  ['data', OPERATIONS.flatMap((op) => SHAPES.map((shape) => `${op}:${shape}`))],
  ['recipe', RECIPE_FIELDS],
  ['weights', WEIGHTS],
]);

/** One change: a kind, a target and, for a recipe field, its new value. */
export type Change =
  | { readonly kind: 'data'; readonly target: string }
  | { readonly kind: 'recipe'; readonly target: RecipeField; readonly value: number }
  | { readonly kind: 'weights'; readonly target: Weights };

/** Whether a kind and a target are of the vocabulary. */
export function inVocabulary(kind: string, target: string): boolean {
  return (TARGETS.get(kind as Kind) ?? []).includes(target);
}

/** A change from a pre-registration's fields, or why it is outside the vocabulary. */
export function changeOf(
  kind: string,
  target: string,
  value: number | null,
): { readonly ok: true; readonly change: Change } | { readonly ok: false; readonly message: string } {
  if (!inVocabulary(kind, target)) return { ok: false, message: `${kind} ${target} is not of the vocabulary` };
  if (kind === 'recipe') {
    if (value === null || !Number.isFinite(value))
      return { ok: false, message: `recipe ${target} needs a finite value` };
    return { ok: true, change: { kind: 'recipe', target: target as RecipeField, value } };
  }
  if (value !== null) return { ok: false, message: `${kind} ${target} takes no value` };
  return kind === 'data'
    ? { ok: true, change: { kind: 'data', target } }
    : { ok: true, change: { kind: 'weights', target: target as Weights } };
}

/** What an iteration trained, as far as reversing is concerned: its recipe's fields and its trained weights. */
export interface Trained {
  readonly recipe: Readonly<Record<RecipeField, number>>;
  readonly weights: Weights;
  /**
   * The seed a seed sweep's arm trained, kept by every later iteration of its line; absent, the `train` block's own
   * (R3a; the plan's Answered 63).
   */
  readonly seed?: number;
}

/**
 * Whether `change` reverses `earlier`, the change its parent was made by, the parent's parent having trained
 * `grandparent` (the vocabulary's third column): `add-rows` of a shape reverses `remove-rows` of it and the other way
 * round, and `replace-rows` of a shape reverses itself; a recipe change that sets the field `earlier` changed back to
 * the grandparent's value; a weights change back to the grandparent's weights. The base's are the `train` block's
 * defaults, which `stall.ts` is given; with no grandparent known, only a data change can be found to reverse.
 */
export function reverses(change: Change, earlier: Change, grandparent: Trained | null): boolean {
  if (change.kind === 'data' && earlier.kind === 'data') {
    const [op, shape] = change.target.split(':');
    const [earlierOp, earlierShape] = earlier.target.split(':');
    if (shape !== earlierShape) return false;
    if (op === 'replace-rows') return earlierOp === 'replace-rows';
    return (op === 'add-rows' && earlierOp === 'remove-rows') || (op === 'remove-rows' && earlierOp === 'add-rows');
  }
  if (grandparent === null) return false;
  if (change.kind === 'recipe' && earlier.kind === 'recipe')
    return change.target === earlier.target && change.value === grandparent.recipe[change.target];
  if (change.kind === 'weights' && earlier.kind === 'weights') return change.target === grandparent.weights;
  return false;
}

/** A finding: a kind and target of the vocabulary, a measure, a set by its id alone, and a direction (R3c, R35). */
export interface Finding {
  readonly kind: Kind;
  readonly target: string;
  readonly measure: string;
  readonly set: string;
  readonly direction: Direction;
}

/** `<kind>/<target>/<measure>@<set>/<direction>` (R3c). */
export function findingKey(finding: Finding): string {
  return `${finding.kind}/${finding.target}/${finding.measure}@${finding.set}/${finding.direction}`;
}

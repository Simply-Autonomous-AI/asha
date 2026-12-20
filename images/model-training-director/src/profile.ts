// A base's profile (docs/plans/archive/model-training-team.md R9; its build notes "A base's profile"): `bases/<id>.json` of the
// pack, eight fields, parsed or refused naming the field; checked against the catalogue entries it names; and the
// specification's base looked up among the profiles there are.

const TOOL_CALL_FORMATS = ['name[ARGS]json', 'tagged-json'] as const;
type ToolCallFormat = (typeof TOOL_CALL_FORMATS)[number];

export interface Profile {
  readonly id: string;
  readonly chatTemplateSha256: string;
  /** How `score` parses a reply (R37): `end` is the `tagged-json` format's, and only its. */
  readonly toolCall: { readonly start: string; readonly format: ToolCallFormat; readonly end: string | null };
  readonly stop: readonly string[];
  readonly loraTargets: { readonly attention: readonly string[]; readonly mlp: readonly string[] };
  readonly tensors: number;
  /** One member, the `servedAs` file's own type (R9). */
  readonly quantisations: readonly [string];
  readonly servedAs: string;
}

export type ProfileResult =
  | { readonly ok: true; readonly profile: Profile }
  | { readonly ok: false; readonly field: string; readonly message: string };

const FIELDS = ['id', 'chatTemplateSha256', 'toolCall', 'stop', 'loraTargets', 'tensors', 'quantisations', 'servedAs'];

/** A sha256 in lower-case hex: matches 64 of 0-9a-f; rejects "ABC" and 63 characters. Tester:
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=ABC */
const SHA256_HEX = /^[0-9a-f]{64}$/;

class Refused extends Error {
  constructor(
    readonly field: string,
    readonly reason: string,
  ) {
    super(`${field}: ${reason}`);
  }
}

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown, field: string, keys: readonly string[], required: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Refused(field === '' ? 'profile' : field, 'must be an object');
  const record = value as Json;
  const at = (key: string) => (field === '' ? key : `${field}.${key}`);
  for (const key of Object.keys(record)) if (!keys.includes(key)) throw new Refused(at(key), 'is not a key of it');
  for (const key of required) if (!(key in record)) throw new Refused(at(key), 'is required');
  return record;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Refused(field, 'must be a non-empty string');
  return value;
}

function texts(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Refused(field, 'must be a non-empty list');
  return (value as readonly unknown[]).map((v, i) => text(v, `${field}[${String(i)}]`));
}

function parse(value: unknown): Profile {
  const p = object(value, '', FIELDS, FIELDS);
  const sha = text(p.chatTemplateSha256, 'chatTemplateSha256');
  if (!SHA256_HEX.test(sha)) throw new Refused('chatTemplateSha256', 'must be a sha256 in lower-case hex');
  const t = object(p.toolCall, 'toolCall', ['start', 'format', 'end'], ['start', 'format']);
  const format = t.format;
  if (format !== 'name[ARGS]json' && format !== 'tagged-json')
    throw new Refused('toolCall.format', `must be one of the scorer's formats, ${TOOL_CALL_FORMATS.join(' or ')}`);
  let end: string | null = null;
  if (format === 'tagged-json') end = text(t.end, 'toolCall.end');
  else if ('end' in t) throw new Refused('toolCall.end', "is the tagged-json format's alone");
  const l = object(p.loraTargets, 'loraTargets', ['attention', 'mlp'], ['attention', 'mlp']);
  const tensors = p.tensors;
  if (typeof tensors !== 'number' || !Number.isInteger(tensors) || tensors < 1)
    throw new Refused('tensors', 'must be a whole number from 1');
  const quantisations = texts(p.quantisations, 'quantisations');
  const [only] = quantisations;
  if (only === undefined || quantisations.length !== 1)
    throw new Refused('quantisations', "must name exactly one, the servedAs file's own");
  return {
    id: text(p.id, 'id'),
    chatTemplateSha256: sha,
    toolCall: { start: text(t.start, 'toolCall.start'), format, end },
    stop: texts(p.stop, 'stop'),
    loraTargets: { attention: texts(l.attention, 'loraTargets.attention'), mlp: texts(l.mlp, 'loraTargets.mlp') },
    tensors,
    quantisations: [only],
    servedAs: text(p.servedAs, 'servedAs'),
  };
}

/** A profile, parsed, or the first refusal, naming the field (R9). */
export function parseProfile(value: unknown): ProfileResult {
  try {
    return { ok: true, profile: parse(value) };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, field: error.field, message: error.reason };
    throw error;
  }
}

/** What a profile's check needs of one catalogue entry: its kind, a `hosted` entry's `serve.env`, a chat entry's peak. */
export interface EntryFacts {
  readonly kind: string;
  readonly serveEnv: string | null;
  readonly residentPeakGiB: number | null;
}

/**
 * The refusal, or null: the profile's `id` must be a `hosted` entry of the pack with `serve.env` `train`, and its
 * `servedAs` a `chat` entry, the pack's or the tree's, with a recorded `serve.residentPeakGiB` (R9).
 */
export function profileEntriesProblem(
  profile: Profile,
  packEntries: ReadonlyMap<string, EntryFacts>,
  chatEntries: ReadonlyMap<string, EntryFacts>,
): { readonly field: string; readonly message: string } | null {
  const own = packEntries.get(profile.id);
  if (own?.kind !== 'hosted' || own.serveEnv !== 'train')
    return { field: 'id', message: `${profile.id} is no hosted entry of the pack with serve.env train` };
  const served = chatEntries.get(profile.servedAs);
  if (served?.kind !== 'chat' || served.residentPeakGiB === null)
    return { field: 'servedAs', message: `${profile.servedAs} is no chat entry with a recorded peak` };
  return null;
}

/** R9's refusal of a base no profile names, listing the profiles there are by id, sorted. */
function noProfileMessage(base: string, ids: readonly string[]): string {
  const sorted = ids.toSorted((a, b) => a.localeCompare(b, 'en'));
  return `base ${base} has no profile; the profiles are ${sorted.join(', ')}`;
}

/**
 * R9's refusal of a base no profile names, or null when one names it. The director checks a specification's base by
 * it against the run's facts' `profiles`, the ids of the pack's `bases/`.
 */
export function noProfileRefusal(base: string, ids: readonly string[]): string | null {
  return ids.includes(base) ? null : noProfileMessage(base, ids);
}

/** The base's profile, or the refusal naming the profiles there are (R9). */
export function profileOf(
  base: string,
  profiles: readonly Profile[],
): { readonly ok: true; readonly profile: Profile } | { readonly ok: false; readonly message: string } {
  const found = profiles.find((p) => p.id === base);
  if (found !== undefined) return { ok: true, profile: found };
  return {
    ok: false,
    message: noProfileMessage(
      base,
      profiles.map((p) => p.id),
    ),
  };
}

// The preparation's public datasets (docs/plans/archive/model-training-team.md R20, R20a, R28 (4); its build notes "The
// director", unit 3, and the answer forms' `eval-builder` and `analyst`), read from the ledger: where the public part of
// the preparation stands — the eval-builder's choice of datasets through the daemon's search and stage, each staged
// dataset's licence read by the eval-builder and the analyst and decided by rule (`datasets.ts`), then adapted and
// frozen as a reported set (the owner's Answered 26). Pure: `publicStep` names the step, the turns do it, one a
// delivery. The readings this file makes where the notes are silent are the plan's Answered 68, the lead's call under
// the owner's 2026-11-26 instruction: every answer used is a `dataset` event of the ledger, holding only the host's
// closed fields, the licence identifiers and the clause the licence's own text holds — never a member's free text; a
// staged dataset's licence file is read by an `inspect` job into the space `measure`, which the director alone mounts.

import type { FormRead } from './consults.js';
import { licenceDecision } from './datasets.js';
import type { DatasetEvent, FrozenEvent, JobEvent, LedgerEvent } from './ledger.js';

/** The measure kinds the engine adapts a public dataset to (R20; the measures' `function-calling` row). */
const PUBLIC_KINDS: readonly string[] = ['function-calling'];
/** R28 (4): the eval-builder's searches and datasets at their most. */
const MAX_SEARCHES = 3;
const MAX_DATASETS = 4;
/** A licence text given to a member at its longest: the notes' bound on a file of text the director passes. */
export const LICENCE_TEXT_MAX_BYTES = 65_536;
/** A quoted failure at its longest (R3's 200 characters). */
const DETAIL_CHARS = 200;

/**
 * A staged dataset's licence file: a top-level LICENSE, LICENCE or COPYING with no extension, as the stage takes it
 * (src/daemon/datasets/index.ts LICENCE_FILE). Matches "LICENSE" and "copying"; not "LICENSE.md" or "docs/LICENSE".
 * Tester: https://regex101.com/?regex=%5E(LICEN%5BCS%5DE%7CCOPYING)%24&flags=i&testString=LICENSE%0ALICENSE.md
 */
const LICENCE_FILE = /^(LICEN[CS]E|COPYING)$/i;

/** The eval-builder's choice, one answer at a time. */
export type Selection =
  | { readonly form: 'search'; readonly query: string }
  | { readonly form: 'dataset'; readonly repo: string; readonly measure: string }
  | { readonly form: 'done' };

/** A licence's two readings: the eval-builder's, and the analyst's confirmation or rejection. */
export type LicenceMember = 'eval-builder' | 'analyst';

/** The step the public part of the preparation is at; null once every dataset is frozen or left out. */
export type PublicStep =
  | { readonly step: 'select' }
  | { readonly step: 'licence-text'; readonly entry: string; readonly file: string }
  | { readonly step: 'read'; readonly entry: string; readonly member: LicenceMember }
  | { readonly step: 'adapt'; readonly entry: string; readonly measure: string }
  | {
      readonly step: 'validate';
      readonly entry: string;
      readonly set: string;
      readonly kind: string;
      readonly adapted: string;
    };

type Of<S extends DatasetEvent['step']> = Extract<DatasetEvent, { step: S }>;

/** The ledger's `dataset` events, in order. */
const datasetEvents = (events: readonly LedgerEvent[]): readonly DatasetEvent[] =>
  events.filter((e): e is DatasetEvent => e.event === 'dataset');

const ofStep = <S extends DatasetEvent['step']>(events: readonly LedgerEvent[], step: S): readonly Of<S>[] =>
  datasetEvents(events).filter((e): e is Of<S> => e.step === step);

/** The datasets staged with a licence file, in the order they were staged. */
export const stagedWithLicence = (
  events: readonly LedgerEvent[],
): readonly (Of<'stage'> & { readonly entry: string; readonly licenceFile: string })[] =>
  ofStep(events, 'stage').filter(
    (s): s is Of<'stage'> & { readonly entry: string; readonly licenceFile: string } =>
      s.entry !== null && s.licenceFile !== null,
  );

/** The `inspect` job that read `entry`'s licence file, its `of` (Answered 68). */
export const licenceOf = (entry: string): string => `licence:${entry}`;
/** The `adapt-dataset` job of `entry`, its `of`. */
export const adaptOf = (entry: string): string => `adapt:${entry}`;
/** Where `inspect` copies `entry`'s licence file in the space `measure`: its write path, and the file under it. */
export const licenceWrite = (entry: string): string => `space:measure/licences/${entry}`;
export const licenceCopy = (entry: string, file: string): string => `licences/${entry}/${file}`;
/** The job folder's staged dataset `entry` (R20), as the root `job` gives it to a job. */
export const stagedFolder = (entry: string): string => `run/datasets/${entry}/files`;

/** The k-th public set's id, from 1, in the order the datasets were decided used: `public-1`. */
const publicSetId = (k: number): string => `public-${String(k)}`;

/** Each dataset decided used, in order, with its set's id. */
function usedSets(events: readonly LedgerEvent[]): readonly { readonly entry: string; readonly set: string }[] {
  return ofStep(events, 'decided')
    .filter((d) => d.licence !== null)
    .map((d, i) => ({ entry: d.entry, set: publicSetId(i + 1) }));
}

const jobOf = (events: readonly LedgerEvent[], of: string): JobEvent | undefined =>
  events.find((e): e is JobEvent => e.event === 'job' && e.iteration === 0 && e.of === of);

const readingOf = (events: readonly LedgerEvent[], entry: string, member: LicenceMember): Of<'reading'> | undefined =>
  ofStep(events, 'reading').find((r) => r.entry === entry && r.member === member);

/** Where one staged dataset is: its licence's text, its two readings, its decision, its adapting and its freezing. */
function datasetStep(
  events: readonly LedgerEvent[],
  staged: Of<'stage'> & { readonly entry: string; readonly licenceFile: string },
): PublicStep | null {
  const { entry } = staged;
  if (jobOf(events, licenceOf(entry)) === undefined) return { step: 'licence-text', entry, file: staged.licenceFile };
  const decided = ofStep(events, 'decided').find((d) => d.entry === entry);
  if (decided === undefined) {
    if (readingOf(events, entry, 'eval-builder') === undefined) return { step: 'read', entry, member: 'eval-builder' };
    return { step: 'read', entry, member: 'analyst' };
  }
  if (decided.licence === null) return null;
  const adapted = jobOf(events, adaptOf(entry));
  if (adapted === undefined) return { step: 'adapt', entry, measure: staged.measure };
  const set = usedSets(events).find((u) => u.entry === entry)?.set;
  if (set === undefined) throw new Error(`the dataset ${entry} is decided used and has no public set`);
  const frozen = events.some((e): e is FrozenEvent => e.event === 'frozen' && e.set === set);
  return frozen ? null : { step: 'validate', entry, set, kind: staged.measure, adapted: adapted.job };
}

/**
 * The step the public part of the preparation is at (R4: the first with no event), or null once every dataset is
 * frozen or left out: the eval-builder's choice until it answers DONE; then each dataset staged with a licence file,
 * in the order staged — its licence's text, the eval-builder's reading, the analyst's, then `adapt-dataset` and
 * `validate-evals` for one decided used.
 */
export function publicStep(events: readonly LedgerEvent[]): PublicStep | null {
  if (ofStep(events, 'done').length === 0) return { step: 'select' };
  return stagedWithLicence(events).reduce<PublicStep | null>(
    (found, staged) => found ?? datasetStep(events, staged),
    null,
  );
}

/** The last non-empty line of an answer, trimmed. */
const lastLine = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.trim())
    .findLast((l) => l !== '') ?? '';

/**
 * `SEARCH <query>`: matches "SEARCH function calling" with "function calling"; not "SEARCH" or "SEARCH ". Tester:
 * https://regex101.com/?regex=%5ESEARCH%20(%5CS.*)%24&testString=SEARCH%20function%20calling%0ASEARCH%20
 */
const SEARCH = /^SEARCH (\S.*)$/;
/**
 * `DATASET <repository> FOR <measure kind>`: matches "DATASET acme/calls FOR function-calling"; not "DATASET acme/calls"
 * or "DATASET a b FOR x". Tester:
 * https://regex101.com/?regex=%5EDATASET%20(%5CS%2B)%20FOR%20(%5CS%2B)%24&testString=DATASET%20acme%2Fcalls%20FOR%20function-calling
 */
const DATASET = /^DATASET (\S+) FOR (\S+)$/;
/** The daemon's bound on a query (the plan's Answered 44): 1 to 256 characters. */
const QUERY_CHARS = 256;

/** The eval-builder's choice (the answer forms): `SEARCH`, `DATASET … FOR …` or `DONE`, within R28 (4)'s counts. */
export function parseSelection(text: string, events: readonly LedgerEvent[]): FormRead<Selection> {
  const line = lastLine(text);
  if (line === 'DONE') return { ok: true, value: { form: 'done' } };
  const search = SEARCH.exec(line);
  if (search !== null) {
    const query = search[1] ?? '';
    if (ofStep(events, 'search').length >= MAX_SEARCHES)
      return {
        ok: false,
        fault: `at most ${String(MAX_SEARCHES)} searches are made, and ${String(MAX_SEARCHES)} were`,
      };
    if (query.length > QUERY_CHARS) return { ok: false, fault: `a query is at most ${String(QUERY_CHARS)} characters` };
    return { ok: true, value: { form: 'search', query } };
  }
  const named = DATASET.exec(line);
  if (named !== null) {
    const [, repo = '', measure = ''] = named;
    if (ofStep(events, 'stage').length >= MAX_DATASETS)
      return {
        ok: false,
        fault: `at most ${String(MAX_DATASETS)} datasets are named, and ${String(MAX_DATASETS)} were`,
      };
    if (!PUBLIC_KINDS.includes(measure))
      return { ok: false, fault: `${measure} is not a measure kind the engine adapts (${PUBLIC_KINDS.join(', ')})` };
    return { ok: true, value: { form: 'dataset', repo, measure } };
  }
  return {
    ok: false,
    fault: 'the answer does not end SEARCH <query>, DATASET <repository> FOR <measure kind> or DONE',
  };
}

/**
 * The eval-builder's reading (the answer forms): `LICENCE <id> PERMITS evaluation "<quoted clause>"`, or `LICENCE
 * unclear`. Matches `LICENCE mit PERMITS evaluation "Permission is hereby granted"`; not `LICENCE mit PERMITS use "x"`.
 * Tester: https://regex101.com/?regex=%5ELICENCE%20(%5CS%2B)%20PERMITS%20evaluation%20%22(.%2B)%22%24&testString=LICENCE%20mit%20PERMITS%20evaluation%20%22Permission%20is%20hereby%20granted%22
 */
const READING = /^LICENCE (\S+) PERMITS evaluation "(.+)"$/;

/** The eval-builder's reading of a licence: its identifier and clause, or both null for `LICENCE unclear`. */
export function parseReading(
  text: string,
): FormRead<{ readonly licence: string | null; readonly clause: string | null }> {
  const line = lastLine(text);
  if (line === 'LICENCE unclear') return { ok: true, value: { licence: null, clause: null } };
  const read = READING.exec(line);
  if (read === null)
    return {
      ok: false,
      fault: 'the answer does not end LICENCE <id> PERMITS evaluation "<clause>" or LICENCE unclear',
    };
  return { ok: true, value: { licence: read[1] ?? '', clause: read[2] ?? '' } };
}

/**
 * The analyst's check (the answer forms, in the preparation): `CONFIRM <licence id>`, or `REJECT <one line>`, whose line
 * is not kept. Matches "CONFIRM mit"; not "CONFIRM" or "CONFIRM a b". Tester:
 * https://regex101.com/?regex=%5ECONFIRM%20(%5CS%2B)%24&testString=CONFIRM%20mit%0ACONFIRM%20a%20b
 */
const CONFIRM = /^CONFIRM (\S+)$/;

/** The analyst's check: the identifier it confirms, or null when it rejects the reading. */
export function parseCheck(text: string): FormRead<{ readonly confirmed: string | null }> {
  const line = lastLine(text);
  const confirmed = CONFIRM.exec(line);
  if (confirmed !== null) return { ok: true, value: { confirmed: confirmed[1] ?? '' } };
  if (line.startsWith('REJECT ') && line.length > 'REJECT '.length) return { ok: true, value: { confirmed: null } };
  return { ok: false, fault: 'the answer does not end CONFIRM <licence id> or REJECT <one line>' };
}

/**
 * R20a's decision for `entry`, from its two recorded readings, its licence's text and the specification's
 * `data.publicLicences`: used (the licence id), or left out with its reason. At done a run stages only
 * `evaluation-only` datasets, so `licences/permissive.json` is never read.
 */
export function decide(
  events: readonly LedgerEvent[],
  entry: string,
  text: string,
  accepted: readonly string[],
): { readonly licence: string | null; readonly reason: string | null } {
  const builder = readingOf(events, entry, 'eval-builder');
  if (builder === undefined) throw new Error(`the dataset ${entry} has no reading of the eval-builder`);
  const { licence, clause } = builder;
  if (licence === undefined || clause === undefined)
    throw new Error(`the dataset ${entry}'s reading of the eval-builder holds no licence and clause`);
  const reading = licence === null ? 'LICENCE unclear' : `LICENCE ${licence} PERMITS evaluation "${clause ?? ''}"`;
  const analyst = readingOf(events, entry, 'analyst');
  if (licence !== null && analyst === undefined) throw new Error(`the dataset ${entry} has no check of the analyst`);
  const confirmed = analyst?.confirmed ?? null;
  const check = confirmed === null ? 'REJECT the reading' : `CONFIRM ${confirmed}`;
  const decision = licenceDecision(reading, check, text, accepted, 'evaluation-only', []);
  return decision.use ? { licence: decision.licence, reason: null } : { licence: null, reason: decision.reason };
}

/** A refusal or failure as the ledger keeps it: `<reason>: <detail>`, at most 200 characters (R3). */
export const refusalText = (reason: string, detail: string): string => `${reason}: ${detail}`.slice(0, DETAIL_CHARS);

/** The licence file among a stage's files, or null when it has none. */
export const licenceFileOf = (files: readonly { readonly path: string }[]): string | null =>
  files.find((f) => LICENCE_FILE.test(f.path))?.path ?? null;

/** The eval-builder's ask for its next choice: the measure kinds, the bounds, and every search and stage so far. */
export function selectionAsk(events: readonly LedgerEvent[], tag: string, why: string | null): string {
  const searches = ofStep(events, 'search');
  const stages = ofStep(events, 'stage');
  const found = searches.flatMap((s, i) => [
    s.refused === null
      ? `search ${String(i + 1)} found ${String(s.results.length)}:`
      : `search ${String(i + 1)} failed (${s.refused})`,
    ...s.results.map(
      (r) =>
        `  ${r.id} licences ${r.licences.length === 0 ? 'none' : r.licences.join(',')} size ${r.size === null ? 'unknown' : String(r.size)} downloads ${String(r.downloads)}`,
    ),
  ]);
  const named = stages.map((s) => {
    if (s.entry === null) return `dataset ${s.repo} for ${s.measure}: refused (${s.refused ?? ''})`;
    if (s.licenceFile === null) return `dataset ${s.repo} for ${s.measure}: staged, with no licence file, so left out`;
    return `dataset ${s.repo} for ${s.measure}: staged as ${s.entry}`;
  });
  return [
    tag,
    `Choose public evaluation datasets for this run, of a measure kind the engine adapts: ${PUBLIC_KINDS.join(', ')}.`,
    `Search at most ${String(MAX_SEARCHES)} times and name at most ${String(MAX_DATASETS)} datasets; each is used only for evaluation, and only when its licence permits it.`,
    ...found,
    ...named,
    'Answer SEARCH <query>, DATASET <repository> FOR <measure kind>, or DONE.',
    ...(why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`]),
  ].join('\n');
}

/** A licence reader's ask: the dataset, its licence file's text, and for the analyst the eval-builder's reading. */
export function licenceAsk(props: {
  readonly events: readonly LedgerEvent[];
  readonly entry: string;
  readonly member: LicenceMember;
  readonly text: string;
  readonly tag: string;
  readonly why: string | null;
}): string {
  const staged = stagedWithLicence(props.events).find((s) => s.entry === props.entry);
  if (staged === undefined) throw new Error(`the dataset ${props.entry} was not staged with a licence file`);
  const builder = readingOf(props.events, props.entry, 'eval-builder');
  const asked =
    props.member === 'eval-builder'
      ? [
          `Read the licence of the public dataset ${staged.repo} at revision ${staged.revision ?? ''}, its file ${staged.licenceFile}, below: does it permit using the dataset to evaluate a model?`,
          'Answer LICENCE <licence id> PERMITS evaluation "<the clause you relied on, quoted exactly>", or LICENCE unclear.',
        ]
      : [
          `The eval-builder read the licence of the public dataset ${staged.repo} at revision ${staged.revision ?? ''}, its file ${staged.licenceFile}, below, as ${builder?.licence ?? ''}, permitting evaluation by the clause "${builder?.clause ?? ''}".`,
          'Answer CONFIRM <licence id> if the licence is that one and permits evaluation, or REJECT <one line>.',
        ];
  return [
    props.tag,
    ...asked,
    ...(props.why === null ? [] : [`Your last answer was refused: ${props.why}. Answer again in your forms.`]),
    `--- ${staged.licenceFile} ---`,
    props.text,
  ].join('\n');
}

/** One public dataset frozen, as the `prepared` event and the card name it (R20a: every dataset used and its licence). */
export interface UsedDataset {
  readonly set: string;
  readonly repo: string;
  readonly revision: string;
  readonly entry: string;
  readonly licence: string;
  readonly use: 'evaluation-only';
}

/** One dataset named and not used, with why (R20a: "record why, and go on without it"). */
export interface LeftOutDataset {
  readonly repo: string;
  readonly reason: string;
}

/** The `prepared` event's `datasets` and `leftOut` (R28): every dataset frozen, and every one named and left out. */
export function preparedDatasets(events: readonly LedgerEvent[]): {
  readonly datasets: readonly UsedDataset[];
  readonly leftOut: readonly LeftOutDataset[];
} {
  const used = usedSets(events);
  const decided = ofStep(events, 'decided');
  const datasets = ofStep(events, 'stage').flatMap((s) => {
    const u = used.find((x) => x.entry === s.entry);
    const licence = decided.find((d) => d.entry === s.entry)?.licence;
    if (u === undefined || s.entry === null || s.revision === null || licence === null || licence === undefined)
      return [];
    return [
      { set: u.set, repo: s.repo, revision: s.revision, entry: s.entry, licence, use: 'evaluation-only' as const },
    ];
  });
  const leftOut = ofStep(events, 'stage').flatMap((s): readonly LeftOutDataset[] => {
    if (s.entry === null) return [{ repo: s.repo, reason: `its stage was refused (${s.refused ?? ''})` }];
    if (s.licenceFile === null) return [{ repo: s.repo, reason: 'it has no licence file' }];
    const reason = decided.find((d) => d.entry === s.entry)?.reason;
    return reason === null || reason === undefined ? [] : [{ repo: s.repo, reason }];
  });
  return { datasets, leftOut };
}

/** The datasets the `prepared` event names as used, for the card (R20a). */
export function datasetsUsed(events: readonly LedgerEvent[]): readonly UsedDataset[] {
  const prepared = events.find((e) => e.event === 'prepared');
  if (prepared === undefined) return [];
  return prepared.datasets as readonly UsedDataset[];
}

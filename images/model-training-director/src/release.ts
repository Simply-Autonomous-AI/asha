// The release (docs/plans/archive/model-training-team.md R16, R18, R19; its build notes "The director", unit 6): an iteration
// that meets every objective in force goes to the release check at once. Where the release stands is read from the
// ledger alone, as every other unit's is (R4): the specification's `inspect` again and the chat templates of the two
// files shipped (R2, R16); one reading of each reported set on the candidate, and every `mlx` measure in force taken
// again from the fused safetensors alone (R16); the `reading` event of those numbers, a miss ending the run `stopped:
// release check (<measure>)`; the release-engineer's prose, checked and filled (`card-prose.ts`, R18) and given to
// `card`; and the card's files collected and posted. Pure: the turns (`turns.ts`) do each step, one a delivery. The
// readings this file makes where the notes are silent are the plan's Answered 55, the lead's call under the owner's
// 2026-11-26 instruction.

import type { FormRead } from './consults.js';
import type { FrozenEvent, JobEvent, LedgerEvent } from './ledger.js';
import { readingStep, type ReadingStep } from './readings.js';
import { frozenSets, fusedRecheckSets, inForceOf, meets, readingsAt, releaseNumbers, type SetReading } from './sets.js';
import { datasetsUsed } from './public.js';
import { objectivesInForce } from './stall.js';

/**
 * The release check's readings are reading 2 of the candidate: its own (reading 1) were its iteration's, with the
 * adapter, so the fused file's numbers on an `mlx` set in force are told from them by their reading (Answered 55).
 */
export const RELEASE_READING = 2;
/** The member that writes the card's prose (the notes' team table). */
export const ENGINEER = 'release-engineer';
/** What the `inspect` of the specification before the release check is recorded as being of (R2). */
export const RELEASE_INSPECT = 'release';

const SECONDS_AN_HOUR = 3_600;
/** The blocks whose jobs load a model on the GPU, as `analyst.ts` counts an iteration's (a collection does too). */
const GPU_BLOCKS: ReadonlySet<string> = new Set(['measure']);
/** The blocks whose numbers a release reading gives. */
const READING_BLOCKS: ReadonlySet<string> = new Set(['measure', 'score']);

/** The release candidate: the last verdict's iteration when it missed nothing (R16 "The end"), else null. */
export function candidateOf(events: readonly LedgerEvent[]): number | null {
  const last = events.findLast((e) => e.event === 'verdict');
  return last?.missed.length === 0 ? last.iteration : null;
}

/**
 * What the release check reads (R16): each reported set once, as `readingsAt('release', …)` names them, then each set
 * in force whose kind is measured by `measure`, from the fused safetensors; never `defects`.
 */
export function releaseSets(events: readonly LedgerEvent[]): readonly SetReading[] {
  const frozen = frozenSets(events);
  const inForce = inForceOf(events);
  const fused = fusedRecheckSets(frozen, inForce).map((set) => {
    const of = frozen.find((f) => `${f.set}.${String(f.version)}` === set) as FrozenEvent;
    return { set, kind: of.kind, runtime: 'mlx' as const, readings: 1, defects: false };
  });
  return [...readingsAt('release', frozen, inForce), ...fused];
}

/** The step the release is at, the first with no event (R4). */
export type ReleaseStep =
  | { readonly step: 'inspect' }
  | {
      readonly step: 'reading';
      readonly set: SetReading;
      readonly frozen: FrozenEvent;
      readonly reading: number;
      readonly at: ReadingStep;
    }
  | { readonly step: 'judge' }
  | { readonly step: 'engineer' }
  | { readonly step: 'publish'; readonly card: string };

const jobOf = (events: readonly LedgerEvent[], n: number, block: string, of?: string): JobEvent | undefined =>
  events.find(
    (e): e is JobEvent =>
      e.event === 'job' && e.iteration === n && e.block === block && (of === undefined || e.of === of),
  );

/** The `reading` event of the release check: a reading of the candidate after its verdict (R32's form). */
function releaseReading(events: readonly LedgerEvent[], n: number) {
  const verdictAt = events.findIndex((e) => e.event === 'verdict' && e.iteration === n);
  return events
    .slice(verdictAt + 1)
    .find((e): e is Extract<LedgerEvent, { event: 'reading' }> => e.event === 'reading' && e.iteration === n);
}

/** Where the release of candidate `n` stands, read from the ledger (R4). */
export function releaseStep(events: readonly LedgerEvent[], n: number, chatTimeoutMs: number): ReleaseStep {
  if (jobOf(events, n, 'inspect', RELEASE_INSPECT) === undefined) return { step: 'inspect' };
  if (releaseReading(events, n) === undefined) {
    const frozen = frozenSets(events);
    const steps = releaseSets(events).flatMap((set) => {
      const of = frozen.find((f) => `${f.set}.${String(f.version)}` === set.set) as FrozenEvent;
      const reading = { iteration: n, set: set.set, reading: RELEASE_READING };
      const at = readingStep(events, reading, set, of.items, chatTimeoutMs);
      return at === null ? [] : [{ step: 'reading' as const, set, frozen: of, reading: RELEASE_READING, at }];
    });
    return steps[0] ?? { step: 'judge' };
  }
  const card = jobOf(events, n, 'card');
  return card === undefined ? { step: 'engineer' } : { step: 'publish', card: card.job };
}

/**
 * The release check's numbers and its judgement (R16): the `reading` event of every release reading's numbers and
 * hours, and, when a measure in force taken again from the fused file misses its objective, the run's line
 * `stopped: release check (<measure>)` naming the first that does; null when every one is met.
 */
export function releaseJudgement(
  events: readonly LedgerEvent[],
  n: number,
  at: string,
): { readonly reading: Extract<LedgerEvent, { event: 'reading' }>; readonly miss: string | null } {
  const jobs = events.filter(
    (e): e is JobEvent => e.event === 'job' && e.iteration === n && e.reading === RELEASE_READING,
  );
  const numbers = Object.assign(
    {},
    ...jobs.filter((j) => READING_BLOCKS.has(j.block)).map((j) => j.numbers ?? {}),
  ) as Readonly<Record<string, number>>;
  const collected = events.reduce(
    (sum, e) =>
      e.event === 'collected' && e.iteration === n && e.reading === RELEASE_READING
        ? sum + e.seconds / SECONDS_AN_HOUR
        : sum,
    0,
  );
  const hours = (pick: (j: JobEvent) => boolean): number =>
    jobs.filter(pick).reduce((sum, j) => sum + (j.hours ?? 0), collected);
  const fused = new Set(fusedRecheckSets(frozenSets(events), inForceOf(events)));
  const missed = objectivesInForce(events).find((o) => {
    const set = `${o.set}.${String(o.version)}`;
    if (!fused.has(set)) return false;
    const x = numbers[`${o.measure}@${set}`];
    if (x === undefined) throw new Error(`the release check has no number on ${o.measure}@${set}, a fused measure`);
    return !meets(o, x);
  });
  return {
    reading: {
      event: 'reading',
      at,
      iteration: n,
      numbers,
      wallClockHours: hours(() => true),
      gpuHours: hours((j) => GPU_BLOCKS.has(j.block)),
    },
    miss: missed === undefined ? null : `stopped: release check (${missed.measure})`,
  };
}

/**
 * The release-engineer's ask (the notes' team table: the ledger's scoreboard and the specification's release): its tag
 * line, the candidate's number on every objective in force and on every reported set, marked reported (R16), and the
 * placeholder rule of R18.
 */
export function engineerAsk(props: {
  readonly events: readonly LedgerEvent[];
  readonly n: number;
  readonly tag: string;
  readonly release: { readonly name: string; readonly licence: string };
  readonly base: string;
  readonly why: string | null;
}): string {
  const { inForce, reported } = releaseNumbers(props.events, props.n);
  const objectives = new Map(
    objectivesInForce(props.events).map((o) => [`${o.measure}@${o.set}.${String(o.version)}`, o]),
  );
  const line = ([key, x]: readonly [string, number]): string => {
    const o = objectives.get(key);
    return o === undefined
      ? `measured ${key} ${String(x)}`
      : `objective ${key} ${o.compare} ${String(o.value)}: ${String(x)}`;
  };
  return [
    props.tag,
    `Write the model card's prose for the release ${props.release.name} of ${props.base}, under ${props.release.licence}, from iteration ${String(props.n)}.`,
    'Write every figure as {{<number key>}}, one of the keys below; a figure of your own refuses the prose.',
    ...Object.entries(inForce).map(line),
    ...Object.entries(reported).map(([key, x]) => `reported ${key} ${String(x)} (a reported set: it decided nothing)`),
    // R20a: the card names every public dataset used and its licence.
    ...datasetsUsed(props.events).map(
      (d) =>
        `dataset ${d.repo} at revision ${d.revision} under ${d.licence}, used for evaluation only as ${d.set}: name it and its licence on the card`,
    ),
    'Answer CARD <file of the channel space>, the file your prose.',
    ...(props.why === null ? [] : [`Your last answer was refused: ${props.why}. Answer again in your forms.`]),
  ].join('\n');
}

/**
 * A file of the channel's space a member names: a relative path of segments with no `.` or `..` segment.
 * Matches "card/prose.md" and "prose.md"; not "/etc/passwd", "../x" or "a//b". Tester:
 * https://regex101.com/?regex=%5E(%3F!.*(%3F%3A%5E%7C%2F)%5C.%7B1%2C2%7D(%3F%3A%2F%7C%24))%5B%5E%2F%5Cs%5D%2B(%3F%3A%2F%5B%5E%2F%5Cs%5D%2B)*%24&testString=card%2Fprose.md%0A..%2Fx%0A%2Fetc%2Fpasswd
 */
const SPACE_FILE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^/\s]+(?:\/[^/\s]+)*$/;

/** The release-engineer's last line (Answered 55): `CARD <file of the channel space>`; its file, or the fault. */
export function parseEngineer(text: string): FormRead<string> {
  const last =
    text
      .split('\n')
      .map((l) => l.trim())
      .findLast((l) => l !== '') ?? '';
  const file = last.startsWith('CARD ') ? last.slice('CARD '.length) : null;
  if (file === null || !SPACE_FILE.test(file))
    return { ok: false, fault: 'the answer does not end CARD <file of the channel space>' };
  return { ok: true, value: file };
}

/** The two shipped files' chat templates (R16), each against the profile's: the run's line, or null when both agree. */
export function shippedTemplateFault(
  results: readonly (Readonly<Record<string, unknown>> | null)[],
  chatTemplateSha256: string,
): string | null {
  const found = results.map((r) => r?.['chatTemplateSha256']);
  if (found.some((f) => typeof f !== 'string'))
    throw new Error('a shipped file has no chatTemplateSha256 in its result');
  return found.every((f) => f === chatTemplateSha256) ? null : 'stopped: release check (chat template)';
}

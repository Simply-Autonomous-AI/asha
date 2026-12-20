// The checks of docs/plans/archive/model-ladder.md R22 and R25 over a ladder's rungs and the measurement records committed for
// them, pure, so tests/unit/model-ladder.test.ts runs them on fixtures and on the tree's own records.
//
// R22: every rung whose recorded peak is at most 35 GiB has a dev Mac record (evals/probes/model-ladder-devmac/
// <model>.json) whose entry.sha256 is its entry file's, holding every field R22 lists; a record marked `standIn` (the
// studio's run, the owner's record model-ladder-r22-no-devmac (d)) is accepted and listed by standInRungs.
// R25: where three times the longest wait to a first chunk, or the longest gap between chunks, over every machine a
// rung was measured on, is more than the gateway's figure, the rung's entry carries its own bound, that figure rounded
// up to a whole 1,000 ms, at most model-builds R25's 2,220,000; else it carries none. An entry model-builds's step 8
// commits (DeepSeek's) takes its bounds from that step and is not read.

/** R22's threshold: the budget of a 48 GiB machine whose VM is asha-vm R8's least, 9 GiB. */
const SMALL_RUNG_GIB = 35;

/** The fields R22 lists for a dev Mac record (the two silences named by the applying agent, 2026-11-26). */
export const SMALL_RUNG_RECORD_FIELDS = [
  'entry',
  'llamaServer',
  'machine',
  'method',
  'peakGiB',
  'promptTokensPerSecond',
  'generationTokensPerSecond',
  'longestFirstChunkMs',
  'longestGapMs',
  'leastFreeGiB',
  'ranAt',
] as const;

/** One rung as the checks read it: its model, its entry's recorded peak and the sha256 of its entry file's bytes. */
interface RungOnRecord {
  readonly model: string;
  readonly peakGiB: number;
  readonly entrySha256: string;
}

/** A record file read from a records folder: its name there and its parsed content. */
export interface RecordFile {
  readonly file: string;
  readonly record: unknown;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The entry a record names: `{id, sha256}`, or undefined when it names none. */
function recordEntry(record: unknown): { readonly id: string; readonly sha256: string } | undefined {
  if (!isObject(record) || !isObject(record.entry)) return undefined;
  const { id, sha256 } = record.entry;
  return typeof id === 'string' && typeof sha256 === 'string' ? { id, sha256 } : undefined;
}

/**
 * R22's problems, each naming the rung or the record: a rung of at most 35 GiB with no dev Mac record whose
 * `entry.sha256` is its entry file's, and a record of such a rung that lacks a field R22 lists.
 */
export function smallRungProblems(rungs: readonly RungOnRecord[], records: readonly RecordFile[]): readonly string[] {
  return rungs
    .filter((rung) => rung.peakGiB <= SMALL_RUNG_GIB)
    .flatMap((rung) => {
      const current = records.find(
        (r) => recordEntry(r.record)?.id === rung.model && recordEntry(r.record)?.sha256 === rung.entrySha256,
      );
      if (current === undefined) {
        return [
          `rung ${rung.model} (${String(rung.peakGiB)} GiB, at most ${String(SMALL_RUNG_GIB)}) has no dev Mac record whose entry.sha256 is its entry file's ${rung.entrySha256}`,
        ];
      }
      const record = current.record as Record<string, unknown>;
      return SMALL_RUNG_RECORD_FIELDS.filter((field) => record[field] === undefined || record[field] === null).map(
        (field) => `${current.file}: no ${field}`,
      );
    });
}

/**
 * The rungs whose current record is a stand-in, each `<rung>: <file> stands in (<why>)`: a record carrying `standIn`, made
 * off the dev Mac by the owner's record model-ladder-r22-no-devmac (d) until the dev Mac's own run replaces it. R22's
 * test accepts such a record; A22 stays open while this list is not empty.
 */
export function standInRungs(rungs: readonly RungOnRecord[], records: readonly RecordFile[]): readonly string[] {
  return rungs
    .filter((rung) => rung.peakGiB <= SMALL_RUNG_GIB)
    .flatMap((rung) => {
      const current = records.find(
        (r) => recordEntry(r.record)?.id === rung.model && recordEntry(r.record)?.sha256 === rung.entrySha256,
      );
      const why = current === undefined ? undefined : (current.record as Record<string, unknown>).standIn;
      return current !== undefined && typeof why === 'string'
        ? [`${rung.model}: ${current.file} stands in (${why})`]
        : [];
    });
}

/** The gateway's silence figures, R25's ceiling, and the entries R25 does not read. */
export interface SilenceFigures {
  /** CHAT_QUEUE_BOUND_MS, src/daemon/model-gateway/index.ts. */
  readonly firstChunkMs: number;
  /** CHAT_IDLE_BOUND_MS, the same file. */
  readonly idleMs: number;
  /** model-builds R25's most for an entry's own bound. */
  readonly ceilingMs: number;
  /** Entries model-builds's step 8 commits, whose bounds are that step's. */
  readonly modelBuildsEntries: readonly string[];
}

/** One rung's entry as R25 reads it: its own two bounds, absent when it carries none. */
export interface RungEntryBounds {
  readonly model: string;
  readonly firstChunkBoundMs: number | undefined;
  readonly idleBoundMs: number | undefined;
}

/** One measured machine's two silences for a model, from a studio (R21) or a dev Mac (R22) record. */
interface SilenceRecord {
  readonly file: string;
  readonly model: string;
  readonly longestFirstChunkMs: number;
  readonly longestGapMs: number;
}

/** A silence record read from a record file, or the problem with it. */
export function silenceRecord(file: RecordFile): { readonly record: SilenceRecord } | { readonly problem: string } {
  const entry = recordEntry(file.record);
  if (entry === undefined) return { problem: `${file.file}: no entry {id, sha256}` };
  const r = file.record as Record<string, unknown>;
  const { longestFirstChunkMs: f, longestGapMs: g } = r;
  if (typeof f !== 'number' || !Number.isInteger(f) || f < 0)
    return { problem: `${file.file}: longestFirstChunkMs is not a whole number of ms` };
  if (typeof g !== 'number' || !Number.isInteger(g) || g < 0)
    return { problem: `${file.file}: longestGapMs is not a whole number of ms` };
  return { record: { file: file.file, model: entry.id, longestFirstChunkMs: f, longestGapMs: g } };
}

/** R25's margin over a measured silence, and the step an entry's own bound is rounded up to. */
const SILENCE_MARGIN = 3;
const BOUND_STEP_MS = 1_000;

/** The bound three times `longest` asks of an entry, a whole 1,000 ms rounded up, or undefined when the gateway's holds. */
const needed = (longest: number, gateway: number): number | undefined =>
  SILENCE_MARGIN * longest > gateway
    ? Math.ceil((SILENCE_MARGIN * longest) / BOUND_STEP_MS) * BOUND_STEP_MS
    : undefined;

const said = (ms: number | undefined): string => (ms === undefined ? 'none' : `${ms.toLocaleString('en-US')} ms`);

/**
 * R25's problems, each naming the rung's entry and the key: an entry whose own bound is not the one its records give
 * (carried where none is needed, missing, or another figure), and a rung whose needed bound is over the ceiling.
 * A rung with no record is not judged here (R21 and R22 say when each is measured).
 */
export function silenceBoundProblems(
  entries: readonly RungEntryBounds[],
  records: readonly SilenceRecord[],
  figures: SilenceFigures,
): readonly string[] {
  const keys = ['firstChunkBoundMs', 'idleBoundMs'] as const;
  return entries
    .filter((entry) => !figures.modelBuildsEntries.includes(entry.model))
    .flatMap((entry) => {
      const mine = records.filter((r) => r.model === entry.model);
      if (mine.length === 0) return [];
      const firstChunk = Math.max(...mine.map((r) => r.longestFirstChunkMs));
      const gap = Math.max(...mine.map((r) => r.longestGapMs));
      const want = {
        firstChunkBoundMs: needed(firstChunk, figures.firstChunkMs),
        idleBoundMs: needed(gap, figures.idleMs),
      };
      const over = keys.filter((k) => (want[k] ?? 0) > figures.ceilingMs);
      if (over.length > 0) {
        return over.map((k) => {
          const what =
            k === 'firstChunkBoundMs'
              ? `wait to a first chunk, ${said(firstChunk)}`
              : `gap between chunks, ${said(gap)}`;
          return `rung ${entry.model}: its ${k} would be ${said(want[k])}, three times its longest ${what}, over model-builds R25's ${said(figures.ceilingMs)}`;
        });
      }
      return keys
        .filter((k) => entry[k] !== want[k])
        .map((k) => `catalogue/${entry.model}.json: ${k} is ${said(entry[k])}, and its records give ${said(want[k])}`);
    });
}

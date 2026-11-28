// What step 8's records decide (docs/plans/model-builds.md, "Step 8, and what each outcome decides", R9, R19, R20),
// pure, for apply.mts and its unit test (tests/unit/probe-model-builds-step9.test.ts): 8a's table from the six builds'
// records, and step 9's entry, or the record that no entry is committed, from 8a's outcome and the serve step's
// figures.json. The implementer makes no choice here: each function is one table of the plan as written on 2026-11-27,
// with the lead's call of Answered 16 (1): 8b–8d's records stand for the entry only when the dev Mac's three builds,
// re-run once its toolchain is fixed, end `engine.built` too.

/** The engine step 8 tries first, and the one 8e tries when it fails (R19). */
export const ENGINE_A = 'llama-cpp-1.0.0';
export const ENGINE_B = 'llama-cpp-deepseek41-draft';

/** R9's three bounds before 8a sets them (src/daemon/engine-store/index.ts, BUILD_BOUNDS_MS). */
export const INITIAL_BOUNDS_MS = { fetch: 600_000, configure: 300_000, build: 3_600_000 } as const;
type Step = keyof typeof INITIAL_BOUNDS_MS;
const STEPS: readonly Step[] = ['fetch', 'configure', 'build'];
const BUILDS_PER_MACHINE = 3;
const BOUND_UNIT_MS = 60_000;

/** One build as `build-probe.mts` records it (evals/probes/model-builds-2026-11-26/studio.json, mac.json). */
export interface BuildRun {
  readonly run: number;
  readonly status?: string;
  readonly seconds?: Readonly<Record<Step, number>>;
  readonly failed?: { readonly reason: string; readonly detail: string };
}
export interface BuildRecord {
  readonly host: string;
  readonly runs: readonly BuildRun[];
}

export type BuildOutcome =
  | { readonly kind: 'built'; readonly boundsMs: Readonly<Record<Step, number>>; readonly slowestSeconds: Readonly<Record<Step, number>> }
  | { readonly kind: 'engine-failed'; readonly failures: readonly string[] };

/**
 * 8a's table. All six builds `engine.built`: each bound is the larger of its initial value and three times the slowest
 * of the six, rounded up to a whole 60,000 ms. Any build ending in an `engine_*` reason: engine A has failed (go to 8e).
 * A record that is not three runs a machine, or a run that is neither built nor an `engine_*` failure, decides
 * nothing and is refused.
 */
export function buildOutcome(studio: BuildRecord, mac: BuildRecord): BuildOutcome {
  for (const record of [studio, mac])
    if (record.runs.length !== BUILDS_PER_MACHINE)
      throw new Error(`8a needs ${String(BUILDS_PER_MACHINE)} builds on ${record.host}, and its record holds ${String(record.runs.length)}`);
  const runs = [studio, mac].flatMap((record) => record.runs.map((run) => ({ host: record.host, run })));
  const failures: string[] = [];
  for (const { host, run } of runs) {
    if (run.status === 'built' && run.seconds !== undefined) continue;
    if (run.failed?.reason.startsWith('engine_') === true) {
      failures.push(`${host} run ${String(run.run)}: ${run.failed.reason}`);
      continue;
    }
    throw new Error(`${host} run ${String(run.run)} is neither built with its seconds nor an engine_* failure: 8a decides nothing from it`);
  }
  if (failures.length > 0) return { kind: 'engine-failed', failures };
  const slowestSeconds = Object.fromEntries(
    STEPS.map((step) => [step, Math.max(...runs.map(({ run }) => run.seconds?.[step] ?? 0))]),
  ) as Record<Step, number>;
  const boundsMs = Object.fromEntries(
    STEPS.map((step) => [
      step,
      Math.max(INITIAL_BOUNDS_MS[step], Math.ceil((3 * slowestSeconds[step] * 1_000) / BOUND_UNIT_MS) * BOUND_UNIT_MS),
    ]),
  ) as Record<Step, number>;
  return { kind: 'built', boundsMs, slowestSeconds };
}

/** The serve step's figures.json (probe.mts serve), the fields step 9 reads. */
export interface ServeRecord {
  readonly engine: string;
  readonly passes?: boolean;
  readonly counts?: {
    readonly loads: boolean;
    readonly toolCallStart: string;
    readonly chatAnswered: number;
    readonly chatIdentical: number;
    readonly toolCalls: number;
  };
  readonly figures?: {
    readonly residentPeakGiB: number;
    readonly readyTimeoutMs?: number;
    readonly firstChunkBoundMs?: number;
    readonly idleBoundMs?: number;
    readonly noEntry: readonly string[];
  };
  readonly toolCallStart?: string;
  readonly failed: string | null;
}

export type Step9 =
  | { readonly kind: 'entry'; readonly entry: Record<string, unknown> }
  /** No entry from this record: `next` is 8e (engine A failed) or none (no entry is committed). */
  | { readonly kind: 'no-entry'; readonly next: '8e' | 'none'; readonly reasons: readonly string[] };

const BOUND_KEYS = ['readyTimeoutMs', 'firstChunkBoundMs', 'idleBoundMs'] as const;

/** 8b's four counts as the page records them. */
function countsLine(c: NonNullable<ServeRecord['counts']>): string {
  return `(i) loads ${String(c.loads)}; (ii) toolCallStart ${JSON.stringify(c.toolCallStart)}; (iii) ${String(c.chatAnswered)} answered, ${String(c.chatIdentical)} of 20 identical; (iv) ${String(c.toolCalls)} of 20 tool calls`;
}

/**
 * Step 9 from the served engine's 8a outcome (for engine B, 8e's build of it) and its serve record (R19, R20; Answered 16). The entry is the provisional entry
 * with the served engine, 8b (ii)'s `toolCallStart`, 8c's `residentPeakGiB`, and each of R25's three bounds only where
 * 8c's table gives it (the provisional `readyTimeoutMs` 1,800,000 and the measurement's raised silences are dropped);
 * `contextSize`, `args` and `chat` are the provisional entry's, unchanged. A serve record of a run that did not finish
 * decides nothing and is refused, as is one of an engine neither A nor B, or one whose engine is not the provisional
 * entry's.
 */
export function step9(provisional: Readonly<Record<string, unknown>>, built: BuildOutcome, served: ServeRecord): Step9 {
  if (served.engine !== ENGINE_A && served.engine !== ENGINE_B)
    throw new Error(`the serve record's engine ${served.engine} is neither ${ENGINE_A} nor ${ENGINE_B}`);
  if (provisional['engine'] !== served.engine)
    throw new Error(`the serve record is of ${served.engine}, and the provisional entry names ${String(provisional['engine'])}`);
  if (served.failed !== null) throw new Error(`the serve run failed, so it decides nothing: ${served.failed.split('\n')[0] ?? ''}`);
  if (built.kind === 'engine-failed')
    return {
      kind: 'no-entry',
      next: served.engine === ENGINE_A ? '8e' : 'none',
      reasons: [`8a, ${served.engine}: ${built.failures.join('; ')}`],
    };
  if (served.passes === undefined || served.counts === undefined)
    throw new Error('the serve record holds no 8b verdict or counts');
  if (!served.passes)
    return {
      kind: 'no-entry',
      next: served.engine === ENGINE_A ? '8e' : 'none',
      reasons: [`8b, ${served.engine}: ${countsLine(served.counts)}`],
    };
  const figures = served.figures;
  const toolCallStart = served.toolCallStart;
  if (figures === undefined || toolCallStart === undefined || toolCallStart.length === 0)
    throw new Error('8b passed, and the record holds no 8c figures or toolCallStart');
  if (figures.noEntry.length > 0)
    return { kind: 'no-entry', next: 'none', reasons: figures.noEntry.map((reason) => `8c, ${served.engine}: ${reason}`) };
  const serve = provisional['serve'] as Readonly<Record<string, unknown>>;
  const kept = Object.fromEntries(
    Object.entries(serve).filter(([key]) => !(BOUND_KEYS as readonly string[]).includes(key)),
  );
  const bounds = Object.fromEntries(
    BOUND_KEYS.flatMap((key) => (figures[key] === undefined ? [] : [[key, figures[key]]])),
  );
  return {
    kind: 'entry',
    entry: {
      ...provisional,
      engine: served.engine,
      serve: { ...kept, residentPeakGiB: figures.residentPeakGiB, ...bounds },
      toolCallStart,
    },
  };
}

/** A21's last clause: the server's measured peak is within 5 % of the entry's `serve.residentPeakGiB`. */
export function peakWithin(measuredGiB: number, recordedGiB: number): boolean {
  return Math.abs(measuredGiB - recordedGiB) <= 0.05 * recordedGiB;
}

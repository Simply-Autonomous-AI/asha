// What each console session's `telemetry` frame carries (plan server, "Fleet Readings, Settings And Memory", R7, R9 and
// R29): the names a page's `reads` may bring and the roles that may have them, the rule that says which reads a session
// may share, and the frame's sample built from a base sample and the figures its session may be sent. Pure: it reads no
// clock and holds nothing but the strictly rising `at` of {@link Observations}; the relay's sessions call it.

import type { Point } from './recent-points.js';
import type { MemoryView, UsageReading, UsageRole } from './host-usage.js';
import { AGE_MOST, ASHA_MEM_KEYS, NEXT_MOST, TELEMETRY_BYTES, type Sample } from './relay-frames.js';

/** Every name a `reads` may bring that this host knows: `others` from before, and the five of the plan. */
export const READ_NAMES = ['others', 'window', 'recent', 'pressure', 'programs', 'settings'] as const;
type ReadName = (typeof READ_NAMES)[number];

/** Which roles may have what each name brings: `others`, `window` and `pressure` both, the rest the owner's alone (R15, R20, R25). */
const READ_ROLES: Readonly<Record<ReadName, readonly UsageRole[]>> = {
  others: ['owner', 'operator'],
  window: ['owner', 'operator'],
  recent: ['owner'],
  pressure: ['owner', 'operator'],
  programs: ['owner'],
  settings: ['owner'],
};

/** The names of a session's `reads` that this host knows and its role may have; any other name is ignored (R29). */
export type Reads = ReadonlySet<ReadName>;

/** The names of a page's `reads` that this host knows and `role` may have, each once. */
export function readsOf(names: readonly string[], role: UsageRole): Reads {
  return new Set(READ_NAMES.filter((name) => names.includes(name) && READ_ROLES[name].includes(role)));
}

/**
 * R7: whether a session may be sent a base sample (`cpuLoad`, `diskFree`, `agents`, `models`, `loaded`, `others` and the
 * memory) taken by a read that began at `begunAt` on the monotonic clock, one shared with other sessions. Under `held`
 * (text 5) it may; under text 3 or 4 only a read begun at or after the moment its `open` was accepted, so a fresh one is
 * taken for it where the shared one began earlier.
 */
export function mayShareTake(held: boolean, begunAt: number, openedAt: number): boolean {
  return held || begunAt >= openedAt;
}

/**
 * Observation times, strictly rising for a host (R9): each new observation is `max(previous + 1, its wall time)`, so a
 * step back of the wall clock never makes a later frame's `at` smaller, and an observation asked for again (a window's
 * second frame to one session, the one exception of R8) is given the `at` it had.
 */
export class Observations {
  private last = 0;
  private key: string | undefined;

  /**
   * The `at` of the observation `key` made at wall time `wall`. A wall clock below the wire's lower bound gives an `at`
   * the frame writer refuses: it throws loudly, as intended.
   */
  at(key: string, wall: number): number {
    if (key === this.key) return this.last;
    this.key = key;
    this.last = Math.max(this.last + 1, wall);
    return this.last;
  }
}

/** What a frame is built from. */
interface SessionSampleInput {
  readonly role: UsageRole;
  /** What the session's page named, as {@link readsOf} gives it. */
  readonly reads: Reads;
  /** The sample a take gave this session (R7's rule has chosen which). */
  readonly base: Sample;
  /** What {@link import('./host-usage.js').HostUsage.reading} gave: the figures and whether to say pending. */
  readonly reading: UsageReading;
  /** The kept point `reading.start` names: where there is one its memory replaces the base sample's (R9). */
  readonly point?: Point;
  /** The observation's time, from {@link Observations.at}. */
  readonly at: number;
  /** The wall clock now, the frame's sealing. */
  readonly now: number;
  /** Ms to the next window's close, as the sampler's grid has it. */
  readonly nextCloseIn: number;
  /** The newest window's memory reading (R17 to R22); none where there is no sampler. */
  readonly memory?: MemoryView;
  /** The grant read for this send (R25): `programs` needs both. Absent reads as false. */
  readonly report?: boolean;
  readonly held?: boolean;
}

function clamp(value: number, high: number): number {
  return Math.min(high, Math.max(0, Math.round(value)));
}

/** The base sample as a page takes it: `others` only where it named them (cloud-relay.md, Telemetry). */
function forReads(base: Sample, reads: Reads): Sample {
  if (reads.has('others')) return base;
  const older: { -readonly [K in keyof Sample]: Sample[K] } = { ...base };
  delete older.others;
  return older;
}

/** `ashaMem` as a frame carries it: each consumer at most `memTotal` (the contract's bound), whatever a reading summed to. */
function clampAsha(ashaMem: NonNullable<Sample['ashaMem']>, memTotal: number): NonNullable<Sample['ashaMem']> {
  return Object.fromEntries(
    ASHA_MEM_KEYS.filter((key) => ashaMem[key] !== undefined).map((key) => [
      key,
      Math.min(memTotal, ashaMem[key] ?? 0),
    ]),
  );
}

/**
 * R20, R25: the keys of `pressure` and `programs`, checked at every send and replay. `memPressure` and `ashaMem` go to
 * an owner's or an operator's session that named `pressure` (the visibility rule supplies post-open memory to an
 * operator); `programs` goes only to an owner that named it whose grant now holds `report` and `held`, while pressured,
 * `[]` where there is none to name and absent where the processes could not be read.
 */
function pressureKeys(
  input: SessionSampleInput,
  memTotal: number,
): Pick<Sample, 'memPressure' | 'ashaMem' | 'programs'> {
  const { memory, reads } = input;
  if (memory === undefined || memory.pressure.state === 'unknown') return {};
  const pressured = memory.pressure.state === 'pressured';
  const { summary } = memory;
  const named = reads.has('pressure');
  const names =
    input.role === 'owner' && reads.has('programs') && input.report === true && input.held === true && pressured;
  return {
    ...(named ? { memPressure: memory.pressure.level } : {}),
    ...(named && pressured && summary?.ashaMem !== undefined ? { ashaMem: clampAsha(summary.ashaMem, memTotal) } : {}),
    ...(names && summary?.programs !== undefined ? { programs: summary.programs } : {}),
  };
}

/** Whether `sample` as a `telemetry` frame is within the kind's {@link TELEMETRY_BYTES} (R26). */
function fits(sample: Sample): boolean {
  return Buffer.byteLength(JSON.stringify({ k: 'telemetry', ...sample }), 'utf8') <= TELEMETRY_BYTES;
}

/** R26: over its size a frame loses `programs` first, then `ashaMem`; everything else always fits (`sampleFits`). */
function shed(sample: Sample): Sample {
  let kept = sample;
  for (const key of ['programs', 'ashaMem'] as const) {
    if (fits(kept)) break;
    kept = Object.fromEntries(Object.entries(kept).filter(([each]) => each !== key)) as unknown as Sample;
  }
  return kept;
}

/**
 * R7, R9, R29: one session's `telemetry` sample. A page that named nothing is sent today's keys and the usage figures
 * its grant allows; `window` adds `at`, `age` (0 to 20,000 ms), `next` (0 to 15,000 ms) and, where `reading` says
 * pending, `pending: true`; a window's memory replaces the base sample's. `memPressure` and `ashaMem` go to an owner's
 * or operator's session that named `pressure`; `programs` goes to an eligible owner alone.
 */
export function sessionSample(input: SessionSampleInput): Sample {
  const { base, reading, point, reads } = input;
  const memory =
    point?.memUsed === undefined || point.memTotal === undefined
      ? {}
      : { memUsed: point.memUsed, memTotal: point.memTotal };
  const window = reads.has('window')
    ? {
        at: input.at,
        age: clamp(input.now - input.at, AGE_MOST),
        next: clamp(input.nextCloseIn, NEXT_MOST),
        ...(reading.pending ? { pending: true as const } : {}),
      }
    : {};
  const whole = { ...forReads(base, reads), ...memory, ...reading.figures, ...window };
  return shed({ ...whole, ...pressureKeys(input, whole.memTotal) });
}

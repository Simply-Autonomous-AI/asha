// A module call's progress, for the watch and conversation streams' `tool_progress` (docs/plans/archive/image-generation.md
// R25): its host server's step lines, each turned into a step, its total, the time the call had run and about how long
// it has left, at most one a second per call, and none once the call has ended. Like `tool_start`, never to an agent
// and never logged here.

/** The fewest ms between two of one call's `tool_progress` events (R25: at most one a second per call). */
export const TOOL_PROGRESS_MIN_INTERVAL_MS = 1_000;

/** One step line of a host server's, read: the step it finished and the steps the call takes. */
export interface StepProgress {
  readonly step: number;
  readonly total: number;
}

/**
 * One `tool_progress`'s figures: the step, the total, how long the call had run when it came, in ms, and about how long
 * it has left, in whole ms ({@link CallProgress}), absent when there is no telling.
 */
export interface ProgressFigures extends StepProgress {
  readonly elapsedMs: number;
  readonly leftMs?: number;
  /** When it came, on the daemon's clock (ms since the epoch). */
  readonly at: number;
}

const MS_PER_SECOND = 1_000;

/**
 * One call's progress (R25): `step` publishes a step through `publish` unless the call has ended or one was published
 * less than {@link TOOL_PROGRESS_MIN_INTERVAL_MS} ago — a step so dropped is not published later; `end` ends the call,
 * after which nothing is. `now` is the daemon's clock, injected for the tests.
 *
 * Its time left is measured from the call's first step, never from its start: before the first step the server may be
 * starting, loading the pipeline and encoding the text, which no step's rate includes. After step `i` of `n`, the first
 * step heard being step `f` at `t₀`: (now − t₀) ÷ (i − f) × (n − i). At the first step itself there is no rate yet: the
 * rung's `estimateSeconds`, if it has one, × (n − i) ÷ n — its share of the steps left — and with none, no time left.
 */
export class CallProgress {
  private lastPublished: number | undefined;
  private first: { readonly step: number; readonly at: number } | undefined;
  private ended = false;

  constructor(
    private readonly started: number,
    private readonly estimateSeconds: number | undefined,
    private readonly now: () => number,
    private readonly publish: (figures: ProgressFigures) => void,
  ) {}

  step(progress: StepProgress): void {
    if (this.ended) return;
    const at = this.now();
    const first = this.first ?? { step: progress.step, at };
    this.first = first;
    if (this.lastPublished !== undefined && at - this.lastPublished < TOOL_PROGRESS_MIN_INTERVAL_MS) return;
    this.lastPublished = at;
    const left = this.leftMs(progress, at, first);
    this.publish({
      step: progress.step,
      total: progress.total,
      elapsedMs: at - this.started,
      ...(left === undefined ? {} : { leftMs: Math.round(left) }),
      at,
    });
  }

  /** About how long the call has left after `progress` at `at`, its first step `first` (the class's comment). */
  private leftMs(
    progress: StepProgress,
    at: number,
    first: { readonly step: number; readonly at: number },
  ): number | undefined {
    const stepsLeft = progress.total - progress.step;
    if (progress.step > first.step) return ((at - first.at) / (progress.step - first.step)) * stepsLeft;
    if (this.estimateSeconds === undefined) return undefined;
    return (this.estimateSeconds * MS_PER_SECOND * stepsLeft) / progress.total;
  }

  end(): void {
    this.ended = true;
  }
}

/** One step line of a host server's, read: its step and total, and the call it names, if it names one. */
export interface StepLine extends StepProgress {
  /** The call's tag, its call folder's name (the `dir` the daemon posted, its last segment); undefined when untagged. */
  readonly call: string | undefined;
}

/**
 * The end of a host server's step line (R25): ` server: step <i>/<n>`, each number 1 to 6 digits, then ` call <tag>`
 * (letters, digits, `_`, `.` and `-`, 1 to 128 of them) or nothing, closing the line. Matches
 * "images server: step 3/16 call 4f1c2a9e0b7d" and "images server: step 3/16"; not
 * "images server: step 3/16 call two words" or "images server: step 3/16 done". Tester:
 * https://regex101.com/?regex=%20server%3A%20step%20%28%5Cd%7B1%2C6%7D%29%5C%2F%28%5Cd%7B1%2C6%7D%29%28%3F%3A%20call%20%28%5B%5Cw.-%5D%7B1%2C128%7D%29%29%3F%24&testString=images%20server%3A%20step%203%2F16%20call%204f1c2a9e0b7d%0Aimages%20server%3A%20step%203%2F16%0Aimages%20server%3A%20step%203%2F16%20call%20two%20words%0Aimages%20server%3A%20step%203%2F16%20done
 */
const STEP_LINE_END = / server: step (\d{1,6})\/(\d{1,6})(?: call ([\w.-]{1,128}))?$/;

/**
 * A host server's step line, `<env> server: step <i>/<n> call <tag>`, read (R25), for the environment `env`: the step,
 * the total and the call's tag (undefined when the line names none) when it is one, with 1 ≤ i ≤ n; undefined
 * otherwise. The line may begin with a progress bar's text — a diffusers pipeline writes its bar to stderr after a
 * carriage return and with no newline, so the step line printed next ends the bar's line — so only the line's end is
 * read: `env` then {@link STEP_LINE_END}.
 */
export function stepLine(env: string, line: string): StepLine | undefined {
  const found = STEP_LINE_END.exec(line);
  if (found === null || !line.slice(0, found.index).endsWith(env)) return undefined;
  const step = Number(found[1]);
  const total = Number(found[2]);
  return step >= 1 && step <= total ? { step, total, call: found[3] } : undefined;
}

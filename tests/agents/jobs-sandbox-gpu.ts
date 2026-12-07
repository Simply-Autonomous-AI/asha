// Step 6's GPU half (docs/plans/archive/resource-scheduler.md step 6, its last rule; the owner's answer (a) to
// `resource-scheduler-gpu-job-package`, 2026-11-27): what tests/agents/jobs-sandbox.studio.test.ts reads from its run,
// pure, so tests/unit/jobs-sandbox-gpu.test.ts drives it on fixed text. The suite pack's `gpu` job
// (modules/suite_jobs/python/jobs/job.py) prints `gpu second <i>: <n> products at <unix time>` once a second; the step's
// rule is judged on two figures and one search: the job's rate alone, its rate in the window a chat model answered the
// suite's requests, and macOS's message for a GPU that stopped answering in the job's log or either server's.

/** macOS's message for a GPU command buffer that stopped answering (the plan's step 6). */
export const GPU_HANG = 'kIOGPUCommandBufferCallbackErrorHang';

/** One second of the job: when it ended (unix seconds) and how many products it finished. */
export interface GpuSecond {
  readonly at: number;
  readonly products: number;
}

/**
 * A `gpu second` line of job.py: matches "gpu second 12: 840 products at 1800000012.345"; rejects "gpu server: step
 * 12/60" and "gpu second 12: products at 1800000012.345". Tester:
 * https://regex101.com/?regex=%5Egpu%20second%20(%5Cd%2B)%3A%20(%5Cd%2B)%20products%20at%20(%5Cd%2B%5C.%5Cd%2B)%24&testString=gpu%20second%2012%3A%20840%20products%20at%201800000012.345%0Agpu%20server%3A%20step%2012%2F60%0Agpu%20second%2012%3A%20products%20at%201800000012.345
 */
const SECOND_LINE = /^gpu second (\d+): (\d+) products at (\d+\.\d+)$/;

/** Every `gpu second` line of a job's log, in order; a log whose seconds do not run 1, 2, 3, … throws, naming the gap. */
export function gpuSeconds(log: string): GpuSecond[] {
  const matches = log.split('\n').flatMap((line) => {
    const match = SECOND_LINE.exec(line.trim());
    return match === null ? [] : [match];
  });
  return matches.map(([, index, products, at], i) => {
    if (Number(index) !== i + 1) throw new Error(`the job's log has second ${String(index)} after second ${String(i)}`);
    return { at: Number(at), products: Number(products) };
  });
}

/**
 * The job's mean products a second over the seconds that ended in `(from, to]` (unix seconds); throws when none did,
 * since a rate of no seconds is no measurement.
 */
export function rateIn(seconds: readonly GpuSecond[], from: number, to: number): number {
  const inside = seconds.filter((s) => s.at > from && s.at <= to);
  if (inside.length === 0)
    throw new Error(`no second of the job ended between ${String(from)} and ${String(to)}: no rate to compare`);
  return inside.reduce((sum, s) => sum + s.products, 0) / inside.length;
}

/** The names of the logs that hold {@link GPU_HANG}, in the order given. */
export function hangsIn(logs: readonly { readonly name: string; readonly text: string }[]): string[] {
  return logs.filter((l) => l.text.includes(GPU_HANG)).map((l) => l.name);
}

/** The plan's bar: the rate beside the chat model may fall to this share of the rate alone, and no lower. */
const LEAST_SHARE = 0.5;

/** Step 6's last rule judged: whether R12 stands, and each reason it does not. */
export interface GpuVerdict {
  readonly r12Stands: boolean;
  readonly reasons: readonly string[];
}

/**
 * R12 stands unless a log holds {@link GPU_HANG} or the rate beside the chat model is below half the rate alone (the
 * plan's step 6); each that holds is a reason, named with its figures.
 */
export function gpuVerdict(figures: {
  readonly aloneRate: number;
  readonly besideRate: number;
  readonly hangs: readonly string[];
}): GpuVerdict {
  const reasons: string[] = [];
  if (figures.hangs.length > 0) reasons.push(`${GPU_HANG} in ${figures.hangs.join(', ')}`);
  if (figures.besideRate < figures.aloneRate * LEAST_SHARE)
    reasons.push(
      `the rate beside the chat model, ${figures.besideRate.toFixed(1)} products a second, is below half the rate alone, ${figures.aloneRate.toFixed(1)}`,
    );
  return { r12Stands: reasons.length === 0, reasons };
}

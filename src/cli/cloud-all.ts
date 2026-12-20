// `asha --cloud all on|off` (docs/plans/archive/cloud-connect-all.md R1 to R5): every Cloud Connect switch of a bound server
// in one command. It stores nothing itself: each step is the function the switch's own command runs, given by the
// caller, so every text printed, every question asked and every agreement recorded is that command's. `on` covers
// live, channels, telemetry, file storage, apps and sharing (the owner's answer (b) to `cloud-all-includes-sharing`,
// 2026-12-05: "Yes, all means all"), and inference where `models=` names its models, since no model is ever guessed;
// without `models=` it says the words that turn it on. `off` covers all seven and asks nothing. A step that fails does not stop the ones after it; an interrupt does.

import { EXIT } from '../shared/lines.js';
import { agreeWord } from './cloud-channels.js';
import type { Ctx } from './commands.js';

/** The one command, as the website's card and `--login` name it. */
export const ALL_ON_COMMAND = 'asha --cloud all on';

/** R8's line: what `--login` prints when the prompt is answered no. */
export const ALL_OFF_LINE = `Cloud Connect features are off for this server. To turn them all on: ${ALL_ON_COMMAND}`;

/** R9's line: what `--login` says, on stderr, when its text is shown without a terminal and without `agree`. */
export const NOT_BOUND_NO_TERMINAL_LINE =
  'Nothing is bound: the text above cannot be agreed to without a terminal. To agree, bind and turn on all Cloud Connect features: asha --login agree=<user name>, naming your account.';

/** R2's last line when every step left its switch on. */
const ALL_ON_LINE = '✓ Every Cloud Connect feature is on for this server.';

/** R3's last line. */
const ALL_OFF_DONE_LINE = '✓ Every Cloud Connect feature is off for this server.';

/** `all`'s words: `off`, or `on` with the words `channels on` and `artifacts on` take. */
export type AllWords =
  | { readonly on: false }
  | {
      readonly on: true;
      readonly user: string | undefined;
      readonly agree: boolean;
      /** `agree=<user name>`'s name: without a terminal, channels open only where it is the bound account's. */
      readonly account: string | undefined;
      /** `models=` and `max=`, as `inference on` takes them: empty when no model is named, and inference is left alone. */
      readonly inference: readonly string[];
    };

/**
 * The words after `all`, or undefined when they are not `off`, or `on` with any of `user=<id>`, `agree` or
 * `agree=<user name>`, and `models=<id>[,<id>…]` with or without `max=<n>`, each at most once. What `models=` and `max=`
 * hold is read by `inference on` itself.
 */
export function allWords(args: readonly string[]): AllWords | undefined {
  const [first, ...rest] = args;
  if (first === 'off') return rest.length === 0 ? { on: false } : undefined;
  if (first !== 'on') return undefined;
  const users = rest.filter((arg) => arg.startsWith('user='));
  const agrees = rest.flatMap((arg) => agreeWord(arg) ?? []);
  const models = rest.filter((arg) => arg.startsWith('models='));
  const maxes = rest.filter((arg) => arg.startsWith('max='));
  const once = [users, agrees, models, maxes].every((each) => each.length <= 1);
  const known = users.length + agrees.length + models.length + maxes.length === rest.length;
  if (!once || !known || maxes.length > models.length) return undefined;
  const [agree] = agrees;
  return {
    on: true,
    user: users[0]?.slice('user='.length),
    agree: agree !== undefined,
    account: agree?.account,
    inference: [...models, ...maxes],
  };
}

/** One switch's own command, as `all` runs it. */
export interface AllStep {
  /** The feature's name in the last line: `channels`, `file storage`. */
  readonly name: string;
  /** The command's own function: its exit code. */
  readonly run: () => Promise<number>;
}

/** The names of the steps that failed, and the exit code: the interrupt's, else the first failure's, else 0. */
interface StepsRun {
  readonly failed: readonly string[];
  readonly exit: number;
}

/**
 * Runs each step in order (R2, R3). An interrupt ends the command at once with its code; any other failure is
 * remembered and the steps after it still run. Returns the names of the steps that failed and the first failure's code.
 */
function runSteps(steps: readonly AllStep[]): Promise<StepsRun> {
  return steps.reduce<Promise<StepsRun>>(
    async (before, step) => {
      const run = await before;
      if (run.exit === EXIT.interrupted) return run;
      const code = await step.run();
      if (code === EXIT.ok) return run;
      const failed = [...run.failed, step.name];
      return { failed, exit: code === EXIT.interrupted || run.exit === EXIT.ok ? code : run.exit };
    },
    Promise.resolve({ failed: [], exit: EXIT.ok }),
  );
}

/**
 * `all on` (R1, R2, R4): the steps, then one line for each switch `all` leaves alone that is off (`notes`, read after
 * the steps), then the last line: every feature on, or the ones still off.
 */
export async function allOn(
  ctx: Pick<Ctx, 'stdout'>,
  steps: readonly AllStep[],
  notes: () => Promise<readonly string[]>,
): Promise<number> {
  const { failed, exit } = await runSteps(steps);
  if (exit !== EXIT.interrupted) {
    (await notes()).forEach((note) => {
      ctx.stdout(`${note}\n`);
    });
    ctx.stdout(
      failed.length === 0
        ? `${ALL_ON_LINE}\n`
        : `Still off: ${failed.join(', ')}. Each has its own command; asha --cloud status shows them.\n`,
    );
  }
  return exit;
}

/** `all off` (R3): the steps, none of which asks anything, then the last line. */
export async function allOff(ctx: Pick<Ctx, 'stdout'>, steps: readonly AllStep[]): Promise<number> {
  const { failed, exit } = await runSteps(steps);
  ctx.stdout(
    failed.length === 0
      ? `${ALL_OFF_DONE_LINE}\n`
      : `Still on: ${failed.join(', ')}. Each has its own command; asha --cloud status shows them.\n`,
  );
  return exit;
}

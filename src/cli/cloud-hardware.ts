// `asha --cloud hardware on [agree]|off` and `--cloud status`'s `hardware:` line (FM-E01-S01-T01; the owner's record
// `hardware-sharing-off-switch`, answered keep-off on 2026-12-19). Whether a check-in of this binding carries the
// machine's description is `ASHA_HOME/cloud/host-facts.json`'s `notice` (docs/plans/archive/host-facts.md R5, R8): the
// hardware notice's number once its owner has been shown it and agreed, null otherwise. `--login` stores it at a first
// binding; this command is the one way a server bound before the notice existed, or whose owner turned it off, changes
// it short of `asha --logout`. `on` prints the same notice `--login` prints and takes the agreement the way
// `--cloud artifacts on` takes its own: the word `agree`, or Enter at a terminal, and nothing is written before either;
// without a terminal and without the word it ends with exit 2, as every verb that takes an agreement does. `off` asks
// nothing. Either writes the one file and nothing else, keeping the stored usage text, and says when the next
// check-in is due where `--cloud status` knows it: the daemon reads the file at each check-in, so no restart is needed
// and the CLI has no message for it to send. Asked for what already holds, it says so and writes nothing.

import { BindingCorrupt, type BindingStore, type CheckinStatus } from '../daemon/cloud/binding.js';
import {
  HARDWARE_NOTICE,
  HARDWARE_NOTICE_NUMBER,
  type HostFacts,
  type HostFactsFile,
} from '../daemon/cloud/host-facts.js';
import { RelayFileCorrupt } from '../daemon/cloud/relay-settings.js';
import { EXIT } from '../shared/lines.js';
import { visible } from '../shared/visible.js';
import { artifactWords } from './cloud-artifacts.js';
import type { Ctx } from './commands.js';
import { readAnswer } from './interactive.js';

/** What `--cloud hardware` needs beyond the CLI's context. */
export interface HardwareIo {
  readonly store: Pick<BindingStore, 'readBinding' | 'readStatus'>;
  readonly hostFacts: Pick<HostFactsFile, 'stored' | 'recordNotice'>;
}

/** `--cloud hardware`'s words: `on [agree]` or `off`, the grammar of `--cloud artifacts`. */
export const hardwareWords = artifactWords;

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';
const TURN_ON = 'To turn it on: asha --cloud hardware on';
const RESTART = 'The daemon reads this at each check-in, so it needs no restart.';

const ON_LINE = `Hardware is on for this server: its model, chip, CPU and GPU core counts, total memory, disk size and macOS version go to your account at each check-in. ${RESTART}\n`;
const OFF_LINE = `Hardware is off for this server: no check-in carries its details. The website stops showing the details at the next check-in. ${RESTART}\n`;
const PRESS_ENTER =
  'Press Enter to let this server tell your account these details, or type no and press Enter to leave them off.';
/** `--cloud hardware on`'s ends, each saying that hardware stays off and how to turn it on. */
const DECLINED_LINE = `Not agreed, so nothing is changed: hardware stays off. ${TURN_ON}\n`;
const INTERRUPTED_LINE = `\nHardware stays off: nothing is changed. ${TURN_ON}\n`;
const NO_TERMINAL_LINE =
  'Hardware stays off: the notice above cannot be agreed to without a terminal. To agree without one: asha --cloud hardware on agree\n';

/** What `--login` says to a bound server it asks about hardware: its question and the ends that record nothing. */
export const HARDWARE_LOGIN_QUESTION = 'Turn on hardware details for this server? [Y/n]';
export const HARDWARE_NOT_ASKED_LINE = `Hardware is off for this server: it has not been agreed to. ${TURN_ON}`;
export const HARDWARE_LOGIN_NO_LINE = `Hardware is off for this server. ${TURN_ON}`;
export const HARDWARE_INTERRUPTED_LINE = INTERRUPTED_LINE;

/** Whether a check-in of this binding carries the machine's description: the current notice stored for it. */
export function hardwareOn(stored: HostFacts | undefined): boolean {
  return stored?.notice === HARDWARE_NOTICE_NUMBER;
}

/**
 * When the next check-in is due, as `--cloud status` says it: the daemon's own word while it runs, else when it next
 * starts. A status file that cannot be read says so on stderr and no time is given; the change is already made.
 */
async function sayNextCheckin(ctx: Ctx, store: Pick<BindingStore, 'readStatus'>, hostId: string): Promise<void> {
  let status: CheckinStatus | undefined;
  try {
    status = await store.readStatus();
  } catch (error) {
    if (!(error instanceof BindingCorrupt)) throw error;
    ctx.stderr(`⚠ ${visible(error.message)}\n`);
    return;
  }
  const next = status?.hostId === hostId && status.nextAt !== undefined ? status.nextAt : 'when the daemon next starts';
  ctx.stdout(`Next check-in: ${visible(next)}.\n`);
}

/** `hardware on`'s success: its line, then the next check-in. */
export async function sayTurnedOn(ctx: Ctx, store: Pick<BindingStore, 'readStatus'>, hostId: string): Promise<void> {
  ctx.stdout(ON_LINE);
  await sayNextCheckin(ctx, store, hostId);
}

/** `asha --cloud hardware on [agree]` and `asha --cloud hardware off`. */
export async function setHardware(
  ctx: Ctx,
  io: HardwareIo,
  words: { readonly on: boolean; readonly agree: boolean },
): Promise<number> {
  let hostId: string | undefined;
  let stored: HostFacts | undefined;
  try {
    hostId = (await io.store.readBinding())?.hostId;
    if (hostId === undefined) {
      ctx.stderr(NOT_BOUND);
      return EXIT.failed;
    }
    stored = await io.hostFacts.stored(hostId);
  } catch (error) {
    if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  // Asked for what already holds, nothing would change: a plain success, nothing shown or asked (the owner, 2026-12-01).
  // Off holds only for a stored no: with no record, `off` records the answer, so `asha --login` does not ask again.
  const holds = words.on ? hardwareOn(stored) : stored !== undefined && !hardwareOn(stored);
  if (holds) {
    ctx.stdout(`✓ hardware already ${words.on ? 'on' : 'off'}\n`);
    return EXIT.ok;
  }
  if (words.on) {
    const refused = await agreed(ctx, words.agree);
    if (refused !== undefined) return refused;
  }
  await io.hostFacts.recordNotice(hostId, words.on);
  if (words.on) await sayTurnedOn(ctx, io.store, hostId);
  else {
    ctx.stdout(OFF_LINE);
    await sayNextCheckin(ctx, io.store, hostId);
  }
  return EXIT.ok;
}

/** Settles at Ctrl-C, aborting the read the question is waiting on. */
async function ctrlC(ctx: Ctx, stop: AbortController): Promise<'interrupted'> {
  await ctx.interrupt();
  stop.abort();
  return 'interrupted';
}

/**
 * The notice shown and agreed to: undefined once it is, else the exit code that ends the command with nothing written.
 * The word `agree`, or Enter at a terminal, agrees; any other line, or the input's end, declines (exit 1, as
 * `--cloud artifacts on` does); Ctrl-C ends it (exit 130); without a terminal and without the word, exit 2.
 */
async function agreed(ctx: Ctx, word: boolean): Promise<number | undefined> {
  ctx.stdout(`${HARDWARE_NOTICE}\n`);
  if (word) return undefined;
  if (!ctx.input.isTerminal) {
    ctx.stderr(NO_TERMINAL_LINE);
    return EXIT.usage;
  }
  ctx.stdout(`${PRESS_ENTER}\n`);
  const stop = new AbortController();
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), ctrlC(ctx, stop)]);
  if (line === 'interrupted' || stop.signal.aborted) {
    ctx.stdout(INTERRUPTED_LINE);
    return EXIT.interrupted;
  }
  if (line?.trim() === '') return undefined;
  ctx.stdout(DECLINED_LINE);
  return EXIT.failed;
}

/**
 * `--cloud status`'s hardware line: on with the notice's number, off with the command that turns it on, or unreadable
 * with the reason, where `ok` is false and the command exits 1, as it does for any file it cannot read.
 */
export async function hardwareLines(
  files: Pick<HostFactsFile, 'stored'>,
  hostId: string,
): Promise<{ readonly lines: string[]; readonly ok: boolean }> {
  try {
    const on = hardwareOn(await files.stored(hostId));
    const state = on ? `on (notice ${String(HARDWARE_NOTICE_NUMBER)})` : `off (asha --cloud hardware on turns it on)`;
    return { lines: [`hardware:       ${state}`], ok: true };
  } catch (error) {
    if (!(error instanceof RelayFileCorrupt)) throw error;
    return { lines: [`hardware:       unreadable: ${error.message}`], ok: false };
  }
}

// The renewal of an earlier agreement to text 5 (FM-E02-S01-T02, docs/plans/server.md#fleet-readings, R12; the owner's
// answer (a) to D-0008, 2026-12-20). A bound server whose governing text is 3 or 4 keeps that text's limits: it does not
// send the minutes it holds, and shows no program names, until its owner agrees to text 5. `asha --cloud telemetry on
// [agree]` shows text 5 to such a server (the whole agreement where `channels.json` holds this binding's channels,
// otherwise the telemetry lines), takes the agreement as `asha --cloud channels` takes its own (Enter at a terminal, or
// the word `agree` without one), stores 5 where the governing number is kept, and turns telemetry on, which is what the
// command asks. `asha --login` on such a bound server, with telemetry on and at a terminal, offers the same once per
// run (`renewalOffer`, `renewText5`). Ctrl-C, the input's end and any other line write nothing. D-0055's prompt line is
// printed for the telemetry-only renewal at a terminal and not with the word agree or the channels agreement.

import { BindingCorrupt, type BindingStore } from '../daemon/cloud/binding.js';
import {
  AGREEMENT_NUMBER,
  HELD_TEXT,
  agreementAccepted,
  storedAgreement,
  storedAgreementText,
  type StoredAgreement,
} from '../daemon/cloud/agreement-number.js';
import { agreementText, type ChannelFiles, type ChannelSettings } from '../daemon/cloud/channel-settings.js';
import type { HostFactsFile } from '../daemon/cloud/host-facts.js';
import { RelayFileCorrupt, type RelayFiles } from '../daemon/cloud/relay-settings.js';
import { EXIT } from '../shared/lines.js';
import { visible } from '../shared/visible.js';
import type { Ctx } from './commands.js';
import { readAnswer } from './interactive.js';

/** What the renewal needs beyond the CLI's context. */
export interface UsageIo {
  readonly store: Pick<BindingStore, 'readBinding'>;
  readonly channels: Pick<ChannelFiles, 'stored' | 'write'>;
  readonly hostFacts: Pick<HostFactsFile, 'stored' | 'write' | 'recordOffer'>;
  readonly relay: Pick<RelayFiles, 'settings' | 'writeSettings'>;
  /** The lines shown where the server has no channels (`TELEMETRY_LINES`, login.ts: passed in, as login.ts imports this). */
  readonly telemetryLines: string;
}

/** D-0008's question at `asha --login`, for the text number the server is held at. */
export function renewalQuestion(held: string): string {
  return `Your approval is for text ${held}. Show text 5 now? [Y/n]`;
}

/** D-0008's line after a yes to the renewal. */
const RENEWED_LINE =
  'Telemetry is on with text 5: recent minutes and, for you alone while memory is low, program names.';

/** D-0055 (a), 2026-12-21: the telemetry-only renewal's line at a terminal, never with agree or channels. */
export const TELEMETRY_ONLY_PROMPT = 'Press Enter to agree to text 5, or Ctrl-C to stop; nothing changes.';

/** Where the governing number is kept (R12): `channels.json`'s agreement where it holds this binding's channels, else `usageText`. */
type Governing =
  | { readonly where: 'channels'; readonly settings: ChannelSettings; readonly stored: StoredAgreement }
  | {
      readonly where: 'facts';
      readonly notice: number | null;
      readonly offered: number | undefined;
      readonly stored: StoredAgreement;
    };

/** Whether a stored number is text 3 or 4: agreed, and not agreed as the held text. */
function renewable(stored: StoredAgreement | null | undefined): stored is StoredAgreement {
  return agreementAccepted(stored) && !agreementAccepted(stored, HELD_TEXT);
}

/** The governing number of this binding where it is a stored 3 or 4, else undefined. */
async function governing(io: UsageIo, hostId: string): Promise<Governing | undefined> {
  const settings = await io.channels.stored(hostId);
  if (settings !== undefined) {
    const stored = settings.agreement?.number;
    return renewable(stored) ? { where: 'channels', settings, stored } : undefined;
  }
  const facts = await io.hostFacts.stored(hostId);
  const stored = facts?.usageText;
  return facts !== undefined && renewable(stored)
    ? { where: 'facts', notice: facts.notice, offered: facts.offered, stored }
    : undefined;
}

/** A file that cannot be read, said as the other `--cloud` commands say it (exit 1); any other error is thrown. */
function refused(ctx: Ctx, error: unknown): number {
  if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
  ctx.stderr(`✗ ${visible(error.message)}\n`);
  return EXIT.failed;
}

/**
 * What `asha --login` offers a bound server: the text number its approval is for, where its governing text is 3 or 4,
 * telemetry is on (the renewal changes no switch there) and the offer was not answered before (`recordOffer`);
 * undefined otherwise. A file that
 * cannot be read is said on stderr and offers nothing.
 */
export async function renewalOffer(ctx: Ctx, io: UsageIo, hostId: string): Promise<string | undefined> {
  try {
    if (!(await io.relay.settings(hostId)).telemetry) return undefined;
    if ((await io.hostFacts.stored(hostId))?.offered !== undefined) return undefined;
    const held = await governing(io, hostId);
    return held === undefined ? undefined : storedAgreementText(held.stored);
  } catch (error) {
    refused(ctx, error);
    return undefined;
  }
}

/** Enter (an empty line) or the word `agree`, exactly as R12 says; any other line, spaces and capitals included, is no. */
function agrees(line: string): boolean {
  return line === '' || line === 'agree';
}

/**
 * Shows text 5 to a server held at text 3 or 4 and, once agreed, stores 5 and turns telemetry on. Undefined where this
 * binding is not held at 3 or 4 (nothing is shown or asked: the caller goes on as it did before). Else the exit code:
 * 0 once stored, 1 for another line or the input's end, 2 without a terminal and without `agree`, 130 at Ctrl-C; the
 * three ends store nothing.
 */
export async function renewText5(
  ctx: Ctx,
  io: UsageIo,
  words: { readonly agree: boolean },
): Promise<number | undefined> {
  let held: Governing | undefined;
  let hostId: string;
  try {
    const binding = await io.store.readBinding();
    if (binding === undefined) return undefined;
    hostId = binding.hostId;
    held = await governing(io, hostId);
    // Read before anything is shown or stored: a relay.json that cannot be read ends the command with nothing changed.
    if (held !== undefined) await io.relay.settings(hostId);
  } catch (error) {
    return refused(ctx, error);
  }
  if (held === undefined) return undefined;
  ctx.stdout(`${held.where === 'channels' ? agreementText(held.settings.user) : io.telemetryLines}\n`);
  const how = await takeAgreement(ctx, words.agree, held.where === 'facts');
  if (typeof how === 'number') return how;
  const agreed = { number: storedAgreement(AGREEMENT_NUMBER), at: new Date(ctx.now()).toISOString(), how };
  try {
    if (held.where === 'channels') await io.channels.write({ ...held.settings, agreement: agreed });
    else
      await io.hostFacts.write({
        hostId,
        notice: held.notice,
        usageText: agreed.number,
        ...(held.offered === undefined ? {} : { offered: held.offered }),
      });
    const relay = await io.relay.settings(hostId);
    if (!relay.telemetry) await io.relay.writeSettings({ ...relay, telemetry: true });
  } catch (error) {
    return refused(ctx, error);
  }
  ctx.stdout(`${RENEWED_LINE}\n`);
  return EXIT.ok;
}

/** How the agreement was given, or the exit code that ends the command with nothing stored. */
async function takeAgreement(ctx: Ctx, flag: boolean, telemetryOnly: boolean): Promise<'flag' | 'terminal' | number> {
  if (flag) return 'flag';
  if (!ctx.input.isTerminal) return EXIT.usage;
  if (telemetryOnly) ctx.stdout(`${TELEMETRY_ONLY_PROMPT}\n`);
  const stop = new AbortController();
  const interrupted = ctx.interrupt().then(() => {
    stop.abort();
    return INTERRUPTED;
  });
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), interrupted]);
  if (typeof line === 'symbol' || stop.signal.aborted) return EXIT.interrupted;
  if (line === undefined) return EXIT.failed;
  return agrees(line) ? 'terminal' : EXIT.failed;
}

const INTERRUPTED = Symbol('interrupted');

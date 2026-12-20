// The thumbnail container's notice at the act that makes thumbnails run (docs/plans/archive/licence-agreement.md R11; the owner's
// answer (a) to `web-cc4-sharp-bundle-licences`): switching Cloud Connect 4's file storage on — `asha --cloud artifacts
// on`, or the files agreement at `asha --login` — is refused until the home's agreement holds the notice at its
// fingerprint. The check is the daemon's own (`LicenceAgreements.check`, R3's lists and digest), run in this process over
// the home's agreement file; the agreement is shown on stderr and asked as R6 asks a launch's — the typed word `yes` at
// a terminal, `--accept-all-licenses` without one — and its yes is appended through the same writer (R4). The lists are
// the tree's known items: a pack installed in the home is asked, at the launch that uses it, as any later item is.

import { LicenceAgreementInvalid, LicenceAgreementLocked } from '../daemon/licences/index.js';
import {
  EXIT,
  FILES_NEEDING,
  LICENCES_CHANGED_FILES_LINE,
  LICENCES_NOT_AGREED_FILES_LINE,
  LICENCES_NO_TERMINAL_LINE,
  LICENCES_QUESTION_FILES,
  agreementText,
} from '../shared/lines.js';
import type { HarnessPaths } from '../shared/paths.js';
import type { AgreementHow, AgreementOffer } from '../shared/protocol.js';
import { visible } from '../shared/visible.js';
import { homeLicenceAgreements } from './accept-licences.js';
import type { Ctx } from './commands.js';

/** What the file-storage commands ask of the licence agreement. */
export interface ThumbnailerLicence {
  /** R3's lists while the notice at its fingerprint is not agreed; undefined once it is. LicenceAgreementInvalid for a broken file. */
  readonly outstanding: () => Promise<AgreementOffer | undefined>;
  /** Appends the yes to the home's agreement (R4); false when the lists changed, or were agreed, meanwhile. */
  readonly agree: (offer: AgreementOffer, how: AgreementHow) => Promise<boolean>;
}

/** The target the refusal is logged under. */
const TARGET = 'file storage';

/** The home's licence agreement as the file-storage commands read and write it. */
export function thumbnailerLicence(ctx: Ctx, paths: HarnessPaths): ThumbnailerLicence {
  const gate = homeLicenceAgreements(ctx, paths);
  return {
    outstanding: async () => (await gate.check(TARGET, { recipes: [], team: null, thumbnailer: true }))?.agreement,
    agree: async (offer, how) => (await gate.agree({ how, agreement: offer }, ctx.version)).ok,
  };
}

/** The answer to one question: `yes` typed, anything else, or undefined once the command was interrupted. */
export type AskThumbnailer = (question: string) => Promise<boolean | undefined>;

/**
 * The notice agreed before file storage is switched on (R11): undefined once it is agreed — it was, or the yes is now
 * appended — else the exit code, its line already printed: no terminal and no `--accept-all-licenses` (R6), an answer
 * but `yes`, an interrupt, a lists change between the showing and the yes, an agreement file that does not parse, or another
 * process's lock on it held for the whole wait.
 */
export async function agreeToThumbnailer(
  ctx: Ctx,
  licence: ThumbnailerLicence,
  ask: AskThumbnailer,
): Promise<number | undefined> {
  let offer: AgreementOffer | undefined;
  try {
    offer = await licence.outstanding();
  } catch (error) {
    if (!(error instanceof LicenceAgreementInvalid)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  if (offer === undefined) return undefined;
  const how: AgreementHow = ctx.acceptAllLicenses ? 'flag' : 'terminal';
  // Asked only where the user sees the question and answers it (R6).
  if (how === 'terminal' && !(ctx.input.isTerminal && ctx.terminal.stderr)) {
    ctx.stderr(LICENCES_NO_TERMINAL_LINE);
    return EXIT.failed;
  }
  ctx.stderr(agreementText(offer, FILES_NEEDING));
  if (how === 'terminal') {
    const yes = await ask(LICENCES_QUESTION_FILES);
    if (yes === undefined) return EXIT.interrupted;
    if (!yes) {
      ctx.stderr(LICENCES_NOT_AGREED_FILES_LINE);
      return EXIT.failed;
    }
  }
  return saveYes(ctx, licence, offer, how);
}

/** The yes appended: undefined once it is, else the exit code, its line printed: the lists changed meanwhile, or another process's lock held for the whole wait. */
async function saveYes(
  ctx: Ctx,
  licence: ThumbnailerLicence,
  offer: AgreementOffer,
  how: AgreementHow,
): Promise<number | undefined> {
  try {
    if (await licence.agree(offer, how)) return undefined;
    ctx.stderr(LICENCES_CHANGED_FILES_LINE);
  } catch (error) {
    if (!(error instanceof LicenceAgreementLocked)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
  }
  return EXIT.failed;
}

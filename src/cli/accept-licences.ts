// `asha --accept-all-licenses` alone (the owner's report of 2026-12-19, policy R282: the flag the usage names answered with
// the usage when given by itself). It agrees, launching nothing, to every model licence and pack notice the home has not
// agreed to, prints them, and saves the yes as a launch's is: the same file, through the same writer, `how` `flag`
// (docs/plans/archive/licence-agreement.md R4, R6). It is the daemon's own check run over the home's agreement file in this
// process, as the file-storage commands run it (thumbnailer-licence.ts), so it needs no daemon. The yes goes through
// `LicenceAgreements.agree`, which holds `<file>.lock` across the read, the check and the replacing rename, as the
// daemon's route does: a yes from a running daemon and this one are one after the other, and neither's entry is lost. With
// a message, `--interactive`, `--launch` or `--run-workflow` the flag stays what it was: runCli strips it and a launch's
// refusal agrees without asking (licences.ts).

import { join } from 'node:path';

import {
  LicenceAgreementInvalid,
  LicenceAgreementLocked,
  LicenceAgreements,
  type AgreementLock,
} from '../daemon/licences/index.js';
import { installCommand, treeModuleIds } from '../daemon/modules/install-command.js';
import { loadInstalledModules } from '../daemon/modules/installed.js';
import type { InstalledModule } from '../daemon/modules/images.js';
import { EXIT, LICENCES_CHANGED_ALL_LINE, agreedText, nothingToAgreeLine } from '../shared/lines.js';
import { LICENCE_AGREEMENT_FILE, ensureHome, harnessPaths, type HarnessPaths } from '../shared/paths.js';
import { visible } from '../shared/visible.js';
import type { Ctx } from './commands.js';

/**
 * The home's licence agreement as the CLI reads and writes it in its own process, over the tree's known items and, when
 * `installed` is given, the packs installed in the home, which shadow the tree's copy of the same pack as the daemon's
 * known items do. The file-storage commands leave `installed` out: a pack installed in the home is asked, at the launch
 * that uses it, as any later item is.
 */
export function homeLicenceAgreements(
  ctx: Ctx,
  paths: HarnessPaths,
  logger = ctx.createLogger(paths),
  installed: ReadonlyMap<string, InstalledModule> = new Map(),
  lock?: AgreementLock,
): LicenceAgreements {
  return new LicenceAgreements({
    file: join(paths.home, LICENCE_AGREEMENT_FILE),
    root: ctx.root,
    installed,
    clock: () => new Date(ctx.now()),
    logger,
    ...(lock === undefined ? {} : { lock }),
  });
}

/** How many times a yes is made again, after another writer's yes landed between the reading and the saving. */
const ATTEMPTS = 3;

/**
 * `asha --accept-all-licenses` with nothing else on the line: the yes to everything outstanding, printed on stdout; or
 * `✓ nothing to agree to` when nothing is, as when another writer's yes landed first. A file that does not parse, a lock
 * another process held for the whole wait, or lists that kept changing, is a `✗` line on stderr and exit 1, and the file is
 * left as it was. `lock`: the agreement file's lock, this process's own unless a test gives one.
 */
export async function acceptAllLicencesCommand(ctx: Ctx, lock?: AgreementLock): Promise<number> {
  const paths = harnessPaths(ctx.env);
  const file = join(paths.home, LICENCE_AGREEMENT_FILE);
  // The writer's `licences.agreed` info line would be echoed to stderr as a JSON blob over the summary printed below, which
  // says the same in words and is the record's own text; warnings and errors still go through.
  const real = ctx.createLogger(paths);
  const logger = {
    info: () => undefined,
    warn: (event: string, fields?: Readonly<Record<string, unknown>>) => {
      real.warn(event, fields);
    },
    error: (event: string, fields: Readonly<Record<string, unknown>> & { readonly error: unknown }) => {
      real.error(event, fields);
    },
  };
  try {
    // The packs installed in the home count as the daemon counts them: a copy of a pack there shadows the tree's.
    const treeIds = await treeModuleIds(ctx.root);
    const installed = await loadInstalledModules(
      paths.modulesDir,
      logger,
      (id) => installCommand(id, treeIds),
      treeIds,
    );
    const agreements = homeLicenceAgreements(ctx, paths, logger, installed, lock);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const offer = await agreements.everythingOutstanding();
      if (offer === undefined) {
        ctx.stdout(nothingToAgreeLine(file));
        return EXIT.ok;
      }
      await ensureHome(paths);
      const outcome = await agreements.agree({ how: 'flag', agreement: offer }, ctx.version);
      if (outcome.ok) {
        ctx.stdout(agreedText(offer, file));
        return EXIT.ok;
      }
      if (outcome.conflict.reason === 'agreement_invalid') {
        ctx.stderr(`✗ ${visible(outcome.conflict.error)}\n`);
        return EXIT.failed;
      }
      // Another writer's yes (a daemon's, another command's) landed after this one read the file: look again.
    }
    ctx.stderr(LICENCES_CHANGED_ALL_LINE);
    return EXIT.failed;
  } catch (error) {
    if (!(error instanceof LicenceAgreementInvalid || error instanceof LicenceAgreementLocked)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
}

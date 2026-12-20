// A test home's licence agreement (docs/plans/archive/licence-agreement.md R7): written through the production writer, with
// `how: "flag"`, listing every item the tree and the installed packs make known — what a user running the suite agrees
// to by running it (the plan's question 4). No bypass of the launch's check (R3) exists: a home that has not agreed is
// refused as a user's would be.

import { join } from 'node:path';

import { everyKnownItem, knownItems, writeLicenceAgreement } from '../../src/daemon/licences/index.js';
import type { InstalledModule } from '../../src/daemon/modules/index.js';
import { LICENCE_AGREEMENT_FILE } from '../../src/shared/paths.js';
import type { LicenceAgreementFile } from '../../src/shared/protocol.js';

/** The instant a test home's agreement says it was made. */
const TEST_AGREED_AT = '2026-11-04T00:00:00.000Z';

/**
 * Agrees, in `home`, to every licence and notice `root` and `installed` make known now: one entry appended through
 * writeLicenceAgreement. A test that adds a model or a pack after its home agreed calls it again, as a user's next
 * launch would ask again.
 */
export async function agreeToLicences(
  home: string,
  root: string,
  installed: ReadonlyMap<string, InstalledModule> = new Map(),
): Promise<LicenceAgreementFile> {
  const lists = everyKnownItem(await knownItems(root, installed));
  return writeLicenceAgreement(join(home, LICENCE_AGREEMENT_FILE), {
    agreedAt: TEST_AGREED_AT,
    how: 'flag',
    harnessVersion: 'test',
    ...lists,
  });
}

// The licence agreement's known items (src/daemon/licences/index.ts; docs/plans/archive/licence-agreement.md R2) split between
// the paths the public export ships and those it leaves out (tools/oss/manifest.json; tests/helpers/oss-tree.ts): a
// model by the tracked catalogue file that defines it, a notice by its pack's folder. Shared by
// tests/unit/agent-transcript.test.ts and its internal twin, which assert the two halves of the one table
// (docs/plans/archive/oss-release.md R12).

import { basename } from 'node:path';

import { everyKnownItem, type KnownItems } from '../../src/daemon/licences/index.js';
import type { AgreementLists } from '../../src/shared/protocol.js';
import { runGit } from './bounded-git.js';
import { internalOnly } from './oss-tree.js';

/** Each tracked catalogue file of the tree at `root` (its own catalogue/ and its packs'), by the id it defines. */
function catalogueFiles(root: string): Map<string, string> {
  const files = runGit(root, ['ls-files', '-z', '--', 'catalogue/*.json', 'modules/*/catalogue/*.json'], {
    env: process.env,
  })
    .split('\0')
    .filter((f) => f !== '');
  return new Map(files.map((f) => [basename(f, '.json'), f]));
}

/** The lists of every known item of the tree at `root` whose file the export leaves out (`internal`), or ships. */
export function knownListsWhere(root: string, known: KnownItems, internal: boolean): AgreementLists {
  const files = catalogueFiles(root);
  const fileOf = (id: string): string => {
    const file = files.get(id);
    if (file === undefined) throw new Error(`known model ${id} has no tracked catalogue file`);
    return file;
  };
  return everyKnownItem({
    ...known,
    models: new Map([...known.models].filter(([id]) => internalOnly(fileOf(id)) === internal)),
    notices: new Map([...known.notices].filter(([pack]) => internalOnly(`modules/${pack}/`) === internal)),
  });
}

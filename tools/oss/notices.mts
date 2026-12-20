// A pack whose module.json carries a `notice` ships only with the licence agreement that shows it. The notice is what the
// first launch that uses the pack shows, and saves with each user's yes (docs/plans/archive/licence-agreement.md R2, R3, R9;
// docs/plans/archive/text-to-image.md R11, the owner's answer text-to-image-content-policy-2 (c): "Ship unscreened;
// each user acknowledges it in the agreement step"). Until that agreement was built, this check refused every such pack
// (0.2.8 to 0.2.10); since it is, a shipped pack with a notice passes when the agreement would show it: its manifest
// parses as the agreement's own parser reads it (`parseAnyModuleManifest`, whose `notice` the agreement's known items
// carry), and the tree shipped holds the agreement itself. Both the export (tools/oss/export.mts) and the release
// (tools/release/preconditions.mts) refuse otherwise. (The code review of text-to-image step 4, R1-DESIGN-009: the
// promise was in three docs, and nothing kept it.) A plain function, so its tests call it directly.

import { parseAnyModuleManifest } from '../../src/shared/modules.js';

/** A pack's manifest: `modules/<id>/module.json`, exactly one folder deep. */
const PACK_MANIFEST = /^modules\/[^/]+\/module\.json$/;

/** The licence agreement's known items and check (licence-agreement R2, R3): what shows a pack's notice. */
export const LICENCE_AGREEMENT = 'src/daemon/licences/index.ts';

/** The check's outcome: the shipped packs whose notice the agreement shows, in the order given, or why it refuses. */
export type NoticeCheck =
  { readonly ok: true; readonly shown: readonly string[] } | { readonly ok: false; readonly refusal: string };

/**
 * Every shipped pack manifest (of `paths`, in their order) whose JSON holds a `notice`, as shown by the licence
 * agreement; or the refusal: a manifest that is not a JSON object, a noticed manifest the module parser refuses (so the
 * agreement could not show its notice), or a noticed pack shipped without {@link LICENCE_AGREEMENT}. `read` gives a
 * path's committed text; a `read` that throws propagates unchanged — a check that cannot read a manifest never passes.
 */
export function noticeCheck(paths: readonly string[], read: (path: string) => string): NoticeCheck {
  const shown: string[] = [];
  for (const path of paths.filter((p) => PACK_MANIFEST.test(p))) {
    // Read outside the try: a read that throws (the readers' `git show` failing) propagates as it is, its message and
    // cause kept, never reported as a manifest that is not JSON (the unit-test review's R2-SEM-012).
    const text = read(path);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, refusal: `${path} cannot be read: it is not JSON` };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return { ok: false, refusal: `${path} cannot be read: it is not a JSON object` };
    if (!('notice' in parsed)) continue;
    const id = path.slice('modules/'.length, -'/module.json'.length);
    try {
      // Named by its folder, as the daemon loads a pack: its id must match it.
      parseAnyModuleManifest(parsed, path, id);
    } catch (error) {
      return {
        ok: false,
        refusal: `${path}: its notice cannot be shown by the licence agreement: ${(error as Error).message}`,
      };
    }
    shown.push(id);
  }
  if (shown.length > 0 && !paths.includes(LICENCE_AGREEMENT))
    return {
      ok: false,
      refusal:
        `the pack(s) ${shown.join(', ')} carry a notice the licence agreement must show at the first launch that uses ` +
        `them (docs/plans/archive/licence-agreement.md R2), and the tree shipped leaves out ${LICENCE_AGREEMENT}: ship it, or ` +
        'leave each pack out',
    };
  return { ok: true, shown };
}

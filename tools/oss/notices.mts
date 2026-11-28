// A pack whose module.json carries a `notice` is neither exported nor released (docs/plans/archive/text-to-image.md step 4,
// R11): its notice is what the first-run licence agreement is to show and save with each user's yes
// (docs/plans/licence-agreement.md R8), which is not built, so the pack never reaches the public tree or a release
// without it. Both the export (tools/oss/export.mts) and the release (tools/release/pack.mts) refuse while one ships;
// licence-agreement removes this check when its agreement shows the notice. (The code review of text-to-image step 4,
// R1-DESIGN-009: the promise was in three docs, and nothing kept it.) A plain function, so its tests call it directly.

/** A pack's manifest: `modules/<id>/module.json`, exactly one folder deep. */
const PACK_MANIFEST = /^modules\/[^/]+\/module\.json$/;

/**
 * Why the export or release must wait, or undefined when it need not: every shipped pack manifest whose JSON holds a
 * `notice`, by path, in the order given. `read` gives a path's committed text; a manifest that is not a JSON object
 * refuses too, naming it, and a `read` that throws propagates unchanged — a check that cannot read a manifest never
 * passes.
 */
export function unagreedNoticeRefusal(paths: readonly string[], read: (path: string) => string): string | undefined {
  const named: string[] = [];
  for (const path of paths.filter((p) => PACK_MANIFEST.test(p))) {
    // Read outside the try: a read that throws (the readers' `git show` failing) propagates as it is, its message and
    // cause kept, never reported as a manifest that is not JSON (the unit-test review's R2-SEM-012).
    const text = read(path);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return `${path} cannot be read: it is not JSON`;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return `${path} cannot be read: it is not a JSON object`;
    if ('notice' in parsed) named.push(path.slice('modules/'.length, -'/module.json'.length));
  }
  if (named.length === 0) return undefined;
  return (
    `the pack(s) ${named.join(', ')} carry a notice the first-run licence agreement must show, which is not built ` +
    '(docs/plans/licence-agreement.md R8): leave each out of the tree shipped, or build the agreement first'
  );
}

// The release's check of the images' includes (docs/architecture/recipes.md#image): an image that names others in its
// image.json `includes` has their compiled folders, `dist/images/<name>`, staged beside its own, so each must be in the
// tarball the image is. A shipped pack's image (modules/<id>/images/<name>) is held to the same rule: its includes name
// images of the tree, as the loader resolves them, so they must be among the tree's shipped images. A release leaves out the test-only images (images/suite-*, dist/images/suite-*) and what is held
// back (tools/release/held-back.mts), so a shipped image that includes one of those would be refused in an installation
// at its launch, when its context could not be made. This is the release's half, like the API document's (api-records.mts):
// it refuses before it builds. A plain function over the tracked manifests and what they hold, as the other checks are, so
// that preconditions.mts injects the git reads and its tests run it with none. It reads `includes` as plain JSON and
// imports nothing of src/shared/tools.ts, whose parser has the parameter properties Node's type stripping, which loads
// this script, rejects; that parser is the gate's own check of every manifest, and this one asks only what ships.

import { byCodeUnit } from '../../src/shared/order.js';

/**
 * What lists, in one `git ls-files`, the manifest of every image: the tree's, `images/<name>/image.json`, and a pack's,
 * `modules/<id>/images/<name>/image.json`, and no deeper one.
 */
export const IMAGE_MANIFEST_PATHSPECS = [':(glob)images/*/image.json', ':(glob)modules/*/images/*/image.json'] as const;

/** The manifest's name in an image's folder. */
const IMAGE_MANIFEST_FILE = '/image.json';

/** A manifest of an image of the tree: directly in the image's folder; its name is the folder's. */
const TREE_IMAGE_MANIFEST = /^images\/([^/]+)\/image\.json$/;
/** A manifest of an image of a pack: `modules/<id>/images/<name>/image.json`, and no deeper one. */
const PACK_IMAGE_MANIFEST = /^modules\/[^/]+\/images\/[^/]+\/image\.json$/;

/** The refusal's first line, and its last: why, and where the rule is written. */
const HEADER = 'a shipped image includes an image its release does not ship:';
const REASON =
  'a release leaves out the test-only images (images/suite-*) and what is held back (tools/release/held-back.mts): an image that ships includes only images that ship (docs/architecture/recipes.md#image)';

/** The names `includes` holds in `text`, or why the manifest cannot say: not JSON, not an object, or an `includes` that is no list of names. */
function includesOf(path: string, text: string): readonly string[] | { readonly problem: string } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { problem: `${path} is not JSON` };
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest))
    return { problem: `${path}: top level must be an object` };
  const includes = (manifest as Record<string, unknown>)['includes'];
  if (includes === undefined) return [];
  if (!Array.isArray(includes) || !includes.every((name): name is string => typeof name === 'string'))
    return { problem: `${path}: includes is not a list of image names` };
  return includes;
}

/**
 * Why the release must not go ahead, or undefined: each image in `tracked` (the paths of the manifests the release
 * ships, one `git ls-files` with the release's exclusions) names in `includes` only images of the tree in `tracked`.
 * The refusal names every image that fails (a pack's by its folder), in order, with each entry that is not shipped and
 * its place in the list. With no manifest tracked it is undefined and `read` was never called. `read` gives a tracked
 * file's text.
 */
export function imageIncludesRefusal(tracked: readonly string[], read: (path: string) => string): string | undefined {
  const shipped = new Set(tracked.flatMap((path) => TREE_IMAGE_MANIFEST.exec(path)?.[1] ?? []));
  const images = [...new Set(tracked.filter((p) => TREE_IMAGE_MANIFEST.test(p) || PACK_IMAGE_MANIFEST.test(p)))]
    .map((path) => path.slice(0, -IMAGE_MANIFEST_FILE.length))
    .sort(byCodeUnit);
  const lines = images.flatMap((image) => {
    const path = `${image}${IMAGE_MANIFEST_FILE}`;
    const includes = includesOf(path, read(path));
    if ('problem' in includes) return [`  ${image}: ${includes.problem}`];
    return includes.flatMap((included, at) =>
      shipped.has(included)
        ? []
        : [`  ${image}: includes[${String(at)}] "${included}", which is not among the images this release ships`],
    );
  });
  return lines.length === 0 ? undefined : [HEADER, ...lines, REASON].join('\n');
}

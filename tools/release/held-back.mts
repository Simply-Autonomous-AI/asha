// The one list of what is held back (docs/plans/chat.md R115, R119, R123, R126): paths of the tree that are committed, built
// and tested while a feature cannot be used yet, and that no artifact carries until it can. Every reader takes it from
// here:
//
//   - the release (preconditions.mts, pack.mts): NOT_SHIPPED is built from it, so `git archive`, the notice check and
//     the check of the API records leave the paths out; the build's output for them is removed from dist/
//     (heldBackPaths) and the finished tarball is refused if it holds any (tarballProblem in checks.mts);
//   - the public export (tools/oss/manifest.mts, export.mts): `classify` returns `exclude` for a held path whatever the
//     manifest says, so every guard that reads the manifest (shipsPublicly, the Testing table, the leak checks of
//     tests/unit/oss-test-reads.test.ts) sees it so, and so does a test that names it;
//   - `npm run api:check -- --record` (tools/apps/api-check.mts): a held image's document is not recorded, since a
//     record is the one a later release holds an API to.
//
// Each function takes the list as a parameter, `HELD_BACK` by default, so that a test plants a held path in a repository
// of its own with a list of its own (tests/unit/held-back.test.ts).
//
// An entry is a folder, written with its trailing `/` (`images/chat/`); one file (`docs/architecture/x.md`); or a
// pattern, a path with `*` in it, as git's `:(glob)` reads it: `*` is any run of characters of one name, and a whole
// segment `**` is any number of folders, none included. A later task names its own tests by a pattern the list already
// has (`tests/**/chat-*` holds `tests/unit/chat-a.test.ts` and `tests/chat-b.ts`), and adds an entry only for what no
// pattern holds. An entry written `!path` keeps one file in that an entry above would hold: a file the tree had before
// the pattern. It is one file, never a pattern, and never a path inside a held folder, which is held whole
// (checkHeldBack refuses both). An entry may name a path the tree does not have yet. The list is emptied, entry by
// entry, when what it holds back can be used: Chat's entries were taken out by its release task (docs/plans/chat.md,
// T28), and the list stays empty until another feature needs it.
//
// A feature held here keeps its paths under names the list holds by a pattern or a folder, so that a task that adds a
// file of it needs no entry; a file outside them that is the feature's alone (a tool, a script of package.json) is an
// entry here, added in the commit that adds the file.

/**
 * What is held back, sorted, one entry a line. Empty: nothing is held back today (Chat's entries, docs/plans/chat.md
 * R115, R119, R123, R126, were taken out by its release task, T28).
 */
export const HELD_BACK: readonly string[] = [];

/** An entry of the list is not one of its forms: its message names the entry and what is wrong. */
export class HeldBackInvalid extends Error {
  override readonly name = 'HeldBackInvalid';
}

/**
 * One segment of an entry: letters, digits and `._@+-`, and `*`. It matches "app_chat", "modules-app-chat.md" and
 * "chat-*", and rejects "a b" and "a?".
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9._%40%2B*-%5D%2B%24&testString=app_chat%0Amodules-app-chat.md%0Achat-*%0Aa%20b%0Aa%3F
 */
const SEGMENT = /^[A-Za-z0-9._@+*-]+$/;

/** The mark of an exception, an entry that keeps a path in. */
const EXCEPTION = '!';

/** Why an entry is none of the forms, or undefined when it is one. */
function entryProblem(entry: string): string | undefined {
  const exception = entry.startsWith(EXCEPTION);
  const path = exception ? entry.slice(EXCEPTION.length) : entry;
  const folder = path.endsWith('/');
  const segments = (folder ? path.slice(0, -1) : path).split('/');
  if (path === '') return 'is empty';
  if (path.startsWith('/')) return 'starts with /';
  if (exception && folder) return 'keeps a folder in: an exception is one file or one pattern';
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    return 'has an empty, . or .. segment';
  if (!segments.every((segment) => SEGMENT.test(segment)))
    return 'holds a character other than letters, digits and . _ @ + - * in a name';
  if (segments.some((segment) => segment.includes('**') && segment !== '**'))
    return 'has ** inside a name: ** is a whole segment';
  if (segments.at(-1) === '**') return 'ends in **: write the folder with its trailing /';
  if (folder && segments.some((segment) => segment.includes('*'))) return 'is a folder with a * in it: write a pattern';
  return undefined;
}

/**
 * Checks each entry of the list: of one of the forms, none twice, no exception that keeps in a path of a held folder
 * (the release's pathspecs hold a folder whole and cannot let one file of it through, so an exception there would be
 * kept in by the export and left out of the release's listings), and no exception with a `*` in it (one file is kept in,
 * never a pattern's worth). A malformed list throws, naming the entry: a list that cannot be read never holds nothing.
 */
export function checkHeldBack(held: readonly string[]): void {
  held.forEach((entry, at) => {
    const problem = entryProblem(entry);
    if (problem !== undefined)
      throw new HeldBackInvalid(`held-back list: the entry ${JSON.stringify(entry)} ${problem}`);
    if (held.indexOf(entry) !== at)
      throw new HeldBackInvalid(`held-back list: the entry ${JSON.stringify(entry)} is listed twice`);
  });
  held
    .filter((entry) => entry.startsWith(EXCEPTION))
    .forEach((exception) => {
      const inside = held.find((entry) => entry.endsWith('/') && exceptionReaches(exception, entry.slice(0, -1)));
      if (inside !== undefined)
        throw new HeldBackInvalid(
          `held-back list: the entry ${JSON.stringify(exception)} keeps a path of the held folder ${JSON.stringify(inside)} in: ` +
            'a folder is held whole, and an exception is for a file or a pattern outside every held folder',
        );
    });
  const pattern = held.find((entry) => entry.startsWith(EXCEPTION) && entry.includes('*'));
  if (pattern !== undefined)
    throw new HeldBackInvalid(
      `held-back list: the entry ${JSON.stringify(pattern)} has a * in it: an exception is one file, never a pattern ` +
        '(a pattern would keep in every file it matches, in the export, where git cannot put one back in the release)',
    );
}

/** Whether a name with `*` in it matches `text`: `*` is any run of characters, none included; the rest is itself. */
function nameMatches(pattern: string, text: string): boolean {
  const parts = pattern.split('*');
  const first = parts[0] ?? '';
  const last = parts.at(-1) ?? '';
  if (parts.length === 1) return pattern === text;
  if (!text.startsWith(first) || !text.endsWith(last) || text.length < first.length + last.length) return false;
  // Each middle part is found, left to right, after the first part: the leftmost find is exact for `*`.
  const end = parts.slice(1, -1).reduce<number | undefined>((from, part) => {
    if (from === undefined) return undefined;
    const at = text.indexOf(part, from);
    return at === -1 ? undefined : at + part.length;
  }, first.length);
  return end !== undefined && end <= text.length - last.length;
}

/** Whether the segments of a pattern match the segments of a path: `**` is any number of segments, none included. */
function segmentsMatch(pattern: readonly string[], path: readonly string[]): boolean {
  const [head, ...rest] = pattern;
  if (head === undefined) return path.length === 0;
  if (head === '**') return [...path, undefined].some((_, skipped) => segmentsMatch(rest, path.slice(skipped)));
  const [first, ...others] = path;
  return first !== undefined && nameMatches(head, first) && segmentsMatch(rest, others);
}

/**
 * Whether the exception (an entry with its `!`, or the path or pattern alone) names or matches a path that is `folder`
 * (without its trailing `/`) or inside it: whether it could keep in something of that folder. A guess that errs toward yes:
 * `**\/chat-*` reaches every folder, `images/a/src/x.ts` reaches `images/a` and `images`, `tests/unit/x.ts` reaches
 * `tests` and not `images`.
 */
export function exceptionReaches(exception: string, folder: string): boolean {
  const path = exception.startsWith(EXCEPTION) ? exception.slice(EXCEPTION.length) : exception;
  const reaches = (pattern: readonly string[], inside: readonly string[]): boolean => {
    const [head, ...rest] = pattern;
    const [first, ...others] = inside;
    if (first === undefined) return true;
    if (head === undefined) return false;
    if (head === '**') return reaches(rest, inside) || reaches(pattern, others);
    return nameMatches(head, first) && reaches(rest, others);
  };
  return reaches(path.split('/'), folder.split('/'));
}

/** Whether `path` is the one file `entry` names, or inside the folder it names, or matched by the pattern it is. */
function entryHolds(entry: string, path: string): boolean {
  if (entry.endsWith('/')) return path.startsWith(entry);
  if (!entry.includes('*')) return path === entry;
  return segmentsMatch(entry.split('/'), path.split('/'));
}

/**
 * Whether `path`, relative to the root and `/`-separated (a folder with its trailing `/`), is held back: inside a held
 * folder, a held file or one a pattern matches, and no exception keeps it in. `images/chat/` holds `images/chat/x` and
 * not `images/chat-two/x`; a pattern is read as git's `:(glob)` reads it, which the list's test checks against git.
 */
export function isHeldBack(held: readonly string[], path: string): boolean {
  const kept = held.filter((entry) => entry.startsWith(EXCEPTION)).map((entry) => entry.slice(EXCEPTION.length));
  if (kept.some((entry) => entryHolds(entry, path))) return false;
  return held.some((entry) => !entry.startsWith(EXCEPTION) && entryHolds(entry, path));
}

/**
 * Whether `folder` (a path without its trailing `/`) may hold a path the list holds back: a held folder or file inside
 * it, or a pattern whose fixed folders lead to it or into it (`tests/**\/chat-*` may match inside `tests` and
 * `tests/unit` and any folder below). A guess that errs toward yes, which is what a reader that walks the tree wants:
 * tests/helpers/export-reads.ts names the tests that read every file of a folder as the ones to read for held paths.
 */
export function heldBackWithin(held: readonly string[], folder: string): boolean {
  return held
    .filter((entry) => !entry.startsWith(EXCEPTION))
    .some((entry) => {
      if (!entry.includes('*')) return entry.startsWith(`${folder}/`);
      const segments = entry.split('/');
      const fixed = segments.findIndex((segment) => segment.includes('*'));
      const lead = segments.slice(0, fixed).join('/');
      const deep = segments.includes('**');
      return lead === folder || lead.startsWith(`${folder}/`) || (deep && folder.startsWith(`${lead}/`));
    });
}

/**
 * `git`'s pathspecs that leave every held path out of a listing or an archive: `:(exclude)<entry>`, and
 * `:(exclude,glob)<entry>` for a pattern, a path that does not exist no matter. An exception has none: git cannot put
 * a path back in, so an exception is for a path the release's own pathspecs never reach (the list's test holds each
 * to that: none is under an entry the release archives).
 */
export function heldBackPathspecs(held: readonly string[]): string[] {
  return held
    .filter((entry) => !entry.startsWith(EXCEPTION))
    .map((entry) => (entry.includes('*') ? `:(exclude,glob)${entry}` : `:(exclude)${entry}`));
}

/** What a release must also leave out of its build, and what a finished tarball must not hold. */
export interface HeldBackPaths {
  /** The list itself: the tree's paths. */
  readonly held: readonly string[];
  /** Where the build writes for a held folder, each a folder under the root (`dist/images/chat`), without a trailing `/`. */
  readonly dist: readonly string[];
}

/**
 * An application's slug, as tools/apps/bundle.mts reads it: it matches "chat" and "image-generation" and rejects "../x"
 * and "Chat".
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C27%7D%24&testString=chat%0Aimage-generation%0A..%2Fx%0AChat
 */
const SLUG = /^[a-z][a-z0-9-]{0,27}$/;

/**
 * `modules/app_<x>/`: an application's module, which the build compiles to dist/apps-build and bundles to dist/apps/<slug>.
 * It matches "modules/app_chat/" and rejects "modules/chat/" and "modules/app_chat/src/".
 * https://regex101.com/?regex=%5Emodules%5C%2F(app_%5BA-Za-z0-9._%40%2B-%5D%2B)%5C%2F%24&testString=modules%2Fapp_chat%2F%0Amodules%2Fchat%2F%0Amodules%2Fapp_chat%2Fsrc%2F
 */
const APPLICATION_MODULE = /^modules\/(app_[A-Za-z0-9._@+-]+)\/$/;

/**
 * The folders of dist/ the build makes for what is held back (tsconfig.build.json compiles `images/*\/src`, `evals` and
 * `modules/*\/evals` to the same path under dist/; tsconfig.apps.json compiles an application's page to
 * dist/apps-build/<its path>, and tools/apps/bundle.mts bundles it to dist/apps/<slug>, the slug being its
 * `module.json`'s `application.slug`). `read` gives a file of the tree by its path, or undefined when there is none: a
 * held module not made yet has no slug to look for. A `module.json` that is not JSON or names no slug throws.
 */
export function heldBackPaths(held: readonly string[], read: (path: string) => string | undefined): HeldBackPaths {
  const dist = held
    .filter((entry) => entry.endsWith('/') && !entry.startsWith(EXCEPTION))
    .flatMap((entry) => {
      const built = [`dist/${entry.slice(0, -1)}`];
      const application = APPLICATION_MODULE.exec(entry)?.[1];
      if (application === undefined) return built;
      built.push(`dist/apps-build/modules/${application}`);
      const file = `${entry}module.json`;
      const text = read(file);
      if (text === undefined) return built;
      let slug: unknown;
      try {
        slug = ((JSON.parse(text) as { application?: { slug?: unknown } }).application ?? {}).slug;
      } catch (error) {
        throw new HeldBackInvalid(
          `${file} is not JSON, so the build's folder for it cannot be named: ${(error as Error).message}`,
        );
      }
      if (typeof slug !== 'string' || !SLUG.test(slug))
        throw new HeldBackInvalid(`${file} names no application slug, so the build's folder for it cannot be named`);
      return [...built, `dist/apps/${slug}`];
    });
  return { held, dist };
}

/** Each of `paths` (relative to a tarball's top directory) that is held back or inside a folder the build made for it. */
export function heldBackIn(paths: readonly string[], held: HeldBackPaths): string[] {
  return paths.filter(
    (path) =>
      isHeldBack(held.held, path) || held.dist.some((folder) => path === folder || path.startsWith(`${folder}/`)),
  );
}

/** The record a release holds an image's API to. */
const RECORD = 'openapi.released.json';

/**
 * The record of each held image's API that is committed, from the tracked paths: `images/<n>/openapi.released.json`
 * where `images/<n>/` is held. A record is what a release holds an image to (R27), and `--record` writes none while the
 * image is held, so one that exists means the image was released while still on the list: the list is to be emptied (R119).
 */
export function releasedWhileHeld(held: readonly string[], tracked: readonly string[]): string[] {
  const isRecord = (path: string): boolean => {
    const [top, image, file, ...deeper] = path.split('/');
    return top === 'images' && image !== undefined && file === RECORD && deeper.length === 0;
  };
  return tracked.filter((path) => isRecord(path) && isHeldBack(held, path.slice(0, -RECORD.length)));
}

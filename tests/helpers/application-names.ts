// The names guard's reading (tests/unit/application-names-guard.test.ts; docs/plans/chat.md, R7, R111, step 12): which
// applications there are, and where the framework's code names one. An application's own forms are the module id,
// `app-<slug>` (its channel), `/apps/<slug>` (its route), its title as a whole string, its slug as a whole string beside the
// word `slug` or `app`, and, when it has an API, each path and each operation id of its image's committed document as a
// whole string; a longer word that holds one is no form of it, and a comment is not code.
//
// What the forms let through, by design (each is a choice to over-report, never to under-report, except the first): a name
// built from parts (`'app-' + slug`) is not a literal and is not seen; a title that is an ordinary word (`Notes`) is found
// wherever it stands as a whole string, and a slug beside any line holding `app` or `slug`, as the harness's own words
// `notes` or `chat` would be, so an application's fixture takes a name the framework does not use as a word of its own;
// a `#` that follows code on a line of a script is read as code, a comment of HTML or CSS is not. An API's paths and
// operation ids are read in the same way, so a test application names its own so that nobody else would write them
// (Counter's `eraseCounterThread`, Notes' `/notes-wait` and `/notes-feed`), and a name of the harness's own vocabulary
// (`eraseThread`, `forgetThread`, `/feed`) is not one of them.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

import ts from 'typescript';

import { byCodeUnit } from '../../src/shared/order.js';

/** The names an application has: what its manifest says, and what its API's document says. */
export interface ApplicationName {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  /** The manifest's path below the root it was read from. */
  readonly manifest: string;
  /** The paths of its API, as its image's committed document writes them; none when it has no API. */
  readonly paths: readonly string[];
  /** The operation ids of its API; none when it has no API. */
  readonly operations: readonly string[];
}

interface Manifest {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly application?: {
    readonly slug?: unknown;
    readonly title?: unknown;
    readonly teams?: unknown;
    readonly api?: { readonly member?: unknown };
  };
}

/** The JSON of a file of `root`, or an error that names the file: a bare `SyntaxError` says nothing of which. */
function readJson(root: string, path: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, path), 'utf8'));
  } catch (error) {
    throw new Error(`${path}: not readable as JSON (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The image of an application's API member, found as the daemon finds it: the member of that name in one of the
 * application's teams (the module's own `team/` folder, a fixture's, a pack at `modules/<team>/`, or `teams/<team>/` of the
 * root), and its recipe's image.
 */
function imageOfApiMember(
  root: string,
  moduleDir: string,
  manifestPath: string,
  teams: readonly string[],
  member: string,
): string {
  // A team is the module's own `team/` folder (a fixture's), a pack at `modules/<team>/` (Chat's, beside its page module
  // `modules/app_<team>/`, as the Image Generation team is) or a folder of `teams/<team>/` of the root.
  const folders = [join(moduleDir, 'team'), ...teams.flatMap((team) => [join('modules', team), join('teams', team)])];
  for (const folder of folders) {
    if (!existsSync(join(root, folder, 'team.json'))) continue;
    const team = readJson(root, join(folder, 'team.json'));
    const members = isRecord(team) && Array.isArray(team['members']) ? (team['members'] as unknown[]) : [];
    const found = members.find((each) => isRecord(each) && each['name'] === member);
    if (!isRecord(found) || typeof found['recipe'] !== 'string') continue;
    const recipe = readJson(root, join(folder, found['recipe']));
    if (isRecord(recipe) && typeof recipe['image'] === 'string') return recipe['image'];
  }
  throw new TypeError(
    `${manifestPath}: its API member ${member} is in none of its teams (${teams.join(', ')}), or has no image`,
  );
}

/** The paths and the operation ids of an image's committed API document. */
function apiOfImage(root: string, manifest: string, image: string): { paths: string[]; operations: string[] } {
  // The images are listed, so that an image that is not one is named, and the reading of a document under images/ is a
  // reading of that folder (an application added later has its own image's document read, with no line for it in the
  // record of what a test reads of the tree).
  if (!readdirSync(join(root, 'images')).includes(image))
    throw new TypeError(`${manifest}: its API member's image ${image} is not under images/`);
  const document = readJson(root, join('images', image, 'openapi.json'));
  const paths = isRecord(document) && isRecord(document['paths']) ? document['paths'] : {};
  const operations = Object.values(paths).flatMap((item) =>
    isRecord(item)
      ? Object.values(item).flatMap((operation) =>
          isRecord(operation) && typeof operation['operationId'] === 'string' ? [operation['operationId']] : [],
        )
      : [],
  );
  return { paths: Object.keys(paths), operations };
}

/** The applications under each of `folders` of `root`: every `<folder>/<name>/module.json` of kind Application. */
export function applicationsAt(root: string, folders: readonly string[]): ApplicationName[] {
  return folders.flatMap((folder) => {
    const base = join(root, folder);
    if (!existsSync(base)) return [];
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(base, entry.name, 'module.json')))
      .map((entry) => entry.name)
      .toSorted(byCodeUnit)
      .flatMap((name): ApplicationName[] => {
        const path = join(folder, name, 'module.json');
        const manifest = readJson(root, path) as Manifest;
        if (manifest.kind !== 'Application') return [];
        const { slug, title, teams, api } = manifest.application ?? {};
        if (typeof manifest.id !== 'string' || typeof slug !== 'string' || typeof title !== 'string')
          throw new TypeError(`${path}: an Application names its id, its slug and its title`);
        const member = api?.member;
        if (member === undefined) return [{ id: manifest.id, slug, title, manifest: path, paths: [], operations: [] }];
        if (typeof member !== 'string' || !Array.isArray(teams))
          throw new TypeError(`${path}: an application with an API names its member and its teams`);
        const image = imageOfApiMember(root, join(folder, name), path, teams as string[], member);
        return [{ id: manifest.id, slug, title, manifest: path, ...apiOfImage(root, path, image) }];
      });
  });
}

/** Files read as code of the TypeScript family: comments found by parsing, strings by their nodes. */
const SCRIPT = new Set(['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs']);
/** Files whose comments are the lines that begin with `#`; a `#` after code is read as code. */
const HASH_COMMENTS = new Set(['.sh', '.py', '.in', '.rb', '.yml', '.yaml']);
/** Files read whole but for their block comments: HTML's and CSS's (a JSON has none). */
const PLAIN = new Set(['.json', '.html', '.css']);

/** The files under `dir` a reading takes, by path below `root`: no folder of dependencies, no file of a kind not read. */
function filesUnder(root: string, dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : filesUnder(root, path);
    const kind = extname(entry.name);
    return entry.isFile() && (SCRIPT.has(kind) || HASH_COMMENTS.has(kind) || PLAIN.has(kind)) ? [path] : [];
  });
}

/** A string of the file's code: its value and the line it starts on. */
interface Literal {
  readonly value: string;
  readonly line: number;
}

/** A file read as code: its text with the comments blanked (every line kept in place), and the strings in it. */
interface Code {
  readonly lines: readonly string[];
  readonly literals: readonly Literal[];
}

const NEWLINE = /\r?\n/u;

/** `text` with each range of `ranges` replaced by spaces, its line breaks kept so a line number is still the line's. */
function blanked(text: string, ranges: readonly (readonly [number, number])[]): string {
  let out = '';
  let from = 0;
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    out += text.slice(from, start) + text.slice(start, end).replace(/[^\r\n]/gu, ' ');
    from = end;
  }
  return out + text.slice(from);
}

/** The comment ranges of a parsed file: those before and after each of its tokens, once each. */
function commentRanges(file: ts.SourceFile): [number, number][] {
  const text = file.getFullText();
  const found = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.end) ?? []),
    ])
      found.set(range.pos, range.end);
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  return [...found];
}

function scriptCode(path: string, text: string): Code {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const literals: Literal[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node))
      literals.push({ value: node.text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { lines: blanked(text, commentRanges(file)).split(NEWLINE), literals };
}

// A quoted string with no escape in it: accepts "chat" and 'chat', and their value; rejects an unquoted word.
// Tester: https://regex101.com/?flavor=javascript&regex=%22(%5B%5E%22%5C%5C%5Cn%5D*)%22%7C'(%5B%5E'%5C%5C%5Cn%5D*)'&testString=%7B%20%22slug%22%3A%20%22chat%22%20%7D
const QUOTED = /"([^"\\\n]*)"|'([^'\\\n]*)'/gu;

/** `text` with each comment that opens with `open` and closes with `close` blanked, its line breaks kept. */
function withoutBlocks(text: string, open: string, close: string): string {
  const ranges: [number, number][] = [];
  for (let at = text.indexOf(open); at !== -1;) {
    const end = text.indexOf(close, at + open.length);
    const to = end === -1 ? text.length : end + close.length;
    ranges.push([at, to]);
    at = text.indexOf(open, to);
  }
  return blanked(text, ranges);
}

// `text` of a file of `kind` without its block comments, each kind its own: the `<!--` comments of HTML, the slash-star
// comments of CSS. HTML has no other, and CSS none of HTML's, so a stray slash-star in a page hides nothing after it.
function withoutComments(text: string, kind: string): string {
  if (kind === '.html') return withoutBlocks(text, '<!--', '-->');
  if (kind === '.css') return withoutBlocks(text, '/*', '*/');
  return text;
}

/**
 * A file that is no script: its comments blanked (a block of HTML or CSS, a line that begins with `#` of a script), the rest
 * whole; its strings found by their quotes.
 */
function plainCode(text: string, kind: string): Code {
  const uncommented = withoutComments(text, kind);
  const hashComments = HASH_COMMENTS.has(kind);
  const lines = uncommented
    .split(NEWLINE)
    .map((line) => (hashComments && line.trimStart().startsWith('#') ? '' : line));
  const literals = lines.flatMap((line, index) =>
    [...line.matchAll(QUOTED)].map((match): Literal => ({ value: match[1] ?? match[2] ?? '', line: index + 1 })),
  );
  return { lines, literals };
}

function codeOf(path: string, text: string): Code {
  const kind = extname(path);
  return SCRIPT.has(kind) ? scriptCode(path, text) : plainCode(text, kind);
}

// The word slug or app, as a person reads an identifier, in one of its three spellings, each by its own pattern: lower case
// (`slug`, `app` after a non-letter), a hump of camel case (`appSlug`, `mySlug`) and capitals (`APP_SLUG`); not `slugs`,
// `apps`, `application` or `mapped`, whose letters run on.
// Tester: https://regex101.com/?flavor=javascript&regex=(%3F%3C!%5BA-Za-z%5D)(%3F%3Aslug%7Capp)(%3F!%5Ba-z%5D)&testString=appSlug%20slug%20apps%20application
const LOWER_WORD = /(?<![A-Za-z])(?:slug|app)(?![a-z])/u;
// Accepts the `Slug` of "mySlug" and the `App` of "myApp"; rejects "Slugs" and "Application".
// Tester: https://regex101.com/?flavor=javascript&regex=(%3F%3ASlug%7CApp)(%3F!%5Ba-z%5D)&testString=mySlug%20Application
const HUMP_WORD = /(?:Slug|App)(?![a-z])/u;
// Accepts the `SLUG` of "APP_SLUG"; rejects "SLUGS" and "MAPP".
// Tester: https://regex101.com/?flavor=javascript&regex=(%3F%3C!%5BA-Za-z%5D)(%3F%3ASLUG%7CAPP)(%3F!%5BA-Za-z%5D)&testString=APP_SLUG%20SLUGS
const CAPITAL_WORD = /(?<![A-Za-z])(?:SLUG|APP)(?![A-Za-z])/u;

function hasSlugOrAppWord(line: string): boolean {
  return [LOWER_WORD, HUMP_WORD, CAPITAL_WORD].some((word) => word.test(line));
}

/** `needle` where no letter, digit, `_` or `-` runs on at either end: the whole name, not a longer word holding it. */
function wholeName(line: string, needle: string): boolean {
  for (let at = line.indexOf(needle); at !== -1; at = line.indexOf(needle, at + 1)) {
    const before = line[at - 1] ?? '';
    const after = line[at + needle.length] ?? '';
    if (!/[\w-]/u.test(before) && !/[\w-]/u.test(after)) return true;
  }
  return false;
}

/** `needle` followed by no letter, digit, `_` or `-`, whatever stands before it (`/apps/<slug>`, whose `/` begins it). */
function nameEnding(line: string, needle: string): boolean {
  for (let at = line.indexOf(needle); at !== -1; at = line.indexOf(needle, at + 1))
    if (!/[\w-]/u.test(line[at + needle.length] ?? '')) return true;
  return false;
}

/** The forms of one application a file's code holds, each with its line, in the order a finding reports them. */
function formsIn(code: Code, application: ApplicationName): { readonly line: number; readonly form: string }[] {
  const { id, slug, title, paths, operations } = application;
  const found: { line: number; form: string; rank: number }[] = [];
  code.lines.forEach((text, index) => {
    const line = index + 1;
    if (wholeName(text, id)) found.push({ line, form: `the module id ${id}`, rank: 0 });
    if (wholeName(text, `app-${slug}`)) found.push({ line, form: `the channel app-${slug}`, rank: 1 });
    if (nameEnding(text, `/apps/${slug}`)) found.push({ line, form: `the route /apps/${slug}`, rank: 2 });
  });
  for (const literal of code.literals) {
    if (literal.value === title) found.push({ line: literal.line, form: `the title ${title}`, rank: 3 });
    if (literal.value === slug && hasSlugOrAppWord(code.lines[literal.line - 1] ?? ''))
      found.push({ line: literal.line, form: `the slug ${slug} beside slug or app`, rank: 4 });
    if (paths.includes(literal.value))
      found.push({ line: literal.line, form: `the API path ${literal.value}`, rank: 5 });
    if (operations.includes(literal.value))
      found.push({ line: literal.line, form: `the operation id ${literal.value}`, rank: 6 });
  }
  return found.toSorted((a, b) => a.line - b.line || a.rank - b.rank);
}

/** The files a reading of `folders` of `root` takes, by path below `root` and in code unit order. */
export function framework(root: string, folders: readonly string[]): string[] {
  return folders
    .filter((folder) => existsSync(join(root, folder)))
    .flatMap((folder) => filesUnder(root, folder))
    .toSorted(byCodeUnit);
}

/**
 * Every place a file of `folders` of `root` holds a form of one of `applications` outside a comment, as
 * `<path>:<line> <form>`, by path and line.
 */
export function applicationNameFindings(
  root: string,
  applications: readonly ApplicationName[],
  folders: readonly string[],
): string[] {
  return framework(root, folders).flatMap((path) => {
    const code = codeOf(path, readFileSync(join(root, path), 'utf8'));
    const own = applications.flatMap((application) => formsIn(code, application));
    return [...new Map(own.map((each) => [`${String(each.line)} ${each.form}`, each])).values()]
      .toSorted((a, b) => a.line - b.line)
      .map((each) => `${path}:${String(each.line)} ${each.form}`);
  });
}

// `npm run api:check` (docs/plans/chat.md, step 6; R3, R6, R24): the check of every image's API, a step of the gate.
// An image with an API exports it as `api` from `images/<name>/src/api.ts` (`export const api = serveApi(...)`, with no
// side effect on import), so this finds an image's API by that file and no image is named here. For each one:
//
//   1. the code's document is the one committed: `images/<name>/openapi.json` holds the document `api.document` is, as
//      data (RFC 8785 canonical form, so key order and white space never differ). The committed copy is what the
//      checks at build time read; nothing reads it at run time (design 5.3). `--write` writes it from the code.
//   2. it does not break the last released one without a higher major: when `images/<name>/openapi.released.json` is
//      there, `breakingChanges` (src/shared/api-document.ts) lists what a caller of the released document would find
//      broken, a removed operation or answer field, a new required input, and any such change fails unless
//      `info.version`'s major is higher than the released one's. An image with no released document is said to have
//      never been released, and that is not a failure.
//
// An image's `src/api.ts` is loaded under `node --experimental-strip-types`, so it imports `serveApi` from the
// SDK's `src/agent-sdk/api.js`, which strips, and not from `src/agent-sdk/index.js`, which does not.
//
// `--record` (R27) is what a release holds an image to: it makes the ordinary checks, then copies each image's
// `openapi.json` to the tracked `images/<name>/openapi.released.json`, and `npm run release` refuses an image whose
// record is missing or is not its `openapi.json` (tools/release/api-records.mts). It is run, and what it writes
// committed, before the release's tag. It writes nothing for any image when any image has a problem: a document that
// breaks the recorded one without a higher major, or an `openapi.json` that is not what the code builds.
//
// Run from the repo root: npm run api:check [-- --write | --record] [-- --root <dir>]; exits 1 on any problem.

import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { breakingChanges, parseApiDocument, type ApiDocument } from '../../src/shared/api-document.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { HELD_BACK, isHeldBack } from '../release/held-back.mjs';

const REGENERATE = 'run `npm run api:check -- --write` and commit the file';

/** The documents an image with an API commits beside its code. */
const DOCUMENTS = ['openapi.json', 'openapi.released.json'] as const;

/**
 * The names of the images that have a `src/api.ts` or a document, sorted. A document whose `src/api.ts` has gone is
 * still an image's API, and a failing one: deleting or renaming the file must not make the check pass.
 */
function imagesWithApi(root: string): string[] {
  const images = join(root, 'images');
  if (!existsSync(images)) return [];
  return readdirSync(images, { withFileTypes: true })
    .filter(
      (each) =>
        each.isDirectory() &&
        [join('src', 'api.ts'), ...DOCUMENTS].some((file) => existsSync(join(images, each.name, file))),
    )
    .map((each) => each.name)
    .sort(byCodeUnit);
}

/** The document `images/<name>/src/api.ts` exports its API with. Throws, naming the file, when it exports none. */
async function codeDocument(root: string, name: string): Promise<unknown> {
  const file = join(root, 'images', name, 'src', 'api.ts');
  const loaded = (await import(pathToFileURL(file).href)) as { readonly api?: unknown };
  const api = loaded.api;
  if (typeof api !== 'object' || api === null || !('document' in api))
    throw new Error('it does not export `api`, the result of serveApi');
  return api.document;
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

/**
 * What one image's check found, in the order it found it: the lines to print, and how many of them fail the check;
 * and the `info.version` of the document the code builds, when it built one.
 */
interface ImageReport {
  readonly lines: readonly string[];
  readonly problems: number;
  readonly version: string | undefined;
}

/** One image's checks. Anything that goes wrong in the image's own file is a problem naming that file. */
async function checkImage(root: string, name: string, write: boolean): Promise<ImageReport> {
  const where = `images/${name}`;
  const lines: string[] = [];
  let problems = 0;
  const problem = (text: string): void => {
    lines.push(text);
    problems += 1;
  };
  if (!existsSync(join(root, where, 'src', 'api.ts'))) {
    const documents = DOCUMENTS.filter((file) => existsSync(join(root, where, file))).map((file) => `${where}/${file}`);
    const many = documents.length > 1;
    problem(
      `${where}/src/api.ts is missing, but ${documents.join(' and ')} ${many ? 'are' : 'is'} committed: restore src/api.ts, or, to remove the API on purpose, delete ${many ? 'them' : 'it'} and commit the deletion`,
    );
    return { lines, problems, version: undefined };
  }
  let current: ApiDocument;
  try {
    current = parseApiDocument(await codeDocument(root, name));
  } catch (error) {
    problem(`${where}/src/api.ts: ${messageOf(error)}`);
    return { lines, problems, version: undefined };
  }
  const version = (current.raw as { readonly info: { readonly version: string } }).info.version;
  const committed = join(root, where, 'openapi.json');
  if (write) {
    writeFileSync(committed, `${JSON.stringify(current.raw, null, 2)}\n`);
    lines.push(`${where}/openapi.json written`);
  } else if (!existsSync(committed)) problem(`${where}/openapi.json is missing: ${REGENERATE}`);
  else if (canonicalJson(readJson(committed)) !== canonicalJson(current.raw))
    problem(`${where}/openapi.json is not the document ${where}/src/api.ts builds: ${REGENERATE}`);
  const releasedFile = join(root, where, 'openapi.released.json');
  if (!existsSync(releasedFile)) {
    lines.push(`${where} has never been released, so there is no released document to hold it to`);
    return { lines, problems, version };
  }
  let released: ApiDocument;
  try {
    released = parseApiDocument(readJson(releasedFile));
  } catch (error) {
    problem(`${where}/openapi.released.json: ${messageOf(error)}`);
    return { lines, problems, version };
  }
  const breaks = breakingChanges(released, current);
  if (current.major < released.major)
    problem(`${where}: the major version went down, from ${String(released.major)} to ${String(current.major)}`);
  else if (breaks.length > 0 && current.major === released.major)
    problem(
      `${where}: breaks the released document without a higher major (still ${String(current.major)}): ${breaks.join('; ')}`,
    );
  else lines.push(`${where}: holds to the released document of major ${String(released.major)}`);
  return { lines, problems, version };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What the command line asked for. */
function optionsOf(argv: readonly string[]): {
  readonly root: string;
  readonly write: boolean;
  readonly record: boolean;
} {
  const rootAt = argv.indexOf('--root');
  const given = rootAt === -1 ? undefined : argv[rootAt + 1];
  if (rootAt !== -1 && given === undefined) throw new Error('--root needs a folder');
  const here = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const write = argv.includes('--write');
  const record = argv.includes('--record');
  if (write && record)
    throw new Error('--record and --write cannot be given together: --record checks the copy --write would write');
  return { root: given === undefined ? here : resolve(given), write, record };
}

/**
 * Copies each image's `openapi.json` to `openapi.released.json`, the checks having passed for every image; says what it
 * wrote. A record that is already the same bytes is left as it is. Returns how many it wrote.
 */
function record(
  root: string,
  images: readonly { readonly name: string; readonly report: ImageReport | undefined }[],
): number {
  let wrote = 0;
  const lines: string[] = [];
  images.forEach(({ name, report }) => {
    const from = join(root, 'images', name, 'openapi.json');
    const to = join(root, 'images', name, 'openapi.released.json');
    const version = report?.version ?? 'unknown';
    if (existsSync(to) && readFileSync(to, 'utf8') === readFileSync(from, 'utf8')) {
      lines.push(`images/${name}/openapi.released.json already holds this document`);
      return;
    }
    copyFileSync(from, to);
    wrote += 1;
    lines.push(`images/${name}/openapi.released.json recorded (version ${version})`);
  });
  for (const line of lines) process.stdout.write(`${line}\n`);
  return wrote;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = optionsOf(argv);
  const { root } = options;
  const names = imagesWithApi(root);
  const reports: ImageReport[] = [];
  // One at a time: each image's file is loaded in this process, and what is found is reported in the image order.
  for (const name of names) reports.push(await checkImage(root, name, options.write));
  const problems = reports.reduce((sum, each) => sum + each.problems, 0);
  for (const line of reports.flatMap((each) => each.lines)) process.stdout.write(`${line}\n`);
  if (names.length === 0) {
    process.stdout.write('api:check: no image has an API\n');
    return 0;
  }
  const found = `api:check: ${String(names.length)} image(s) with an API, ${String(problems)} problem(s)`;
  if (!options.record) {
    process.stdout.write(`${found}\n`);
    return problems === 0 ? 0 : 1;
  }
  if (problems > 0) {
    process.stdout.write(`${found}, nothing recorded\n`);
    return 1;
  }
  const held = names.filter((name) => isHeldBack(HELD_BACK, `images/${name}/`));
  held.forEach((name) =>
    process.stdout.write(`images/${name} is held back (tools/release/held-back.mts), not recorded\n`),
  );
  const wrote = record(
    root,
    names.flatMap((name, at) => (held.includes(name) ? [] : [{ name, report: reports[at] }])),
  );
  process.stdout.write(`${found}, ${String(wrote)} recorded\n`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}

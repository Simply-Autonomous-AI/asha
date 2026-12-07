// The one source of each image's pinned base for the tests: its Dockerfile's FROM line
// (tests/unit/base-image-pins.test.ts guards that no test spells a pin itself).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A FROM line's image reference: matches "FROM node:24-alpine@sha256:…" (captures the reference) and "FROM ${ARG}";
 * rejects "# FROM x". Tester: https://regex101.com/?regex=%5EFROM%5Cs%2B(%5CS%2B)&testString=FROM%20node%3A24-alpine&flags=gm
 */
const FROM_LINE = /^FROM\s+(\S+)/gm;
/**
 * A reference pinned by digest: matches "node:24-alpine@sha256:" and 64 hex digits; rejects "node:24-alpine". Tester:
 * https://regex101.com/?regex=%40sha256%3A%5B0-9a-f%5D%7B64%7D%24&testString=node%3A24-alpine%40sha256%3A0000000000000000000000000000000000000000000000000000000000000000
 */
const PINNED = /@sha256:[0-9a-f]{64}$/;
/**
 * A digest after an image reference's "@": matches "@sha256:" and 64 hex digits; rejects a bare "sha256:" digest. Tester:
 * https://regex101.com/?regex=%40sha256%3A%5B0-9a-f%5D%7B64%7D&testString=node%3A24-alpine%40sha256%3Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&flags=g
 */
const AT_DIGEST = /@sha256:[0-9a-f]{64}/g;
/**
 * A character that ends an image reference read backwards from its "@": matches a space, a quote, a backtick or "(";
 * rejects ":" and "-". Tester: https://regex101.com/?regex=%5B%5Cs%27%22%60(%5D&testString=x(%27node
 */
const REFERENCE_BREAK = /[\s'"`(]/;

/** The one digest-pinned FROM reference of a Dockerfile's text; throws, naming `label`, on none, an unpinned one or two. */
export function baseFromDockerfile(label: string, text: string): string {
  const refs = [...text.matchAll(FROM_LINE)].map((m) => m[1] ?? '');
  const [only] = refs;
  if (refs.length !== 1 || only === undefined || !PINNED.test(only)) {
    throw new Error(`${label}: no FROM line pinned by digest; found ${JSON.stringify(refs)}`);
  }
  return only;
}

/** The pinned base of `images/<image>` or `harness-images/<image>`, read from its Dockerfile. */
export function pinnedBase(image: string, root: string = ROOT): string {
  const path = ['images', 'harness-images']
    .map((folder) => join(root, folder, image, 'Dockerfile'))
    .find((candidate) => existsSync(candidate));
  if (path === undefined) throw new Error(`no Dockerfile for image ${image} under images/ or harness-images/`);
  return baseFromDockerfile(path, readFileSync(path, 'utf8'));
}

/** Each digest-pinned image reference spelled in `text`, as `<path>:<line>: <reference>… is spelled here; …`. */
export function literalPinProblems(path: string, text: string): string[] {
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(AT_DIGEST)]
      .map((m) => `${line.slice(0, m.index).split(REFERENCE_BREAK).at(-1) ?? ''}${m[0].slice(0, 20)}`)
      .filter((reference) => reference.includes(':') && !reference.startsWith('@'))
      .map(
        (reference) => `${path}:${String(index + 1)}: ${reference}… is spelled here; read it with pinnedBase(<image>)`,
      ),
  );
}

/** Every TypeScript file under tests/ but tests/fixtures/, by repository path, with its text. */
export function testSources(): { readonly path: string; readonly text: string }[] {
  return readdirSync(join(ROOT, 'tests'), { recursive: true, encoding: 'utf8' })
    .map((relative) => `tests/${relative}`)
    .filter((path) => /\.m?ts$/.test(path) && !path.startsWith('tests/fixtures/'))
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }));
}

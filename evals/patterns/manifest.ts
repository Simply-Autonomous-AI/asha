// The demo manifest (docs/plans/archive/orchestration-patterns.md R11(a)):
// tests/agents/patterns/demos.json lists every built pattern demo exactly
// once, as a closed object {"pattern", "team", "page", "suite"}, and every
// built product-team demo (docs/plans/archive/nonneural-3d-modeler.md R21) the same way, its
// team a pack under modules/ and its further suite files, when it has them, in
// "extraSuites". The report's pattern sections (R10), the page test (A1), the
// coverage test (A12) and the team test (A13) read it; a demo is listed once it
// is built. Every function takes the repo root: this module runs from the
// source in tests and from dist/ in `npm run report`.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MANIFEST = 'tests/agents/patterns/demos.json';

export interface Demo {
  /** Its id: a catalogue pattern, `P1` … `P26`, or a product-team demo, `D1` … `D99` (3d-modeler R21). */
  readonly pattern: string;
  /** Its team folder's name: `teams/<team>/` for a pattern, the team pack `modules/<team>/` for a product team. */
  readonly team: string;
  /** Its page, `docs/patterns/pNN-<slug>.md` (`dNN-<slug>.md`). */
  readonly page: string;
  /** Its agent-suite file, `tests/agents/pNN-<slug>.test.ts` (`dNN-<slug>.test.ts`). */
  readonly suite: string;
  /** Its further agent-suite files, `tests/agents/<the page's name>-<word>.test.ts`, after `suite`; absent when it has one (R21). */
  readonly extraSuites?: readonly string[];
}

/** The manifest breaks a rule; names the file, the entry and the rule. */
export class ManifestInvalid extends Error {
  constructor(problem: string) {
    super(`${MANIFEST}: ${problem}`);
    this.name = 'ManifestInvalid';
  }
}

/** `P1` → `p01`, `D1` → `d01`: the prefix of the demo's page, suite files and scenario ids. */
export function patternPrefix(pattern: string): string {
  const catalogue = /^P([1-9]\d?)$/.exec(pattern)?.[1];
  if (catalogue !== undefined && Number(catalogue) <= 26) return `p${catalogue.padStart(2, '0')}`;
  const product = /^D([1-9]\d?)$/.exec(pattern)?.[1];
  if (product !== undefined) return `d${product.padStart(2, '0')}`;
  throw new Error(`"${pattern}" is not a catalogue id P1–P26 or a product-team demo id D1–D99`);
}

/** The demo's team folder: `teams/<team>` for a pattern, `modules/<team>` — its team pack — for a product team (R21). */
export function teamFolder(demo: Pick<Demo, 'pattern' | 'team'>): string {
  return `${demo.pattern.startsWith('D') ? 'modules' : 'teams'}/${demo.team}`;
}

/** Every agent-suite file of the demo, `suite` first. */
export function demoSuites(demo: Pick<Demo, 'suite' | 'extraSuites'>): string[] {
  return [demo.suite, ...(demo.extraSuites ?? [])];
}

const REQUIRED = ['pattern', 'team', 'page', 'suite'];
const OPTIONAL = ['extraSuites'];

/** An entry's `extraSuites`, when it has one: a non-empty list of files each named after the page, none twice (R21). */
function checkExtraSuites(o: Record<string, unknown>, demo: Demo, stem: string): void {
  if (!('extraSuites' in o)) return;
  const extra = o['extraSuites'];
  if (!Array.isArray(extra) || extra.length === 0 || !extra.every((s) => typeof s === 'string'))
    throw new ManifestInvalid(`${demo.pattern}: extraSuites must be a non-empty list of suite files`);
  for (const [i, suite] of extra.entries()) {
    const word = suite.startsWith(`${stem}-`) && suite.endsWith('.test.ts') ? suite.slice(stem.length + 1, -8) : '';
    if (!/^[a-z0-9-]+$/.test(word))
      throw new ManifestInvalid(
        `${demo.pattern}: an extra suite must be tests/agents/<the page's name>-<word>.test.ts, not ${suite}`,
      );
    if (extra.indexOf(suite) !== i) throw new ManifestInvalid(`${demo.pattern}: ${suite} is listed twice`);
  }
}

/** One entry, checked (part of `parseManifest`): closed, its id once, its paths named after it and present in `root`. */
function checkEntry(entry: unknown, i: number, root: string, seen: Set<string>): Demo {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
    throw new ManifestInvalid(`entry ${String(i)} must be an object {"pattern", "team", "page", "suite"}`);
  const o = entry as Record<string, unknown>;
  for (const key of Object.keys(o))
    if (!REQUIRED.includes(key) && !OPTIONAL.includes(key))
      throw new ManifestInvalid(`entry ${String(i)}: unknown field ${key}`);
  for (const key of REQUIRED)
    if (typeof o[key] !== 'string' || o[key] === '')
      throw new ManifestInvalid(`entry ${String(i)}: ${key} must be a non-empty string`);
  const demo = o as unknown as Demo;
  let prefix: string;
  try {
    prefix = patternPrefix(demo.pattern);
  } catch (error) {
    throw new ManifestInvalid(`entry ${String(i)}: ${(error as Error).message}`);
  }
  if (seen.has(demo.pattern)) throw new ManifestInvalid(`${demo.pattern} is listed twice`);
  seen.add(demo.pattern);
  const slug = new RegExp(`^docs/patterns/${prefix}-[a-z0-9-]+\\.md$`);
  if (!slug.test(demo.page))
    throw new ManifestInvalid(`${demo.pattern}: page must be docs/patterns/${prefix}-<slug>.md, not ${demo.page}`);
  const stem = `tests/agents/${demo.page.slice('docs/patterns/'.length, -'.md'.length)}`;
  if (demo.suite !== `${stem}.test.ts`)
    throw new ManifestInvalid(
      `${demo.pattern}: suite must be tests/agents/<the page's name>.test.ts, not ${demo.suite}`,
    );
  checkExtraSuites(o, demo, stem);
  for (const path of [demo.page, ...demoSuites(demo), join(teamFolder(demo), 'team.json')]) {
    if (!existsSync(join(root, path))) throw new ManifestInvalid(`${demo.pattern}: ${path} does not exist`);
  }
  return demo;
}

/** Parses and checks the manifest's text: each entry closed, each pattern once, paths named after the pattern, each path present in `root`. */
export function parseManifest(text: string, root: string): Demo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ManifestInvalid(`not valid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(raw)) throw new ManifestInvalid('must be a JSON list of demos');
  const seen = new Set<string>();
  return raw.map((entry: unknown, i) => checkEntry(entry, i, root, seen));
}

/** The committed manifest. */
export function readManifest(root: string): Demo[] {
  return parseManifest(readFileSync(join(root, MANIFEST), 'utf8'), root);
}

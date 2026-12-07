// `npm run tree-reads`'s reporter (tools/affected/tree-reads.mts): when the run ends, each test file that passed has its
// line in tests/unit/tree-reads.json replaced by what the setup file saw it read (tests/helpers/tree-reads.setup.ts, in
// write mode), a test file that read nothing loses its line, and a line whose test file is gone is dropped, but in the
// published tree for a test the export leaves out (the delta review of 2026-12-06, D-EXPORT-005). A test file that
// failed may not have read all it reads: its line keeps what it held, with what it read added, and it is named. So does
// one whose cases the run narrowed (`-t`, a test's line or id, a tag) and that had a case skipped: its line is never
// narrowed from a partial run, and the run fails, naming it (the short review of 2026-12-06, R2-RECORD-005). A case the
// file skips itself, `skipIf(skipOffMacOS(…))` off macOS, narrows nothing either: its line keeps what it held, with what
// it read added, and the run goes on, so `npm run tree-reads` works off macOS (D-RECORD-004). A committed `.only` fails
// the run (`--allowOnly=false`, package.json).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { format, resolveConfig } from 'prettier';
import type { Reporter, TestModule, TestSpecification, Vitest } from 'vitest/node';

import { classify, readManifest, type Manifest } from '../../tools/oss/manifest.mjs';

import {
  TREE_READS_FILE,
  formatTreeReads,
  mergeTreeReads,
  parseTreeReads,
  repoPath,
} from '../../tools/affected/tree-reads.mjs';
import { TREE_READS_MODE, TREE_READS_VARIABLE, observationFile, treeReadsMode } from './tree-reads.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** Where the reporter records: the repository's root and the temporary folder the setup file wrote to. */
export interface TreeReadsPlaces {
  readonly root: string;
  /** Asked when the run ends: the run's own temporary folder is set by its global setup, after the reporter is made. */
  readonly tmp: () => string;
}

/** A run's own narrowing of a specification's cases: a name pattern, test lines or ids, or tags. */
const narrows = (spec: TestSpecification): boolean =>
  spec.testNamePattern !== undefined ||
  (spec.testLines?.length ?? 0) > 0 ||
  (spec.testIds?.length ?? 0) > 0 ||
  (spec.testTagsFilter?.length ?? 0) > 0;

/**
 * Whether `root` is the published tree: the export leaves out every path its manifest excludes, so none is on disk;
 * this repository holds them all.
 */
function published(root: string, manifest: Manifest): boolean {
  return !manifest.exclude.some((entry) => existsSync(join(root, entry)));
}

/** The reporter over the given places; the default export is it over this repository's (vitest gives it options). */
export class TreeReadsRecorder implements Reporter {
  private readonly places: TreeReadsPlaces;
  /** Whether the whole run was narrowed (`-t`, `--tags-filter`). */
  private narrowedRun = false;
  /** The test files whose own specification narrowed their cases (a line, an id). */
  private readonly narrowedFiles = new Set<string>();

  constructor(places: TreeReadsPlaces) {
    this.places = places;
  }

  onInit(vitest: Pick<Vitest, 'config'>): void {
    if (treeReadsMode(process.env) !== TREE_READS_MODE)
      throw new Error(`tree reads: the reporter records only with ${TREE_READS_VARIABLE}=${TREE_READS_MODE}`);
    this.narrowedRun = vitest.config.testNamePattern !== undefined || (vitest.config.tagsFilter?.length ?? 0) > 0;
  }

  onTestRunStart(specifications: readonly TestSpecification[]): void {
    specifications.filter(narrows).forEach((spec) => this.narrowedFiles.add(spec.moduleId));
  }

  async onTestRunEnd(modules: readonly TestModule[]): Promise<void> {
    const { root, tmp } = this.places;
    const file = join(root, TREE_READS_FILE);
    const before = parseTreeReads(readFileSync(file, 'utf8'));
    const observed = new Map<string, readonly string[]>();
    const failed: string[] = [];
    const partial: string[] = [];
    const ownSkips: string[] = [];
    for (const module of modules) {
      const test = repoPath(root, root, module.moduleId);
      if (test === undefined) throw new Error(`tree reads: ${module.moduleId} is not in the repository`);
      const path = observationFile(tmp(), test);
      const state = module.state();
      const skipped = state === 'skipped' || [...module.children.allTests('skipped')].length > 0;
      // A file that passed wrote what it read (a missing one fails loudly); one that failed before its end, or was
      // skipped whole, wrote nothing.
      const read =
        state === 'passed' || existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as readonly string[]) : [];
      if (state === 'passed' && !skipped) {
        observed.set(test, read);
        continue;
      }
      if (state === 'failed') failed.push(test);
      else if (this.narrowedRun || this.narrowedFiles.has(module.moduleId)) partial.push(test);
      else ownSkips.push(test);
      observed.set(test, [...(before[test] ?? []), ...read]);
    }
    const manifest = readManifest(root);
    const inPublished = published(root, manifest);
    const kept = (test: string): boolean =>
      existsSync(join(root, test)) || (inPublished && classify(manifest, test) === 'exclude');
    const record = mergeTreeReads(before, observed, kept);
    const options = await resolveConfig(file);
    writeFileSync(file, await format(formatTreeReads(record), { ...options, filepath: file }));
    console.log(
      `tree reads: ${String(observed.size)} test files run, ${String(Object.keys(record).length)} lines in ${TREE_READS_FILE}`,
    );
    if (failed.length > 0)
      console.log(
        `tree reads: added to the lines of the files that did not pass, keeping what each held: ${failed.join(', ')}`,
      );
    if (ownSkips.length > 0)
      console.log(
        `tree reads: added to the lines of the files that skip a case themselves (off macOS, a platform skip), ` +
          `keeping what each held: ${ownSkips.join(', ')}`,
      );
    if (partial.length > 0)
      throw new Error(
        `tree reads: a case was skipped in ${partial.join(', ')}, a run narrowed by -t, a test's line or id, or a ` +
          `tag, so what it read is not all the file reads: its line kept what it held, with what it read added; run ` +
          `each file whole to record it`,
      );
  }
}

export default class TreeReadsReporter extends TreeReadsRecorder {
  constructor() {
    super({ root: ROOT, tmp: tmpdir });
  }
}

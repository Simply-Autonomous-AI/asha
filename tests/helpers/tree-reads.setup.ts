// The unit config's tree-reads setup file (tools/affected/tree-reads.mts): it watches every read a test file makes of
// the repository's tree — a file read or stat'd, a folder listed, a child process run on it — and, when the test file
// ends, fails it if it read a path its line in tests/unit/tree-reads.json does not hold, naming the paths and the
// command that records them. `npm run test:affected` selects the guards from that record, so a test that reads the tree
// is chosen for a change to what it reads, though no import shows it. With ASHA_TREE_READS=write (`npm run tree-reads`)
// it writes what the file read for the reporter to record instead (tests/helpers/tree-reads.reporter.ts). The calls it
// watches and how are in tests/helpers/tree-reads-watch.ts. Under `npm run test:affected` it also gives `git ls-files`
// and `git grep` in the checkout the files not yet added (tests/helpers/new-files.ts).

import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, expect } from 'vitest';

import {
  TREE_READS_FILE,
  childReads,
  compact,
  ownSnapshot,
  parseTreeReads,
  repoPath,
  uncovered,
} from '../../tools/affected/tree-reads.mjs';
import { NEW_FILES_INDEX } from '../../tools/affected/new-files.mjs';
import { giveNewFiles } from './new-files.js';
import { CHILD_STARTS, FS_READS, PROMISE_READS, childStart, wrap, type Noting } from './tree-reads-watch.js';
import { TREE_READS_MODE, treeReadsMode, observationFile } from './tree-reads.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** The state shared by every test file a worker runs: the wrapped calls are installed once, the reads are per file. */
interface Watch extends Noting {
  reads: Set<string>;
  readonly readFileSync: typeof fs.readFileSync;
  readonly writeFileSync: typeof fs.writeFileSync;
  readonly mkdirSync: typeof fs.mkdirSync;
  readonly existsSync: typeof fs.existsSync;
}

const KEY = Symbol.for('asha.tree-reads');

function install(): Watch {
  const existing = (globalThis as Record<symbol, Watch | undefined>)[KEY];
  if (existing !== undefined) return existing;
  const watch: Watch = {
    reads: new Set(),
    busy: false,
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    mkdirSync: fs.mkdirSync,
    existsSync: fs.existsSync,
  };
  const notePath = (args: unknown[]): void => {
    const path = repoPath(ROOT, process.cwd(), args[0]);
    if (path !== undefined) watch.reads.add(path);
  };
  FS_READS.forEach((name) => {
    wrap(fs, name, watch, notePath);
  });
  PROMISE_READS.forEach((name) => {
    wrap(fs.promises, name, watch, notePath);
  });
  // Before the watch wraps them, so it reads each call as the test made it.
  const index = process.env[NEW_FILES_INDEX];
  if (index !== undefined)
    CHILD_STARTS.forEach((name) => {
      giveNewFiles(childProcess, name, {
        root: ROOT,
        cwd: () => process.cwd(),
        env: process.env,
        index,
      });
    });
  CHILD_STARTS.forEach((name) => {
    wrap(childProcess, name, watch, (args) => {
      childReads(ROOT, process.cwd(), process.env, childStart(name, args), watch.existsSync).forEach((path) =>
        watch.reads.add(path),
      );
    });
  });
  syncBuiltinESMExports();
  (globalThis as Record<symbol, Watch>)[KEY] = watch;
  return watch;
}

const watch = install();
const mode = treeReadsMode(process.env);
watch.reads = new Set();

afterAll(() => {
  const path = expect.getState().testPath;
  const test = path === undefined ? undefined : repoPath(ROOT, ROOT, path);
  if (test === undefined) throw new Error(`tree reads: the test file, ${String(path)}, is not in the repository`);
  const observed = compact([...watch.reads].filter((path) => path !== ownSnapshot(test)));
  watch.reads = new Set();
  if (mode === TREE_READS_MODE) {
    const file = observationFile(tmpdir(), test);
    watch.mkdirSync(join(file, '..'), { recursive: true });
    watch.writeFileSync(file, JSON.stringify(observed));
    return;
  }
  const record = parseTreeReads(watch.readFileSync(join(ROOT, TREE_READS_FILE), 'utf8'));
  const missing = uncovered(record[test], observed);
  if (missing.length > 0)
    throw new Error(
      `tree reads: ${test} read ${missing.join(', ')}, which ${TREE_READS_FILE} does not hold for it, so ` +
        `npm run test:affected would not choose it for a change there: run \`npm run tree-reads -- ${test}\` and ` +
        `commit the record (tools/affected/tree-reads.mts)`,
    );
});

// The scan of tests/unit/no-display-wake.test.ts (the owner, 2026-11-29): which tracked files it reads, shared with its
// internal twin, no-display-wake-tree.test.ts. It reads every tracked file but the records of past runs (an
// `evals/probes/**/README.md`, a `.patch`), the rendered pages (their Markdown sources are scanned), and the test
// itself, whose cases hold the forbidden commands as data.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { runGit } from './bounded-git.js';

const ROOT = join(import.meta.dirname, '..', '..');
/** The test whose cases hold the forbidden commands as data. */
export const SELF = 'tests/unit/no-display-wake.test.ts';
/** A probe's README is the record of a run that happened; the run's own scripts and any later guidance are not. */
const PROBE_RECORD = /^evals\/probes\/(?:.+\/)?README\.md$/;
/** How much of a file is read to tell text from binary: a NUL byte in it marks a binary format. */
const HEAD_BYTES = 8192;
/** `git ls-files` of this repo is a few MB of paths; its buffer is far above that. */
const MAX_BUFFER_BYTES = 67_108_864;

/**
 * The whole-tree scan reads every tracked file. Measured 2026-11-30: 2.0 s to 2.1 s alone (Node 22.13.1 and 24.22.3), 2.4 s
 * with four copies at once; in a whole unit suite at load 26 it passed vitest's 5 s default and failed at 5.56 s
 * (docs/plans/archive/node-24-upgrade.md, the Mac's suite on Node 24). 20 s is 3.6 times that run's floor.
 */
export const SCAN_TIMEOUT_MS = 20_000;

/** A file the scan leaves out. */
export function exempt(path: string): boolean {
  return path === SELF || path.endsWith('.html') || path.endsWith('.patch') || PROBE_RECORD.test(path);
}

/** Whether the file's first 8 KiB holds a NUL byte, as every binary format does. */
function binary(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** The tracked files the scan covers: present in the working tree as files, not exempt, and text. */
export function scanned(): string[] {
  return runGit(ROOT, ['ls-files', '-z'], { env: process.env, maxBufferBytes: MAX_BUFFER_BYTES })
    .split('\0')
    .filter((p) => p !== '' && !exempt(p))
    .filter((p) => statSync(join(ROOT, p), { throwIfNoEntry: false })?.isFile() === true)
    .filter((p) => !binary(join(ROOT, p)));
}

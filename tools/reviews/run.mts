// `npm run reviews:owed [-- --json]` (AGENTS.md §5, sdlc/README.md, debt D167): every code commit since the marker of
// sdlc/long-reviews.json that still owes a long `sdlc/` review loop, as text or, with --json, as JSON. owed.mts decides,
// the arguments included (`runCommand`); this file reads the record and runs git, each call bounded. Any failure is
// thrown and exits non-zero, but for a reader that closed the output early (`| head`), which exits 0.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { gitRunner, outputFailed, owedReviews, parseRecord, runCommand } from './owed.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** Each git call's bound: the whole log since the marker (about 1,500 commits on 2026-12-06) takes under a second. */
const GIT_BOUND_MS = 60_000;

// A reader that closes early (`| head`) ends the command quietly; any other failure of the output is thrown.
process.stdout.on('error', (error: Error) => {
  outputFailed(error, (code) => process.exit(code));
});
process.exitCode = runCommand(process.argv.slice(2), {
  owed: () =>
    owedReviews(
      gitRunner(ROOT, GIT_BOUND_MS, spawnSync),
      parseRecord(readFileSync(resolve(ROOT, 'sdlc', 'long-reviews.json'), 'utf8')),
    ),
  out: (text) => process.stdout.write(text),
  err: (text) => {
    console.error(text);
  },
});

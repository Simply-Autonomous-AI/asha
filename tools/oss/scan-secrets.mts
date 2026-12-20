// npm run scan:secrets (docs/plans/archive/oss-release.md R5): gitleaks over a temporary copy of exactly the tracked files,
// with its default rules and nothing that could switch one off (tools/oss/secrets.mts). Prints the gitleaks version it
// ran and each finding's file, line and rule, never its value; exits 1 on a finding or a refusal, naming it. Given file
// names (paths from the repository's root), it scans a copy of exactly those instead of the tracked files, so it needs
// no git and sees a file nothing has added yet: `npm run test:affected` runs it on the run's changed paths.
//
// Runs with Node's TypeScript support and the resolve hook (package.json `scan:secrets`).

import { resolve } from 'node:path';

import { SecretScanRefused, findingLine, gitleaksVersion, scanFiles, scanTracked } from './secrets.mjs';

const REPO = resolve(import.meta.dirname, '..', '..');

function main(named: readonly string[]): number {
  try {
    const version = gitleaksVersion();
    const found = named.length === 0 ? scanTracked(REPO) : scanFiles(REPO, named);
    const where = named.length === 0 ? 'the tracked files' : `${String(named.length)} named file(s)`;
    process.stdout.write(`gitleaks ${version}: ${String(found.length)} finding(s) in ${where}\n`);
    for (const f of found) process.stderr.write(`✗ ${findingLine(f)}\n`);
    return found.length === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof SecretScanRefused)) throw error;
    process.stderr.write(`✗ ${error.message}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));

// `asha` entry point — Autonomous Simple Harness for Agents. Wiring only: the context is process-context.ts's, the
// commands are commands.ts's. Invoked through the `asha` script.

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';

import { harnessPaths } from '../shared/paths.js';
import { runCli } from './commands.js';
import { cliContext } from './process-context.js';
import { topLevelProblem } from './top-level-error.js';

// This file runs as dist/src/cli/main.js; the repo root is three levels up.
const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), '..', '..', '..');

try {
  process.exitCode = await runCli(
    process.argv.slice(2),
    cliContext(process, { self, root }, { spawn, execFile, isatty }),
  );
} catch (error) {
  // A failure with a known cause and fix is said in words (top-level-error.ts); any other keeps its stack.
  const problem = topLevelProblem(error, {
    root,
    home: harnessPaths(process.env).home,
    checkout: existsSync(join(root, '.git')),
  });
  if (problem === undefined) throw error;
  process.stderr.write(problem);
  process.exitCode = 1;
}

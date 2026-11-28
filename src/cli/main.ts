// `asha` entry point — Autonomous Simple Harness for Agents. Wiring only: the context is process-context.ts's, the
// commands are commands.ts's. Invoked through the `asha` script.

import { execFile, spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';

import { runCli } from './commands.js';
import { cliContext } from './process-context.js';

// This file runs as dist/src/cli/main.js; the repo root is three levels up.
const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), '..', '..', '..');

process.exitCode = await runCli(
  process.argv.slice(2),
  cliContext(process, { self, root }, { spawn, execFile, isatty }),
);

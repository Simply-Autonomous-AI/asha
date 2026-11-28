// The `asha` entry point (src/cli/main.ts; the round-1 code review of 2026-11-05, R1-COVERAGE-002): it runs runCli on
// this process's arguments, with the context process-context.ts builds for this process, this build's entry file and
// the repo root three folders above it, and sets the process's exit code to runCli's. Both are faked here, so the
// import runs no command; process-context.ts's own tests drive what the context holds.

import { execFile, spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  context: { fake: 'the context cliContext built' },
  runCli: vi.fn<(argv: readonly string[], ctx: unknown) => Promise<number>>(),
  cliContext: vi.fn<(proc: unknown, paths: unknown, adapters: unknown) => unknown>(),
}));

vi.mock('../../src/cli/commands.js', () => ({ runCli: fakes.runCli }));
vi.mock('../../src/cli/process-context.js', () => ({ cliContext: fakes.cliContext }));

// The exit code the import set is this test's, never the worker's.
afterEach(() => {
  process.exitCode = undefined;
});

it("runs runCli on the process's arguments with this process's context, and exits with its code", async () => {
  fakes.cliContext.mockReturnValue(fakes.context);
  fakes.runCli.mockResolvedValue(3);
  const argv = process.argv;
  process.argv = ['/usr/bin/node', '/asha/dist/src/cli/main.js', '--status', '--verbose'];
  try {
    await import('../../src/cli/main.js');
  } finally {
    process.argv = argv;
  }
  const self = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  expect({
    cliContext: fakes.cliContext.mock.calls,
    runCli: fakes.runCli.mock.calls,
    exitCode: process.exitCode,
  }).toEqual({
    cliContext: [[process, { self, root: resolve(dirname(self), '..', '..', '..') }, { spawn, execFile, isatty }]],
    runCli: [[['--status', '--verbose'], fakes.context]],
    exitCode: 3,
  });
});

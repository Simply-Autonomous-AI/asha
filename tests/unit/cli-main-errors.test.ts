// `asha`'s entry point when runCli fails (src/cli/main.ts; leftover 74, owner policy R282): a module.json this build does
// not accept is said in words with its fix and exits 1; any other failure is rethrown with its stack, nothing written.
// runCli and the context are faked, as in cli-main.test.ts, which holds the ordinary run.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';

import { ManifestInvalid } from '../../src/shared/modules.js';

// main.ts run from source (src/cli/main.ts) puts the root three folders up, one above the repository: cli-main.test.ts's.
const SELF = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
const ROOT = resolve(dirname(SELF), '..', '..', '..');
const fakes = vi.hoisted(() => ({
  runCli: vi.fn<(argv: readonly string[], ctx: unknown) => Promise<number>>(),
}));
vi.mock('../../src/cli/commands.js', () => ({ runCli: fakes.runCli }));
vi.mock('../../src/cli/process-context.js', () => ({ cliContext: () => ({}) }));

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.resetModules();
});

it('prints the words and exits 1 for a manifest this build does not accept, and does not throw', async () => {
  fakes.runCli.mockRejectedValue(new ManifestInvalid('app_chat', 'application.api', 'unknown field'));
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  await import('../../src/cli/main.js');
  const fix = existsSync(join(ROOT, '.git')) ? `in ${ROOT}` : 'brew upgrade asha';
  expect(written).toHaveLength(1);
  expect(written[0]).toContain('✗ module app_chat: application.api: unknown field\n');
  expect(written[0]).toContain(fix);
  expect(process.exitCode).toBe(1);
});

it('rethrows any other failure with its stack, writing nothing', async () => {
  const boom = new Error('boom');
  fakes.runCli.mockRejectedValue(boom);
  const write = vi.spyOn(process.stderr, 'write');
  await expect(import('../../src/cli/main.js')).rejects.toBe(boom);
  expect(write).not.toHaveBeenCalled();
});

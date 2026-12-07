// Starts a child given a path in the tree through util.promisify(execFile), whose own promisified form the setup file
// must watch too (the short review of 2026-12-06, R2-COMPLETE-001).
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

it('runs node on a path in the tree', async () => {
  const readme = fileURLToPath(new URL('../../../README.md', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write("ok")', readme]);
  expect(stdout).toBe('ok');
});

// Reads README.md through a named import of node:fs, which the setup file reaches only by syncBuiltinESMExports.
import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

it('reads README.md', () => {
  expect(readFileSync(new URL('../../../README.md', import.meta.url), 'utf8')).toContain('asha');
});

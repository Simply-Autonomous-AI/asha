import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

// The files the tree-reads setup file's test (tests/unit/tree-reads-watch.test.ts) runs a real vitest on, from the
// repository's root, with that setup file alone: none has a line in tests/unit/tree-reads.json.
export default defineConfig({
  root: resolve(import.meta.dirname, '..', '..', '..'),
  test: {
    include: ['tests/fixtures/tree-reads/*.fixture.ts'],
    setupFiles: ['tests/helpers/tree-reads.setup.ts'],
  },
});

import { defineConfig } from 'vitest/config';

// The two files the gate reporter's test (tests/unit/gate-reporter.test.ts) runs a real vitest on, and nothing else.
export default defineConfig({
  test: { include: ['passing.test.ts', 'failing.test.ts'] },
});

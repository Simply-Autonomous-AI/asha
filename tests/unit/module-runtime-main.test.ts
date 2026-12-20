// The module base image's entry point (src/module-runtime/main.ts; docs/plans/archive/extension-modules.md R5, R34, R37; the
// round-1 code review of 2026-11-05, R1-COVERAGE-007): it runs the module installed at /module on this process, and a
// module that cannot start rejects the import, so the container exits with the failure.

import { beforeEach, expect, it, vi } from 'vitest';

const runModule = vi.hoisted(() => vi.fn<(proc: unknown, dir: string) => Promise<void>>());

vi.mock('../../src/module-runtime/runtime.js', () => ({ runModule }));

beforeEach(() => {
  vi.resetModules();
  runModule.mockReset();
});

it('runs the module at /module on this process', async () => {
  runModule.mockResolvedValue();
  await import('../../src/module-runtime/main.js');
  expect(runModule.mock.calls).toEqual([[process, '/module']]);
});

it("a module that cannot start fails the entry point with runModule's error", async () => {
  runModule.mockRejectedValue(new Error("the secret KEY is not in this container's environment"));
  await expect(import('../../src/module-runtime/main.js')).rejects.toThrow(
    new Error("the secret KEY is not in this container's environment"),
  );
});

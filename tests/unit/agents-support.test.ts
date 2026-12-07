// The agent suites' launch helper (docs/plans/archive/resource-scheduler.md R38, A26): a launch the scheduler refused for
// memory — the CLI's `✗ insufficient_resources: <detail>` line — is a failed precondition, red, with R7's detail in the
// message, and is never retried. The helper is `agentSuite(...).asha`, run here with ./asha, git, the VM's socket and
// the licence agreement replaced, so the test counts the launch calls it makes.

import { rm } from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({
  calls: [] as { readonly file: string; readonly args: readonly string[] }[],
  stderr: '',
}));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    // git's answers for the suite's commit and its clean tree.
    execFileSync: (file: string, args: readonly string[]) => {
      if (file !== 'git') throw new Error(`execFileSync ${file} is not scripted`);
      return args[0] === 'rev-parse' ? 'c0ffee\n' : '';
    },
    // ./asha: exits 1 with the scripted stderr, as the CLI does for a refused launch.
    execFile: (
      file: string,
      args: readonly string[],
      _options: unknown,
      callback: (error: (Error & { code?: number }) | null, stdout: string, stderr: string) => void,
    ) => {
      spawned.calls.push({ file, args });
      queueMicrotask(() => {
        callback(Object.assign(new Error('exit 1'), { code: 1 }), '', spawned.stderr);
      });
      return {};
    },
  };
});
vi.mock('../helpers/asha-vm.js', () => ({ ashaDockerHost: () => Promise.resolve('unix:///fake/docker.sock') }));
vi.mock('../helpers/licences.js', () => ({ agreeToLicences: () => Promise.resolve() }));

const { ASHA_FILE, agentSuite } = await import('../agents/support.js').then((m) => ({
  ASHA_FILE: `${m.REPO}/asha`,
  agentSuite: m.agentSuite,
}));

/** R7's form, for a team that does not fit the memory free. */
const DETAIL =
  "insufficient resources: team film needs 60.0 GiB and 22.8 GiB is free (512 GiB less the system's 4, colima's 64)";

/** The run's own bound, which a fake ./asha never reaches. */
const RUN_MS = 60_000;

const homes: string[] = [];
afterEach(async () => {
  spawned.calls.length = 0;
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("the suites' launch helper and an insufficient_resources refusal (R38, A26)", () => {
  it("throws a failed precondition holding R7's detail, having made one launch call", async () => {
    spawned.stderr = `› starting the team\n✗ insufficient_resources: ${DETAIL}\n`;
    const suite = await agentSuite('support-test', 'film');
    homes.push(suite.home);
    const launched = suite.asha(['--launch', 'team=film'], RUN_MS);
    await expect(launched).rejects.toThrow(
      new Error(
        `failed precondition: asha --verbose --launch team=film was refused insufficient_resources, and is not retried: ${DETAIL}`,
      ),
    );
    // The word itself: "failed precondition: …" matches, "failed: …" does not.
    await expect(launched).rejects.toThrow(/precondition/);
    expect(spawned.calls).toEqual([{ file: ASHA_FILE, args: ['--verbose', '--launch', 'team=film'] }]);
  });

  it('answers any other failed run as the run it was, with its code, after one call', async () => {
    spawned.stderr = '✗ unknown_handle: no agent "x"\n';
    const suite = await agentSuite('support-test', 'film');
    homes.push(suite.home);
    const run = await suite.asha(['--launch', 'team=film'], RUN_MS);
    expect([run.code, run.stderr, run.args]).toEqual([
      1,
      '✗ unknown_handle: no agent "x"\n',
      ['--verbose', '--launch', 'team=film'],
    ]);
    expect(spawned.calls).toHaveLength(1);
  });
});

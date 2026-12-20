// globalSetup of the agent-suite, eval and studio configs (docs/plans/archive/host-pack-auto-install.md R10, R11): every test
// daemon's start installs the repository's host packs, so the run starts only on a model cache that already holds
// each one's venv and the models its install takes on this machine (a ladder's fitting rungs', image-generation R6) — no
// test's daemon builds a venv or downloads hundreds of GB, and a cold cache fails here, once,
// naming the one command that fills it, instead of every suite timing out. And each daemon's start signs its fresh
// home's bundle into the shared venv: the teardown removes every bundle signed while the run ran, whatever test or
// helper started its daemon (the code review's R1-DESIGN-003: the evals' homes left theirs), the user's own home's
// excepted.

import { homedir, totalmem } from 'node:os';
import { join } from 'node:path';

import { VM_SIZE_SETS, hostMachine } from '../../src/daemon/container-runtime/vm.js';
import { serializeError, type Logger } from '../../src/daemon/log.js';
import { packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import { ladderBudgetGiB } from '../../src/daemon/modules/ladder.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { ensureAshaVm, type AshaVmFigures } from './asha-vm.js';
import { bundlesNow, coldHostCache, removeBundlesSince, runHostCache } from './host-packs.js';

/** Where the VM's readiness lines go when the setup makes sure of it: the run's standard error. */
const SETUP_LOGGER: Logger = {
  info: (event, fields) => process.stderr.write(`${JSON.stringify({ level: 'info', event, ...fields })}\n`),
  warn: (event, fields) => process.stderr.write(`${JSON.stringify({ level: 'warn', event, ...fields })}\n`),
  error: (event, fields) =>
    process.stderr.write(
      `${JSON.stringify({ level: 'error', event, ...fields, error: serializeError(fields.error) })}\n`,
    ),
};

export default async function setup(): Promise<() => Promise<void>> {
  const root = join(import.meta.dirname, '..', '..');
  // The cache the suites' daemons use, never one under ASHA_HOME (the code review's R2-DESIGN-002).
  const { modelsDir, keepHomes } = runHostCache(process.env);
  // The install's budget as the daemon reckons it (src/daemon/modules/pack-runtime.ts): this machine, asha's VM at its
  // allocation and every other colima VM running (docs/plans/archive/asha-vm.md R10), less the pack's own team's chat models —
  // the VM made sure of, by the daemon's own rule when it is missing (R18), only for a laddered pack, and once.
  const runner = new ExecCommandRunner();
  let vm: Promise<AshaVmFigures> | undefined;
  const cold = await coldHostCache(root, modelsDir, async (packDir, manifest) => {
    vm ??= ensureAshaVm({ runner, machine: hostMachine, sizeSets: VM_SIZE_SETS, logger: SETUP_LOGGER });
    const { allocatedGiB, otherVmsGiB } = await vm;
    // The machine also chooses a laddered member's rung among the team's residents (image-generation R48 (l)), as the
    // daemon's own install budget does (src/daemon/compose.ts).
    const machine = { hwMemsizeBytes: totalmem(), colimaGiB: allocatedGiB, otherVmsGiB };
    return ladderBudgetGiB(machine, await packTeamResidents(packDir, manifest, root, machine));
  });
  if (cold.length > 0)
    throw new Error(
      `the model cache lacks the repository's host packs (host-pack-auto-install R11):\n  ${cold.join('\n  ')}`,
    );
  const before = await bundlesNow(root, modelsDir);
  return async () => {
    await removeBundlesSince(root, modelsDir, {
      before,
      containersRoot: join(homedir(), 'Library', 'Containers'),
      keepHomes,
    });
  };
}

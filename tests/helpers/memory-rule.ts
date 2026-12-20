// The launch memory rule as tests/unit/agents.test.ts and its internal twin, tests/unit/agents-tree.test.ts, both
// call it (docs/plans/archive/nonneural-3d-modeler.md R11; docs/plans/archive/oss-release.md R12).

import { memoryRuleRefusal } from '../../src/daemon/agents/index.js';

/** The memory rule on a machine where no other colima VM runs: the rule as it was before docs/plans/archive/asha-vm.md R10. */
export function refusalWithNoOtherVm(
  contributors: Parameters<typeof memoryRuleRefusal>[0],
  colimaGiB: number,
  hwMemsizeBytes: number,
): string | undefined {
  return memoryRuleRefusal(contributors, { colimaGiB, hwMemsizeBytes, otherVmsGiB: 0 });
}

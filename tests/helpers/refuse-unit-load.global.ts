// A globalSetup of the unit config: refuses to start a whole-suite run while the machine's one-minute load is over
// 1.5 times its cores, and starts a run of named files whatever the load (tests/helpers/unit-load-guard.ts; debt D298).
// After the run folder's setup and before refuse-agent-suite.global.ts, so that a refused run has registered nothing.

import { availableParallelism, loadavg } from 'node:os';

import type { TestProject } from 'vitest/node';

import { unitLoadSetup } from './unit-load-guard.js';

export default function setup(project: TestProject): void {
  unitLoadSetup({ vitest: project.vitest, loadavg, availableParallelism });
}

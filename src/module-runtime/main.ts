// The module base image's entry point (docs/plans/archive/extension-modules.md R5, R34, R37): runs the module installed at
// /module on this process's standard streams (runtime.ts, runModule).

import { runModule } from './runtime.js';

await runModule(process, '/module');

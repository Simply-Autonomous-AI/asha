// `npm run check`, `check:quiet` and `check:report` (docs/plans/gate-modes.md R12): the repository's whole gate, each
// step of steps.mts's list, through root.mts's runner.

import { main } from './root.mjs';
import { STEPS } from './steps.mjs';

await main(STEPS);

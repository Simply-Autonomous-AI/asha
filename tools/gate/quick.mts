// `npm run check:quick` (docs/plans/archive/film-crew-v2.md R3, A3): the film crew's default check — its lanes 1 and 2, the
// unit and contract lane and the mock integration lane — through root.mts's runner within 20 minutes. It names the
// lanes it runs before it starts; a step that reaches its bound is killed and recorded red, never re-run into a pass.

import { main } from './root.mjs';
import { QUICK_STEPS } from './steps.mjs';

process.stdout.write(
  'check:quick — lane 1 (unit and contract) and lane 2 (mock integration), within 20 minutes; no container, no model\n',
);
await main(QUICK_STEPS);

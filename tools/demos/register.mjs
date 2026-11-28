// Registers ts-hooks.mjs before a demo tool or the "decisions" script runs: `node --import ./tools/demos/register.mjs`
// (--experimental-transform-types for a demo tool, --experimental-strip-types for "decisions"). build.mts and
// pack.mts instead call registerTsHooks() directly, since their one need for the hook is a dynamic import partway
// through their own code, after which --import would be too late.
import { registerTsHooks } from './ts-hooks-register.mjs';

await registerTsHooks('./ts-hooks.mjs', import.meta.url);

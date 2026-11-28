// Registers the repo's TypeScript resolve hook (tools/demos/ts-hooks.mjs, imported beside this helper) on every Node
// the repo supports (the floor is 22.13.1). module.registerHooks() (>= 22.15) is used where it exists — it is the
// only kind on Node 26, where module.register() is deprecated and writes a warning to the stderr of every process
// that calls it, which broke the scripts and tests that read a child's stderr exactly (the release checks).
// module.register() is the fallback for the older runtimes; it takes the hook by specifier relative to the caller,
// which this helper's own static import stands in for on the modern path. The hook itself is synchronous, as
// registerHooks requires. Both are taken off the module namespace: a named import of registerHooks would throw at
// instantiation on a Node that lacks it.
import * as nodeModule from 'node:module';

import * as tsHooks from './ts-hooks.mjs';

const { register, registerHooks } = nodeModule;

/** Register the repo's resolve hook; `specifier` and `referrerUrl` name it from the caller for module.register(). */
export function registerTsHooks(specifier, referrerUrl) {
  if (typeof registerHooks === 'function') {
    registerHooks(tsHooks);
    return;
  }
  register(specifier, referrerUrl);
}

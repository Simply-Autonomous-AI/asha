// The decision model's index (src/daemon/decider/index.ts; docs/plans/archive/decider-tool.md): consumers import it and
// never a file inside (PRINCIPLES §10), so it must re-export every runtime binding of its five parts and nothing else (the type-only exports are
// held by the typecheck of the consumers that import them from it).

import { describe, expect, it } from 'vitest';

import * as contract from '../../src/daemon/decider/contract.js';
import * as index from '../../src/daemon/decider/index.js';
import * as inUse from '../../src/daemon/decider/in-use.js';
import * as install from '../../src/daemon/decider/install.js';
import * as layout from '../../src/daemon/decider/layout.js';
import * as strands from '../../src/daemon/decider/strands.js';
import { byCodeUnit } from '../../src/shared/order.js';

describe('the decider index', () => {
  it('exports exactly the runtime bindings of contract, layout, install, in-use and strands, each the same one', () => {
    const parts = [contract, layout, install, inUse, strands];
    const names = parts.flatMap((part) => Object.keys(part)).sort(byCodeUnit);
    expect(Object.keys(index).sort(byCodeUnit)).toEqual(names);
    for (const part of parts)
      for (const [name, value] of Object.entries(part)) expect(index[name as keyof typeof index]).toBe(value);
  });
});

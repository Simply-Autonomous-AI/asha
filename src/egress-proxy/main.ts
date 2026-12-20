// The egress proxy's entry point, in its own container (docs/plans/archive/extension-modules.md R6 (e)): the system resolver
// (`A` records only) and R6 (c)'s fixed refused ranges, nothing read from the environment or the arguments that could
// change either. control.ts serves the daemon's orders on this process's stdin and stdout. Its records (each connection
// and refusal) are JSON lines on stderr, which the daemon re-logs through its facade (R35).

import { resolve4 } from 'node:dns/promises';
import { connect } from 'node:net';

import { serveControl } from './control.js';
import { EgressProxy, REFUSED_RANGES, realTimer } from './proxy.js';

serveControl(
  process,
  new EgressProxy({
    resolve4: (host) => resolve4(host),
    refused: REFUSED_RANGES,
    dial: (address, port) => connect({ host: address, port }),
    log: (record) => process.stderr.write(`${JSON.stringify(record)}\n`),
    setTimer: realTimer,
    now: () => Date.now(),
  }),
);

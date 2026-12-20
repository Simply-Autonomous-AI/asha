// The egress proxy's control channel (docs/plans/archive/extension-modules.md R6 (e)), which main.ts serves on this process's
// standard streams. The daemon drives the proxy over stdin, one JSON line per order:
//
//   {"op":"listen","address":"<its address on a module network>","module":"<id>","hosts":[...]}
//   {"op":"close","address":"..."}
//
// and it answers each on stdout, `{"op":"listening","address"}`, `{"op":"closed","address"}` or
// `{"op":"failed","address","detail"}`, after a first line `{"op":"ready","address":""}` once it reads its orders. An
// order with no address is no order: Node reads an empty host as every interface, which no module's listener may be.
// Nothing here reads the environment or the arguments.

import { createInterface } from 'node:readline';

import { PROXY_PORT, type EgressProxy } from './proxy.js';

/** The parts of this process the control channel uses: `process` in the image, streams in the tests. */
export interface ControlProcess {
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: { readonly write: (text: string) => unknown };
  readonly exit: (code: number) => void;
}

/** Serves `proxy`'s orders on `proc`'s stdin, answers on its stdout, and ends the process when stdin ends. */
export function serveControl(proc: ControlProcess, proxy: Pick<EgressProxy, 'listen' | 'close'>): void {
  const answer = (value: Readonly<Record<string, unknown>>): void => {
    proc.stdout.write(`${JSON.stringify(value)}\n`);
  };

  createInterface({ input: proc.stdin }).on('line', (line) => {
    let order: { op?: unknown; address?: unknown; module?: unknown; hosts?: unknown };
    try {
      // JSON's null is valid and has no fields to read: it falls through as an order with none.
      order = (JSON.parse(line) ?? {}) as typeof order;
    } catch (error) {
      proc.stderr.write(`${JSON.stringify({ event: 'egress.control_invalid', detail: (error as Error).message })}\n`);
      return;
    }
    const address = typeof order.address === 'string' ? order.address : '';
    if (
      address !== '' &&
      order.op === 'listen' &&
      typeof order.module === 'string' &&
      Array.isArray(order.hosts) &&
      order.hosts.every((h) => typeof h === 'string')
    ) {
      proxy.listen(address, PROXY_PORT, order.module, order.hosts).then(
        () => {
          answer({ op: 'listening', address });
        },
        (error: unknown) => {
          answer({ op: 'failed', address, detail: (error as Error).message });
        },
      );
    } else if (address !== '' && order.op === 'close') {
      void proxy.close(address).then(() => {
        answer({ op: 'closed', address });
      });
    } else {
      answer({ op: 'failed', address, detail: 'not an order this proxy takes' });
    }
  });

  // The daemon closing stdin, or stopping the container, ends the proxy.
  proc.stdin.once('end', () => {
    proc.exit(0);
  });

  // The first line: the container exists and the program reads its orders. The daemon connects no module network to the
  // proxy before it (a `docker network connect` to a container `docker run` has not made yet finds no such container).
  answer({ op: 'ready', address: '' });
}

// The process `asha --server` runs in ends once its daemon's stop has settled (the web stage suite, 2026-12-08: the
// daemon logged daemon.stopped within 1 s of `asha --stop`, yet in 3 of 5 runs its process lived past 60 s and was
// killed). What held those runs (debt D385, read from `daemon.exit_held` in the stage's runs 10 to 14): one TLS socket
// to port 443 — by elimination the relay's AppSync socket, the one TLS socket the daemon keeps open (an idle pooled
// fetch or https socket is unref'd and holds no process) — whose close Node's own WebSocket waits on with no bound once the
// peer has not ended the connection (still waiting after 45 s on Node v22.13.1 and v24.22.3, 2026-12-08); the relay
// now speaks through relay-websocket.ts, whose close ends its socket within 2 s. The three pipes beside it were the
// process's own stdin, stdout and stderr, which the stage's spawn made pipes: Node lists them among the active handles,
// yet they hold nothing (a process with all three piped and nothing else ends at once, 2026-12-08), so they are named
// as such here, never mistaken for a holder.
// Whatever else a stop misses — a child process, a server, a request in flight — would hold Node's event loop, and the
// process, for as long as it lives. So once the stop has settled a timer is armed that does not itself keep the
// process alive: a process that ends by itself, as it should, never sees it fire; one still held when it fires logs
// every handle Node lists, by kind and peer, through the daemon's log (PRINCIPLES §11), and then exits with the code it
// would have exited with.

import { ChildProcess } from 'node:child_process';
import { Server, Socket } from 'node:net';
import { TLSSocket } from 'node:tls';

import type { Logger } from './log.js';
import type { Schedule } from './refusal-log/index.js';

/**
 * How long a stopped daemon's process may take to end by itself: its stop has closed everything, so the loop empties
 * within milliseconds (the integration test's daemon, 2026-12-08: under 100 ms); far more is a handle the stop missed.
 */
export const EXIT_HOLD_MS = 5_000;

/** What of the process the guard reads and ends: Node's `process` in production. */
export interface HeldProcess {
  /** Node's `process.getActiveResourcesInfo()`: the kinds of what keeps the loop alive. */
  getActiveResourcesInfo(): string[];
  /** The objects behind them, where Node lists them (`process._getActiveHandles()`), to name each one's peer. */
  activeHandles(): readonly unknown[];
  /** Ends the process with the exit code already set (`process.exitCode`). */
  exit(): void;
}

/** The process's own standard streams by descriptor: Node lists each it has made a pipe or a socket of. */
const STDIO: Readonly<Record<number, string>> = { 0: 'stdin (fd 0)', 1: 'stdout (fd 1)', 2: 'stderr (fd 2)' };

/** A socket, TLS or not, by its peer; the process's own stdio as such. */
function describeSocket(handle: Socket): string {
  if (handle.remoteAddress === undefined) {
    const stdio = STDIO[Number(Reflect.get(handle, 'fd'))];
    if (stdio !== undefined) return `the process's own ${stdio}, which holds nothing by itself`;
    // A child's pipe has no remote address, nor has a socket still connecting or gone.
    return 'socket with no peer (a pipe, or not connected)';
  }
  const peer = `${handle.remoteAddress}:${String(handle.remotePort)}`;
  if (!(handle instanceof TLSSocket)) return `socket to ${peer}`;
  // The name the socket asked for (its SNI) says whose it is where a stage's log masks the address.
  const name: unknown = Reflect.get(handle, 'servername');
  return typeof name === 'string' && name !== '' ? `tls socket to ${name} ${peer}` : `tls socket to ${peer}`;
}

/** One handle, named by its kind and its peer; nothing it carries (a command's arguments, a body) is written. */
export function describeHandle(handle: unknown): string {
  if (handle instanceof Socket) return describeSocket(handle);
  if (handle instanceof ChildProcess) return `child process ${String(handle.pid)} (${handle.spawnfile})`;
  if (handle instanceof Server) {
    const address = handle.address();
    const where =
      address === null || typeof address === 'string' ? String(address) : `${address.address}:${String(address.port)}`;
    return `server on ${where}`;
  }
  if (typeof handle !== 'object' || handle === null) return typeof handle;
  // A handle Node keeps that is none of the above (a timer, a raw wrap), by its class; one with no class, `object`.
  const made: unknown = Reflect.get(handle, 'constructor');
  return typeof made === 'function' && made.name !== '' ? made.name : 'object';
}

/**
 * Arms the guard, once the daemon's stop has settled. `schedule` must not keep the process alive itself (the
 * production `timerSchedule` unrefs its timer): it fires only when something else does.
 */
export function exitWhenHeld(props: {
  readonly logger: Logger;
  readonly schedule: Schedule;
  readonly process: HeldProcess;
}): void {
  props.schedule(() => {
    props.logger.error('daemon.exit_held', {
      error: new Error(`the process was still held ${String(EXIT_HOLD_MS)} ms after the daemon stopped`),
      resources: props.process.getActiveResourcesInfo(),
      handles: props.process.activeHandles().map(describeHandle),
    });
    props.process.exit();
  }, EXIT_HOLD_MS);
}

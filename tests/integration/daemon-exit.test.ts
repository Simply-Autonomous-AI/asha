// A stopped daemon's process ends at once (the web stage suite, 2026-12-08: after `asha --stop` the daemon, bound to
// Beta with Cloud Connect on and its relay's socket live, logged daemon.stopped within 1 s, yet its process lived on —
// past 60 s, killed, in 3 of 5 runs; then, with the exit guard, held 5 s in each of runs 10 to 14 by one TLS socket to
// port 443 and three pipes; debt D385). `asha --server` runs as its own process (tests/helpers/daemon-exit-child.ts)
// with Cloud Connect on: bound to a stand-in mint on loopback, its doorbell held on a LoopbackAppSync; its stdin,
// stdout and stderr pipes, as the stage suite spawns it. SIGTERM, as `asha --stop` sends it, stops it. Whether the
// Event API ends the connection after the closing handshake, answers the Close frame and keeps the connection open,
// or never reads it at all, the process ends well within the exit guard's bound and logs no daemon.exit_held: the
// relay's socket (relay-websocket.ts) is destroyed within its CLOSE_MS. With Node's own WebSocket in its place the
// last two were held until the guard ended them (red, 2026-12-08); the pipes never hold it.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT_HOLD_MS } from '../../src/daemon/exit-hold.js';
import { fixtureRoot } from '../helpers/daemon-fakes.js';
import { LoopbackAppSync } from '../helpers/loopback-appsync.js';
import { portalStub } from '../helpers/portal-folders.js';
import { MINT_BELL, bindHome, standInMint } from '../helpers/stand-in-mint.js';

const REPO = join(import.meta.dirname, '..', '..');
const CHILD = join(REPO, 'tests', 'helpers', 'daemon-exit-child.ts');
const REGISTER = join(REPO, 'tools', 'demos', 'register.mjs');
/** The daemon's start in its own process, the TypeScript transform included: a cold one took about 6 s (2026-12-08). */
const START_MS = 60_000;
/** Room for the stop itself (about a second) on a loaded machine. */
const STOP_ROOM_MS = 15_000;
/** How long the stopped process may take to end: the guard's bound and the stop's room. */
const EXIT_MS = EXIT_HOLD_MS + STOP_ROOM_MS;
const POLL_MS = 50;

interface Run {
  readonly child: ChildProcess;
  readonly out: () => string;
  readonly exited: Promise<number | null>;
}

let mint: { readonly server: Server; readonly base: string; readonly calls: string[] };
let appsync: LoopbackAppSync;
let home: string;
let root: string;
let run: Run | undefined;

/** Waits on the wall clock until `ready` holds, or fails naming `what` and the child's output. */
async function until(what: string, ms: number, ready: () => boolean, deadline = Date.now() + ms): Promise<void> {
  if (ready()) return;
  if (Date.now() > deadline)
    throw new Error(`no ${what} within ${String(ms)} ms; the daemon printed:\n${run?.out() ?? ''}`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await until(what, ms, ready, deadline);
}

/** Whether `exited` settles within `ms`: the code it settled with, or 'alive'. */
async function exitedWithin(exited: Promise<number | null>, ms: number): Promise<number | null | 'alive'> {
  let timer: NodeJS.Timeout | undefined;
  const alive = new Promise<'alive'>((resolve) => {
    timer = setTimeout(() => {
      resolve('alive');
    }, ms);
  });
  try {
    return await Promise.race([exited, alive]);
  } finally {
    clearTimeout(timer);
  }
}

/** `asha --server` in its own process for the bound home, once it serves and holds its doorbell. */
async function serve(): Promise<Run> {
  let out = '';
  const child = spawn(
    process.execPath,
    ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', REGISTER, CHILD],
    {
      cwd: REPO,
      // Only what the daemon needs of this environment: no ASHA_* of the machine reaches it.
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: home,
        TMPDIR: tmpdir(),
        ASHA_HOME: home,
        ASHA_EXIT_CHILD: JSON.stringify({ root, portal: await portalStub(), appsyncPort: appsync.port }),
      },
      // Every stream a pipe, as the stage suite's spawn makes them: Node lists each among the active handles.
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const started: Run = { child, out: () => out, exited };
  run = started;
  await until('serving line', START_MS, () => out.includes('serving on 127.0.0.1:'));
  await until('doorbell subscription', START_MS, () => appsync.subscribed(MINT_BELL));
  return started;
}

/** The daemon's log, each record's event and its handles where it names any. */
async function logged(): Promise<{ readonly event: string; readonly handles?: unknown }[]> {
  const text = await readFile(join(home, 'logs', 'daemon.jsonl'), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { readonly event: string; readonly handles?: unknown });
}

beforeEach(async () => {
  mint = await standInMint();
  appsync = await LoopbackAppSync.start();
  root = await fixtureRoot();
  // The installation as a build leaves it: its version, and compiled code to fingerprint.
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'asha', version: '0.0.0-test' }));
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'dist', 'stub.js'), 'export {};\n');
  home = await mkdtemp(join(tmpdir(), 'asha-exit-'));
  await bindHome(home, mint.base);
}, START_MS);

afterEach(async () => {
  // A process the test left alive (a red run) is ended here, never left behind.
  if (run !== undefined && run.child.exitCode === null && run.child.signalCode === null) {
    run.child.kill('SIGKILL');
    await run.exited;
  }
  run = undefined;
  await appsync.stop();
  await new Promise((resolve) => mint.server.close(resolve));
  await rm(home, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
}, EXIT_MS);

describe("a stopped daemon's process ends (the web stage suite's daemon, 2026-12-08)", () => {
  it(
    'with Cloud Connect on and its doorbell held, ends on SIGTERM and logs no hold',
    async () => {
      const started = await serve();
      expect(mint.calls).toContain('POST /hosts/relay-token');
      started.child.kill('SIGTERM');
      expect(await exitedWithin(started.exited, EXIT_MS)).toBe(0);
      const events = (await logged()).map((record) => record.event);
      expect(events).toContain('daemon.stopped');
      expect(events).not.toContain('daemon.exit_held');
    },
    START_MS + EXIT_MS,
  );

  /** Stops the served daemon after `peer` has been set up, and asserts it ended well within the guard, unheld. */
  async function stopsUnheld(peer: () => void): Promise<void> {
    const started = await serve();
    peer();
    const stoppedAt = Date.now();
    started.child.kill('SIGTERM');
    expect(await exitedWithin(started.exited, EXIT_MS)).toBe(0);
    // The guard never fired: the loop emptied by itself, the socket's close bounded by CLOSE_MS.
    expect(Date.now() - stoppedAt).toBeLessThan(EXIT_HOLD_MS);
    const events = (await logged()).map((record) => record.event);
    expect(events.slice(events.indexOf('daemon.stopped'))).toEqual(['daemon.stopped']);
  }

  it(
    "ends on SIGTERM at once though the Event API answers its socket's close and keeps the connection open",
    async () => {
      await stopsUnheld(() => {
        appsync.linger();
      });
    },
    START_MS + EXIT_MS,
  );

  it(
    "ends on SIGTERM within CLOSE_MS of its stop though the Event API never reads its socket's close",
    async () => {
      await stopsUnheld(() => {
        appsync.stall();
      });
    },
    START_MS + EXIT_MS,
  );
});

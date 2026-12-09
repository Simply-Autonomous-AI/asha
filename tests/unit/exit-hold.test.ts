// The guard that ends a stopped daemon's process when something still holds it (src/daemon/exit-hold.ts; the web
// stage suite's daemon that lived past 60 s after its daemon.stopped, 2026-12-08): each handle named by its kind and
// peer, and the guard's one timer, its bound, its log and its exit, in that order. The guard ending a real `asha
// --server` held by its relay's socket: tests/integration/daemon-exit.test.ts.

import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer, Socket, type Server } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT_HOLD_MS, describeHandle, exitWhenHeld } from '../../src/daemon/exit-hold.js';
import { RecordingLogger } from '../helpers/fakes.js';

const opened: { servers: Server[]; sockets: Socket[]; children: ChildProcess[]; dirs: string[] } = {
  servers: [],
  sockets: [],
  children: [],
  dirs: [],
};

afterEach(async () => {
  opened.sockets.splice(0).forEach((socket) => socket.destroy());
  opened.children.splice(0).forEach((child) => child.kill('SIGKILL'));
  await Promise.all(
    opened.servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  await Promise.all(opened.dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A loopback server, listening, and a socket connected to it. */
async function connected(): Promise<{ readonly port: number; readonly socket: Socket }> {
  const server = createServer((peer) => {
    opened.sockets.push(peer);
  });
  opened.servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  const socket = connect(address.port, '127.0.0.1');
  opened.sockets.push(socket);
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  return { port: address.port, socket };
}

describe('describeHandle', () => {
  it('names a socket and a TLS socket by their peer, and either with no peer as such', async () => {
    const { port, socket } = await connected();
    const tls = new TLSSocket(socket);
    const unconnected = new TLSSocket(new Socket());
    opened.sockets.push(tls, unconnected);
    expect([
      describeHandle(socket),
      describeHandle(tls),
      describeHandle(new Socket()),
      describeHandle(unconnected),
    ]).toEqual([
      `socket to 127.0.0.1:${String(port)}`,
      `tls socket to 127.0.0.1:${String(port)}`,
      'socket with no peer (a pipe, or not connected)',
      'socket with no peer (a pipe, or not connected)',
    ]);
  });

  it('names a TLS socket by the name it asked for as well, where its handshake has set one', async () => {
    const { port, socket } = await connected();
    const tls = new TLSSocket(socket);
    opened.sockets.push(tls);
    // What a client's handshake sets: the SNI name it connected with.
    Reflect.set(tls, 'servername', 'relay.example.test');
    expect(describeHandle(tls)).toBe(`tls socket to relay.example.test 127.0.0.1:${String(port)}`);
  });

  it("names the process's own stdin, stdout and stderr as such, and a pipe on any other descriptor as no peer", () => {
    const streams = [0, 1, 2, 3].map((fd) => {
      const pipe = new Socket();
      // Node's own stdio streams carry their descriptor as `fd`; no other socket does, but a child's pipe is fd 3 here.
      Reflect.set(pipe, 'fd', fd);
      return describeHandle(pipe);
    });
    expect(streams).toEqual([
      "the process's own stdin (fd 0), which holds nothing by itself",
      "the process's own stdout (fd 1), which holds nothing by itself",
      "the process's own stderr (fd 2), which holds nothing by itself",
      'socket with no peer (a pipe, or not connected)',
    ]);
  });

  it('names a child process by its pid and program, none of its arguments', async () => {
    const child = spawn('/bin/sleep', ['30']);
    opened.children.push(child);
    await new Promise<void>((resolve) => child.once('spawn', resolve));
    expect(describeHandle(child)).toBe(`child process ${String(child.pid)} (/bin/sleep)`);
  });

  it('names a server by the address it listens on, and one that does not listen by none', async () => {
    const server = createServer();
    opened.servers.push(server);
    const idle = describeHandle(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the server has no port');
    expect([idle, describeHandle(server)]).toEqual(['server on null', `server on 127.0.0.1:${String(address.port)}`]);
  });

  it('names a server on a socket file by its path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-exit-hold-'));
    opened.dirs.push(dir);
    const path = join(dir, 's.sock');
    const server = createServer();
    opened.servers.push(server);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    expect(describeHandle(server)).toBe(`server on ${path}`);
  });

  it('names anything else by its class, `object` when it has none, and a value that is no object by its type', () => {
    class Timeout {
      readonly ms = 1;
    }
    expect([
      describeHandle(new Timeout()),
      describeHandle(Object.create(null)),
      // A class with no name.
      describeHandle(
        new (class {
          readonly ms = 1;
        })(),
      ),
      describeHandle('x'),
      describeHandle(undefined),
    ]).toEqual(['Timeout', 'object', 'object', 'string', 'undefined']);
  });
});

describe('exitWhenHeld', () => {
  it('arms one timer of EXIT_HOLD_MS; when it fires, logs what holds the process, then exits', () => {
    const steps: string[] = [];
    const armed: { run: () => void; ms: number }[] = [];
    const logger = new RecordingLogger();
    exitWhenHeld({
      logger,
      schedule: (run, ms) => {
        armed.push({ run, ms });
        return () => undefined;
      },
      process: {
        getActiveResourcesInfo: () => ['TCPSocketWrap'],
        activeHandles: () => [new Socket()],
        exit: () => {
          steps.push(`exit after ${String(logger.entries.length)} log line`);
        },
      },
    });
    expect({ ms: armed.map((each) => each.ms), logged: logger.entries.length, steps }).toEqual({
      ms: [EXIT_HOLD_MS],
      logged: 0,
      steps: [],
    });
    armed[0]?.run();
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'daemon.exit_held',
        fields: {
          error: new Error(`the process was still held ${String(EXIT_HOLD_MS)} ms after the daemon stopped`),
          resources: ['TCPSocketWrap'],
          handles: ['socket with no peer (a pipe, or not connected)'],
        },
      },
    ]);
    expect(steps).toEqual(['exit after 1 log line']);
  });
});

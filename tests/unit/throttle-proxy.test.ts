// The throttling CONNECT proxy the web plan cloud-connect-artifacts's A12 sends its 5 GB upload through, on a host where
// nobody may limit the line by root (the lead's call, 2026-11-30): its rate is measured here through a real loopback
// tunnel, a lower bound the token schedule makes exact and a generous upper bound for a loaded machine.

import { once } from 'node:events';
import { createServer, connect, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startThrottleProxy, type ThrottleProxy } from '../helpers/throttle-proxy.js';

const MBIT = 1_000_000;
const RATE_MBIT = 8;
const BITS_PER_BYTE = 8;
const BYTES_PER_SECOND = (RATE_MBIT * MBIT) / BITS_PER_BYTE;
const PAYLOAD_BYTES = BYTES_PER_SECOND;
const MS_PER_S = 1000;
/** The schedule's burst: one piece may go before the clock is waited for. */
const PIECE_BYTES = 16_384;
/** A loaded machine's slack over the schedule, generous on purpose: the lower bound is the claim. */
const UPPER_SLACK = 3;
const POLL_MS = 5;
const UP_FILL = 2;
const SMALL_FILL = 3;
/**
 * The sink's one command: `send <n>` and a newline asks it for n bytes back.
 * Matches "send 1000\n"; rejects "send x\n".
 * https://regex101.com/?flavor=javascript&regex=%5Esend%20(%5Cd%2B)%5Cn%24&testString=send%201000%0A
 */
const SEND_COMMAND = /^send (\d+)\n$/;
const OK_LINE = 'HTTP/1.1 200 Connection established\r\n\r\n';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A sink that counts the bytes it receives and answers each `ping` with as many bytes as asked. */
async function sink(): Promise<{ readonly port: number; readonly received: () => number }> {
  let received = 0;
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on('data', (chunk: Buffer) => {
      received += chunk.length;
      const asked = SEND_COMMAND.exec(chunk.toString('latin1'));
      if (asked !== null) socket.write(Buffer.alloc(Number(asked[1]), 1));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(async () => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
    await once(server, 'close');
  });
  return { port: (server.address() as AddressInfo).port, received: () => received };
}

async function proxy(rateMbit: number): Promise<ThrottleProxy> {
  const started = await startThrottleProxy({ host: '127.0.0.1', port: 0, rateBitsPerSecond: rateMbit * MBIT });
  closers.push(() => started.close());
  return started;
}

/** Opens a tunnel through the proxy to the sink and resolves once the proxy answered the CONNECT. */
async function tunnel(proxyPort: number, targetPort: number): Promise<Socket> {
  const socket = connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`CONNECT 127.0.0.1:${String(targetPort)} HTTP/1.1\r\nhost: 127.0.0.1:${String(targetPort)}\r\n\r\n`);
  const [first] = (await once(socket, 'data')) as [Buffer];
  expect(first.toString('latin1')).toBe(OK_LINE);
  closers.push(async () => {
    socket.destroy();
    await Promise.resolve();
  });
  return socket;
}

/** Resolves once `check` holds, polling every few milliseconds. */
async function until(check: () => boolean): Promise<void> {
  if (check()) return;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await until(check);
}

describe('the throttling CONNECT proxy', () => {
  it('carries the upload no faster than its rate, and not far slower', async () => {
    const target = await sink();
    const started = await proxy(RATE_MBIT);
    const socket = await tunnel(started.port, target.port);
    const began = performance.now();
    socket.write(Buffer.alloc(PAYLOAD_BYTES, UP_FILL));
    await until(() => target.received() >= PAYLOAD_BYTES);
    const tookMs = performance.now() - began;
    const floorMs = ((PAYLOAD_BYTES - PIECE_BYTES) / BYTES_PER_SECOND) * MS_PER_S;
    expect(target.received()).toBe(PAYLOAD_BYTES);
    expect(tookMs).toBeGreaterThanOrEqual(floorMs);
    expect(tookMs).toBeLessThan(floorMs * UPPER_SLACK);
  });

  it('limits the download the same way, each direction on its own clock', async () => {
    const target = await sink();
    const started = await proxy(RATE_MBIT);
    const socket = await tunnel(started.port, target.port);
    let got = 0;
    socket.on('data', (chunk: Buffer) => (got += chunk.length));
    const began = performance.now();
    socket.write(`send ${String(PAYLOAD_BYTES)}\n`);
    await until(() => got >= PAYLOAD_BYTES);
    const tookMs = performance.now() - began;
    const floorMs = ((PAYLOAD_BYTES - PIECE_BYTES) / BYTES_PER_SECOND) * MS_PER_S;
    expect(got).toBe(PAYLOAD_BYTES);
    expect(tookMs).toBeGreaterThanOrEqual(floorMs);
    expect(tookMs).toBeLessThan(floorMs * UPPER_SLACK);
  });

  it('counts the bytes each way and the tunnels it opened', async () => {
    const target = await sink();
    const started = await proxy(RATE_MBIT);
    const socket = await tunnel(started.port, target.port);
    const small = 1000;
    socket.write(Buffer.alloc(small, SMALL_FILL));
    await until(() => target.received() >= small);
    await until(() => started.stats().upBytes >= small);
    expect(started.stats()).toEqual({ tunnels: 1, upBytes: small, downBytes: 0, refused: 0 });
  });

  it('refuses anything but a CONNECT with 405 and counts it', async () => {
    const started = await proxy(RATE_MBIT);
    const socket = connect(started.port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('GET http://127.0.0.1/ HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n');
    const [answer] = (await once(socket, 'data')) as [Buffer];
    socket.destroy();
    expect(answer.toString('latin1')).toBe('HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\n\r\n');
    expect(started.stats()).toEqual({ tunnels: 0, upBytes: 0, downBytes: 0, refused: 1 });
  });

  it('refuses a rate that is not a positive number of bits a second', async () => {
    await expect(startThrottleProxy({ host: '127.0.0.1', port: 0, rateBitsPerSecond: 0 })).rejects.toThrow(
      'the throttle proxy needs a positive rate in bits a second, not 0',
    );
  });
});

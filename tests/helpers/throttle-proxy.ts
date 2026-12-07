// A userland CONNECT proxy that limits each tunnel's throughput, each direction on its own clock: the web plan
// cloud-connect-artifacts's A12 sends its 5 GB upload through it at 10 Mbit/s on a host where nobody may limit the line
// by root (the lead's call, 2026-11-30). It answers only CONNECT; anything else gets 405. The schedule is a token clock:
// each piece of at most 16 KiB goes when the clock allows, and the clock moves on by the piece's bytes over the rate, so
// n bytes take at least (n - 16 KiB) / rate. Run as a program it listens and prints one JSON line, then a line of its
// counts every 30 s: `node --experimental-strip-types tests/helpers/throttle-proxy.ts --port 3128 --mbit 10`.

import { once } from 'node:events';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { pathToFileURL } from 'node:url';

const PIECE_BYTES = 16_384;
const BITS_PER_BYTE = 8;
const MS_PER_S = 1000;
const MBIT = 1_000_000;
const STATS_EVERY_MS = 30_000;
const HEAD_LIMIT_BYTES = 8192;
/** How long the target may take to accept the tunnel's connection. */
const DIAL_MS = 30_000;
const HEAD_END = '\r\n\r\n';
const ARGS_FROM = 2;

export interface ThrottleProxyOptions {
  readonly host: string;
  readonly port: number;
  readonly rateBitsPerSecond: number;
}

interface ThrottleStats {
  readonly tunnels: number;
  readonly upBytes: number;
  readonly downBytes: number;
  readonly refused: number;
}

export interface ThrottleProxy {
  readonly port: number;
  readonly stats: () => ThrottleStats;
  readonly close: () => Promise<void>;
}

interface Counts {
  tunnels: number;
  upBytes: number;
  downBytes: number;
  refused: number;
}

/** Pipes `from` into `to` no faster than the rate, adding each written byte to `count`. */
function throttledPipe(from: Socket, to: Socket, bytesPerSecond: number, count: (bytes: number) => void): void {
  let clockMs = performance.now();
  const queue: Buffer[] = [];
  let draining = false;
  const drain = (): void => {
    const piece = queue.shift();
    if (piece === undefined) {
      draining = false;
      from.resume();
      return;
    }
    const waitMs = Math.max(0, clockMs - performance.now());
    setTimeout(() => {
      clockMs = Math.max(clockMs, performance.now()) + (piece.length / bytesPerSecond) * MS_PER_S;
      if (to.destroyed) return;
      count(piece.length);
      if (to.write(piece)) drain();
      else to.once('drain', drain);
    }, waitMs);
  };
  from.on('data', (chunk: Buffer) => {
    const pieces = Array.from({ length: Math.ceil(chunk.length / PIECE_BYTES) }, (_, index) =>
      chunk.subarray(index * PIECE_BYTES, (index + 1) * PIECE_BYTES),
    );
    queue.push(...pieces);
    from.pause();
    if (!draining) {
      draining = true;
      drain();
    }
  });
  from.on('end', () => {
    const ended = (): void => {
      if (queue.length === 0 && !draining) to.end();
      else setTimeout(ended, 1);
    };
    ended();
  });
}

/** The CONNECT target from a request head, or null when the head is not a CONNECT. */
function connectTarget(head: string): { readonly host: string; readonly port: number } | null {
  const [method = '', target = ''] = (head.split('\r\n')[0] ?? '').split(' ');
  const at = target.lastIndexOf(':');
  if (method !== 'CONNECT' || at <= 0) return null;
  const port = Number(target.slice(at + 1));
  return Number.isInteger(port) && port > 0 ? { host: target.slice(0, at), port } : null;
}

/** Starts the proxy; resolves once it listens. */
export async function startThrottleProxy(options: ThrottleProxyOptions): Promise<ThrottleProxy> {
  if (Number.isNaN(options.rateBitsPerSecond) || options.rateBitsPerSecond <= 0) {
    throw new Error(
      `the throttle proxy needs a positive rate in bits a second, not ${String(options.rateBitsPerSecond)}`,
    );
  }
  const bytesPerSecond = options.rateBitsPerSecond / BITS_PER_BYTE;
  const counts: Counts = { tunnels: 0, upBytes: 0, downBytes: 0, refused: 0 };
  const open = new Set<Socket>();
  const server = createServer((client) => {
    open.add(client);
    client.on('close', () => open.delete(client));
    client.on('error', () => client.destroy());
    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf(HEAD_END);
      if (end < 0) {
        if (head.length > HEAD_LIMIT_BYTES) client.destroy();
        return;
      }
      client.off('data', onHead);
      client.pause();
      const target = connectTarget(head.subarray(0, end).toString('latin1'));
      const rest = head.subarray(end + HEAD_END.length);
      if (target === null) {
        counts.refused += 1;
        client.end('HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\n\r\n');
        return;
      }
      const upstream = connect(target.port, target.host);
      open.add(upstream);
      upstream.setTimeout(DIAL_MS, () => upstream.destroy(new Error('dial timed out')));
      upstream.on('close', () => {
        open.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
      upstream.on('error', () => {
        if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
      });
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        counts.tunnels += 1;
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        throttledPipe(client, upstream, bytesPerSecond, (bytes) => (counts.upBytes += bytes));
        throttledPipe(upstream, client, bytesPerSecond, (bytes) => (counts.downBytes += bytes));
        if (rest.length > 0) client.unshift(rest);
        client.resume();
      });
    };
    client.on('data', onHead);
  });
  server.listen(options.port, options.host);
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    stats: () => ({ ...counts }),
    close: async () => {
      open.forEach((socket) => socket.destroy());
      server.close();
      await once(server, 'close');
    },
  };
}

/** `--port <n> --mbit <n> [--host <a>]`, each required but the host (127.0.0.1). */
function argsOf(argv: readonly string[]): ThrottleProxyOptions {
  const value = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const port = Number(value('--port'));
  const mbit = Number(value('--mbit'));
  if (!Number.isInteger(port) || port < 0) throw new Error('throttle-proxy: --port <n> is required');
  return { host: value('--host') ?? '127.0.0.1', port, rateBitsPerSecond: mbit * MBIT };
}

async function main(): Promise<void> {
  const options = argsOf(process.argv.slice(ARGS_FROM));
  const started = await startThrottleProxy(options);
  process.stdout.write(
    `${JSON.stringify({ op: 'ready', host: options.host, port: started.port, rateBitsPerSecond: options.rateBitsPerSecond })}\n`,
  );
  setInterval(() => {
    process.stdout.write(`${JSON.stringify({ op: 'stats', at: new Date().toISOString(), ...started.stats() })}\n`);
  }, STATS_EVERY_MS);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

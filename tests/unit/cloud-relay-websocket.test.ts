// The relay's WebSocket client (src/daemon/cloud/relay-websocket.ts; debt D385): its frames byte for byte, the opening
// handshake's checks, and a connection to a raw loopback peer — messages each way, a ping's pong, a fragmented message,
// the peer's refusals failing it, and above all its close, which ends the TCP socket on the peer's Close frame, its
// end, or CLOSE_MS, whichever is first, never waiting on the peer as Node's own WebSocket does.

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  BoundedWebSocket,
  CLOSE_MS,
  MAX_FRAGMENTS,
  FrameRefused,
  MAX_MESSAGE_BYTES,
  WEBSOCKET_DEPS,
  decodeFrame,
  encodeFrame,
  type WebSocketDeps,
} from '../../src/daemon/cloud/relay-websocket.js';

const SUBPROTOCOL = 'aws-appsync-event-ws';
const MASK = Buffer.from([1, 2, 3, 4]);

/** A server's frame: never masked. */
function serverFrame(opcode: number, payload: Buffer, fin = true, extra = 0): Buffer {
  const first = (fin ? 0x80 : 0) | extra | opcode;
  if (payload.length <= 125) return Buffer.concat([Buffer.from([first, payload.length]), payload]);
  if (payload.length <= 0xffff) {
    const header = Buffer.alloc(4);
    header.writeUInt8(first, 0);
    header.writeUInt8(126, 1);
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header.writeUInt8(first, 0);
  header.writeUInt8(127, 1);
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

/** A client frame's opcode and unmasked payload, as a server reads it. */
function readClientFrame(bytes: Buffer): { readonly opcode: number; readonly payload: Buffer; readonly size: number } {
  const opcode = (bytes[0] ?? 0) & 0x0f;
  const short = (bytes[1] ?? 0) & 0x7f;
  const start = short === 126 ? 4 : 2;
  const length = short === 126 ? bytes.readUInt16BE(2) : short;
  const mask = bytes.subarray(start, start + 4);
  const payload = bytes.subarray(start + 4, start + 4 + length).map((byte, index) => byte ^ (mask[index % 4] ?? 0));
  return { opcode, payload: Buffer.from(payload), size: start + 4 + length };
}

describe('encodeFrame and decodeFrame', () => {
  it('masks a client frame with its key, at each of the three lengths', () => {
    expect(encodeFrame(0x1, Buffer.from('hi'), MASK)).toEqual(
      Buffer.from([0x81, 0x82, 1, 2, 3, 4, 'h'.charCodeAt(0) ^ 1, 'i'.charCodeAt(0) ^ 2]),
    );
    const medium = encodeFrame(0x1, Buffer.alloc(200, 0), MASK);
    expect([...medium.subarray(0, 8)]).toEqual([0x81, 0xfe, 0, 200, 1, 2, 3, 4]);
    expect(medium).toHaveLength(208);
    const long = encodeFrame(0x2, Buffer.alloc(70_000, 0), MASK);
    expect([...long.subarray(0, 14)]).toEqual([0x82, 0xff, 0, 0, 0, 0, 0, 1, 0x11, 0x70, 1, 2, 3, 4]);
    expect(long).toHaveLength(70_014);
  });

  it('reads a server frame whole, and nothing while it is still arriving', () => {
    const frame = serverFrame(0x1, Buffer.from('hello'));
    expect(decodeFrame(frame)).toEqual({ frame: { fin: true, opcode: 1, payload: Buffer.from('hello') }, size: 7 });
    expect(decodeFrame(frame.subarray(0, 4))).toBeUndefined();
    expect(decodeFrame(frame.subarray(0, 1))).toBeUndefined();
    const medium = serverFrame(0x2, Buffer.alloc(300, 7), false);
    expect(decodeFrame(medium)).toEqual({ frame: { fin: false, opcode: 2, payload: Buffer.alloc(300, 7) }, size: 304 });
    expect(decodeFrame(medium.subarray(0, 3))).toBeUndefined();
    const long = Buffer.concat([Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0]), Buffer.alloc(65_536, 1)]);
    expect(decodeFrame(long)?.size).toBe(65_546);
    expect(decodeFrame(long.subarray(0, 9))).toBeUndefined();
  });

  it('refuses what RFC 6455 forbids a server, and a frame over the bound, each with its close code', () => {
    const refused = (bytes: Buffer): readonly [string, number] => {
      try {
        decodeFrame(bytes);
      } catch (error) {
        if (error instanceof FrameRefused) return [error.message, error.code];
        throw error;
      }
      throw new Error('not refused');
    };
    const over = Buffer.alloc(10);
    over.writeUInt8(0x82, 0);
    over.writeUInt8(127, 1);
    over.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1), 2);
    expect([
      refused(Buffer.from([0x81, 0x80, 1, 2, 3, 4])),
      refused(serverFrame(0x1, Buffer.from('x'), true, 0x40)),
      refused(serverFrame(0x3, Buffer.from('x'))),
      refused(serverFrame(0x9, Buffer.from('x'), false)),
      refused(Buffer.from([0x89, 126, 0, 126])),
      refused(over),
    ]).toEqual([
      ['a masked frame from the server', 1002],
      ['a frame with a reserved bit set, and no extension agreed', 1002],
      ['a frame with the reserved opcode 3', 1002],
      ['a control frame fragmented or over 125 bytes', 1002],
      ['a control frame fragmented or over 125 bytes', 1002],
      [`a frame over ${String(MAX_MESSAGE_BYTES)} bytes`, 1009],
    ]);
  });
});

/** How the raw peer answers an opening handshake. */
interface Answer {
  readonly status?: number;
  /** The Upgrade header's value; `websocket` when not given. */
  readonly upgrade?: string;
  /** The Sec-WebSocket-Accept sent, none for null. */
  readonly accept?: string | null;
  /** The subprotocol chosen, none for null. */
  readonly protocol?: string | null;
  readonly extensions?: string;
}

/**
 * Whatever the test waits on changes only through `changed()`: each waiter is a promise that settles when its
 * condition holds, with no clock of its own (vitest's timeout bounds a test that never sees it).
 */
const waiters = new Set<() => void>();

function changed(): void {
  [...waiters].forEach((check) => {
    check();
  });
}

function when(ready: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (!ready()) return;
      waiters.delete(check);
      resolve();
    };
    waiters.add(check);
    check();
  });
}

/** Every TCP socket a client of this file makes, as node's `net.client.socket` channel announces it. */
const clientSockets: Socket[] = [];

function onClientSocket(message: unknown): void {
  const socket = (message as { readonly socket: Socket }).socket;
  clientSockets.push(socket);
  socket.on('close', changed);
}

beforeAll(() => {
  subscribe('net.client.socket', onClientSocket);
});

afterAll(() => {
  unsubscribe('net.client.socket', onClientSocket);
});

/** A raw loopback WebSocket peer: what it received, decoded, and the TCP socket of each connection, to act on. */
class RawPeer {
  readonly sockets: Socket[] = [];
  readonly received: { readonly opcode: number; readonly payload: Buffer }[] = [];
  /** Each connection whose client has ended it (its FIN, a reset or the close, whichever came first). */
  readonly closed: Socket[] = [];
  readonly requests: IncomingMessage[] = [];
  answer: Answer = {};
  /** What the peer does with a Close frame: answer it and end the connection, answer only, or nothing. */
  onClose: 'answer-and-end' | 'answer' | 'nothing' = 'answer-and-end';
  private constructor(private readonly server: Server) {}

  static async start(): Promise<RawPeer> {
    const server = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    const peer = new RawPeer(server);
    server.on('upgrade', (req: IncomingMessage, duplex: Duplex) => {
      peer.upgrade(req, duplex as Socket);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return peer;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  get url(): string {
    return `ws://127.0.0.1:${String(this.port)}/event/realtime`;
  }

  private upgrade(req: IncomingMessage, socket: Socket): void {
    this.requests.push(req);
    this.sockets.push(socket);
    // An HTTP server's socket is half-open, so 'close' waits on this side's end: the client's FIN counts.
    const ended = (): void => {
      if (this.closed.includes(socket)) return;
      this.closed.push(socket);
      changed();
    };
    socket.on('end', ended);
    socket.on('close', ended);
    socket.on('error', ended);
    const { status = 101, upgrade = 'websocket', extensions } = this.answer;
    // Any value: the client requires the header but cannot compute it (a SHA-1, refused by the lint).
    const accept = this.answer.accept === undefined ? 'unverified=' : this.answer.accept;
    const protocol = this.answer.protocol === undefined ? SUBPROTOCOL : this.answer.protocol;
    if (status !== 101) {
      socket.end(`HTTP/1.1 ${String(status)} Nope\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
      return;
    }
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      `upgrade: ${upgrade}`,
      'connection: Upgrade',
      ...(accept === null ? [] : [`sec-websocket-accept: ${accept}`]),
      ...(protocol === null ? [] : [`sec-websocket-protocol: ${protocol}`]),
      ...(extensions === undefined ? [] : [`sec-websocket-extensions: ${extensions}`]),
    ];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    let buffered = Buffer.alloc(0);
    const drain = (): void => {
      // A client frame is at least 6 bytes: its two, and its mask's four.
      if (buffered.length < 6) return;
      const frame = readClientFrame(buffered);
      if (buffered.length < frame.size) return;
      buffered = buffered.subarray(frame.size);
      this.received.push({ opcode: frame.opcode, payload: frame.payload });
      if (frame.opcode === 0x8 && this.onClose !== 'nothing') {
        socket.write(serverFrame(0x8, frame.payload));
        if (this.onClose === 'answer-and-end') socket.end();
      }
      changed();
      drain();
    };
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      drain();
    });
  }

  async stop(): Promise<void> {
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }
}

/** The deps with the close bound under the test's hand: `fire` runs every armed callback whose ms is CLOSE_MS. */
function handDeps(): { readonly deps: WebSocketDeps; readonly armed: number[]; fire(): void; cancelled: number } {
  const live = new Set<{ readonly ms: number; readonly run: () => void }>();
  const hand = {
    armed: [] as number[],
    cancelled: 0,
    deps: {
      random: WEBSOCKET_DEPS.random,
      schedule: (run: () => void, ms: number) => {
        const timer = { ms, run };
        live.add(timer);
        hand.armed.push(ms);
        return () => {
          if (live.delete(timer)) hand.cancelled += 1;
        };
      },
    },
    fire: () => {
      [...live]
        .filter((timer) => timer.ms === CLOSE_MS)
        .forEach((timer) => {
          live.delete(timer);
          timer.run();
        });
    },
  };
  return hand;
}

/** A client's events in order: `open` and `close` by name, an error by its detail, a message by its data. */
function recorded(socket: BoundedWebSocket): unknown[] {
  const events: unknown[] = [];
  const push = (event: unknown): void => {
    events.push(event);
    changed();
  };
  socket.addEventListener('open', () => {
    push('open');
  });
  socket.addEventListener('close', () => {
    push('close');
  });
  socket.addEventListener('error', (event) => {
    push({ error: event.data });
  });
  socket.addEventListener('message', (event) => {
    push({ message: event.data });
  });
  return events;
}

/** The client's TCP socket once it is gone: destroyed, never merely ended (an ended one could still hold the loop). */
function destroyedLast(): boolean {
  return clientSockets.at(-1)?.destroyed === true;
}

let peer: RawPeer | undefined;

afterEach(async () => {
  await peer?.stop();
  peer = undefined;
});

async function opened(
  deps: WebSocketDeps = WEBSOCKET_DEPS,
): Promise<{ readonly peer: RawPeer; readonly client: BoundedWebSocket; readonly events: unknown[] }> {
  peer = await RawPeer.start();
  const client = new BoundedWebSocket(peer.url, [SUBPROTOCOL, 'header-abc'], deps);
  const events = recorded(client);
  const started = peer;
  await when(() => events.includes('open'));
  return { peer: started, client, events };
}

/** Opens a client, has the peer write `bytes` and say nothing to a Close, and waits for the client's close. */
async function refused(bytes: Buffer): Promise<{ readonly events: unknown[]; readonly frames: unknown[] }> {
  const { peer: raw, events } = await opened();
  raw.onClose = 'nothing';
  raw.sockets[0]?.write(bytes);
  await when(() => events.includes('close') && raw.closed.length === 1);
  return { events, frames: raw.received };
}

describe('BoundedWebSocket', () => {
  it('opens with the RFC 6455 handshake and its subprotocols offered, and sends a text message masked', async () => {
    const { peer: raw, client } = await opened();
    expect(client.readyState).toBe(1);
    const request = raw.requests[0];
    const headers = request?.headers;
    expect({
      path: request?.url,
      upgrade: headers?.upgrade,
      connection: headers?.connection,
      version: headers?.['sec-websocket-version'],
      protocol: headers?.['sec-websocket-protocol'],
      key: Buffer.from(String(headers?.['sec-websocket-key']), 'base64').length,
    }).toEqual({
      path: '/event/realtime',
      upgrade: 'websocket',
      connection: 'Upgrade',
      version: '13',
      protocol: `${SUBPROTOCOL}, header-abc`,
      key: 16,
    });
    client.send('{"type":"connection_init"}');
    await when(() => raw.received.length === 1);
    expect(raw.received).toEqual([{ opcode: 1, payload: Buffer.from('{"type":"connection_init"}') }]);
  });

  it('delivers text and binary messages, a fragmented one whole, and answers a ping with its pong', async () => {
    const { peer: raw, events } = await opened();
    raw.sockets[0]?.write(
      Buffer.concat([
        serverFrame(0x1, Buffer.from('{"type":"ka"}')),
        serverFrame(0x1, Buffer.from('frag'), false),
        serverFrame(0x9, Buffer.from('p')),
        serverFrame(0x0, Buffer.from('mented'), true),
        serverFrame(0x2, Buffer.from([1, 2])),
        serverFrame(0xa, Buffer.from('unasked pong')),
      ]),
    );
    await when(() => events.length === 4 && raw.received.length === 1);
    expect(events).toEqual([
      'open',
      { message: '{"type":"ka"}' },
      { message: 'fragmented' },
      { message: Buffer.from([1, 2]) },
    ]);
    expect(raw.received).toEqual([{ opcode: 0xa, payload: Buffer.from('p') }]);
  });

  it('takes 10,000 frames in one chunk without overflowing the stack, answering none it need not', async () => {
    const { peer: raw, client, events } = await opened();
    const pong = serverFrame(0xa, Buffer.alloc(0));
    raw.sockets[0]?.write(Buffer.concat([...Array<Buffer>(10_000).fill(pong), serverFrame(0x1, Buffer.from('after'))]));
    await when(() => events.length === 2);
    expect({ events, state: client.readyState }).toEqual({ events: ['open', { message: 'after' }], state: 1 });
  });

  it('closes at once when the peer answers its Close frame and ends the connection, its socket destroyed', async () => {
    const hand = handDeps();
    const { peer: raw, client, events } = await opened(hand.deps);
    client.close();
    expect(client.readyState).toBe(2);
    await when(() => events.includes('close') && raw.closed.length === 1);
    expect({
      events,
      state: client.readyState,
      frames: raw.received,
      cancelled: hand.cancelled,
      destroyed: destroyedLast(),
    }).toEqual({
      events: ['open', 'close'],
      state: 3,
      frames: [{ opcode: 8, payload: Buffer.from([0x03, 0xe8]) }],
      cancelled: 1,
      destroyed: true,
    });
  });

  it("destroys its socket on the peer's answering Close frame, though the peer keeps the connection open", async () => {
    const hand = handDeps();
    const { peer: raw, client, events } = await opened(hand.deps);
    raw.onClose = 'answer';
    client.close();
    // The bound never fired: the answer alone ended it.
    await when(() => raw.closed.length === 1);
    expect({
      events,
      frames: raw.received,
      armed: hand.armed,
      cancelled: hand.cancelled,
      destroyed: destroyedLast(),
    }).toEqual({
      events: ['open', 'close'],
      frames: [{ opcode: 8, payload: Buffer.from([0x03, 0xe8]) }],
      armed: [CLOSE_MS],
      cancelled: 1,
      destroyed: true,
    });
  });

  it('destroys its socket at CLOSE_MS when the peer never answers its Close frame', async () => {
    const hand = handDeps();
    const { peer: raw, client, events } = await opened(hand.deps);
    raw.onClose = 'nothing';
    client.close();
    await when(() => raw.received.length === 1);
    expect({ events: [...events], closed: raw.closed.length, armed: hand.armed, destroyed: destroyedLast() }).toEqual({
      events: ['open'],
      closed: 0,
      armed: [CLOSE_MS],
      destroyed: false,
    });
    hand.fire();
    await when(() => raw.closed.length === 1);
    expect({ events, state: client.readyState, destroyed: destroyedLast(), cancelled: hand.cancelled }).toEqual({
      events: ['open', 'close'],
      state: 3,
      destroyed: true,
      // Fired, not cancelled.
      cancelled: 0,
    });
  });

  it('while closing sends nothing more, delivers nothing, answers no ping, and arms its bound once', async () => {
    const hand = handDeps();
    const { peer: raw, client, events } = await opened(hand.deps);
    raw.onClose = 'nothing';
    client.close();
    client.send('late');
    client.close();
    await when(() => raw.received.length === 1);
    // A text message, a ping, then the peer's own Close: only that last is acted on, and not answered.
    raw.sockets[0]?.write(
      Buffer.concat([
        serverFrame(0x1, Buffer.from('dropped')),
        serverFrame(0x9, Buffer.from('p')),
        serverFrame(0x8, Buffer.from([0x03, 0xe8])),
      ]),
    );
    // The client's end reaches the peer after anything it wrote before it.
    await when(() => raw.closed.length === 1);
    expect({ events, frames: raw.received, armed: hand.armed, cancelled: hand.cancelled }).toEqual({
      events: ['open', 'close'],
      frames: [{ opcode: 8, payload: Buffer.from([0x03, 0xe8]) }],
      armed: [CLOSE_MS],
      cancelled: 1,
    });
  });

  it("answers the peer's own Close frame with its code, and ends", async () => {
    const { peer: raw, events } = await opened();
    raw.sockets[0]?.write(serverFrame(0x8, Buffer.from([0x03, 0xe9])));
    await when(() => events.includes('close') && raw.closed.length === 1);
    expect({ events, frames: raw.received, destroyed: destroyedLast() }).toEqual({
      events: ['open', 'close'],
      frames: [{ opcode: 8, payload: Buffer.from([0x03, 0xe9]) }],
      destroyed: true,
    });
  });

  it('closes, with no error, when the peer ends the connection with no Close frame', async () => {
    const { peer: raw, events } = await opened();
    raw.sockets[0]?.end();
    await when(() => events.includes('close'));
    expect({ events, destroyed: destroyedLast() }).toEqual({ events: ['open', 'close'], destroyed: true });
  });

  it('fails on its socket’s error: the peer resetting the connection', async () => {
    const { peer: raw, events } = await opened();
    raw.sockets[0]?.resetAndDestroy();
    await when(() => events.includes('close'));
    expect({ events, destroyed: destroyedLast() }).toEqual({
      events: ['open', { error: 'read ECONNRESET' }, 'close'],
      destroyed: true,
    });
  });

  it.each<[string, Buffer, string, number]>([
    ['a masked frame', Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0]), 'a masked frame from the server', 0x3ea],
    [
      'a text message that is not UTF-8',
      serverFrame(0x1, Buffer.from([0xff, 0xfe])),
      'a text message that is not UTF-8',
      0x3ea,
    ],
    [
      'a continuation with no message begun',
      serverFrame(0x0, Buffer.from('x')),
      'a continuation with no message begun, or a message begun inside one',
      0x3ea,
    ],
    [
      'a message begun inside an unfinished one',
      Buffer.concat([serverFrame(0x1, Buffer.from('a'), false), serverFrame(0x1, Buffer.from('b'))]),
      'a continuation with no message begun, or a message begun inside one',
      0x3ea,
    ],
    [
      'a message in more fragments than MAX_FRAGMENTS',
      Buffer.concat([
        serverFrame(0x1, Buffer.from('x'), false),
        ...Array<Buffer>(MAX_FRAGMENTS).fill(serverFrame(0x0, Buffer.alloc(0), false)),
      ]),
      `a message in over ${String(MAX_FRAGMENTS)} fragments`,
      0x3f1,
    ],
    [
      'fragments whose sum is over MAX_MESSAGE_BYTES',
      Buffer.concat([
        serverFrame(0x2, Buffer.alloc(MAX_MESSAGE_BYTES / 2 + 1), false),
        serverFrame(0x0, Buffer.alloc(MAX_MESSAGE_BYTES / 2)),
      ]),
      `a message over ${String(MAX_MESSAGE_BYTES)} bytes`,
      0x3f1,
    ],
  ])('fails on %s: error naming it, the Close code that says why, then close', async (_name, bytes, detail, code) => {
    const closeCode = Buffer.alloc(2);
    closeCode.writeUInt16BE(code, 0);
    expect(await refused(bytes)).toEqual({
      events: ['open', { error: detail }, 'close'],
      frames: [{ opcode: 8, payload: closeCode }],
    });
  });

  it.each<[string, Answer, string]>([
    ['a status that is not 101', { status: 403 }, 'the server answered 403, not 101'],
    ['an Upgrade that is not websocket', { upgrade: 'h2c' }, 'the server did not upgrade to websocket'],
    ['no Sec-WebSocket-Accept', { accept: null }, 'the server sent no Sec-WebSocket-Accept'],
    ['no subprotocol', { protocol: null }, 'the server chose no subprotocol of those offered'],
    ['a subprotocol not offered', { protocol: 'other' }, 'the server chose no subprotocol of those offered'],
    ['an extension', { extensions: 'permessage-deflate' }, 'the server named an extension none was offered'],
  ])('refuses an opening answer with %s: error naming it, then close, never open', async (_name, answer, detail) => {
    peer = await RawPeer.start();
    peer.answer = answer;
    const client = new BoundedWebSocket(peer.url, [SUBPROTOCOL], WEBSOCKET_DEPS);
    const events = recorded(client);
    await when(() => events.includes('close') && destroyedLast());
    expect({ events, state: client.readyState }).toEqual({ events: [{ error: detail }, 'close'], state: 3 });
  });

  it('fails a connection refused: error naming it, then close', async () => {
    const gone = await RawPeer.start();
    const { port } = gone;
    await gone.stop();
    const client = new BoundedWebSocket(`ws://127.0.0.1:${String(port)}/`, [SUBPROTOCOL], WEBSOCKET_DEPS);
    const events = recorded(client);
    await when(() => events.includes('close'));
    expect(events).toEqual([{ error: `connect ECONNREFUSED 127.0.0.1:${String(port)}` }, 'close']);
  });

  it('abandons a connection closed while connecting, its socket destroyed, and refuses a send then', async () => {
    peer = await RawPeer.start();
    const raw = peer;
    const client = new BoundedWebSocket(peer.url, [SUBPROTOCOL], WEBSOCKET_DEPS);
    const events = recorded(client);
    expect(() => {
      client.send('x');
    }).toThrow('the WebSocket is still connecting');
    client.close();
    await when(destroyedLast);
    expect({ events, state: client.readyState, upgraded: raw.requests.length }).toEqual({
      events: ['close'],
      state: 3,
      upgraded: 0,
    });
  });

  it('refuses an address that is not ws:// or wss://, and a ws:// one off loopback', () => {
    expect(() => new BoundedWebSocket('https://example.test/', [], WEBSOCKET_DEPS)).toThrow(
      'a WebSocket address is wss:// or ws://, not https:',
    );
    expect(() => new BoundedWebSocket('ws://example.test/', [], WEBSOCKET_DEPS)).toThrow(
      'a ws:// address is only for loopback, not example.test',
    );
  });
});

describe("BoundedWebSocket's close: the code and reason it ended with (the owner, 2026-12-09: a loss logged with its cause)", () => {
  /** The client's closes, each as its code and reason. */
  function closings(client: BoundedWebSocket): unknown[] {
    const closes: unknown[] = [];
    client.addEventListener('close', (event) => {
      closes.push({ code: event.code, reason: event.reason });
      changed();
    });
    return closes;
  }

  function closeFrame(code: number, reason: string): Buffer {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    return serverFrame(0x8, Buffer.concat([payload, Buffer.from(reason, 'utf8')]));
  }

  it("gives the peer's Close frame's code and reason, answering it", async () => {
    const { peer: raw, client } = await opened();
    const closes = closings(client);
    raw.sockets[0]?.write(closeFrame(4401, 'Unauthorized'));
    await when(() => closes.length === 1 && raw.received.length === 1);
    expect({ closes, answered: raw.received }).toEqual({
      closes: [{ code: 4401, reason: 'Unauthorized' }],
      answered: [{ opcode: 8, payload: Buffer.from([0x11, 0x31]) }],
    });
  });

  it('gives 1005 for a Close frame with no code', async () => {
    const { peer: raw, client } = await opened();
    const closes = closings(client);
    raw.sockets[0]?.write(serverFrame(0x8, Buffer.alloc(0)));
    await when(() => closes.length === 1);
    expect(closes).toEqual([{ code: 1005, reason: '' }]);
  });

  it('gives 1006 when the peer ends or resets the connection with no Close frame', async () => {
    const ended = await opened();
    const endCloses = closings(ended.client);
    ended.peer.sockets[0]?.end();
    await when(() => endCloses.length === 1);
    await ended.peer.stop();
    peer = undefined;
    const reset = await opened();
    const resetCloses = closings(reset.client);
    reset.peer.sockets[0]?.resetAndDestroy();
    await when(() => resetCloses.length === 1);
    expect([endCloses, resetCloses]).toEqual([[{ code: 1006, reason: '' }], [{ code: 1006, reason: '' }]]);
  });

  it("gives the peer's answer to its own close, 1000, and 1006 when the peer never answers within CLOSE_MS", async () => {
    // CLOSE_MS armed by hand and never fired, so the peer's answer always comes first, whatever the machine's load.
    const answering = handDeps();
    const answered = await opened(answering.deps);
    const answeredCloses = closings(answered.client);
    answered.client.close();
    await when(() => answeredCloses.length === 1);
    expect({ armed: answering.armed, cancelled: answering.cancelled }).toEqual({ armed: [CLOSE_MS], cancelled: 1 });
    await answered.peer.stop();
    peer = undefined;
    const hand = handDeps();
    const silent = await opened(hand.deps);
    silent.peer.onClose = 'nothing';
    const silentCloses = closings(silent.client);
    silent.client.close();
    hand.fire();
    await when(() => silentCloses.length === 1);
    expect([answeredCloses, silentCloses]).toEqual([[{ code: 1000, reason: '' }], [{ code: 1006, reason: '' }]]);
  });
});

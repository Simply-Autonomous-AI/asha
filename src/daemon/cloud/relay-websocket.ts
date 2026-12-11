// The relay's WebSocket client: RFC 6455 over node:https (node:http for a loopback stand-in's `ws://`), with the one
// thing Node's own WebSocket lacks — a closing handshake that ends within a bound (debt D385). Node's WebSocket, once
// `close()` has sent its Close frame, waits for the peer to end the TCP connection with no bound of its own: on
// Node v22.13.1 and v24.22.3 (2026-12-08) a peer that answered the Close frame but kept the connection open, or never
// answered it, held the client's socket, and so a stopped daemon's process, for as long as the peer chose (the web
// stage suite's daemon, bound to Beta: `daemon.exit_held` with one TLS socket to port 443 in each of its runs 10 to 14,
// 2026-12-08). Here the TCP socket is the client's own: `close()` sends the Close frame, and the socket is destroyed on
// the peer's Close frame, on the peer's end, or after CLOSE_MS, whichever comes first.
//
// Only what the AppSync Event API protocol needs (relay-socket.ts): text messages out, text and binary messages in,
// fragmented or not, a ping answered with its pong, one subprotocol chosen from those offered, no extension.
// Everything else the peer does that RFC 6455 forbids a server (a masked frame, a reserved bit or opcode, an unknown
// subprotocol or an extension in the answer, a message over MAX_MESSAGE_BYTES or MAX_FRAGMENTS) fails the
// connection: `error`, then `close`, the socket destroyed. The answer's Sec-WebSocket-Accept is required but not
// computed (handshakeProblem says why). Every wait is bounded (PRINCIPLES §11): the handshake by its caller (RelayConnection's
// 10 s, which calls `close()`), the closing handshake by CLOSE_MS.
//
// `close` carries the code and reason the connection ended with, as WHATWG's CloseEvent does (RFC 6455 §7.1.5, §7.4.1):
// the peer's Close frame's code and reason, 1005 for a Close frame with no code, and 1006 when the connection ended with
// no Close frame received (the peer's end, a reset, a failure, or CLOSE_MS passing), so a loss is logged with its cause.

import { randomBytes } from 'node:crypto';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';

import type { SocketLike } from './relay-socket.js';

/**
 * How long the peer has to finish the closing handshake once the Close frame is sent: AppSync answered one in 0.2 s
 * from the Mac (Beta, 2026-12-08), so ten times that; the socket is destroyed after it either way.
 */
export const CLOSE_MS = 2_000;
/** The largest message taken: an AppSync event is at most 240 KiB (its quotas, read 2026-12-08); four times that. */
export const MAX_MESSAGE_BYTES = 1_048_576;
/** The most fragments one message may come in: bytes alone do not bound empty continuations. */
export const MAX_FRAGMENTS = 1_024;

const KEY_BYTES = 16;
const MASK_BYTES = 4;
const SWITCHING_PROTOCOLS = 101;
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const NORMAL_CLOSURE = 1000;
const PROTOCOL_ERROR = 1002;
/** RFC 6455 §7.4.1: a Close frame that carried no status code. */
const NO_STATUS = 1005;
/** RFC 6455 §7.4.1: the connection ended with no Close frame received. */
const ABNORMAL_CLOSURE = 1006;
const TOO_BIG = 1009;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const OPCODES: readonly number[] = [OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG];
const FIN = 0x80;
const RSV = 0x70;
const OPCODE = 0x0f;
const MASKED = 0x80;
const LENGTH7 = 0x7f;
const LENGTH16 = 126;
const LENGTH64 = 127;
const CONTROL_MAX = 125;
const UINT16_MAX = 0xffff;
const HEADER_SHORT = 2;
const HEADER_16 = 4;
const HEADER_64 = 10;

/** One frame as read off the wire: a server's, so never masked. */
export interface Frame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
}

/** A frame the peer had no right to send, or a message too big: the connection fails with `code`. */
export class FrameRefused extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'FrameRefused';
  }
}

/** A client's frame of `opcode` carrying `payload`, masked with `mask` (RFC 6455 §5.3: every client frame is). */
export function encodeFrame(opcode: number, payload: Buffer, mask: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length <= CONTROL_MAX) {
    header = Buffer.from([FIN | opcode, MASKED | length]);
  } else if (length <= UINT16_MAX) {
    header = Buffer.alloc(HEADER_16);
    header.writeUInt8(FIN | opcode, 0);
    header.writeUInt8(MASKED | LENGTH16, 1);
    header.writeUInt16BE(length, HEADER_SHORT);
  } else {
    header = Buffer.alloc(HEADER_64);
    header.writeUInt8(FIN | opcode, 0);
    header.writeUInt8(MASKED | LENGTH64, 1);
    header.writeBigUInt64BE(BigInt(length), HEADER_SHORT);
  }
  const body = payload.map((byte, index) => byte ^ (mask[index % MASK_BYTES] ?? 0));
  return Buffer.concat([header, mask, body]);
}

/** The frame's first two bytes checked as RFC 6455 binds a server's (§5.2, §5.5): its fin, opcode and short length. */
function frameHead(
  first: number,
  second: number,
): { readonly fin: boolean; readonly opcode: number; readonly short: number } {
  if ((first & RSV) !== 0)
    throw new FrameRefused('a frame with a reserved bit set, and no extension agreed', PROTOCOL_ERROR);
  if ((second & MASKED) !== 0) throw new FrameRefused('a masked frame from the server', PROTOCOL_ERROR);
  const opcode = first & OPCODE;
  const fin = (first & FIN) !== 0;
  const short = second & LENGTH7;
  if (!OPCODES.includes(opcode))
    throw new FrameRefused(`a frame with the reserved opcode ${String(opcode)}`, PROTOCOL_ERROR);
  if (opcode >= OP_CLOSE && (!fin || short > CONTROL_MAX))
    throw new FrameRefused('a control frame fragmented or over 125 bytes', PROTOCOL_ERROR);
  return { fin, opcode, short };
}

/** Where the payload starts and its length, from the short length; undefined while the extended length is arriving. */
function payloadAt(buffer: Buffer, short: number): { readonly start: number; readonly length: number } | undefined {
  if (short < LENGTH16) return { start: HEADER_SHORT, length: short };
  if (short === LENGTH16)
    return buffer.length < HEADER_16 ? undefined : { start: HEADER_16, length: buffer.readUInt16BE(HEADER_SHORT) };
  if (buffer.length < HEADER_64) return undefined;
  const long = buffer.readBigUInt64BE(HEADER_SHORT);
  if (long > BigInt(MAX_MESSAGE_BYTES)) throw tooBig();
  return { start: HEADER_64, length: Number(long) };
}

function tooBig(): FrameRefused {
  return new FrameRefused(`a frame over ${String(MAX_MESSAGE_BYTES)} bytes`, TOO_BIG);
}

/** The frame at the start of `buffer` and the bytes it took, or undefined while it has not all arrived. */
export function decodeFrame(buffer: Buffer): { readonly frame: Frame; readonly size: number } | undefined {
  if (buffer.length < HEADER_SHORT) return undefined;
  const { fin, opcode, short } = frameHead(buffer.readUInt8(0), buffer.readUInt8(1));
  const at = payloadAt(buffer, short);
  if (at === undefined) return undefined;
  if (at.length > MAX_MESSAGE_BYTES) throw tooBig();
  const size = at.start + at.length;
  if (buffer.length < size) return undefined;
  return { frame: { fin, opcode, payload: buffer.subarray(at.start, size) }, size };
}

/** Why the server's answer to the opening handshake is not one this client takes, or undefined when it is. */
function handshakeProblem(res: IncomingMessage, protocols: readonly string[]): string | undefined {
  if (res.statusCode !== SWITCHING_PROTOCOLS) return `the server answered ${String(res.statusCode)}, not 101`;
  if (res.headers.upgrade?.toLowerCase() !== 'websocket') return 'the server did not upgrade to websocket';
  // Present, but not checked against the key: its value is a SHA-1 (RFC 6455 §4.2.2), which the lint's sonarjs/hashing
  // refuses without the owner's exemption. TLS has already proved the host is the Event API the mint named; what the
  // value adds is proof that host speaks WebSocket rather than echoing an upgrade, which its 101 and subprotocol show.
  if (res.headers['sec-websocket-accept'] === undefined) return 'the server sent no Sec-WebSocket-Accept';
  if (res.headers['sec-websocket-extensions'] !== undefined) return 'the server named an extension none was offered';
  const chosen = res.headers['sec-websocket-protocol'];
  if (protocols.length > 0 && (chosen === undefined || !protocols.includes(chosen)))
    return 'the server chose no subprotocol of those offered';
  return undefined;
}

/** What a listener is given: a message's or an error's `data`, and a close's `code` and `reason`. */
export interface SocketEvent {
  readonly data: unknown;
  readonly code?: number;
  readonly reason?: string;
}

type Listener = (event: SocketEvent) => void;
type EventName = 'open' | 'close' | 'error' | 'message';

/** What the client needs to make a connection: node's request for the URL's scheme, and the clock for its bound. */
export interface WebSocketDeps {
  readonly schedule: (callback: () => void, ms: number) => () => void;
  /** Random bytes: a handshake's key, each frame's mask. */
  readonly random: (size: number) => Buffer;
}

/** One WebSocket connection, as SocketLike describes it, whose close ends its TCP socket within CLOSE_MS. */
export class BoundedWebSocket implements SocketLike {
  private state = CONNECTING;
  private socket: Duplex | undefined;
  private readonly request: ClientRequest;
  private readonly listeners = new Map<EventName, Listener[]>();
  private received = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = OP_TEXT;
  private fragmentBytes = 0;
  private cancelClose: (() => void) | undefined;
  private finished = false;
  /** The peer's Close frame's code and reason, once one is read. */
  private peerClose: { readonly code: number; readonly reason: string } | undefined;

  constructor(
    url: string,
    private readonly protocols: readonly string[],
    private readonly deps: WebSocketDeps,
  ) {
    const target = new URL(url);
    if (target.protocol !== 'wss:' && target.protocol !== 'ws:')
      throw new Error(`a WebSocket address is wss:// or ws://, not ${target.protocol}`);
    // Production always opens `wss://`; `ws://` is only a loopback stand-in's, in the tests.
    if (target.protocol === 'ws:' && target.hostname !== '127.0.0.1')
      throw new Error(`a ws:// address is only for loopback, not ${target.hostname}`);
    const key = deps.random(KEY_BYTES).toString('base64');
    const secure = target.protocol === 'wss:';
    target.protocol = secure ? 'https:' : 'http:';
    const options = {
      // A connection of its own, never a pooled one: its socket is this client's to end.
      agent: false,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
        ...(protocols.length > 0 ? { 'sec-websocket-protocol': protocols.join(', ') } : {}),
      },
    } as const;
    this.request = secure ? httpsRequest(target, options) : httpRequest(target, options);
    this.request.on('upgrade', (res: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.upgraded(res, socket, head);
    });
    this.request.on('response', (res: IncomingMessage) => {
      res.resume();
      this.fail(`the server answered ${String(res.statusCode)}, not 101`);
    });
    this.request.on('error', (error) => {
      this.fail(error.message);
    });
    this.request.end();
  }

  get readyState(): number {
    return this.state;
  }

  addEventListener(type: EventName, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** Sends `data` as one text message; refused while connecting, and dropped once closing, as WHATWG's `send` is. */
  send(data: string): void {
    if (this.state === CONNECTING) throw new Error('the WebSocket is still connecting');
    if (this.state !== OPEN) return;
    this.write(OP_TEXT, Buffer.from(data, 'utf8'));
  }

  /**
   * Starts the closing handshake: the Close frame sent, and the TCP socket destroyed on the peer's Close frame, its
   * end, or CLOSE_MS, whichever is first. A connection still connecting is abandoned at once.
   */
  close(): void {
    if (this.state === CLOSING || this.state === CLOSED) return;
    if (this.state === CONNECTING) {
      this.request.destroy();
      this.finish();
      return;
    }
    this.state = CLOSING;
    this.write(OP_CLOSE, closePayload(NORMAL_CLOSURE));
    this.cancelClose = this.deps.schedule(() => {
      this.finish();
    }, CLOSE_MS);
  }

  private upgraded(res: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.socket = socket;
    if (this.state !== CONNECTING) {
      socket.destroy();
      return;
    }
    const problem = handshakeProblem(res, this.protocols);
    if (problem !== undefined) {
      this.fail(problem);
      return;
    }
    socket.on('data', (chunk: Buffer) => {
      this.receive(chunk);
    });
    socket.on('end', () => {
      this.finish();
    });
    socket.on('close', () => {
      this.finish();
    });
    socket.on('error', (error) => {
      this.fail(error.message);
    });
    this.state = OPEN;
    this.emit('open');
    if (head.length > 0) this.receive(head);
  }

  private receive(chunk: Buffer): void {
    this.received = Buffer.concat([this.received, chunk]);
    try {
      this.drain();
    } catch (error) {
      if (!(error instanceof FrameRefused)) throw error;
      if (this.state === OPEN) this.write(OP_CLOSE, closePayload(error.code));
      this.fail(error.message);
    }
  }

  /**
   * Every whole frame received, in order, until one is still arriving or the connection is over. A loop, never a
   * recursion: one TLS record of 16 KiB holds 8,192 empty frames, which a call per frame overflowed the stack with.
   */
  private drain(): void {
    let next = decodeFrame(this.received);
    while (next !== undefined) {
      this.received = this.received.subarray(next.size);
      this.frame(next.frame);
      next = this.state === CLOSED ? undefined : decodeFrame(this.received);
    }
  }

  private frame(frame: Frame): void {
    if (frame.opcode === OP_CLOSE) {
      // The peer's Close: its code and reason kept for `close`, answered when it began the handshake, and the socket
      // ended either way.
      this.peerClose = closeOf(frame.payload);
      if (this.state === OPEN) this.write(OP_CLOSE, frame.payload.subarray(0, HEADER_SHORT));
      this.finish();
    } else if (frame.opcode === OP_PING) {
      if (this.state === OPEN) this.write(OP_PONG, frame.payload);
    } else if (frame.opcode !== OP_PONG) this.data(frame);
  }

  /** A data frame: a whole message delivered, a fragment held until its last. */
  private data(frame: Frame): void {
    const continuing = this.fragments.length > 0;
    if (continuing !== (frame.opcode === OP_CONTINUATION))
      throw new FrameRefused('a continuation with no message begun, or a message begun inside one', PROTOCOL_ERROR);
    if (!continuing) this.fragmentOpcode = frame.opcode;
    this.fragmentBytes += frame.payload.length;
    if (this.fragments.length >= MAX_FRAGMENTS)
      throw new FrameRefused(`a message in over ${String(MAX_FRAGMENTS)} fragments`, TOO_BIG);
    if (this.fragmentBytes > MAX_MESSAGE_BYTES)
      throw new FrameRefused(`a message over ${String(MAX_MESSAGE_BYTES)} bytes`, TOO_BIG);
    this.fragments.push(Buffer.from(frame.payload));
    if (!frame.fin) return;
    const whole = Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentBytes = 0;
    if (this.state !== OPEN) return;
    if (this.fragmentOpcode === OP_BINARY) {
      this.emit('message', whole);
      return;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(whole);
    } catch {
      throw new FrameRefused('a text message that is not UTF-8', PROTOCOL_ERROR);
    }
    this.emit('message', text);
  }

  private write(opcode: number, payload: Buffer): void {
    this.socket?.write(encodeFrame(opcode, payload, this.deps.random(MASK_BYTES)));
  }

  /** The connection failed: `error`, then `close`, the socket destroyed. */
  private fail(detail: string): void {
    if (this.finished) return;
    // Closed already as its listeners hear the error, as WHATWG's WebSocket is.
    this.state = CLOSED;
    this.emit('error', detail);
    this.finish();
  }

  /** The connection is over: its socket and request destroyed, its bound cancelled, `close` told once. */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.state = CLOSED;
    this.cancelClose?.();
    this.cancelClose = undefined;
    this.socket?.destroy();
    this.request.destroy();
    const { code, reason } = this.peerClose ?? { code: ABNORMAL_CLOSURE, reason: '' };
    this.emitEvent('close', { data: undefined, code, reason });
  }

  private emit(type: EventName, data?: unknown): void {
    this.emitEvent(type, { data });
  }

  private emitEvent(type: EventName, event: SocketEvent): void {
    (this.listeners.get(type) ?? []).forEach((listener) => {
      listener(event);
    });
  }
}

/** A Close frame's code and reason (RFC 6455 §5.5.1): 1005 and no reason when it carries no code. */
function closeOf(payload: Buffer): { readonly code: number; readonly reason: string } {
  if (payload.length < HEADER_SHORT) return { code: NO_STATUS, reason: '' };
  return { code: payload.readUInt16BE(0), reason: payload.subarray(HEADER_SHORT).toString('utf8') };
}

/** A Close frame's payload: its status code. */
function closePayload(code: number): Buffer {
  const payload = Buffer.alloc(HEADER_SHORT);
  payload.writeUInt16BE(code, 0);
  return payload;
}

/** The production deps: Node's timers and crypto's random bytes. */
export const WEBSOCKET_DEPS: WebSocketDeps = {
  schedule: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => {
      clearTimeout(timer);
    };
  },
  random: (size) => randomBytes(size),
};

// A stand-in of an AppSync Event API's real-time endpoint on a loopback WebSocket (the web repository's plan
// stage-e2e.md, R19), for the relay's integration tests: cloud-relay-paths (internal) and daemon-exit (shipped). It speaks the protocol the relay speaks to AppSync — the
// `aws-appsync-event-ws` subprotocol with its `header-<base64url>` authorization, `connection_init` answered
// `connection_ack`, each `subscribe` and `unsubscribe` answered as accepted, each `publish` recorded and answered
// `publish_success`, and an event delivered on a subscription as AppSync delivers one, `{type: 'data', id, event}`. It
// holds what was published, per channel, for the test's tab to read; a tab's own frames are delivered by the test, as
// AppSync would deliver another client's publish.
//
// The WebSocket server is the `ws` package's WebSocketServer as playwright-core, a pinned dev dependency, bundles it
// (`playwright-core/lib/utilsBundle`, an export of its package): no WebSocket server is written here, and the client is
// the one the daemon uses in production, Node's own WebSocket.

import { createRequire } from 'node:module';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { taken } from './publish-taken.js';

/** The part of `ws`'s WebSocket this stand-in uses. */
interface ServerSocket {
  send(text: string): void;
  close(): void;
  on(event: 'message', listener: (data: Buffer) => void): void;
  on(event: 'close', listener: () => void): void;
}

/** The part of `ws`'s WebSocketServer this stand-in uses. */
interface Server {
  address(): AddressInfo;
  on(event: 'listening', listener: () => void): void;
  on(event: 'connection', listener: (socket: ServerSocket, request: IncomingMessage) => void): void;
  close(callback: (error?: Error) => void): void;
}

type ServerConstructor = new (options: {
  readonly port: number;
  readonly host: string;
  readonly handleProtocols: (offered: ReadonlySet<string>) => string | false;
}) => Server;

const { wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle') as {
  readonly wsServer: ServerConstructor;
};

const SUBPROTOCOL = 'aws-appsync-event-ws';
const HEADER_PREFIX = 'header-';
/** AppSync's own silence bound a `connection_ack` names, in ms: longer than any run of the test. */
const CONNECTION_TIMEOUT_MS = 300_000;

/** One subscription a connection holds: its socket and the id it subscribed with. */
interface Subscription {
  readonly socket: ServerSocket;
  readonly id: string;
}

/** One published event, as the stand-in received it. */
interface Published {
  readonly channel: string;
  readonly event: string;
}

/** The Event API stand-in: its port, what was published, and the means to deliver an event on a subscription. */
export class LoopbackAppSync {
  private readonly sockets = new Set<ServerSocket>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly published: Published[] = [];
  /** Each connection's TCP socket under its WebSocket, for `stall`. */
  private readonly tcp = new Set<Socket>();
  private stalled = false;
  /** Each lingering connection's own `end` and `destroy`, for `stop`. */
  private readonly held = new Map<Socket, { readonly end: Socket['end']; readonly destroy: Socket['destroy'] }>();
  /** The `Authorization` each connection's handshake carried in its `header-` subprotocol. */
  readonly authorizations: string[] = [];
  /** Told of each event published and each subscription taken, as it comes: what a test waits on, never the clock. */
  private readonly listeners = new Set<() => void>();

  private constructor(private readonly server: Server) {
    server.on('connection', (socket, request) => {
      this.connected(socket, request);
    });
  }

  /** Starts the stand-in on a loopback port. */
  static async start(): Promise<LoopbackAppSync> {
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      handleProtocols: (offered) => (offered.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
    await new Promise<void>((resolve) => {
      server.on('listening', resolve);
    });
    return new LoopbackAppSync(server);
  }

  get port(): number {
    return this.server.address().port;
  }

  private connected(socket: ServerSocket, request: IncomingMessage): void {
    this.sockets.add(socket);
    const tcp = request.socket;
    this.tcp.add(tcp);
    tcp.once('close', () => this.tcp.delete(tcp));
    const header = (request.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((each) => each.trim())
      .find((each) => each.startsWith(HEADER_PREFIX));
    if (header !== undefined) {
      const fields = JSON.parse(Buffer.from(header.slice(HEADER_PREFIX.length), 'base64url').toString('utf8')) as {
        readonly Authorization?: unknown;
      };
      this.authorizations.push(String(fields.Authorization));
    }
    socket.on('message', (data) => {
      this.receive(socket, data.toString('utf8'));
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
      [...this.subscriptions]
        .filter(([, held]) => held.socket === socket)
        .forEach(([channel]) => this.subscriptions.delete(channel));
    });
  }

  private receive(socket: ServerSocket, text: string): void {
    const message = JSON.parse(text) as Readonly<Record<string, unknown>>;
    const type = message['type'];
    const id = String(message['id']);
    if (type === 'connection_init')
      socket.send(JSON.stringify({ type: 'connection_ack', connectionTimeoutMs: CONNECTION_TIMEOUT_MS }));
    else if (type === 'subscribe') {
      this.subscriptions.set(String(message['channel']), { socket, id });
      socket.send(JSON.stringify({ type: 'subscribe_success', id }));
      this.tell();
    } else if (type === 'unsubscribe') {
      [...this.subscriptions]
        .filter(([, held]) => held.id === id)
        .forEach(([channel]) => this.subscriptions.delete(channel));
      socket.send(JSON.stringify({ type: 'unsubscribe_success', id }));
    } else if (type === 'publish') {
      const channel = String(message['channel']);
      const events = (message['events'] as readonly unknown[]).map(String);
      this.published.push(...events.map((event) => ({ channel, event })));
      socket.send(JSON.stringify({ type: 'publish_success', id, successful: taken(message), failed: [] }));
      this.tell();
    }
  }

  private tell(): void {
    [...this.listeners].forEach((listener) => {
      listener();
    });
  }

  /** `listener` told after each publish and each subscription, until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Whether a connection holds a subscription to `channel`. */
  subscribed(channel: string): boolean {
    return this.subscriptions.has(channel);
  }

  /** Delivers `event` on the subscription to `channel`, as AppSync delivers another client's publish. */
  deliver(channel: string, event: unknown): void {
    const held = this.subscriptions.get(channel);
    if (held === undefined) throw new Error(`no subscription to ${channel}`);
    held.socket.send(JSON.stringify({ type: 'data', id: held.id, event: JSON.stringify(event) }));
  }

  /** The events published on `channel`, in order. */
  publishedOn(channel: string): string[] {
    return this.published.filter((each) => each.channel === channel).map((each) => each.event);
  }

  /**
   * From now on nothing a connection sends is read, so its client's close is never answered and the connection never
   * ends: a peer that does not finish a WebSocket's closing handshake, which Node's WebSocket waits for without a bound
   * (tests/integration/daemon-exit.test.ts).
   */
  stall(): void {
    this.stalled = true;
    this.tcp.forEach((tcp) => tcp.pause());
  }

  /**
   * Each connection open now answers its client's Close frame, as AppSync does, but never ends its TCP connection,
   * nor lets `ws` end it: a peer that leaves the closing handshake's last step, the TCP close RFC 6455 gives the
   * server, undone. Node's own WebSocket waits for that end without a bound (on Node v22.13.1 and v24.22.3, 2026-12-08:
   * still held at 6 s, against 50 ms when the peer ends it); tests/integration/daemon-exit.test.ts.
   */
  linger(): void {
    this.tcp.forEach((tcp) => {
      const end = tcp.end.bind(tcp);
      const destroy = tcp.destroy.bind(tcp);
      this.held.set(tcp, { end, destroy });
      tcp.end = (): Socket => tcp;
      tcp.destroy = (): Socket => tcp;
    });
  }

  async stop(): Promise<void> {
    // A lingering connection's own end and destroy are given back, to end it now.
    this.held.forEach((own, tcp) => {
      tcp.end = own.end;
      tcp.destroy = own.destroy;
      tcp.destroy();
    });
    this.held.clear();
    // A stalled connection's close would never finish: its TCP socket is ended outright.
    if (this.stalled) this.tcp.forEach((tcp) => tcp.destroy());
    this.sockets.forEach((socket) => {
      socket.close();
    });
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
  }
}

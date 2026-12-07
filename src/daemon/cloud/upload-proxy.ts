// The uploader's standard proxy support (the web plan cloud-connect-artifacts, A12; docs/cli/index.md,
// `--cloud artifacts`, "Through a proxy"). A network that reaches the internet only through an HTTP proxy names it the way curl reads it:
// `https_proxy` (or `HTTPS_PROXY`) for an `https://` address, and `no_proxy` (or `NO_PROXY`) for the hosts that go
// straight. The presigned PUT then goes through the proxy's CONNECT tunnel to the bucket's own name and port, and TLS
// is made inside the tunnel for that name, so the proxy sees only the host it connects to, never the bytes or the
// signed address. Only an `http://` proxy is taken: anything else stops the upload with the variable's name, never
// guessed around (PRINCIPLES §9). The CONNECT is bounded; its failure fails the PUT as any other network failure does.

import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent, type AgentOptions } from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';

/** How long the proxy may take to answer a CONNECT before the PUT fails. */
const PROXY_CONNECT_MS = 30_000;
const HTTPS_DEFAULT_PORT = 443;
const HTTP_DEFAULT_PORT = 80;
const CONNECT_OK_FIRST = 200;
const CONNECT_OK_LAST = 299;

/** The variables read, as the process's environment holds them. */
export type ProxyEnv = Readonly<Record<string, string | undefined>>;

/** The first of `names` that is set and not empty, with its name. */
function firstSet(env: ProxyEnv, names: readonly string[]): { readonly name: string; readonly value: string } | null {
  const name = names.find((each) => (env[each] ?? '').trim() !== '');
  return name === undefined ? null : { name, value: (env[name] ?? '').trim() };
}

/** Whether one `no_proxy` entry covers the host and port: `*`, the host, a domain (with or without a leading dot), each with an optional port. */
function bypasses(entry: string, host: string, port: string): boolean {
  if (entry === '*') return true;
  const at = entry.lastIndexOf(':');
  const [name, entryPort] = at > 0 && !entry.includes(']') ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, ''];
  if (entryPort !== '' && entryPort !== port) return false;
  const domain = name.startsWith('.') ? name.slice(1) : name;
  return domain !== '' && (host === domain || host.endsWith(`.${domain}`));
}

/**
 * The proxy an `https://` address goes through, or `null` for none: `https_proxy` before `HTTPS_PROXY`, and none for a
 * host `no_proxy` (before `NO_PROXY`) covers. A proxy that is not an `http://` address throws, naming the variable.
 */
export function proxyFor(target: URL, env: ProxyEnv): URL | null {
  const proxy = firstSet(env, ['https_proxy', 'HTTPS_PROXY']);
  if (proxy === null) return null;
  let address: URL;
  try {
    address = new URL(proxy.value);
  } catch {
    throw new Error(`${proxy.name} is not an address; the uploader takes an http:// proxy address`);
  }
  if (address.protocol !== 'http:' || address.hostname === '') {
    throw new Error(`${proxy.name} must be an http:// address (it names a ${address.protocol} one)`);
  }
  const host = target.hostname.toLowerCase();
  const port = target.port === '' ? String(HTTPS_DEFAULT_PORT) : target.port;
  const noProxy = firstSet(env, ['no_proxy', 'NO_PROXY']);
  const entries = (noProxy?.value ?? '')
    .split(',')
    .map((each) => each.trim().toLowerCase())
    .filter((each) => each !== '');
  return entries.some((entry) => bypasses(entry, host, port)) ? null : address;
}

export interface TunnelOptions {
  /** The TLS step over the tunnel's socket; a test replaces it. */
  readonly tlsConnect?: (options: ConnectionOptions & { readonly socket: Socket }) => TLSSocket | Socket;
  readonly connectTimeoutMs?: number;
}

/** `http.Agent`'s callback for a connection made later: an error, or the stream (Node core reads a missing one). */
type CreateCallback = (error: Error | null, stream: Duplex) => void;

/** An `https.Agent` whose every connection is a CONNECT tunnel through one `http://` proxy, with TLS made inside it. */
export class ProxyTunnelAgent extends Agent {
  private readonly tls: NonNullable<TunnelOptions['tlsConnect']>;
  private readonly boundMs: number;

  constructor(
    private readonly proxy: URL,
    options: TunnelOptions = {},
    agentOptions: AgentOptions = {},
  ) {
    super({ keepAlive: false, ...agentOptions });
    this.tls = options.tlsConnect ?? ((tlsOptions) => tlsConnect(tlsOptions));
    this.boundMs = options.connectTimeoutMs ?? PROXY_CONNECT_MS;
  }

  /**
   * Node calls this for each new connection; the callback form lets the socket come once the tunnel is open. Node's
   * own agent passes the callback and reads a missing return as "the callback will have it" (its docs, and the doc
   * comment of @types/node 24's declaration, whose return type alone says a stream is always returned); a call
   * without one cannot be answered and is refused (PRINCIPLES §9).
   */
  override createConnection(options: ConnectionOptions, callback?: CreateCallback): Duplex {
    if (callback === undefined) throw new Error('ProxyTunnelAgent makes a connection only for a callback');
    const host = options.servername ?? options.host ?? '';
    const port = options.port ?? HTTPS_DEFAULT_PORT;
    const headers: Record<string, string> = { host: `${host}:${String(port)}` };
    if (this.proxy.username !== '' || this.proxy.password !== '') {
      const credentials = `${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`;
      headers['proxy-authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    let done = false;
    const finish = (error: Error | null, socket?: Socket): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Node's agent reads the stream only when there is no error.
      callback(error, socket as Duplex);
    };
    const connectRequest = httpRequest({
      host: this.proxy.hostname,
      port: this.proxy.port === '' ? HTTP_DEFAULT_PORT : Number(this.proxy.port),
      method: 'CONNECT',
      path: `${host}:${String(port)}`,
      headers,
    });
    const timer = setTimeout(() => {
      connectRequest.destroy();
      finish(new Error(`the proxy did not answer the CONNECT within ${String(this.boundMs)} ms`));
    }, this.boundMs);
    connectRequest.once('connect', (response: IncomingMessage, socket: Socket) => {
      const status = response.statusCode ?? 0;
      if (status < CONNECT_OK_FIRST || status > CONNECT_OK_LAST) {
        socket.destroy();
        finish(new Error(`the proxy answered the CONNECT with ${String(status)}`));
        return;
      }
      finish(null, this.tls({ ...options, socket, servername: host }));
    });
    connectRequest.once('error', (error: Error) => {
      finish(error);
    });
    connectRequest.end();
    return undefined as unknown as Duplex;
  }
}

/** The agent each upload address is sent with: none without a proxy, else one tunnel agent per proxy address. */
export function uploadAgents(env: ProxyEnv): (target: URL) => Agent | undefined {
  const agents = new Map<string, ProxyTunnelAgent>();
  return (target) => {
    const proxy = proxyFor(target, env);
    if (proxy === null) return undefined;
    const made = agents.get(proxy.href) ?? new ProxyTunnelAgent(proxy);
    agents.set(proxy.href, made);
    return made;
  };
}

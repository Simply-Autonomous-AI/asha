// Cloud Connect 3's client of the daemon's own control API over loopback (the web plan cloud-connect-live-channels.md,
// How it works; R12, R28): the five routes of its Context table and no other, each with the control credential, as the
// local portal is. Every wait is bounded (PRINCIPLES §11): a JSON route by 10 s, a stream's connection by 10 s, and an
// open stream is read until its reader hangs up or the daemon ends it.

import type {
  AgentSummary,
  ConversationEvent,
  HealthResponse,
  TelemetryResponse,
  WatchEvent,
} from '../../shared/protocol.js';
import { SseDecoder } from '../../shared/sse.js';

/** How long a JSON route, or a stream's response head, may take. */
const ANSWER_MS = 10_000;
const OK = 200;
const STOP_SOURCE = 'portal';
const DETAIL_MAX = 64;

/** The five routes (R28): the only paths the relay's client can name. */
export const CONTROL_ROUTES = [
  '/v1/health',
  '/v1/telemetry',
  '/v1/channel',
  '/v1/conversations',
  '/v1/channel/stop',
] as const;
type Route = (typeof CONTROL_ROUTES)[number];

/** A request body the relay builds anew from checked fields (R31). */
export type SayBody =
  | { readonly channel: string; readonly user: string; readonly message: string; readonly to?: string }
  | { readonly channel: string; readonly user: string; readonly message: string; readonly conversation: string };

/** The daemon refused: its `reason` (or its `error`, or its status), at most 64 characters. */
interface Refused {
  readonly ok: false;
  readonly detail: string;
}

/** How a conversation's stream ended. */
export type PostEnd = { readonly ok: true } | Refused | { readonly ok: false; readonly error: unknown };

export interface ControlApi {
  /** Every online agent (`GET /v1/health`). */
  health(): Promise<readonly AgentSummary[]>;
  /** The handles on a channel with a model call in flight (`GET /v1/telemetry`). */
  working(channel: string): Promise<ReadonlySet<string>>;
  /** A channel's stream (`GET /v1/channel`): `onEnd` once, unless hung up; the result hangs up. */
  watch(channel: string, onEvent: (event: WatchEvent) => void, onEnd: (error?: unknown) => void): () => void;
  /** A conversation's stream (`POST /v1/conversations`), or the daemon's refusal; `onEnd` once, unless hung up. */
  post(body: SayBody, onEvent: (event: ConversationEvent) => void, onEnd: (end: PostEnd) => void): () => void;
  /** `POST /v1/channel/stop` with the source `portal` (R12). */
  stop(channel: string): Promise<{ readonly ok: true } | Refused>;
}

/** The daemon's `reason`, else its `error`, else its status, cut to 64 characters. */
async function refusalOf(response: Response): Promise<Refused> {
  let detail = `status ${String(response.status)}`;
  try {
    const body = (await response.json()) as { reason?: unknown; error?: unknown };
    if (typeof body.reason === 'string' && body.reason !== '') detail = body.reason;
    else if (typeof body.error === 'string' && body.error !== '') detail = body.error;
  } catch {
    // A body that is not JSON keeps the status as its detail: the refusal is still reported (§11).
  }
  return { ok: false, detail: detail.slice(0, DETAIL_MAX) };
}

interface Stream {
  readonly hangUp: AbortController;
  readonly request: () => Promise<Response>;
  /** The response head: true to read its events, false when it was answered otherwise. */
  readonly opened: (response: Response) => Promise<boolean>;
  readonly onEvent: (event: unknown) => void;
  /** Once, unless hung up: with the error that ended the stream, or none when the daemon ended it. */
  readonly onEnd: (error?: unknown) => void;
}

async function readStream(stream: Stream): Promise<void> {
  try {
    const response = await stream.request();
    if ((await stream.opened(response)) && response.body !== null) {
      const decoder = new SseDecoder();
      const text = new TextDecoder();
      for await (const chunk of response.body)
        decoder.push(text.decode(chunk as Uint8Array, { stream: true })).forEach(stream.onEvent);
    }
    if (!stream.hangUp.signal.aborted) stream.onEnd();
  } catch (error) {
    if (!stream.hangUp.signal.aborted) stream.onEnd(error);
  }
}

/** The production client: `fetch` to 127.0.0.1 at the daemon's port, with its credential. */
export class LoopbackControl implements ControlApi {
  constructor(
    private readonly props: {
      readonly port: () => number;
      readonly credential: string;
      readonly fetch: typeof fetch;
    },
  ) {}

  private url(path: Route, query = ''): string {
    return `http://127.0.0.1:${String(this.props.port())}${path}${query}`;
  }

  private headers(json: boolean): Record<string, string> {
    return {
      authorization: `Bearer ${this.props.credential}`,
      ...(json ? { 'content-type': 'application/json' } : {}),
    };
  }

  private async json<T>(path: Route, query = ''): Promise<T> {
    const response = await this.props.fetch(this.url(path, query), {
      headers: this.headers(false),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    if (response.status !== OK) throw new Error(`${path} answered ${String(response.status)}`);
    return (await response.json()) as T;
  }

  async health(): Promise<readonly AgentSummary[]> {
    return (await this.json<HealthResponse>('/v1/health')).agents;
  }

  async working(channel: string): Promise<ReadonlySet<string>> {
    const answer = await this.json<TelemetryResponse>('/v1/telemetry', `?channel=${encodeURIComponent(channel)}`);
    return new Set(answer.agents.filter((each) => each.modelCallsInFlight > 0).map((each) => each.handle));
  }

  watch(channel: string, onEvent: (event: WatchEvent) => void, onEnd: (error?: unknown) => void): () => void {
    const hangUp = new AbortController();
    let status = OK;
    void readStream({
      hangUp,
      request: () =>
        this.props.fetch(this.url('/v1/channel', `?name=${encodeURIComponent(channel)}`), {
          headers: this.headers(false),
          signal: hangUp.signal,
        }),
      opened: (response) => {
        status = response.status;
        return Promise.resolve(status === OK);
      },
      onEvent: (event) => {
        onEvent(event as WatchEvent);
      },
      onEnd: (error) => {
        onEnd(status === OK ? error : new Error(`/v1/channel answered ${String(status)}`));
      },
    });
    return () => {
      hangUp.abort();
    };
  }

  post(body: SayBody, onEvent: (event: ConversationEvent) => void, onEnd: (end: PostEnd) => void): () => void {
    const hangUp = new AbortController();
    let refused: Refused | undefined;
    void readStream({
      hangUp,
      request: () =>
        this.props.fetch(this.url('/v1/conversations'), {
          method: 'POST',
          headers: this.headers(true),
          body: JSON.stringify(body),
          signal: hangUp.signal,
        }),
      opened: async (response) => {
        if (response.status === OK) return true;
        refused = await refusalOf(response);
        return false;
      },
      onEvent: (event) => {
        onEvent(event as ConversationEvent);
      },
      onEnd: (error) => {
        if (refused !== undefined) onEnd(refused);
        else onEnd(error === undefined ? { ok: true } : { ok: false, error });
      },
    });
    return () => {
      hangUp.abort();
    };
  }

  async stop(channel: string): Promise<{ readonly ok: true } | Refused> {
    const response = await this.props.fetch(this.url('/v1/channel/stop'), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ channel, source: STOP_SOURCE }),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    if (response.status !== OK) return refusalOf(response);
    // The stop's own stream is not read: its outcome reaches the tab as the channel's events.
    await response.body?.cancel();
    return { ok: true };
  }
}

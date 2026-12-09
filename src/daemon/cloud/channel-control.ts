// Cloud Connect 3's client of the daemon's own control API over loopback (the web plan cloud-connect-live-channels.md,
// How it works; R12, R28): the five routes of its Context table, and an application's two (docs/plans/applications.md
// R63: `/v1/apps` and `/v1/apps/run`, each bounded by the caller's own figure), an upload's two (R81:
// `/v1/channel/space` and `/v1/channel/files`, each bounded by the caller's own figure, 30 s), a returned file's one
// (Version 1.1, R93: `GET /v1/channel/files/<id>`, bounded by the caller's own figure, 30 s), its delete
// (docs/plans/files-delete-rename.md R11, R14: `DELETE /v1/channel/files/<id>`, bounded by the caller's own figure,
// 90 s), and no other, each with the control credential, as the
// local portal is. Every wait is bounded (PRINCIPLES §11): a JSON route by 10 s, a stream's response head by 10 s (the
// bound cleared once the head is in), and an open stream is read until its reader hangs up or the daemon ends it; a
// stream ended by an error reaches the relay's `onEnd`, which logs it through the daemon's log facade.

import { boundedSignal } from '../../shared/abort.js';
import type {
  AppRunEvent,
  AppRunState,
  AppsResponse,
  AgentSummary,
  ConversationEvent,
  HealthResponse,
  SpaceEvent,
  TelemetryResponse,
  UploadManifestEntry,
  UploadResponse,
  WatchEvent,
} from '../../shared/protocol.js';
import { defaultRecipient } from '../../shared/recipient.js';
import { SseDecoder } from '../../shared/sse.js';
import type { AppLaunchEnd, AppsControl } from './app-requests.js';
import type { ReadsControl } from './app-reads.js';
import type { RemoveAnswer } from './artifacts.js';
import type { UploadsControl } from './app-uploads.js';

/** How long a JSON route, or a stream's response head, may take. */
const ANSWER_MS = 10_000;
const OK = 200;
const NOT_FOUND = 404;
const CONFLICT = 409;
const STOP_SOURCE = 'portal';
const DETAIL_MAX = 64;
/**
 * A returned file's id (`src/daemon/files`): 32 lower-case hex characters. Matches 32 `"0"`s; rejects `"../x"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const RETURNED_ID = /^[0-9a-f]{32}$/;

/**
 * The five routes (R28), then an application's two (applications R63) and an upload's two (R81): the only paths the
 * relay's client can name.
 */
export const CONTROL_ROUTES = [
  '/v1/health',
  '/v1/telemetry',
  '/v1/channel',
  '/v1/conversations',
  '/v1/channel/stop',
  '/v1/apps',
  '/v1/apps/run',
  '/v1/channel/space',
  '/v1/channel/files',
] as const;
type Route = (typeof CONTROL_ROUTES)[number];

/** A request body the relay builds anew from checked fields (R31). */
export type SayBody =
  | {
      readonly channel: string;
      readonly user: string;
      readonly message: string;
      readonly to?: string;
      /** An image this session uploaded, carried only for that case (docs/plans/applications.md R82). */
      readonly attachments?: string;
    }
  | { readonly channel: string; readonly user: string; readonly message: string; readonly conversation: string };

/** The daemon refused: its `reason` (or its `error`, or its status), at most 64 characters. */
interface Refused {
  readonly ok: false;
  readonly detail: string;
}

/** How a conversation's stream ended. */
export type PostEnd = { readonly ok: true } | Refused | { readonly ok: false; readonly error: unknown };

/** What `GET /v1/telemetry` says of a channel's agents, as the relay's list uses it. */
export interface ChannelOnline {
  /** The handles with a model call in flight. */
  readonly working: ReadonlySet<string>;
  /**
   * The handle a message that names no agent is for, as the portal's To box and the CLI choose it
   * (docs/plans/team-default-recipient.md R3, R7): the entry member of the one team online. Null where they choose
   * everyone or no one agent: no team online, a team whose entry is everyone, its entry member not online, or more
   * than one candidate.
   */
  readonly entry: string | null;
}

export interface ControlApi {
  /** Every online agent (`GET /v1/health`). */
  health(): Promise<readonly AgentSummary[]>;
  /**
   * A channel's agents as its telemetry has them (`GET /v1/telemetry`): the handles with a model call in flight, and
   * the agent a message that names none is for.
   */
  online(channel: string): Promise<ChannelOnline>;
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
  readonly route: Route;
  readonly hangUp: AbortController;
  /** The request, aborted by `signal`: the reader's hang-up, or no response head within 10 s. */
  readonly request: (signal: AbortSignal) => Promise<Response>;
  /** The response head: true to read its events, false when it was answered otherwise. */
  readonly opened: (response: Response) => Promise<boolean>;
  readonly onEvent: (event: unknown) => void;
  /** Once, unless hung up: with the error that ended the stream, or none when the daemon ended it. */
  readonly onEnd: (error?: unknown) => void;
}

async function readStream(stream: Stream): Promise<void> {
  // The response head within 10 s (PRINCIPLES §11; the security review of 2026-11-30, L3): a daemon that takes the
  // connection and never answers ends the stream with an error, which the relay logs and reopens after. The bound is
  // cleared once the head is in, so an open stream is read for as long as it lasts.
  const head = new AbortController();
  const bound = setTimeout(() => {
    head.abort(new Error(`${stream.route} sent no response head within ${String(ANSWER_MS)} ms`));
  }, ANSWER_MS);
  try {
    const response = await stream.request(AbortSignal.any([stream.hangUp.signal, head.signal]));
    clearTimeout(bound);
    if ((await stream.opened(response)) && response.body !== null) {
      const decoder = new SseDecoder();
      const text = new TextDecoder();
      for await (const chunk of response.body)
        decoder.push(text.decode(chunk as Uint8Array, { stream: true })).forEach(stream.onEvent);
    }
    if (!stream.hangUp.signal.aborted) stream.onEnd();
  } catch (error) {
    if (!stream.hangUp.signal.aborted) stream.onEnd(error);
  } finally {
    clearTimeout(bound);
  }
}

/** The production client: `fetch` to 127.0.0.1 at the daemon's port, with its credential. */
export class LoopbackControl implements ControlApi, AppsControl, UploadsControl, ReadsControl {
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

  private async json<T>(path: Route, query = '', boundMs = ANSWER_MS): Promise<T> {
    const response = await this.props.fetch(this.url(path, query), {
      headers: this.headers(false),
      signal: boundedSignal(boundMs),
    });
    if (response.status !== OK) throw new Error(`${path} answered ${String(response.status)}`);
    return (await response.json()) as T;
  }

  async health(): Promise<readonly AgentSummary[]> {
    return (await this.json<HealthResponse>('/v1/health')).agents;
  }

  async online(channel: string): Promise<ChannelOnline> {
    const answer = await this.json<TelemetryResponse>('/v1/telemetry', `?channel=${encodeURIComponent(channel)}`);
    const recipient = defaultRecipient(answer.agents);
    return {
      working: new Set(answer.agents.filter((each) => each.modelCallsInFlight > 0).map((each) => each.handle)),
      entry: recipient.kind === 'agent' ? recipient.handle : null,
    };
  }

  watch(channel: string, onEvent: (event: WatchEvent) => void, onEnd: (error?: unknown) => void): () => void {
    const hangUp = new AbortController();
    let status = OK;
    void readStream({
      route: '/v1/channel',
      hangUp,
      request: (signal) =>
        this.props.fetch(this.url('/v1/channel', `?name=${encodeURIComponent(channel)}`), {
          headers: this.headers(false),
          signal,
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
      route: '/v1/conversations',
      hangUp,
      request: (signal) =>
        this.props.fetch(this.url('/v1/conversations'), {
          method: 'POST',
          headers: this.headers(true),
          body: JSON.stringify(body),
          signal,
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
      signal: boundedSignal(ANSWER_MS),
    });
    if (response.status !== OK) return refusalOf(response);
    // The stop's own stream is not read: its outcome reaches the tab as the channel's events.
    await response.body?.cancel();
    return { ok: true };
  }

  async apps(boundMs: number): Promise<AppsResponse> {
    return this.json<AppsResponse>('/v1/apps', '', boundMs);
  }

  async appRun(
    slug: string,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly run: AppRunState }
    | { readonly ok: false; readonly status: number; readonly reason: string }
  > {
    const response = await this.props.fetch(this.url('/v1/apps/run', `?app=${encodeURIComponent(slug)}`), {
      headers: this.headers(false),
      signal: boundedSignal(boundMs),
    });
    if (response.status !== OK) {
      const refused = await refusalOf(response);
      return { ok: false, status: response.status, reason: refused.detail };
    }
    return { ok: true, run: ((await response.json()) as { readonly run: AppRunState }).run };
  }

  launchApp(
    slug: string,
    boundMs: number,
    onEvent: (event: AppRunEvent) => void,
    onEnd: (end: AppLaunchEnd) => void,
  ): () => void {
    const hangUp = new AbortController();
    // The whole launch within its bound (R63), the response head besides within readStream's own 10 s.
    const whole = setTimeout(() => {
      hangUp.abort();
      onEnd({ ok: false, error: new Error(`/v1/apps/run did not end within ${String(boundMs)} ms`) });
    }, boundMs);
    let refused: { readonly status: number; readonly reason: string } | undefined;
    void readStream({
      route: '/v1/apps/run',
      hangUp,
      request: (signal) =>
        this.props.fetch(this.url('/v1/apps/run'), {
          method: 'POST',
          headers: this.headers(true),
          body: JSON.stringify({ app: slug }),
          signal,
        }),
      opened: async (response) => {
        if (response.status === OK) return true;
        refused = { status: response.status, reason: (await refusalOf(response)).detail };
        return false;
      },
      onEvent: (event) => {
        onEvent(event as AppRunEvent);
      },
      onEnd: (error) => {
        clearTimeout(whole);
        if (refused !== undefined) onEnd({ ok: false, ...refused });
        else onEnd(error === undefined ? { ok: true } : { ok: false, error });
      },
    });
    return () => {
      clearTimeout(whole);
      hangUp.abort();
    };
  }
  /**
   * `POST /v1/channel/space {channel}` (applications R81), read until its `space_ready` or its `error`, the whole within
   * `boundMs`: the daemon's refusal (a status, or an error event) as its reason word.
   */
  async space(
    channel: string,
    boundMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    const response = await this.props.fetch(this.url('/v1/channel/space'), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ channel }),
      signal: boundedSignal(boundMs),
    });
    if (response.status !== OK) return { ok: false, reason: (await refusalOf(response)).detail };
    if (response.body === null) throw new Error('/v1/channel/space answered with no body');
    const decoder = new SseDecoder();
    const text = new TextDecoder();
    for await (const chunk of response.body) {
      for (const raw of decoder.push(text.decode(chunk as Uint8Array, { stream: true }))) {
        const event = raw as SpaceEvent;
        // Leaving the loop cancels the body's reader: the rest of the stream is not read.
        if (event.type === 'space_ready' || event.type === 'error')
          return event.type === 'space_ready' ? { ok: true } : { ok: false, reason: event.reason.slice(0, DETAIL_MAX) };
      }
    }
    throw new Error('/v1/channel/space ended before its space was ready');
  }

  /**
   * `POST /v1/channel/files?channel=&user=` (applications R81; agent-files R3a): the manifest's line, then the file's
   * bytes, streamed as they are read and never held whole, within `boundMs`. The upload's id, or the daemon's refusal
   * as its reason word.
   */
  async upload(
    channel: string,
    user: string,
    file: {
      readonly name: string;
      readonly size: number;
      readonly sha256: string;
      readonly bytes: () => AsyncIterable<Uint8Array>;
    },
    boundMs: number,
  ): Promise<{ readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string }> {
    const manifest: UploadManifestEntry[] = [{ name: file.name, size: file.size, sha256: file.sha256 }];
    const query = `?${new URLSearchParams({ channel, user }).toString()}`;
    const response = await this.props.fetch(this.url('/v1/channel/files', query), {
      method: 'POST',
      headers: { ...this.headers(false), 'content-type': 'application/octet-stream' },
      body: streamOf(Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'), file.bytes),
      // A streamed request body (Node's fetch): sent as it is read.
      duplex: 'half',
      signal: boundedSignal(boundMs),
    });
    if (response.status !== OK) return { ok: false, reason: (await refusalOf(response)).detail };
    return { ok: true, upload: ((await response.json()) as UploadResponse).upload };
  }

  /**
   * `GET /v1/channel/files/<id>` (applications Version 1.1, R93; agent-files R12a): a file an agent returned, its body
   * read by the caller as it arrives, the whole call within `boundMs`. An id that is not 32 lower-case hex characters is
   * never put in a path: it throws. A body longer than `maxBytes` is not read past the chunk that passes them, for the
   * caller's own check of its size.
   */
  async file(
    id: string,
    maxBytes: number,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly body: AsyncIterable<Uint8Array> }
    | { readonly ok: false; readonly gone: boolean; readonly status: number }
  > {
    if (!RETURNED_ID.test(id)) throw new Error('a returned file is asked for by an id that is not 32 hex characters');
    const response = await this.props.fetch(this.url('/v1/channel/files', `/${id}`), {
      headers: this.headers(false),
      signal: boundedSignal(boundMs),
    });
    if (response.status !== OK || response.body === null) {
      await response.body?.cancel();
      return { ok: false, gone: response.status === NOT_FOUND, status: response.status };
    }
    return { ok: true, body: upTo(response.body, maxBytes) };
  }

  /**
   * `DELETE /v1/channel/files/<id>` (files-delete-rename R11, R14), within `boundMs`: the file ids the daemon deleted,
   * `gone` for its 404, `busy` for its 409, and `failed` with the status and its words for any other answer. An id
   * that is not 32 lower-case hex characters is never put in a path: it throws.
   */
  async removeFile(id: string, boundMs: number): Promise<RemoveAnswer> {
    if (!RETURNED_ID.test(id)) throw new Error('a returned file is deleted by an id that is not 32 hex characters');
    const response = await this.props.fetch(this.url('/v1/channel/files', `/${id}`), {
      method: 'DELETE',
      headers: this.headers(false),
      signal: boundedSignal(boundMs),
    });
    if (response.status === NOT_FOUND || response.status === CONFLICT) {
      await response.body?.cancel();
      return { kind: response.status === NOT_FOUND ? 'gone' : 'busy' };
    }
    const text = await response.text();
    if (response.status !== OK)
      return {
        kind: 'failed',
        why: `DELETE /v1/channel/files/<id> answered ${String(response.status)}: ${text.slice(0, DETAIL_MAX)}`,
      };
    const body: unknown = JSON.parse(text);
    const deleted = (body as { deleted?: unknown }).deleted;
    if (!Array.isArray(deleted) || !deleted.every((each) => typeof each === 'string' && RETURNED_ID.test(each)))
      return { kind: 'failed', why: 'DELETE /v1/channel/files/<id> answered 200 without its deleted ids' };
    return { kind: 'deleted', ids: deleted as string[] };
  }
}

/** `head`, then every chunk of `rest()`, as one stream a fetch sends while it reads it. */
function streamOf(head: Uint8Array, rest: () => AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  let chunks: AsyncIterator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunks === undefined) {
        chunks = rest()[Symbol.asyncIterator]();
        controller.enqueue(head);
        return;
      }
      const next = await chunks.next();
      if (next.done === true) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks?.return?.();
    },
  });
}

/**
 * The chunks of `body` until the one that takes them past `maxBytes`: leaving the loop cancels the body's reader, so a
 * file longer than its record said is not read whole.
 */
async function* upTo(body: AsyncIterable<Uint8Array>, maxBytes: number): AsyncIterable<Uint8Array> {
  let read = 0;
  for await (const chunk of body) {
    read += chunk.length;
    yield chunk;
    if (read > maxBytes) return;
  }
}

// The daemon's host for an application's bundle (docs/plans/archive/applications.md, Version 1, "Contract 1.0"): `LocalHost`
// implements the contract's ApplicationHost over the control API on the page's own origin, with the credential the page
// was handed, through the portal's one client (src/portal/client.ts), so every request is bounded and every failure
// shown to the page as a refusal and reported to the daemon as the portal reports its own. The bundle never sees an
// address, a credential or a version string.

import {
  CONTRACT,
  TIME_ZONE_MAX_CHARS,
  TIME_ZONE_MINOR,
  type AgreementOffer,
  type ApiFailure,
  type ApiStreamEvent,
  type ApplicationApi,
  type ApplicationHost,
  type Attached,
  type Capability,
  type Done,
  type FileRef,
  type HeldPrompt,
  type LaunchStep,
  type MessageEvent,
  type CapabilityState,
  type CapabilityTest,
  type ModuleSetupApi,
  type NotSentReason,
  type Refusal,
  type RosterMember,
  type RunAgent,
  type RunEvent,
  type RunState,
  type SayOptions,
  type Shown,
} from '../app-kit/contract.js';
import { attachFiles } from '../portal/attach-files.js';
import { PortalFailure, detailOf, nameOf, type DaemonClient } from '../portal/client.js';
import { LicencesRefused } from '../portal/licences.js';
import { licencesRefusalOf, noticeOwner, parseRefusal } from '../shared/lines.js';
import { SseProtocolError } from '../shared/sse.js';
import {
  API_RETRY_AFTER_MAX_MS,
  Routes,
  SEND_LABEL,
  sendLabelProblem,
  type AgreementOffer as DaemonOffer,
  type AppHistoryMessage,
  type AppPrompt,
  type AppRunEvent,
  type AppRunState,
  type ChannelMessage,
  type ChannelStopEvent,
  type LicencesRequest,
  type StartedConversationEvent,
  type WatchEvent,
} from '../shared/protocol.js';

/** How long the watch waits after its stream ends before it reads the history again and reopens it. */
export const WATCH_RETRY_MS = 2_000;

/** What an application's API takes of a request (design 5.9): at most this many bytes of JSON body. */
const API_REQUEST_MAX_BYTES = 32_768;

/** The longest address the page sends: the server refuses a longer one with an answer of its own that is no failure of the daemon's (chat step 9, M3). */
const API_ADDRESS_MAX_BYTES = 8_192;

/** The methods of an application's API (design 5.6). */
type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const API_METHODS: readonly string[] = ['GET', 'POST', 'PATCH', 'DELETE'];
const isApiMethod = (method: string): method is ApiMethod => API_METHODS.includes(method);

/** The statuses the routes answer as data rather than as a failure. */
const OK = 200;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;
const FORBIDDEN = 403;
const TOO_MANY = 429;

/**
 * How long a capability's test may take (docs/plans/chat.md, "Capabilities"): the module's own call (Tavily's 30 s) and
 * the start of its container, which builds its image the first time.
 */
const MODULE_TEST_WAIT_MS = 120_000;

/** What LocalHost reaches the daemon and the page with. */
export interface LocalHostProps {
  readonly client: DaemonClient;
  /** The application's slug. */
  readonly app: string;
  /** The person's user id, from the address `asha --app` opened. */
  readonly user: string;
  /** The capabilities `GET /v1/apps` states, those of contract 1.0 alone. */
  readonly capabilities: readonly Capability[];
  /** The minor of the contract the server states (`GET /v1/apps`): a field added in a later minor is sent to no server older than it. */
  readonly serverMinor: number;
  /** Makes a returned file's bytes an address for an `<img>`. */
  readonly objectUrl: (blob: Blob) => string;
  /** Saves bytes to the person's computer under `name`: the page's own download (R112). */
  readonly saveBlob: (blob: Blob, name: string) => void;
  /** The page's timer, for the watch's retry and an API stream's. */
  readonly setTimeout: (handler: () => void, ms: number) => unknown;
  /** Lets a timer `setTimeout` returned go: an API stream closed while it waits leaves none (chat step 9). */
  readonly clearTimeout: (timer: unknown) => void;
}

function refused(reason: Exclude<Refusal['reason'], 'licences'>, detail: string): Refusal {
  return { ok: false, reason, detail };
}

/**
 * What stops a `say` before anything is asked of the daemon (chat step 9), or undefined: a `thread` or a `key` is a
 * label by the one rule (R42). Names the place, never the value.
 */
function sayProblem(options: SayOptions | undefined): Refusal | undefined {
  if (options === undefined) return undefined;
  for (const field of ['thread', 'key'] as const) {
    const value: unknown = options[field];
    if (value !== undefined && (typeof value !== 'string' || !SEND_LABEL.test(value)))
      return refused('refused', sendLabelProblem(`/${field}:`));
  }
  return undefined;
}

/** The daemon's run as contract 1.0 gives it: the same fields, copied so nothing else of the daemon's leaks through. */
function runStateOf(run: AppRunState): RunState {
  return {
    app: run.app,
    team: run.team,
    channel: run.channel,
    up: run.up,
    roster: run.roster.map((m): RosterMember => ({ member: m.member, entry: m.entry, model: m.model })),
    tools: run.tools.map((t) => ({ module: t.module, tool: t.tool, model: t.model, rungs: [...t.rungs] })),
    agents: run.agents.map((a): RunAgent => ({ handle: a.handle, member: a.member })),
  };
}

/** The daemon's prompts of the person, as the page's contract names them: the same fields, copied. */
function promptsOf(prompts: readonly AppPrompt[] | undefined): { readonly prompts?: readonly HeldPrompt[] } {
  if (prompts === undefined) return {};
  return {
    prompts: prompts.map((p): HeldPrompt => ({
      key: p.key,
      text: p.text,
      state: p.state,
      ...(p.thread === undefined ? {} : { thread: p.thread }),
      ...(p.attached === undefined ? {} : { attached: p.attached }),
      ...(p.reason === undefined ? {} : { reason: p.reason }),
      ...(p.detail === undefined ? {} : { detail: p.detail }),
    })),
  };
}

/** `text` with its first letter in capitals, as the portal's dialog heads a notice. */
function capitalised(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/** The daemon's licence agreement as text for the page; the daemon's own object kept as the token `agree` returns. */
function offerOf(agreement: DaemonOffer): AgreementOffer {
  return {
    licences: agreement.licences.map((l) => ({
      title: l.id,
      text: l.models.map((m) => `${m.id}: ${m.source}`).join('\n'),
    })),
    notices: agreement.notices.map((n) => ({ title: capitalised(noticeOwner(n.pack)), text: n.text })),
    token: agreement,
  };
}

/** A message of the history, or of the live stream, as contract 1.0's; undefined for a presence message. */
function messageOf(
  message: AppHistoryMessage | ChannelMessage,
  user: string | null,
  asks: boolean,
  history: boolean,
): MessageEvent | undefined {
  if (message.conversation === null || user === null) return undefined;
  const files = 'files' in message && message.files !== undefined ? message.files : [];
  const thread = 'thread' in message ? message.thread : undefined;
  return {
    type: 'message',
    id: message.id,
    from: message.from,
    to: message.to ?? 'everyone',
    kind: message.kind,
    text: message.text,
    at: message.at,
    conversation: message.conversation,
    ...(thread === undefined ? {} : { thread }),
    user,
    asks,
    files: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256, id: f.id })),
    history,
  };
}

/** A history message as contract 1.0's, marked replayed. */
function historyEvent(message: AppHistoryMessage): MessageEvent | undefined {
  return messageOf(message, message.user, message.asks, true);
}

/** The `thread` of a conversation's event as the field the page's event takes (1.5): none when the daemon sent none. */
function threadOf(event: { readonly thread?: string }): { readonly thread?: string } {
  return event.thread === undefined ? {} : { thread: event.thread };
}

/** One live event of `GET /v1/channel` as contract 1.0's; undefined for `watching` and a presence message. */
function watchEventOf(event: WatchEvent): RunEvent | undefined {
  switch (event.type) {
    case 'watching':
      return undefined;
    case 'message':
      return event.message.conversation === null
        ? undefined
        : messageOf(event.message, event.message.user, event.message.asks === true, false);
    case 'agent_joined':
      return { type: 'agent_joined', agent: event.agent };
    case 'agent_left':
      return { type: 'agent_left', agent: event.agent, detail: event.detail };
    case 'model_start':
      // image-generation R45: the model the server named, which the stage draws the call to.
      return { type: 'model_start', handle: event.handle, call: event.call, model: event.model, ...threadOf(event) };
    case 'model_delta':
      // 1.5: the words of a piece of the reply itself; the model's reasoning and its tool call's arguments are not given.
      return {
        type: 'model_delta',
        handle: event.handle,
        call: event.call,
        part: event.part,
        ...(event.part === 'text' ? { text: event.text } : {}),
        ...threadOf(event),
      };
    case 'model_done':
      return {
        type: 'model_done',
        handle: event.handle,
        call: event.call,
        outcome: event.outcome,
        model: event.model,
        ...threadOf(event),
      };
    case 'tool_start':
      return {
        type: 'tool_start',
        handle: event.handle,
        call: event.call,
        module: event.module,
        tool: event.tool,
        summary: event.summary,
        at: event.at,
        ...(event.rung === undefined ? {} : { rung: event.rung }),
        ...threadOf(event),
      };
    case 'tool_progress':
      return {
        type: 'tool_progress',
        handle: event.handle,
        call: event.call,
        step: event.step,
        total: event.total,
        at: event.at,
        ...threadOf(event),
      };
    case 'tool_done':
      return {
        type: 'tool_done',
        handle: event.handle,
        call: event.call,
        at: event.at,
        outcome: event.outcome,
        ...threadOf(event),
      };
    case 'error':
      return { type: 'error', reason: event.reason, detail: event.detail };
  }
}

/** A launch's events folded: the steps given to `progress`, and its end once it has one. */
class LaunchReader {
  private member: string | undefined;
  end: Done<{ readonly run: RunState }> | undefined;

  constructor(private readonly progress: ((step: LaunchStep) => void) | undefined) {}

  /** True once the launch has ended. */
  read(event: AppRunEvent): boolean {
    const licences = licencesRefusalOf(event);
    if (licences !== undefined) {
      this.end = { ok: false, reason: 'licences', detail: licences.detail, offer: offerOf(licences.agreement) };
      return true;
    }
    if (event.type === 'member') this.member = event.name;
    if (event.type === 'phase') return this.phase(event.phase);
    if (event.type === 'run') this.end = { ok: true, run: runStateOf(event.run) };
    if (event.type === 'error')
      this.end = event.reason === 'partly_up' ? refused('partly-up', event.detail) : refused('failed', event.detail);
    return this.end !== undefined;
  }

  private phase(phase: string): boolean {
    // A team's launch says its own steps before it names a member (the model ladder chosen for the whole team,
    // `model_ladder`, ladder-resolution.ts), then each member's phases after its name. A phase before any member is the
    // team's and goes on: it is told to no member, so `progress` is not given it. (Taken for a broken stream until
    // 2026-12-19, it failed every start of a team with a ladder that a page asked for by itself: Chat's.)
    if (this.member !== undefined) this.progress?.({ member: this.member, phase });
    return false;
  }
}

/**
 * The refusal of a key that ended: the daemon's line, and the failure in 5.11's form that asks the person to open the
 * page again. It is told so on every call, never as a failure that a repeat could mend: the same key would meet the same end.
 */
function signedOut(error: PortalFailure): Refusal {
  const line = error.line.trim();
  return {
    ok: false,
    reason: 'failed',
    detail: line,
    failure: { code: 'unauthenticated', message: line, retryable: false },
  };
}

/**
 * The refusal of a `say` whose read of the run failed (R231): the say's own request was never made, so the refusal says
 * in words that the message was not sent and carries the failure `not_sent` (design 5.11's form; nothing ran, so trying
 * again is right), which the page reads as a send that did not go and never as an answer that was lost. A key that ended
 * stays as `signedOut` made it: that is a page to open again, and a repeat of the same key would meet the same end.
 */
function notSent(read: Refusal): Refusal {
  if ('failure' in read && read.failure?.code === 'unauthenticated') return read;
  const message = `the message was not sent: ${read.detail}`;
  return { ok: false, reason: 'failed', detail: message, failure: { code: 'not_sent', message, retryable: true } };
}

/** The refusal each reason a prompt was not sent is given as: the reasons a page can act on have a refusal of their own. */
const REFUSAL_OF_NOT_SENT: Readonly<Record<NotSentReason, 'partly-up' | 'timeout' | 'refused' | 'failed'>> = {
  switch_off: 'failed',
  licences: 'failed',
  module_off: 'failed',
  no_memory: 'failed',
  too_many: 'refused',
  partly_up: 'partly-up',
  stopped: 'failed',
  timeout: 'timeout',
  failed: 'failed',
};

/**
 * The stream of a `say` folded (`POST /v1/conversations`): its end is the message posted, or why it was not. With
 * `start: true` the events of the team's start come first, each wrapped as `start`: they are `onStart`'s steps, and a
 * licence's refusal among them is the agreement a `licences` refusal carries, as `launch`'s does (chat step 10, R45).
 */
class SaidReader {
  posted = false;
  failure: Refusal | undefined;
  private readonly start: LaunchReader;

  constructor(onStart: ((step: LaunchStep) => void) | undefined) {
    this.start = new LaunchReader(onStart);
  }

  /** True once the stream has said how the send ended. */
  read(event: StartedConversationEvent): boolean {
    if (event.type === 'start') this.start.read(event.event);
    if (event.type === 'posted') this.posted = true;
    if (event.type === 'error') this.failure = refused('failed', event.detail);
    if (event.type === 'not_sent') this.failure = this.notSent(event.reason, event.detail);
    return this.posted || this.failure !== undefined;
  }

  private notSent(reason: NotSentReason, detail: string): Refusal {
    const offered = this.start.end;
    if (reason === 'licences' && offered !== undefined && !offered.ok && offered.reason === 'licences')
      return { ...offered, detail, notSent: reason };
    return { ok: false, reason: REFUSAL_OF_NOT_SENT[reason], detail, notSent: reason };
  }
}

/** The refusal a 400, 404 or 409 of `POST /v1/conversations` is: an upload the server no longer keeps, or the daemon's words. */
function sayRefusal(text: string): Refusal {
  const refusal = parseRefusal(text);
  if (refusal.reason === 'upload_gone')
    return refused('upload-gone', 'The server no longer keeps that image. Attach it again.');
  return refused('refused', refusal.error ?? text);
}

/** What a run on a channel other than the application's own is refused with. */
export const OTHER_CHANNEL = 'the server named another channel';

/**
 * A run is the application's only on its own channel, `app-<slug>` (R87): one the server names on any other is
 * refused, so the page never watches, says to or stops a channel that is not its own.
 */
function onOwnChannel<T extends { readonly run: RunState }>(app: string, done: Done<T>): Done<T> {
  return done.ok && done.run.channel !== `app-${app}` ? refused('refused', OTHER_CHANNEL) : done;
}

// ---------------------------------------------------------------------------------------------------------------------
// `api.call` (contract 1.5; docs/plans/chat.md step 9, design 5.6, R36, R40, R41)

/**
 * A path segment of an application's API as the page allows it: one or more characters an address's path may hold
 * (RFC 3986's `pchar`), a percent only as an escape. No `/`, `?`, `#`, `\`, space, control character or letter beyond
 * ASCII: the page's caller escapes what it names, so the address that is built is the one that was meant.
 */
const API_SEGMENT = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})+$/;

/** A segment that an address's resolution reads as `.` or `..`, spelled any way: `%2e` is a dot. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** A position of a stream: 1 to 128 printable ASCII characters, as the daemon takes the header `last-event-id`. */
const POSITION = /^[\x20-\x7e]{1,128}$/;

/** What is wrong with `path` as the path of a call under an application's API, or undefined. Never quotes the path. */
function pathProblem(path: string): string | undefined {
  if (!path.startsWith('/')) return '/path: must begin with /';
  if (path === '/') return undefined;
  for (const segment of path.slice(1).split('/')) {
    if (!API_SEGMENT.test(segment))
      return '/path: a segment is empty or holds a character that an address needs escaped';
    if (DOT_SEGMENT.test(segment)) return '/path: a segment is . or ..';
  }
  return undefined;
}

const badRequest = (message: string): ApiFailure => ({ code: 'bad_request', message, retryable: false });

/** A refusal the page itself made before sending anything: design 5.11's failure beside the words. */
function refusedWith(failure: ApiFailure): Refusal {
  return { ok: false, reason: 'refused', detail: failure.message, failure };
}

/** How a failure of the daemon's is told to the page: a timeout is one, a call that began and failed is `failed`. */
function reasonOf(failure: ApiFailure): 'refused' | 'failed' | 'timeout' {
  if (failure.code === 'timeout') return 'timeout';
  return failure.code === 'api_failed' || failure.code === 'agent_left' ? 'failed' : 'refused';
}

/** Design 5.11's failure out of `value`, its four fields and no other; undefined for anything that is not one. */
function failureOf(value: unknown): ApiFailure | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { code, message, retryable, retryAfterMs } = value as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  if (retryAfterMs === undefined) return { code, message, retryable };
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return undefined;
  // A wait of a minute at most, whatever the daemon handed on (R44): a page's timer is never set to a time a container chose.
  return { code, message, retryable, retryAfterMs: Math.min(retryAfterMs, API_RETRY_AFTER_MAX_MS) };
}

/** The body of a call as the text it is sent as (none for no body), or the failure the page is given and nothing is sent. */
function encodedBody(body: unknown): { readonly text: string | undefined } | { readonly failure: ApiFailure } {
  if (body === undefined) return { text: undefined };
  // A function or a symbol has no JSON (`stringify` would answer undefined, never text), nor a cycle or a bigint.
  if (typeof body === 'function' || typeof body === 'symbol') return { failure: badRequest('/body: is not JSON') };
  let text: string;
  try {
    text = JSON.stringify(body);
  } catch (error) {
    return { failure: badRequest(`/body: is not JSON (${nameOf(error)})`) };
  }
  if (new TextEncoder().encode(text).length > API_REQUEST_MAX_BYTES)
    return {
      failure: {
        code: 'too_large',
        message: `/body: holds more than ${String(API_REQUEST_MAX_BYTES)} bytes`,
        retryable: false,
      },
    };
  return { text };
}

/** The failure of a refusal the daemon gave before a stream, from the text of its answer: undefined when it is none. */
function failureOfText(text: string): ApiFailure | undefined {
  try {
    return failureOf(JSON.parse(text));
  } catch {
    // A body that is no JSON is no failure; the caller ends the stream saying so.
    return undefined;
  }
}

/** The statuses the daemon answers a stream with before it is one (R36), each a refusal of design 5.11's form. */
const STREAM_REFUSALS = [400, 403, 404, 409, 413, 429, 500, 502, 503, 504] as const;

/** One frame of a stream the daemon wrote (R36). */
type StreamFrame =
  | { readonly type: 'event'; readonly at: string; readonly event: unknown }
  | { readonly type: 'reset'; readonly at: string }
  | { readonly type: 'end'; readonly failure?: unknown };

/** The frame `raw` is, or undefined for one of a kind this host does not know (a later daemon's), which it skips. */
function frameOf(raw: unknown): StreamFrame | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { type, at, event, failure } = raw as Record<string, unknown>;
  if (type === 'end') return { type, failure };
  if (typeof at !== 'string') return undefined;
  if (type === 'event') return { type, at, event };
  return type === 'reset' ? { type, at } : undefined;
}

/** What one connection of a stream came to, and so what the stream does next. */
type Round =
  | { readonly next: 'closed' }
  | { readonly next: 'again'; readonly waitMs: number }
  | { readonly next: 'stop'; readonly failure: ApiFailure };

/** A throw out of the page's own `onEvent`, carried through the host so the host can tell it from a defect of its own. */
class PageThrew extends Error {
  constructor(readonly thrown: unknown) {
    super('the page threw');
    this.name = 'PageThrew';
  }
}

/** One stream's state, held by its closures and by nothing else: no timer, request or listener outlives `closed`. */
interface StreamState {
  closed: boolean;
  /** The last position handed to `onEvent` once it had returned, or the one the page gave. */
  position: string | undefined;
  /** The connection now open. */
  round: AbortController | undefined;
  /** The wait before the next connection, while there is one, and what ends it early. */
  wait: { readonly timer: unknown; readonly wake: () => void } | undefined;
}

/** The host's `api` (1.5): the page's calls to its application's API, and its streams, kept by the host. */
class HostApi implements ApplicationApi {
  /** `/v1/apps/<slug>/api`: where every address of this host's API begins, and all that a report of it names. */
  private readonly prefix: string;

  constructor(
    private readonly props: LocalHostProps,
    /** `LocalHost`'s own account of a failure: reported as the portal reports, and the refusal for the page. */
    private readonly failed: (error: unknown) => Promise<Refusal>,
  ) {
    this.prefix = `${Routes.apps}/${props.app}/api`;
  }

  /** The address of `path` under the API, its `query` appended as text. */
  private address(path: string, query: Readonly<Record<string, string>> | undefined): string {
    const text = query === undefined ? '' : new URLSearchParams(query).toString();
    const suffix = text === '' ? '' : `?${text}`;
    return `${this.prefix}${path}${suffix}`;
  }

  /**
   * The address a call or a stream goes to, or the failure the page is given instead and nothing is sent: a path that is
   * no text or leaves the API, a position that is none (`bad_request`), an address longer than the server takes
   * (`too_large`, M3).
   */
  private target(
    path: unknown,
    query: Readonly<Record<string, string>> | undefined,
    after?: string,
  ): { readonly address: string } | { readonly failure: ApiFailure } {
    if (typeof path !== 'string') return { failure: badRequest('/path: must be text') };
    const problem = pathProblem(path);
    if (problem !== undefined) return { failure: badRequest(problem) };
    if (after !== undefined && !POSITION.test(after))
      return { failure: badRequest('/after: is not 1 to 128 printable ASCII characters') };
    const address = this.address(path, query);
    if (address.length > API_ADDRESS_MAX_BYTES)
      return {
        failure: {
          code: 'too_large',
          message: `/path: the address holds more than ${String(API_ADDRESS_MAX_BYTES)} bytes`,
          retryable: false,
        },
      };
    return { address };
  }

  /** One call: the application's own answer as a success, whatever its status, the daemon's marked failure as a refusal. */
  private async call(
    method: string,
    path: unknown,
    options: {
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ): Promise<Done<{ readonly status: number; readonly body: unknown }>> {
    if (!isApiMethod(method)) return refusedWith(badRequest('/method: must be GET, POST, PATCH or DELETE'));
    const target = this.target(path, options.query);
    if ('failure' in target) return refusedWith(target.failure);
    const encoded = encodedBody(options.body);
    if ('failure' in encoded) return refusedWith(encoded.failure);
    const { text } = encoded;
    const cancelled = refused('refused', 'cancelled');
    if (options.signal?.aborted === true) return cancelled;
    let answer: Awaited<ReturnType<DaemonClient['apiCall']>>;
    try {
      answer = await this.props.client.apiCall(method, target.address, {
        ...(text === undefined ? {} : { body: text }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      return this.failed(error);
    }
    if (answer === 'aborted') return cancelled;
    if (!answer.marked) return { ok: true, status: answer.status, body: answer.body };
    const failure = failureOf(answer.body);
    if (failure === undefined) throw new Error('the daemon marked an answer as its failure that is none');
    return { ok: false, reason: reasonOf(failure), detail: failure.message, failure };
  }

  async describe(): Promise<Done<{ readonly document: unknown }>> {
    const done = await this.call('GET', '/openapi.json', {});
    if (!done.ok) return done;
    // The document is the daemon's own copy: it answers 200 or fails marked, and nothing of a container's is it. An
    // unmarked answer of any other status is a failure of the call, told to the page as one and never thrown at it.
    if (done.status !== OK) {
      const failure: ApiFailure = {
        code: 'api_failed',
        message: `the daemon answered the API's document with HTTP ${String(done.status)}`,
        retryable: false,
      };
      return { ok: false, reason: 'failed', detail: failure.message, failure };
    }
    return { ok: true, document: done.body };
  }

  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: {
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Done<{ readonly status: number; readonly body: unknown }>> {
    return this.call(method, path, options);
  }

  stream(
    path: string,
    options: {
      readonly query?: Readonly<Record<string, string>>;
      readonly after?: string;
      readonly signal?: AbortSignal;
    },
    onEvent: (event: ApiStreamEvent) => void,
    onEnd?: (failure: ApiFailure) => void,
  ): () => void {
    const state: StreamState = { closed: false, position: options.after, round: undefined, wait: undefined };
    /** Ends the stream wherever it is: the request, the wait's timer and the signal's listener all let go. */
    const close = (): void => {
      if (state.closed) return;
      state.closed = true;
      options.signal?.removeEventListener('abort', close);
      state.round?.abort();
      if (state.wait !== undefined) {
        this.props.clearTimeout(state.wait.timer);
        state.wait.wake();
        state.wait = undefined;
      }
    };
    if (options.signal?.aborted === true) {
      state.closed = true;
      return close;
    }
    options.signal?.addEventListener('abort', close, { once: true });
    /** Stops for good: closed first, so nothing is left whatever `onEnd` does, then told once. */
    const stop = (failure: ApiFailure): void => {
      if (state.closed) return;
      close();
      onEnd?.(failure);
    };
    const target = this.target(path, options.query, options.after);
    if ('failure' in target) {
      const { failure } = target;
      // Told after the caller holds the function that closes it, and not at all when it was closed meanwhile.
      void Promise.resolve().then(() => {
        stop(failure);
      });
      return close;
    }
    void this.keep(state, target.address, onEvent, close, stop);
    return close;
  }

  /**
   * Keeps the stream: one connection after another, each with the last position handed over, until it is closed or
   * stops for good. A throw out of `onEvent` or `onEnd` (the page's own) ends everything first and then surfaces, an
   * unhandled rejection as the watch's listener's is.
   */
  private async keep(
    state: StreamState,
    address: string,
    onEvent: (event: ApiStreamEvent) => void,
    close: () => void,
    stop: (failure: ApiFailure) => void,
  ): Promise<void> {
    // Read through a call: `close` sets it from elsewhere while a connection is awaited, which the checker cannot see.
    const closed = (): boolean => state.closed;
    try {
      while (!closed()) {
        const round = await this.connection(state, address, onEvent);
        // Closed while the failure was being reported: nothing more is set, asked or told.
        if (closed()) return;
        if (round.next === 'stop') stop(round.failure);
        else if (round.next === 'again') await this.waited(state, round.waitMs);
      }
    } catch (error) {
      // The page's own throw ends everything and surfaces, with no word to the page: it knows. Any other is a defect of this
      // host's or its client's: the page is told its stream is over, and the defect surfaces all the same.
      if (error instanceof PageThrew) {
        close();
        throw error.thrown;
      }
      try {
        stop({ code: 'api_failed', message: `the stream ended on a defect (${nameOf(error)})`, retryable: false });
      } catch (thrown) {
        throw new AggregateError([error, thrown], 'the stream ended on a defect, and its page threw when told', {
          cause: thrown,
        });
      }
      throw error;
    }
  }

  /** The time before the stream asks again: the host's own wait, and at least what the daemon asked for. */
  private static waitOf(failure: ApiFailure | undefined): number {
    return Math.max(WATCH_RETRY_MS, failure?.retryAfterMs ?? 0);
  }

  /** Waits `ms` on the page's timer, which `close` lets go, and wakes at once when it does. */
  private waited(state: StreamState, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.props.setTimeout(() => {
        state.wait = undefined;
        resolve();
      }, ms);
      state.wait = { timer, wake: resolve };
    });
  }

  /** One connection: opened with the last position, read until it ends, and what the stream does after it. */
  private async connection(
    state: StreamState,
    address: string,
    onEvent: (event: ApiStreamEvent) => void,
  ): Promise<Round> {
    const round = new AbortController();
    state.round = round;
    // Set by the stream's handler, read once it ends.
    const read: {
      end: { readonly failure: ApiFailure | undefined } | undefined;
      threw: { readonly error: unknown } | undefined;
    } = {
      end: undefined,
      threw: undefined,
    };
    let outcome: Awaited<ReturnType<DaemonClient['stream']>>;
    try {
      outcome = await this.props.client.stream(
        address,
        { method: 'GET', ...(state.position === undefined ? {} : { headers: { 'last-event-id': state.position } }) },
        (raw) => {
          // The rest of a chunk the stream was closed in the middle of is nothing to the page.
          if (state.closed) return true;
          const frame = frameOf(raw);
          if (frame === undefined) return false;
          if (frame.type === 'end') {
            const given = frame.failure === undefined ? undefined : failureOf(frame.failure);
            read.end = {
              failure:
                frame.failure !== undefined && given === undefined
                  ? {
                      code: 'api_failed',
                      message: 'the daemon ended the stream with a failure in no known form',
                      retryable: false,
                    }
                  : given,
            };
            return true;
          }
          try {
            onEvent(frame.type === 'event' ? { at: frame.at, event: frame.event } : { at: frame.at, reset: true });
          } catch (error) {
            read.threw = { error };
            return true;
          }
          // Only now: a position the page has not been handed is never the one a new connection asks from.
          state.position = frame.at;
          return state.closed;
        },
        round.signal,
        STREAM_REFUSALS,
      );
    } catch (error) {
      return this.dropped(error);
    }
    if (read.threw !== undefined) throw new PageThrew(read.threw.error);
    if (state.closed) return { next: 'closed' };
    if (typeof outcome === 'object') return this.refused(outcome);
    if (read.end?.failure !== undefined) {
      // `unauthenticated` is only ever the daemon's (R43), and an end with it is a key that ended in the middle of the stream:
      // a dropped connection, asked again after the usual wait, and the marked 401 of that asking is what says the key is gone.
      if (read.end.failure.code === 'unauthenticated') return { next: 'again', waitMs: WATCH_RETRY_MS };
      return read.end.failure.retryable
        ? { next: 'again', waitMs: HostApi.waitOf(read.end.failure) }
        : { next: 'stop', failure: read.end.failure };
    }
    // The agent ended it with no failure, or the connection dropped: both are asked again, as the watch's is.
    return { next: 'again', waitMs: WATCH_RETRY_MS };
  }

  /** What the stream does after a connection that failed to be made or kept: a key that ended stops it, the rest ask again. */
  private async dropped(error: unknown): Promise<Round> {
    if (error instanceof PortalFailure && error.kind === 'unauthorized')
      return { next: 'stop', failure: { code: 'unauthenticated', message: error.line.trim(), retryable: false } };
    if (error instanceof SseProtocolError) {
      // A line the daemon wrote that this page cannot read (data that is not JSON, among them) is a defect, which asking
      // again would meet again: the stream ends `api_failed`, not retryable (R122, as the website's host ends it). Reported by
      // its path and the kind of error alone, never the line, which can quote the application's data.
      await this.props.client.report('stream_cut', detailOf({ path: this.prefix, errorName: nameOf(error) }));
      return {
        next: 'stop',
        failure: {
          code: 'api_failed',
          message: `the stream held a line this page cannot read (${nameOf(error)})`,
          retryable: false,
        },
      };
    }
    const refusal = await this.failed(error);
    // A status the daemon does not answer a stream with is no trouble to wait out: it would only be asked again.
    if (error instanceof PortalFailure && error.reason === 'bad_status')
      return { next: 'stop', failure: { code: 'api_failed', message: refusal.detail, retryable: false } };
    return { next: 'again', waitMs: WATCH_RETRY_MS };
  }

  /** What the stream does after the daemon refused it before it began: by the refusal's failure, or at an end if none. */
  private async refused(answer: { readonly status: number; readonly text: string }): Promise<Round> {
    const failure = failureOfText(answer.text);
    if (failure === undefined) {
      await this.props.client.report('bad_status', detailOf({ path: this.prefix, status: answer.status }));
      return {
        next: 'stop',
        failure: {
          code: 'api_failed',
          message: `the daemon answered the stream with HTTP ${String(answer.status)} and no failure`,
          retryable: false,
        },
      };
    }
    return failure.retryable ? { next: 'again', waitMs: HostApi.waitOf(failure) } : { next: 'stop', failure };
  }
}

/**
 * `modules.setup` (contract 1.6; docs/plans/chat.md, "Capabilities"): the application's capabilities through the daemon's
 * loopback routes, under the page's key. A secret is sent once, in the body of the POST, and kept nowhere here.
 */
class HostModules implements ModuleSetupApi {
  constructor(
    private readonly props: LocalHostProps,
    private readonly failed: (error: unknown) => Promise<Refusal>,
  ) {}

  private path(route: string): string {
    return `${route}?${new URLSearchParams({ app: this.props.app }).toString()}`;
  }

  /** A refusal of the routes' own (a 400, 403, 404, 409 or 429), in its words; `status` names one that has none. */
  private static refusal(body: unknown, status: number): Refusal {
    const error =
      typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `the server answered HTTP ${String(status)}`;
    return refused('refused', error);
  }

  async state(): Promise<Done<{ readonly owner: boolean; readonly capabilities: readonly CapabilityState[] }>> {
    try {
      const answer = await this.props.client.json<{ owner: boolean; capabilities: CapabilityState[] }>(
        'GET',
        this.path(Routes.modulesSetup),
      );
      return { ok: true, owner: answer.body.owner, capabilities: answer.body.capabilities };
    } catch (error) {
      return this.failed(error);
    }
  }

  async save(
    capability: string,
    values: Readonly<Record<string, string | number>>,
  ): Promise<Done<{ readonly capability: CapabilityState }>> {
    try {
      const answer = await this.props.client.json<unknown>(
        'POST',
        this.path(Routes.modulesSetup),
        { capability, values },
        [OK, BAD_REQUEST, FORBIDDEN, NOT_FOUND, CONFLICT],
      );
      if (answer.status !== OK) return HostModules.refusal(answer.body, answer.status);
      return { ok: true, capability: answer.body as CapabilityState };
    } catch (error) {
      return this.failed(error);
    }
  }

  async test(capability: string): Promise<Done<{ readonly test: CapabilityTest }>> {
    try {
      const answer = await this.props.client.json<unknown>(
        'POST',
        this.path(Routes.modulesTest),
        { capability },
        [OK, BAD_REQUEST, FORBIDDEN, NOT_FOUND, TOO_MANY],
        MODULE_TEST_WAIT_MS,
      );
      if (answer.status !== OK) return HostModules.refusal(answer.body, answer.status);
      return { ok: true, test: answer.body as CapabilityTest };
    } catch (error) {
      return this.failed(error);
    }
  }
}

export class LocalHost implements ApplicationHost {
  /** What this host states: the page's contract, but no minor the server it talks to does not speak (1.7's `timeZone`). */
  readonly contract: { readonly major: number; readonly minor: number };
  readonly capabilities: readonly Capability[];
  readonly place = 'local';
  /** No largest file (2026-12-07): the daemon takes an upload of any size its VM's disk can hold. */
  readonly attachMaxBytes = Number.POSITIVE_INFINITY;
  readonly user: string;
  /** Contract 1.5: the calls of an application with an API, present only where the capability is stated. */
  readonly api?: ApplicationApi;
  /** Contract 1.6: the application's optional modules, present only where the capability is stated. */
  readonly modules?: ModuleSetupApi;

  constructor(private readonly props: LocalHostProps) {
    this.contract = { major: CONTRACT.major, minor: Math.min(CONTRACT.minor, props.serverMinor) };
    this.capabilities = [...props.capabilities];
    this.user = props.user;
    if (props.capabilities.includes('api.call')) this.api = new HostApi(props, (error) => this.failed(error));
    if (props.capabilities.includes('modules.setup'))
      this.modules = new HostModules(props, (error) => this.failed(error));
  }

  /**
   * A failure a request met, as the page's refusal: a key that ended asks to be opened again, on every call; the rest are
   * reported to the daemon when the portal would report them.
   */
  private async failed(error: unknown): Promise<Refusal> {
    if (!(error instanceof PortalFailure)) throw error;
    if (error.kind === 'unauthorized') return signedOut(error);
    if (error.kind === 'report' && error.reason !== undefined && error.detail !== undefined)
      await this.props.client.report(error.reason, error.detail);
    return refused(error.reason === 'timeout' ? 'timeout' : 'failed', error.line.trim());
  }

  /** The capability's refusal when this host does not have it. */
  private lacks(capability: Capability): Refusal | undefined {
    return this.capabilities.includes(capability)
      ? undefined
      : refused('no-capability', `this server does not offer ${capability}`);
  }

  /** The run and its history from `GET /v1/apps/run`, or its refusal. */
  private async read(): Promise<Done<{ readonly run: RunState; readonly history: readonly AppHistoryMessage[] }>> {
    try {
      const answer = await this.props.client.getRun(this.props.app);
      if (answer.status !== OK || !('run' in answer.body)) {
        const body = answer.body as { readonly error: string };
        return refused('refused', body.error);
      }
      return onOwnChannel(this.props.app, {
        ok: true,
        run: { ...runStateOf(answer.body.run), ...promptsOf(answer.body.prompts) },
        history: answer.body.history,
      });
    } catch (error) {
      return this.failed(error);
    }
  }

  async run(): Promise<Done<{ readonly run: RunState }>> {
    const read = await this.read();
    return read.ok ? { ok: true, run: read.run } : read;
  }

  async launch(progress?: (step: LaunchStep) => void): Promise<Done<{ readonly run: RunState }>> {
    const lacking = this.lacks('run.launch');
    if (lacking !== undefined) return lacking;
    const reader = new LaunchReader(progress);
    try {
      const outcome = await this.props.client.postRun(this.props.app, (event) => reader.read(event));
      if (typeof outcome === 'object') return refused('refused', parseRefusal(outcome.text).error ?? outcome.text);
      return onOwnChannel(
        this.props.app,
        reader.end ?? refused('failed', 'the launch stream ended before the team was up'),
      );
    } catch (error) {
      return this.failed(error);
    }
  }

  async agree(offer: AgreementOffer): Promise<Done<object>> {
    const lacking = this.lacks('licences.agree');
    if (lacking !== undefined) return lacking;
    const body: LicencesRequest = { how: 'portal', agreement: offer.token as DaemonOffer };
    try {
      const answer = await this.props.client.json<{ readonly error?: string }>('POST', Routes.licences, body, [
        OK,
        CONFLICT,
      ]);
      if (answer.status === OK) return { ok: true };
      return refused('refused', answer.body.error ?? 'the agreement was refused');
    } catch (error) {
      return this.failed(error);
    }
  }

  watch(listener: (event: RunEvent) => void): () => void {
    const controller = new AbortController();
    void this.watchOnce(listener, controller.signal);
    return () => {
      controller.abort();
    };
  }

  /**
   * One round of the watch: the live stream opened first and held, the history read and given, each marked, then the
   * held events whose message the history did not hold, then live ones. When the stream ends it says `gap` and, after
   * WATCH_RETRY_MS, starts again; a failure the page cannot mend (a refused credential, a stopping daemon) ends it with
   * an `error`, and so does a history that cannot be read: the live stream is then let go, never left open and never
   * left unheard, and the failure is shown once and not retried.
   */
  private async watchOnce(listener: (event: RunEvent) => void, signal: AbortSignal): Promise<void> {
    const held: RunEvent[] = [];
    // A property, not a `let`: set once the history is given, read by the stream's handler before and after.
    const seen: { replayed: Set<string> | undefined } = { replayed: undefined };
    const give = (event: RunEvent): void => {
      if (seen.replayed === undefined) held.push(event);
      else if (!(event.type === 'message' && seen.replayed.has(event.id))) listener(event);
    };
    // This round's own end, which the watch's ends too: the round lets its stream go when its history fails.
    const round = new AbortController();
    const stop = (): void => {
      round.abort();
    };
    signal.addEventListener('abort', stop, { once: true });
    const query = new URLSearchParams({ name: `app-${this.props.app}` }).toString();
    const live = this.props.client.stream(
      `${Routes.channel}?${query}`,
      { method: 'GET' },
      (raw) => {
        const event = watchEventOf(raw as WatchEvent);
        if (event !== undefined) give(event);
        return false;
      },
      round.signal,
    );
    // The stream may be refused before the history has been read, and nothing awaits it until then: that refusal is no
    // unhandled rejection. It is held in `live`, and told by `followed` as any refusal of the stream is, or by `heard`.
    void live.catch(() => undefined);
    try {
      const read = await this.read();
      if (signal.aborted) {
        await this.heard(live);
        return;
      }
      if (!read.ok) {
        listener({ type: 'error', reason: read.reason, detail: read.detail });
        round.abort();
        await this.heard(live);
        return;
      }
      const history = read.history.map(historyEvent).filter((e): e is MessageEvent => e !== undefined);
      history.forEach(listener);
      seen.replayed = new Set(history.map((e) => e.id));
      held.forEach(give);
      await this.followed(live, listener, signal);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /**
   * The end of a live stream the round let go: its failure is the one already shown when its history failed (a refused
   * credential fails both), so it is not shown again; a failure the daemon is told of (the portal's rule) still is.
   */
  private async heard(live: ReturnType<DaemonClient['stream']>): Promise<void> {
    try {
      await live;
    } catch (error) {
      await this.failed(error);
    }
  }

  /** The end of the watch's live stream: aborted, ended (a gap and a retry), or failed. */
  private async followed(
    live: ReturnType<DaemonClient['stream']>,
    listener: (event: RunEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let outcome: Awaited<typeof live>;
    try {
      outcome = await live;
    } catch (error) {
      const failure = await this.failed(error);
      if (signal.aborted) return;
      if (error instanceof PortalFailure && error.kind !== 'report') {
        listener({ type: 'error', reason: failure.reason, detail: failure.detail });
        return;
      }
      outcome = 'ended';
    }
    if (outcome === 'aborted' || signal.aborted) return;
    listener({ type: 'gap' });
    // The wait ends with the watch: a watch the page closes in it leaves no timer, and the next round is never begun. The
    // wait's own end takes the close's listener off, so a watch that retries for hours holds one at a time.
    const fired = new AbortController();
    const timer = this.props.setTimeout(() => {
      fired.abort();
      void this.watchOnce(listener, signal);
    }, WATCH_RETRY_MS);
    signal.addEventListener(
      'abort',
      () => {
        this.props.clearTimeout(timer);
      },
      { once: true, signal: fired.signal },
    );
  }

  /**
   * The run a `say` reads before it asks anything else (R231): whatever goes wrong reading it, the message has not been
   * sent. An answer whose body is no JSON is the one failure `read` throws (a defect of the daemon's, reported by its name
   * as the page's exceptions are); it is refused here as every other failure is, and anything else thrown is let go on.
   */
  private async readForSay(): Promise<Awaited<ReturnType<LocalHost['read']>>> {
    try {
      return await this.read();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await this.props.client.report('exception', detailOf({ errorName: nameOf(error) }));
      return refused('failed', 'the daemon answered the read of the run with text that is not JSON');
    }
  }

  /**
   * Where a `say` goes. With `start: true` (chat step 10) the application's own channel and no one in particular: the
   * team may be stopped, and the daemon posts the prompt to its entry once it is up, so the run is not read. Otherwise
   * the entry the run names, which must be online.
   */
  private async addressed(
    starting: boolean,
  ): Promise<Done<{ readonly channel: string; readonly to: readonly string[] }>> {
    if (starting) return { ok: true, channel: `app-${this.props.app}`, to: [] };
    const read = await this.readForSay();
    if (!read.ok) return notSent(read);
    const entry = read.run.roster.find((m) => m.entry);
    const agent = read.run.agents.find((a) => a.member === entry?.member);
    if (agent === undefined) return refused('refused', `the team's entry is not online on ${read.run.channel}`);
    return { ok: true, channel: read.run.channel, to: [agent.handle] };
  }

  async say(text: string, attached?: Attached, options?: SayOptions): Promise<Done<object>> {
    const lacking = this.lacks('channels.say');
    if (lacking !== undefined) return lacking;
    const starting = options?.start === true;
    const cannotStart = starting ? this.lacks('run.launch') : undefined;
    if (cannotStart !== undefined) return cannotStart;
    const unsayable = sayProblem(options);
    if (unsayable !== undefined) return unsayable;
    const target = await this.addressed(starting);
    if (!target.ok) return target;
    const reader = new SaidReader(options?.onStart);
    try {
      const outcome = await this.props.client.stream(
        Routes.conversations,
        { method: 'POST', body: this.sayBody(text, attached, options, target) },
        (raw) => reader.read(raw as StartedConversationEvent),
        undefined,
        starting ? [BAD_REQUEST, CONFLICT, NOT_FOUND] : [BAD_REQUEST, CONFLICT],
      );
      if (typeof outcome === 'object') return sayRefusal(outcome.text);
    } catch (error) {
      return this.failed(error);
    }
    if (reader.failure !== undefined) return reader.failure;
    return reader.posted ? { ok: true } : refused('failed', 'the message stream ended before the message was posted');
  }

  /** The body of `POST /v1/conversations` for a say: the thread, the key and the upload only when given, `start` only when asked. */
  private sayBody(
    text: string,
    attached: Attached | undefined,
    options: SayOptions | undefined,
    target: { readonly channel: string; readonly to: readonly string[] },
  ): object {
    return {
      channel: target.channel,
      user: this.user,
      ...(target.to[0] === undefined ? {} : { to: target.to[0] }),
      message: text,
      ...(attached === undefined ? {} : { attachments: attached.upload }),
      ...(options?.thread === undefined ? {} : { thread: options.thread }),
      ...(options?.key === undefined ? {} : { key: options.key }),
      ...(options?.start === true ? { start: true } : {}),
      ...this.zoneOf(options),
    };
  }

  /**
   * The `timeZone` of a say (contract 1.7), when it is a string of at most 64 characters and the server speaks 1.7: any other
   * is left out and the send goes on. Passed on unread: the daemon is what checks it, and drops it when it names no zone.
   */
  private zoneOf(options: SayOptions | undefined): { readonly timeZone?: string } {
    const zone: unknown = options?.timeZone;
    if (this.contract.minor < TIME_ZONE_MINOR || typeof zone !== 'string' || zone.length > TIME_ZONE_MAX_CHARS)
      return {};
    return { timeZone: zone };
  }

  async stop(): Promise<Done<object>> {
    const lacking = this.lacks('channels.say');
    if (lacking !== undefined) return lacking;
    let end: Done<object> | undefined;
    try {
      const outcome = await this.props.client.stream(
        Routes.channelStop,
        { method: 'POST', body: { channel: `app-${this.props.app}`, source: 'portal' } },
        (raw) => {
          const event = raw as ChannelStopEvent;
          if (event.type === 'stopped') end = { ok: true };
          if (event.type === 'error') end = refused('failed', event.detail);
          return end !== undefined;
        },
        undefined,
        [NOT_FOUND],
      );
      // Nothing on the channel to stop (the route's 404): the team is down, which is what was asked.
      if (typeof outcome === 'object') return { ok: true };
    } catch (error) {
      return this.failed(error);
    }
    return end ?? refused('failed', 'the stop stream ended before the team was stopped');
  }

  /**
   * `files.attach` (R79): the channel's space, then one upload. `progress` is told 0 of the total at the start and the
   * whole once the daemon answers: a page's fetch cannot report how much of a request body has left, so nothing between
   * is known here. `signal` ends the space's stream or the upload, and the attach resolves `cancelled`.
   */
  async attach(
    file: Blob,
    name: string,
    progress?: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<Done<{ readonly attached: Attached }>> {
    const lacking = this.lacks('files.attach');
    if (lacking !== undefined) return lacking;
    const cancelled = refused('refused', 'cancelled');
    // Read through a call: the type checker would otherwise keep the first check's narrowing past the awaits.
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return cancelled;
    const lines: string[] = [];
    const keep = (line: string): void => {
      lines.push(line.trim());
    };
    progress?.(0, file.size);
    try {
      const upload = await attachFiles({
        client: this.props.client,
        request: { channel: `app-${this.props.app}`, user: this.user, message: name },
        files: [new File([file], name)],
        out: { stdout: keep, stderr: keep, progress: () => undefined },
        ...(signal === undefined ? {} : { signal }),
      });
      if (aborted()) return cancelled;
      if (upload instanceof LicencesRefused)
        return {
          ok: false,
          reason: 'licences',
          detail: upload.refusal.detail,
          offer: offerOf(upload.refusal.agreement),
        };
      if (upload === 'failed') return refused('refused', lines.join(' ') || 'the file was refused');
      progress?.(file.size, file.size);
      return { ok: true, attached: { upload, name, reusable: true } };
    } catch (error) {
      if (aborted()) return cancelled;
      return this.failed(error);
    }
  }

  async show(image: HTMLImageElement, file: FileRef): Promise<Shown> {
    if (!this.capabilities.includes('files.view')) return 'gone';
    // A file the local server returned always carries its id; one without it is not this server's.
    if (file.id === undefined) return 'gone';
    try {
      const answer = await this.props.client.download({ id: file.id, size: file.size, sha256: file.sha256 });
      if (!answer.ok) {
        if (answer.report !== undefined) await this.props.client.report(answer.report.reason, answer.report.detail);
        return 'gone';
      }
      image.src = this.props.objectUrl(answer.blob);
      return 'shown';
    } catch (error) {
      await this.failed(error);
      return 'gone';
    }
  }

  /** Contract 1.1's `save` (R112): the file from the daemon's file route, checked as `show`'s is, saved by its name. */
  async save(file: FileRef): Promise<Done<object>> {
    const lacking = this.lacks('files.view');
    if (lacking !== undefined) return lacking;
    if (file.id === undefined) return refused('refused', 'the file is not this server’s');
    try {
      const answer = await this.props.client.download({ id: file.id, size: file.size, sha256: file.sha256 });
      if (!answer.ok) {
        if (answer.report !== undefined) await this.props.client.report(answer.report.reason, answer.report.detail);
        return refused('refused', 'the server no longer has this file');
      }
      this.props.saveBlob(answer.blob, file.name);
      return { ok: true };
    } catch (error) {
      return this.failed(error);
    }
  }
}

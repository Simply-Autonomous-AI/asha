// Cloud Connect 6's inference handler on the host (the web plan cloud-connect-inference.md, "What an inference session
// carries"; R40, R41, R45–R47; build notes "The handler (step 5)"). HostSessions hands it every inference session and
// every inference kind the connector sends (relay-sessions.ts's InferenceHook). For each request it puts the body back
// together from `inf_req` and its `inf_part` pieces, checks it, and serves a chat through `serveChatCompletion`, the
// function the agent route uses, over `AgentSupervisor.remoteChatCall`. The answer is written into the request's own
// buffer, and one timer a session, every 250 ms, packs one `inf_out` from the buffers in turn: so a session sends at most
// four frames a second whatever the number of requests in flight (plan review finding 6).
//
// It holds at most `max` requests across every session (R38), answering one more 429 `busy` at once, nothing held
// waiting. A request silent for 10 s gets a keep-alive item, so a non-streamed answer that takes minutes still shows life
// (finding 9). A keep-alive may go before the request's head: a non-streamed answer's status is known only at its end.
// More than 262,144 bytes waiting unsent end the request `overrun`, its call aborted. `inf_cancel`, and the session's
// close, abort the call at once through the `closed` signal the agent route uses (R47).
//
// One log line a request, `cloud.inference_request`, with only R41's fields: no text of a request or an answer, and no
// model id the caller named that is not on the allowed list (it could be any text), reaches any log.

import { AgentRequestInvalid, type ChatCall } from '../agents/index.js';
import type { Logger } from '../log.js';
import type { CallOutput, ChatStats } from '../model-gateway/index.js';
import { OpenAiRequestInvalid, errorBody, sseData } from '../model-gateway/openai.js';
import { serveChatCompletion, type ChatAnswer, type ChatBounds, type ChatCaller } from '../model-gateway/serve.js';
import { inferenceFrameBytes, type InferenceItem, type InferenceTabFrame } from './inference-frames.js';
import type { InferenceState } from './inference-settings.js';
import type { InferenceHook, InferenceSession } from './relay-sessions.js';
import type { RelayClock } from './relay-socket.js';

/** One `inf_out` a session at most this often (R46). */
const PACK_EVERY_MS = 250;
/** The most bytes of an `inf_out`'s UTF-8 JSON (R46). */
const OUT_BYTES = 16_384;
/** The most items one `inf_out` carries (inference-frames.ts). */
const MAX_ITEMS = 16;
/** A request in flight gets at least one item this often (R46). */
const KEEP_ALIVE_MS = 10_000;
/** More than this many bytes of a request's answer waiting unsent end it `overrun` (R46). */
const MAX_WAITING_BYTES = 262_144;
/** How long a request waits for its pieces (the handler's build note). */
const PARTS_WAIT_MS = 30_000;
/** A session's id in the log line: its first 8 characters (R41). */
const SID_SHOWN = 8;
/** The status of an answer cut short by `overrun` before its head went: the link to the caller could not keep up. */
const OVERRUN_STATUS = 502;
const STATUS_BAD_REQUEST = 400;
const STATUS_NOT_FOUND = 404;
const STATUS_BUSY = 429;
const STATUS_FAILED = 500;
/** What a text field adds to an item's JSON beyond its escaped text: `,"text":""`. */
const TEXT_FIELD_BYTES = Buffer.byteLength(',"text":""');
const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

/** `AgentSupervisor.remoteChatCall`. */
export type RemoteChat = (
  modelId: string,
  body: unknown,
  closed: AbortSignal,
  onOutput?: (output: CallOutput, call: string) => void,
  reasoningDropped?: number,
) => Promise<ChatCall>;

export interface InferenceDeps {
  /** The time, and one-shot timers: a request's wait for its pieces. */
  readonly clock: RelayClock;
  /** Runs `tick` every `ms` until the returned stop is called: each session's packing, and the stream's waits. */
  readonly every: (ms: number, tick: () => void) => () => void;
  /** What remote inference is at the machine now: its allowed models and `max` (R38). */
  readonly state: () => InferenceState;
  /** `AgentSupervisor.remoteChatCall` (R40). */
  readonly call: RemoteChat;
  /** `AgentSupervisor.remoteChatBounds`: the model's catalogue entry's bounds (R40). */
  readonly bounds: (modelId: string) => Promise<ChatBounds>;
  readonly logger: Logger;
}

interface Head {
  readonly status: number;
  readonly stream: boolean;
  readonly noRetry?: true;
}

/** One request of a session, from its `inf_req` until its end item has gone or it was cancelled. */
interface Request {
  readonly id: string;
  readonly startedAt: number;
  readonly abort: AbortController;
  /** `assembling` until every piece has come; `answering` once acted on; `done` once nothing more may be written. */
  phase: 'assembling' | 'answering' | 'done';
  readonly pieces: Buffer[];
  readonly parts: number;
  readonly op: 'chat' | 'models';
  cancelWait: (() => void) | undefined;
  /** The allowed model it names, for the log line; null for any other. */
  model: string | null;
  /** The head, once known; whether it has gone. */
  head: Head | undefined;
  headSent: boolean;
  /** The answer's text not yet sent, and its UTF-8 bytes. */
  text: string;
  waiting: number;
  /** Whether the answer has ended: its end item goes once every byte before it has. */
  ended: boolean;
  /** The next item's `n`, and when its last item left. */
  n: number;
  lastItemAt: number;
  bytesIn: number;
  bytesOut: number;
  stats: ChatStats | undefined;
  /** Whether its model call is still running: its place is held until it has settled (R38). */
  running: boolean;
  /** Whether it is out of its session's map: its end sent, or cancelled. */
  removed: boolean;
  released: boolean;
}

interface Live {
  readonly session: InferenceSession;
  readonly requests: Map<string, Request>;
  readonly stop: () => void;
  /** Where the next frame starts its turn through the requests. */
  turn: number;
}

/** The bytes `text` takes once escaped in JSON, without its quotes. */
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** The most code units of `text` whose escaped JSON fits `room` bytes, never splitting a surrogate pair. */
function fitting(text: string, room: number): number {
  let low = 0;
  let high = Math.min(text.length, room);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (escapedBytes(text.slice(0, middle)) <= room) low = middle;
    else high = middle - 1;
  }
  const last = text.charCodeAt(low - 1);
  return low < text.length && last >= HIGH_SURROGATE_FIRST && last <= HIGH_SURROGATE_LAST ? low - 1 : low;
}

/** Whether a chat body carries an image part in any message (R40: a relayed request may name no file). */
function hasImages(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const messages = (body as Readonly<Record<string, unknown>>)['messages'];
  if (!Array.isArray(messages)) return false;
  return messages.some((message: unknown) => {
    const content =
      typeof message === 'object' && message !== null ? (message as Record<string, unknown>)['content'] : '';
    return (
      Array.isArray(content) &&
      content.some(
        (part: unknown) =>
          typeof part === 'object' && part !== null && (part as Record<string, unknown>)['type'] === 'image_url',
      )
    );
  });
}

/** The request body as JSON, or undefined when it is not. */
function parsed(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** The host's inference relay: every inference session's requests, `max` held across them all (R38, R40, R46). */
export class InferenceRelay implements InferenceHook {
  private readonly live = new Map<string, Live>();
  /** Requests holding a place, across every session (R38). */
  private held = 0;
  /** Requests ended since the relay was made, each with its log line: what `asha --cloud status` prints (R41). */
  private ended = 0;

  constructor(private readonly deps: InferenceDeps) {}

  state(): InferenceState {
    return this.deps.state();
  }

  /** The requests relayed since the daemon started, refused ones included: one for each `cloud.inference_request` line. */
  get relayed(): number {
    return this.ended;
  }

  opened(session: InferenceSession): void {
    this.closed(session.sid);
    const stop = this.deps.every(PACK_EVERY_MS, () => {
      this.pack(session.sid);
    });
    this.live.set(session.sid, { session, requests: new Map(), stop, turn: 0 });
  }

  frame(sid: string, frame: InferenceTabFrame): void {
    const live = this.live.get(sid);
    if (live === undefined) return;
    if (frame.kind === 'inf_req') this.begin(live, frame);
    else if (frame.kind === 'inf_part') this.part(live, frame);
    else this.cancel(live, frame.id);
  }

  closed(sid: string): void {
    const live = this.live.get(sid);
    if (live === undefined) return;
    this.live.delete(sid);
    live.stop();
    [...live.requests.keys()].forEach((id) => {
      this.cancel(live, id);
    });
  }

  // ------------------------------------------------------------------ a request's life

  private begin(live: Live, frame: Extract<InferenceTabFrame, { kind: 'inf_req' }>): void {
    if (live.requests.has(frame.id)) {
      // An id already in flight is the connector's defect: the new request is dropped, the old one left to finish.
      this.deps.logger.warn('cloud.inference_dropped', { sid: this.shown(live), id: frame.id, why: 'id-in-flight' });
      return;
    }
    const now = this.deps.clock.now();
    const request: Request = {
      id: frame.id,
      startedAt: now,
      abort: new AbortController(),
      phase: 'assembling',
      pieces: [Buffer.from(frame.data, 'base64')],
      parts: frame.parts,
      op: frame.op,
      cancelWait: undefined,
      model: null,
      head: undefined,
      headSent: false,
      text: '',
      waiting: 0,
      ended: false,
      n: 0,
      lastItemAt: now,
      bytesIn: 0,
      bytesOut: 0,
      stats: undefined,
      running: false,
      removed: false,
      released: true,
    };
    live.requests.set(frame.id, request);
    if (this.held >= this.deps.state().max) {
      // R40: one beyond `max` is answered at once; nothing waits for a place.
      this.refuse(request, STATUS_BUSY, 'busy', 'the server is running as many relayed requests as it allows');
      return;
    }
    this.held += 1;
    request.released = false;
    if (request.pieces.length === request.parts) {
      this.act(live, request);
      return;
    }
    request.cancelWait = this.deps.clock.schedule(() => {
      request.cancelWait = undefined;
      if (request.phase === 'assembling')
        this.refuse(request, STATUS_BAD_REQUEST, 'invalid_request', "the request's pieces did not all arrive in time");
    }, PARTS_WAIT_MS);
  }

  private part(live: Live, frame: Extract<InferenceTabFrame, { kind: 'inf_part' }>): void {
    const request = live.requests.get(frame.id);
    if (request?.phase !== 'assembling') {
      // After a refusal the connector's later pieces still come: they name nothing to act on.
      this.deps.logger.info('cloud.inference_dropped', { sid: this.shown(live), id: frame.id, why: 'no-request' });
      return;
    }
    if (frame.n !== request.pieces.length || frame.n >= request.parts) {
      this.stopWaiting(request);
      this.refuse(request, STATUS_BAD_REQUEST, 'invalid_request', "the request's pieces arrived out of order");
      return;
    }
    request.pieces.push(Buffer.from(frame.data, 'base64'));
    if (request.pieces.length === request.parts) {
      this.stopWaiting(request);
      this.act(live, request);
    }
  }

  private cancel(live: Live, id: string): void {
    const request = live.requests.get(id);
    if (request === undefined) return;
    this.stopWaiting(request);
    request.phase = 'done';
    request.abort.abort();
    this.remove(live, request);
  }

  private stopWaiting(request: Request): void {
    request.cancelWait?.();
    request.cancelWait = undefined;
  }

  /** Every piece has come: the body checked and answered (R40, R45). */
  private act(live: Live, request: Request): void {
    request.phase = 'answering';
    const body = Buffer.concat(request.pieces);
    request.pieces.length = 0;
    request.bytesIn = body.length;
    const allowed = this.deps.state().models;
    if (request.op === 'models') {
      const data = allowed.map((id) => ({ id, object: 'model', created: 0, owned_by: 'asha' }));
      this.json(request, 200, { object: 'list', data });
      return;
    }
    const read = parsed(body.toString('utf8'));
    const model =
      typeof read?.value === 'object' && read.value !== null
        ? (read.value as Record<string, unknown>)['model']
        : undefined;
    if (read === undefined || typeof model !== 'string') {
      this.refuse(request, STATUS_BAD_REQUEST, 'invalid_request', 'the body must be a JSON object naming a model');
      return;
    }
    if (!allowed.includes(model)) {
      this.refuse(request, STATUS_NOT_FOUND, 'model_not_allowed', 'that model is not offered to remote callers');
      return;
    }
    request.model = model;
    if (hasImages(read.value)) {
      this.refuse(request, STATUS_BAD_REQUEST, 'images_unsupported', 'a relayed request may carry no images');
      return;
    }
    request.running = true;
    void this.serve(live, request, model, read.value);
  }

  /** The chat served as the agent route serves one, its answer into the request's buffer (R40). */
  private async serve(live: Live, request: Request, model: string, body: unknown): Promise<void> {
    const caller: ChatCaller = async (chatBody, closed, onOutput, dropped) => {
      const done = await this.deps.call(model, chatBody, closed, onOutput, dropped);
      request.stats = done.stats;
      return done;
    };
    try {
      const bounds = await this.deps.bounds(model);
      await serveChatCompletion(
        { logger: this.deps.logger, now: () => this.deps.clock.now(), every: this.deps.every },
        caller,
        bounds,
        body,
        this.answer(request),
        request.abort.signal,
      );
      if (request.phase === 'answering') {
        // serveChatCompletion ends every answer it writes: one it left open is a defect, ended loudly.
        this.deps.logger.error('cloud.inference_failed', {
          sid: this.shown(live),
          id: request.id,
          error: new Error('the answer was not ended'),
        });
        this.fail(request, STATUS_FAILED, 'server_error', 'the answer was not ended');
      }
    } catch (error) {
      this.failed(live, request, error);
    } finally {
      request.running = false;
      this.release(live, request);
    }
  }

  /** A throw from the serve: a refusal of the body is answered; anything else is a defect, logged and answered 500. */
  private failed(live: Live, request: Request, error: unknown): void {
    if (error instanceof OpenAiRequestInvalid) {
      this.fail(request, error.status, error.code, error.message);
      return;
    }
    if (error instanceof AgentRequestInvalid) {
      this.fail(request, STATUS_BAD_REQUEST, 'invalid_request', error.message);
      return;
    }
    this.deps.logger.error('cloud.inference_failed', { sid: this.shown(live), id: request.id, error });
    this.fail(request, STATUS_FAILED, 'server_error', 'the server failed to answer');
  }

  /** The request's answer: written into its buffer while it may still be written (R46). */
  private answer(request: Request): ChatAnswer {
    const open = (): boolean => request.phase === 'answering';
    return {
      json: (status, body, headers) => {
        if (!open()) return;
        this.json(request, status, body, headers?.['x-should-retry'] === 'false');
      },
      head: () => {
        if (open()) request.head = { status: 200, stream: true };
      },
      write: (text) => {
        if (open()) this.append(request, text);
      },
      end: () => {
        if (open()) this.end(request);
      },
      open,
    };
  }

  // ------------------------------------------------------------------ the buffer

  private json(request: Request, status: number, body: unknown, noRetry = false): void {
    request.head = { status, stream: false, ...(noRetry ? { noRetry: true as const } : {}) };
    this.append(request, JSON.stringify(body));
    this.end(request);
  }

  /** A refusal before the request was acted on, or a failure: OpenAI's error body under the status. */
  private refuse(request: Request, status: number, code: string, message: string): void {
    request.phase = 'answering';
    this.json(request, status, errorBody(status, code, message));
  }

  /** A failure once answering: a status before the head has gone, an error event after it (R37's pattern). */
  private fail(request: Request, status: number, code: string, message: string): void {
    if (request.phase !== 'answering') return;
    if (request.head?.stream === true && request.headSent) {
      this.append(request, sseData(errorBody(status, code, message)));
      this.end(request);
      return;
    }
    request.text = '';
    request.waiting = 0;
    this.json(request, status, errorBody(status, code, message));
  }

  private append(request: Request, text: string): void {
    request.text += text;
    request.waiting += Buffer.byteLength(text);
    if (request.waiting > MAX_WAITING_BYTES) this.overrun(request);
  }

  private end(request: Request): void {
    request.ended = true;
    request.phase = 'done';
  }

  /** R46: more than 262,144 bytes waiting: what waits is dropped, the request ended `overrun`, its call aborted. */
  private overrun(request: Request): void {
    request.text = '';
    request.waiting = 0;
    const message = 'the answer came faster than the link to the caller could carry it';
    if (request.headSent) {
      request.text = sseData(errorBody(OVERRUN_STATUS, 'overrun', message));
      request.waiting = Buffer.byteLength(request.text);
    } else {
      request.head = { status: OVERRUN_STATUS, stream: false };
      request.text = JSON.stringify(errorBody(OVERRUN_STATUS, 'overrun', message));
      request.waiting = Buffer.byteLength(request.text);
    }
    this.end(request);
    request.abort.abort();
  }

  // ------------------------------------------------------------------ the frames

  /** One tick of a session's timer: one `inf_out` from the requests' buffers in turn, if any is due (R46). */
  private pack(sid: string): void {
    const live = this.live.get(sid);
    if (live === undefined) return;
    const now = this.deps.clock.now();
    const requests = [...live.requests.values()];
    const order = [
      ...requests.slice(live.turn % Math.max(requests.length, 1)),
      ...requests.slice(0, live.turn % Math.max(requests.length, 1)),
    ];
    live.turn += 1;
    const items: InferenceItem[] = [];
    const finished: Request[] = [];
    for (const request of order) {
      if (items.length === MAX_ITEMS) break;
      const item = this.itemOf(request, items, now);
      if (item === undefined) continue;
      items.push(item);
      if (item.end !== undefined) finished.push(request);
    }
    if (items.length === 0) return;
    live.session.send({ kind: 'inf_out', items });
    finished.forEach((request) => {
      this.remove(live, request);
    });
  }

  /** The request's next item, as much of its text as fits beside `items`, or undefined when none is due or fits. */
  private itemOf(request: Request, items: readonly InferenceItem[], now: number): InferenceItem | undefined {
    if (request.removed) return undefined;
    const head = request.headSent ? undefined : request.head;
    const due = head !== undefined || request.text !== '' || request.ended || now - request.lastItemAt >= KEEP_ALIVE_MS;
    if (!due) return undefined;
    const base: InferenceItem = { id: request.id, n: request.n, ...(head === undefined ? {} : { head }) };
    const sizeWith = (item: InferenceItem): number => inferenceFrameBytes({ k: 'inf_out', items: [...items, item] });
    if (sizeWith(base) > OUT_BYTES) return undefined;
    const cut = request.text === '' ? 0 : fitting(request.text, OUT_BYTES - sizeWith(base) - TEXT_FIELD_BYTES);
    const text = request.text.slice(0, cut);
    let item: InferenceItem = text === '' ? base : { ...base, text };
    if (request.ended && cut === request.text.length) {
      const ended: InferenceItem = { ...item, end: this.endOf(request, now) };
      if (sizeWith(ended) <= OUT_BYTES) item = ended;
    }
    if (item === base && head === undefined && now - request.lastItemAt < KEEP_ALIVE_MS) return undefined;
    if (head !== undefined) request.headSent = true;
    request.text = request.text.slice(cut);
    request.waiting -= Buffer.byteLength(text);
    request.bytesOut += Buffer.byteLength(text);
    request.n += 1;
    request.lastItemAt = now;
    return item;
  }

  /** The end item's usage, when the call reported its tokens (R46's `{usage?}`). */
  private endOf(request: Request, now: number): NonNullable<InferenceItem['end']> {
    const prompt = request.stats?.promptTokens;
    const completion = request.stats?.completionTokens;
    if (prompt === null || prompt === undefined || completion === null || completion === undefined) return {};
    return { usage: { prompt_tokens: prompt, completion_tokens: completion, duration_ms: now - request.startedAt } };
  }

  // ------------------------------------------------------------------ the end of a request

  private remove(live: Live, request: Request): void {
    if (request.removed) return;
    request.removed = true;
    if (live.requests.get(request.id) === request) live.requests.delete(request.id);
    this.release(live, request);
  }

  /** Once out of its session and its call settled: its place freed and its one log line written (R38, R41). */
  private release(live: Live, request: Request): void {
    if (!request.removed || request.running) return;
    if (!request.released) {
      request.released = true;
      this.held -= 1;
    }
    this.ended += 1;
    this.deps.logger.info('cloud.inference_request', {
      sid: this.shown(live),
      id: request.id,
      model: request.model,
      status: request.head?.status ?? null,
      promptTokens: request.stats?.promptTokens ?? null,
      completionTokens: request.stats?.completionTokens ?? null,
      ms: this.deps.clock.now() - request.startedAt,
      bytesIn: request.bytesIn,
      bytesOut: request.bytesOut,
    });
  }

  private shown(live: Live): string {
    return live.session.sid.slice(0, SID_SHOWN);
  }
}

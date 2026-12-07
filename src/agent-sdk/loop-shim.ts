// The model API an image's own agent loop calls (docs/plans/archive/coding-agent.md R6): the coding image's SDK process serves
// POST /v1/chat/completions on 127.0.0.1:<SHIM_PORT> inside the container and forwards each request, its body
// unchanged, to the harness's /agent/v1/chat/completions with only `content-type`, the run's token and the current
// delivery's `traceparent`, bounded by silence alone (R6 as amended 2026-11-26 for the owner's record
// `model-ladder-call-timeout`, (a)): no byte from the harness within the task's headerTimeout before the answer's head,
// or within its chunkTimeout after any byte, opencode's own two figures (R8), and no clock on the whole call. A call that
// keeps sending is never cut. No model server's address is ever in the container:
// the loop reaches a model only through here, and the harness only through the run's token.
//
// It refuses outside a task (`not_in_task`), past the task's callLimit (`call_limit`, every forwarded request counted),
// a streamed request that does not ask for usage (`usage_required`) and a body over 1 MiB (413). An answer that carries
// no usage — a stream reaching `data: [DONE]` with no chunk holding `usage`, a JSON answer without it — is answered as
// an error in its place, so the loop never runs on a guessed context. A call one of whose silence bounds passes is
// answered 504 before its head, or ended with an error event after it, logged `shim.call_timed_out` naming the bound. Any other method or path is 404, logged `shim.path_refused`.
//
// Each forwarded call that is answered is logged `shim.call_ended`: the status answered, its ms, the ms to its first
// chunk and its longest gap between chunks, and the names of the tools the request offered — R22's M1 reads a call's
// first-chunk wait, its gap and the tools opencode sent from the shim's log (the lead's call under the owner's
// 2026-11-26 instruction, docs/plans/archive/coding-agent.md Answered 18). A chunk is a `data:` line of a stream, or a piece
// of a JSON answer's body; an SSE comment (`: keep-alive`) and `data: [DONE]` are not. A call that fails other than by
// its bound is logged `shim.failed` alone.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { present } from '../shared/assert-present.js';
import { Routes, TRACEPARENT_HEADER } from '../shared/protocol.js';
import type { AgentLog } from './log.js';

/** The shim's port in the container (coding-agent's build notes). */
export const SHIM_PORT = 41_800;

/** The largest request body the shim reads: 1 MiB; one byte more is 413. */
export const SHIM_BODY_MAX_BYTES = 1_048_576;

const SHIM_PATH = '/v1/chat/completions';

/** One task's limits: what the welcome and the delivery give the task loop. */
export interface ShimTask {
  /** The most requests it forwards in this task (the recipe's `folderTask.callLimit`). */
  readonly callLimit: number;
  /** The most a forwarded call may wait for the answer's head with no byte: opencode's headerTimeout (R8). */
  readonly headerTimeoutMs: number;
  /** The most a forwarded call may wait for its next byte after any byte: opencode's chunkTimeout (R8). */
  readonly chunkTimeoutMs: number;
  /** The current delivery's traceparent, sent with each forwarded call. */
  readonly traceparent: string;
}

export interface LoopShimProps {
  /** The harness's address and the run's token, from the agent's environment. */
  readonly harnessUrl: string;
  readonly agentToken: string;
  /** The SDK's fetch to the harness (createHarnessFetch). */
  readonly fetch: typeof fetch;
  readonly log: AgentLog;
  /** SHIM_PORT in the image; 0 in a test, for any free port. */
  readonly port: number;
  /** Calls `fire` after `ms` and returns its cancel: setTimeout by default; a test passes a clock it moves itself. */
  readonly timer?: (ms: number, fire: () => void) => () => void;
  /** The time in ms that `shim.call_ended` measures by: performance.now by default; a test passes its own. */
  readonly now?: () => number;
}

/** What `shim.call_ended` says of one call: when it began, its first chunk and its longest gap between chunks. */
class CallTimes {
  private readonly now: () => number;
  private readonly start: number;
  private first: number | undefined;
  private last: number | undefined;
  private gap = 0;

  constructor(now: () => number) {
    this.now = now;
    this.start = now();
  }

  /** A chunk came now. */
  chunk(): void {
    const at = this.now();
    if (this.first === undefined) this.first = at;
    else if (this.last !== undefined) this.gap = Math.max(this.gap, at - this.last);
    this.last = at;
  }

  fields(): { readonly ms: number; readonly firstChunkMs: number | null; readonly longestGapMs: number } {
    return {
      ms: this.now() - this.start,
      firstChunkMs: this.first === undefined ? null : this.first - this.start,
      longestGapMs: this.gap,
    };
  }
}

/** The names of the tools a request body offers (`tools[].function.name`), in order; none when it is not JSON. */
function offeredTools(body: Buffer): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return [];
  }
  const tools = (parsed as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((t: unknown) => {
    const name = (t as { function?: { name?: unknown } } | null)?.function?.name;
    return typeof name === 'string' ? [name] : [];
  });
}

/** OpenAI's error body, as the harness's gateway answers one: `code` is the shim's reason. */
function errorBody(status: number, code: string, message: string): string {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return JSON.stringify({ error: { message, type, param: null, code } });
}

function answerError(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(errorBody(status, code, message));
}

const NO_USAGE =
  "the model's answer carried no usage, so the agent's loop would run on a guessed context (docs/plans/archive/coding-agent.md R6)";

/** The body, or undefined once it passes SHIM_BODY_MAX_BYTES (nothing more is read). */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > SHIM_BODY_MAX_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** A streamed request asks for usage: `stream_options.include_usage` true. A body that is not an object asks nothing. */
function streamWithoutUsage(body: Buffer): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    // Not JSON: forwarded as it is, and the harness's gateway answers it.
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const request = parsed as { stream?: unknown; stream_options?: { include_usage?: unknown } | null };
  return request.stream === true && request.stream_options?.include_usage !== true;
}

/** One SSE `data:` line carries a chunk with a non-null `usage`. */
function carriesUsage(line: string): boolean {
  try {
    const chunk = JSON.parse(line.slice('data:'.length)) as { usage?: unknown } | null;
    return typeof chunk === 'object' && chunk !== null && chunk.usage !== undefined && chunk.usage !== null;
  } catch {
    return false;
  }
}

/** The loop shim (coding-agent R6): listen, then start and end a task around each run of the image's loop. */
export class LoopShim {
  private readonly server: Server;
  /** The running task and its own count; a new object per task, so a late release touches only its own task. */
  private current: { readonly task: ShimTask; calls: number } | undefined;

  constructor(private readonly props: LoopShimProps) {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.props.log.error('shim.failed', { error });
        if (res.headersSent) res.destroy();
        else answerError(res, 500, 'internal_error', 'the shim failed');
      });
    });
  }

  /** Listens on 127.0.0.1 alone; resolves with the address. */
  listen(): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.props.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve(this.server.address() as AddressInfo);
      });
    });
  }

  /** A task starts: its count is 0, and requests are forwarded within its limits. */
  startTask(task: ShimTask): void {
    this.current = { task, calls: 0 };
  }

  /** The task ended: every request is refused `not_in_task` until the next starts. Returns its forwarded calls. */
  endTask(): number {
    const calls = this.current?.calls ?? 0;
    this.current = undefined;
    return calls;
  }

  /** The server's open connections (node:http's getConnections). */
  connections(callback: (error: Error | null, count: number) => void): void {
    this.server.getConnections(callback);
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method !== 'POST' || path !== SHIM_PATH) {
      this.props.log.warn('shim.path_refused', { method: req.method ?? '', path });
      answerError(res, 404, 'not_found', `the shim serves only POST ${SHIM_PATH}`);
      return;
    }
    const slot = this.current;
    if (slot === undefined) {
      answerError(res, 400, 'not_in_task', 'no task is running');
      return;
    }
    const { task } = slot;
    if (slot.calls >= task.callLimit) {
      answerError(res, 400, 'call_limit', `the task has made its ${String(task.callLimit)} model calls`);
      return;
    }
    // The slot is taken before any await, so two requests at callLimit - 1 cannot both pass the check. A request
    // that is not forwarded — refused, or whose body read fails — gives it back, to the task it was taken from:
    // only forwarded requests count, and a release after the task changed never touches the next one's count.
    slot.calls += 1;
    let forwarded = false;
    try {
      const body = await readBody(req);
      if (body === undefined) {
        answerError(res, 413, 'too_large', `a request body is at most ${String(SHIM_BODY_MAX_BYTES)} bytes`);
        return;
      }
      if (streamWithoutUsage(body)) {
        answerError(res, 400, 'usage_required', 'a streamed request must set stream_options.include_usage true');
        return;
      }
      forwarded = true;
      await this.forward(body, task, res);
    } finally {
      if (!forwarded) slot.calls -= 1;
    }
  }

  private async forward(body: Buffer, task: ShimTask, res: ServerResponse): Promise<void> {
    const times = new CallTimes(this.props.now ?? (() => performance.now()));
    const status = await this.answer(body, task, res, times);
    this.props.log.info('shim.call_ended', { status, ...times.fields(), tools: offeredTools(body) });
  }

  /** Forwards one call and answers it; resolves with the status answered. */
  private async answer(body: Buffer, task: ShimTask, res: ServerResponse, times: CallTimes): Promise<number> {
    const silence = new Silence(task, this.props.timer ?? realTimer);
    const timedOut = (): string => {
      const { bound, ms } = present(silence.passed, 'the bound that passed');
      this.props.log.warn('shim.call_timed_out', { bound, ms });
      return `no byte from the harness within the call's ${bound} of ${String(ms)} ms (docs/plans/archive/coding-agent.md R6)`;
    };
    try {
      let response: Response;
      try {
        response = await this.props.fetch(`${this.props.harnessUrl}${Routes.agentChatCompletions}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.props.agentToken}`,
            [TRACEPARENT_HEADER]: task.traceparent,
          },
          // As text: the image's harnessFetch sends a string body only (src/agent-sdk/http-fetch.ts), and a request
          // here is JSON, UTF-8 (M1's dry run, 2026-11-27, found a Buffer refused at every call).
          body: body.toString('utf8'),
          signal: silence.signal,
        });
      } catch (error) {
        if (silence.passed === undefined) throw error;
        answerError(res, 504, 'timeout', timedOut());
        return 504;
      }
      // The head is a byte: from here, chunkTimeout after each.
      silence.arm('chunkTimeout');
      const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
      if (response.status === 200 && contentType.startsWith('text/event-stream')) {
        await this.stream(response, res, silence, timedOut, times);
        return 200;
      }
      let text: string;
      try {
        text = await readText(response, silence, times);
      } catch (error) {
        if (silence.passed === undefined) throw error;
        answerError(res, 504, 'timeout', timedOut());
        return 504;
      }
      if (response.status === 200 && !answerHasUsage(text)) {
        answerError(res, 502, 'usage_missing', NO_USAGE);
        return 502;
      }
      res.writeHead(response.status, { 'content-type': contentType });
      res.end(text);
      return response.status;
    } finally {
      silence.end();
    }
  }

  /** Passes a stream's lines on as they arrive; `data: [DONE]` only after a usage chunk, else an error event. */
  private async stream(
    response: Response,
    res: ServerResponse,
    silence: Silence,
    onTimeout: () => string,
    times: CallTimes,
  ): Promise<void> {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const decoder = new TextDecoder();
    let pending = '';
    let usage = false;
    const errorEvent = (code: string, message: string): void => {
      res.end(`data: ${errorBody(502, code, message)}\n\n`);
    };
    try {
      for await (const chunk of response.body as ReadableStream<Uint8Array>) {
        silence.arm('chunkTimeout');
        pending += decoder.decode(chunk, { stream: true });
        let at = pending.indexOf('\n');
        while (at !== -1) {
          const line = pending.slice(0, at);
          pending = pending.slice(at + 1);
          const kind = lineKind(line);
          if (kind === 'done' && !usage) {
            errorEvent('usage_missing', NO_USAGE);
            return;
          }
          if (CHUNK_KINDS.has(kind)) times.chunk();
          usage ||= kind === 'usage';
          res.write(`${line}\n`);
          at = pending.indexOf('\n');
        }
      }
    } catch (error) {
      if (silence.passed === undefined) throw error;
      errorEvent('timeout', onTimeout());
      return;
    }
    res.end(pending);
  }
}

/**
 * What one line of a stream is: `data: [DONE]`, which ends it and carries no chunk; a `data:` chunk with a usage, or
 * any other `data:` chunk; or anything else, an SSE comment or a blank line, which is no chunk.
 */
type LineKind = 'done' | 'usage' | 'chunk' | 'other';

/** The kinds of line that are a chunk of the answer. */
const CHUNK_KINDS: ReadonlySet<LineKind> = new Set(['usage', 'chunk']);

function lineKind(line: string): LineKind {
  if (line.trim() === 'data: [DONE]') return 'done';
  if (!line.startsWith('data:')) return 'other';
  return carriesUsage(line) ? 'usage' : 'chunk';
}

/** setTimeout as the shim's timer. */
function realTimer(ms: number, fire: () => void): () => void {
  const timer = setTimeout(fire, ms);
  return () => {
    clearTimeout(timer);
  };
}

/**
 * One forwarded call's silence bound (R6): armed at headerTimeout as the call starts and at chunkTimeout again on every
 * byte; when one passes, `passed` names it and `signal` aborts the forward.
 */
class Silence {
  private readonly controller = new AbortController();
  private cancel: () => void = () => undefined;
  passed: { readonly bound: 'headerTimeout' | 'chunkTimeout'; readonly ms: number } | undefined;

  constructor(
    private readonly task: ShimTask,
    private readonly timer: (ms: number, fire: () => void) => () => void,
  ) {
    this.arm('headerTimeout');
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  arm(bound: 'headerTimeout' | 'chunkTimeout'): void {
    this.cancel();
    const ms = bound === 'headerTimeout' ? this.task.headerTimeoutMs : this.task.chunkTimeoutMs;
    this.cancel = this.timer(ms, () => {
      this.passed = { bound, ms };
      this.controller.abort(new DOMException(`no byte within the call's ${bound} of ${String(ms)} ms`, 'TimeoutError'));
    });
  }

  /** The call has ended: nothing stays armed. */
  end(): void {
    this.cancel();
  }
}

/** A JSON answer's body as text, the silence bound re-armed on each chunk. */
async function readText(response: Response, silence: Silence, times: CallTimes): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  if (response.body === null) return text;
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    silence.arm('chunkTimeout');
    times.chunk();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** A JSON answer carries a non-null `usage`. */
function answerHasUsage(text: string): boolean {
  try {
    const answer = JSON.parse(text) as { usage?: unknown } | null;
    return typeof answer === 'object' && answer !== null && answer.usage !== undefined && answer.usage !== null;
  } catch {
    return false;
  }
}

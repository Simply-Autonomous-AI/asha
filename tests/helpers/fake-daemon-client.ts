// A scripted daemon client for unit tests of the portal's views (src/portal/*-view.ts), in place of DaemonClient: every
// JSON route answers from a table the test fills, by its path with its query; every stream runs the next script the
// test queued, and a stream with none queued throws, naming its path; report, download, upload and health are mocks
// whose calls a test asserts, health's answers queued by the test, and `apiCall` (an application's API call, chat step 9)
// likewise: its answers queued by the test with mockResolvedValueOnce; and the applications' list, an application's run
// and an opening code (`getApps`, `getRun`, `openApp`, chat step 17) the same. `cut` is the real client's, so a stream cut is
// reported as the page reports it. Nothing here reaches the network.

import { vi } from 'vitest';

import {
  DaemonClient,
  type DownloadAnswer,
  type FailureReason,
  type HealthState,
  type JsonAnswer,
  type StreamOutcome,
  type UploadAnswer,
} from '../../src/portal/client.js';

/** What a stream's answer can be: an outcome, or a listed status's text. */
export type StreamAnswer = StreamOutcome | { readonly status: number; readonly text: string };

/** One stream the view opened: its path, its method and body, its signal and the statuses it answers as data. */
export interface StreamCall {
  readonly path: string;
  readonly init: {
    readonly method: 'GET' | 'POST';
    readonly body?: unknown;
    /** Request headers beyond the credential and the content type: an application API stream's `last-event-id` (chat R36). */
    readonly headers?: Readonly<Record<string, string>>;
  };
  readonly signal: AbortSignal | undefined;
  readonly answers: readonly number[];
}

/** A queued stream: given the call and its event handler, the stream's answer (or a throw). */
export type StreamScript = (call: StreamCall, onEvent: (raw: unknown) => boolean) => Promise<StreamAnswer>;

/** A stream that hands `events` to the handler in order, stopping when it says done ('done'), else ends with `end`. */
export function streamOf(events: readonly unknown[], end: StreamAnswer = 'ended'): StreamScript {
  return (_, onEvent) => {
    for (const event of events) if (onEvent(event)) return Promise.resolve('done');
    return Promise.resolve(end);
  };
}

/** A stream that throws `error` before any event, as a request that fails does. */
export function streamThrows(error: unknown): StreamScript {
  return () => Promise.reject(error instanceof Error ? error : new Error(String(error)));
}

/**
 * A stream that stays open: the test emits each event, and ends it with an outcome, a throw, or by the caller's abort
 * ('aborted'). `opened` settles once the view has opened it.
 */
export class LiveStream {
  private handler: ((raw: unknown) => boolean) | undefined;
  private settle: ((answer: StreamAnswer) => void) | undefined;
  private fail: ((error: Error) => void) | undefined;
  call: StreamCall | undefined;

  /** The script to queue. */
  readonly script: StreamScript = (call, onEvent) => {
    this.call = call;
    this.handler = onEvent;
    return new Promise<StreamAnswer>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
      call.signal?.addEventListener('abort', () => {
        resolve('aborted');
      });
    });
  };

  /** Hands one event to the view; its handler's answer, true for done (which ends the stream as 'done'). */
  emit(event: unknown): boolean {
    const done = this.present(this.handler)(event);
    if (done) this.end('done');
    return done;
  }

  end(answer: StreamAnswer): void {
    this.present(this.settle)(answer);
  }

  throw(error: Error): void {
    this.present(this.fail)(error);
  }

  private present<T>(value: T | undefined): T {
    if (value === undefined) throw new Error('the view has not opened this stream');
    return value;
  }
}

type ReportAnswer = 'reported' | 'unreachable' | { readonly line: string };

/** The scripted client. */
export class FakeDaemonClient {
  /** Each JSON route's answer by its path with its query: a body (answered 200), or an error it throws. */
  readonly answers = new Map<string, { readonly body: unknown } | { readonly error: Error }>();
  readonly streams: StreamScript[] = [];
  readonly streamCalls: StreamCall[] = [];
  readonly json = vi.fn((method: 'GET' | 'POST', path: string): Promise<JsonAnswer<unknown>> => {
    const answer = this.answers.get(path);
    if (answer === undefined) return Promise.reject(new Error(`no answer scripted for ${method} ${path}`));
    if ('error' in answer) return Promise.reject(answer.error);
    return Promise.resolve({ status: 200, body: answer.body });
  });
  readonly stream = vi.fn(
    (
      path: string,
      init: StreamCall['init'],
      onEvent: (raw: unknown) => boolean,
      signal?: AbortSignal,
      answers: readonly number[] = [],
    ): Promise<StreamAnswer> => {
      const call = { path, init, signal, answers };
      this.streamCalls.push(call);
      const script = this.streams.shift();
      if (script === undefined) return Promise.reject(new Error(`no stream scripted for ${path}`));
      return script(call, onEvent);
    },
  );
  readonly report = vi.fn<(reason: FailureReason, detail: string) => Promise<ReportAnswer>>(() =>
    Promise.resolve('reported'),
  );
  readonly download = vi.fn<
    (file: { readonly id: string; readonly size: number; readonly sha256: string }) => Promise<DownloadAnswer>
  >(() => Promise.reject(new Error('no download scripted')));
  readonly upload = vi.fn<
    (
      channel: string,
      user: string,
      manifestLine: string,
      files: readonly Blob[],
      cancel?: AbortSignal,
    ) => Promise<UploadAnswer>
  >(() => Promise.reject(new Error('no upload scripted')));
  /** An application's API call (chat step 9, R40): each answer the test queues with mockResolvedValueOnce. */
  readonly apiCall = vi.fn<DaemonClient['apiCall']>(() => Promise.reject(new Error('no api call scripted')));
  /** `GET /v1/apps` (chat step 17): the answer the test queues with mockResolvedValueOnce or mockResolvedValue. */
  readonly getApps = vi.fn<DaemonClient['getApps']>(() =>
    Promise.reject(new Error('no applications listing scripted')),
  );
  /** `GET /v1/apps/run?app=` (chat step 17): each answer the test queues. */
  readonly getRun = vi.fn<DaemonClient['getRun']>(() => Promise.reject(new Error('no run scripted')));
  /** `POST /v1/apps/open` (chat step 17): each opening code the test queues. */
  readonly openApp = vi.fn<DaemonClient['openApp']>(() => Promise.reject(new Error('no opening code scripted')));
  /** The stop view's polls of the daemon's health (R14): each answer the test queues with mockResolvedValueOnce. */
  readonly health = vi.fn<() => Promise<HealthState>>(() => Promise.reject(new Error('no health scripted')));
  private readonly real = new DaemonClient({ credential: 'test', leaving: { stayed: () => Promise.resolve() } });

  cut(path: string): ReturnType<DaemonClient['cut']> {
    return this.real.cut(path);
  }

  /** As the page's own client type, for a view's constructor. */
  asClient(): DaemonClient {
    return this as unknown as DaemonClient;
  }
}

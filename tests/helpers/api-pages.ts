// One interface to an application's API for the two ways a page reaches it (docs/plans/chat.md, design 5.15 and A11; Part 2,
// T23): the local page, which holds an application key and calls the daemon's `/v1/apps/<slug>/api/*` itself, and a page of
// the website, which sends the same call as an `api_req` over the sealed relay and joins the frames it is answered with
// (relay-world.ts). A case written against `ApiPage` makes its calls once and runs them over either, so that what comes of
// them can be compared: each call's status and the exact text of its answer, or the failure the daemon gives; a stream's
// lines, each position written `#<count>`, since the feed's own id is made anew when its process starts.
//
// Nothing here waits for time: a stream's line, a call's answer, the head of a stream are each waited for as the event
// that brings them (a chunk read, a frame published), failing, naming what it waited for, past a bound far above any
// loopback's, as relay-world.ts's waits do.

import { present } from '../../src/shared/assert-present.js';
import { sseEvents } from '../../src/shared/sse.js';
import { isRecord, type AppKey } from './apps-world.js';
import { waitFor, type ApiCall, type RelayTab, type RelayWorld } from './relay-world.js';
import { slugOfTestApp, type TestApp } from './test-apps.js';

const OK = 200;
/**
 * The most a call, a stream's head or a start to the daemon's own port may take before it fails naming what it waited for:
 * far past a loopback's milliseconds, and the bound relay-world.ts's waits keep, so that both routes fail alike and a daemon
 * that never answers is not left to the case's own limit.
 */
const LOCAL_BOUND_MS = 60_000;
/** The last `.` of a position `<feed id>.<count>` divides the feed from the count. */
const COUNT_SEPARATOR = '.';

/** One call to an application's API: a path below `/v1/apps/<slug>/api`. */
export interface Step {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

/** A failure as the contract gives it (design 5.11): what the daemon answers for itself. */
interface Failure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/**
 * What a call came to, in the one form the contract gives it on both routes (design 5.9): a container's answer, whatever
 * its status, is a status and its text; an answer the daemon wrote itself (`asha-failure: 1`) is its failure alone.
 */
export interface Outcome {
  readonly status: number | undefined;
  readonly text: string;
  readonly failure: Failure | undefined;
}

/** A line of a stream, as the daemon wrote it, its position written `#<count>`. */
export type Line = Readonly<Record<string, unknown>>;

/** A stream of an application's API, open: its lines so far, waited for as they come. */
export interface Feed {
  /** The lines so far, in order. */
  lines(): readonly Line[];
  /** The first line that `matches`, waited for. */
  line(what: string, matches: (line: Line) => boolean): Promise<Line>;
  /** The page lets it go, and nothing of it is left open in the daemon. */
  close(): Promise<void>;
}

/** A page's way to an application's API. */
export interface ApiPage {
  readonly route: 'local' | 'relay';
  /** The team started, or found up (`POST /v1/apps/run`, read to its end). */
  start(): Promise<void>;
  call(step: Step): Promise<Outcome>;
  /** A stream of the API, opened: its head is in, so a change made now is told. */
  feed(path: string): Promise<Feed>;
}

/** `run`'s work with a signal that aborts at {@link LOCAL_BOUND_MS}; the failure says what was waited for, not that a signal fired. */
async function bounded<T>(what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await run(AbortSignal.timeout(LOCAL_BOUND_MS));
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError')
      throw new Error(`no ${what} within ${String(LOCAL_BOUND_MS)} ms`, { cause: error });
    throw error;
  }
}

/** The path and query of a step, as a page writes them below the application's API. */
function targetOf(app: TestApp, step: Step): string {
  const query = step.query === undefined ? '' : `?${new URLSearchParams(step.query).toString()}`;
  return `/v1/apps/${slugOfTestApp(app)}/api${step.path}${query}`;
}

/**
 * What one stream's positions are counted from. A position is `<feed id>.<count>`: the feed's id is made anew when its
 * process starts, and a person's counts begin at a base drawn at random (src/agent-sdk/api.ts, `LOG_SPAN`), so a stream's
 * own first event is `#1` and the next `#2`, and a feed that changed in the middle of a stream is a fault.
 */
interface Positions {
  feed?: string;
  before?: number;
}

/** The daemon's line with its position written `#<count>` (see {@link Positions}). */
function counted(line: unknown, positions: Positions): Line {
  const record = present(line as Record<string, unknown> | undefined, 'a line of the stream');
  const at = record['at'];
  if (typeof at !== 'string') return record;
  const split = at.lastIndexOf(COUNT_SEPARATOR);
  const count = Number(at.slice(split + 1));
  if (split < 0 || !Number.isSafeInteger(count)) throw new Error(`a position that is no feed's and a count: ${at}`);
  const feed = at.slice(0, split);
  positions.feed ??= feed;
  if (positions.feed !== feed) throw new Error(`one stream with two feeds: ${positions.feed} and ${feed}`);
  positions.before ??= count - 1;
  return { ...record, at: `#${String(count - positions.before)}` };
}

/** A stream read from the daemon's port as the local page reads it, its chunks waited for as they come. */
class LocalFeed implements Feed {
  private readonly seen: Line[] = [];
  private readonly positions: Positions = {};
  private readonly listeners = new Set<() => void>();
  private ended = false;
  private failure: Error | undefined;
  private reading: Promise<void> = Promise.resolve();

  private constructor(private readonly abort: AbortController) {}

  /** The stream at `target` under `key`: opened when its head is in. */
  static async open(base: string, target: string, key: AppKey): Promise<LocalFeed> {
    const abort = new AbortController();
    // Only the head is bounded: the stream goes on for as long as the page reads it, so no timeout signal rides on the body.
    const headBound = setTimeout(() => {
      abort.abort(
        new Error(`no head of the local stream ${target.split('?')[0] ?? target} within ${String(LOCAL_BOUND_MS)} ms`),
      );
    }, LOCAL_BOUND_MS);
    const response = await fetch(`${base}${target}`, {
      headers: { authorization: `Bearer ${key.secret}` },
      signal: abort.signal,
    }).finally(() => {
      clearTimeout(headBound);
    });
    if (response.status !== OK || response.body === null)
      throw new Error(`the stream answered ${String(response.status)}, not a stream`);
    const feed = new LocalFeed(abort);
    feed.reading = feed.read(response.body);
    return feed;
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const lines = sseEvents(body, () => undefined);
    // One line, then the next, until the stream ends: each line is told as it is read.
    const next = async (): Promise<void> => {
      const read = await lines.next();
      if (read.done === true) return;
      this.seen.push(counted(read.value, this.positions));
      this.tell();
      await next();
    };
    try {
      await next();
    } catch (error) {
      // A hang-up of our own is no failure; any other break of the stream is kept, and a wait says it.
      if (!this.abort.signal.aborted) this.failure = error instanceof Error ? error : new Error('the stream broke');
    } finally {
      this.ended = true;
      this.tell();
    }
  }

  private tell(): void {
    [...this.listeners].forEach((listener) => {
      listener();
    });
  }

  lines(): readonly Line[] {
    return this.seen;
  }

  line(what: string, matches: (line: Line) => boolean): Promise<Line> {
    return waitFor(
      `${what} on the local stream (lines so far: ${JSON.stringify(this.seen)})`,
      (wake) => {
        this.listeners.add(wake);
        return () => this.listeners.delete(wake);
      },
      () => {
        if (this.failure !== undefined) throw new Error(`the stream broke: ${this.failure.message}`);
        const found = this.seen.find(matches);
        if (found === undefined && this.ended) throw new Error(`the stream ended without ${what}`);
        return found;
      },
    );
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.reading;
  }
}

/** A stream read from the website's frames, as the page reads them: the events of the call's `api_res` parts, in order. */
class RelayFeed implements Feed {
  constructor(
    private readonly tab: RelayTab,
    private readonly call: ApiCall,
  ) {}

  /** Every event of the call so far, counted again from its first each time. */
  lines(): readonly Line[] {
    const positions: Positions = {};
    return this.call.events().map((event) => counted(event.data, positions));
  }

  line(what: string, matches: (line: Line) => boolean): Promise<Line> {
    return this.tab.waitOn(`${what} on the relayed stream`, () => this.lines().find(matches));
  }

  /** The page's `api_cancel`, and the end the host answers it with: the daemon's call is gone by then. */
  async close(): Promise<void> {
    this.call.cancel();
    const { failure } = await this.call.done('the end of the cancelled stream');
    if (failure?.code !== 'hung_up') throw new Error(`a cancelled stream ended ${JSON.stringify(failure)}`);
  }
}

/** The page of the machine's own: its application key, its calls to the daemon's port. */
export function localPage(world: RelayWorld, app: TestApp, key: AppKey): ApiPage {
  return {
    route: 'local',
    start: async () => {
      const frames = await world.world.run(app, key);
      const last = frames.frames.at(-1);
      if (frames.status !== OK || !isRecord(last) || last['type'] !== 'run')
        throw new Error(
          `the start of ${app} on the local route answered ${String(frames.status)} and ended with ${JSON.stringify(last)}, not its run`,
        );
    },
    call: async (step) =>
      bounded(`answer to ${step.method} ${step.path} from the daemon's port`, async (signal) => {
        const response = await fetch(`${world.world.base}${targetOf(app, step)}`, {
          method: step.method,
          headers: {
            authorization: `Bearer ${key.secret}`,
            ...(step.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(step.body === undefined ? {} : { body: JSON.stringify(step.body) }),
          signal,
        });
        const text = await response.text();
        return response.headers.get('asha-failure') === '1'
          ? { status: undefined, text: '', failure: JSON.parse(text) as Failure }
          : { status: response.status, text, failure: undefined };
      }),
    feed: (path) => LocalFeed.open(world.world.base, targetOf(app, { method: 'GET', path }), key),
  };
}

/** A page of the website: a session's tab, its calls the frames of the relay. */
export function relayPage(tab: RelayTab, app: TestApp): ApiPage {
  return {
    route: 'relay',
    start: async () => {
      const { status, events, failure } = await tab
        .api('POST', '/v1/apps/run', { body: { app: slugOfTestApp(app) } })
        .done('the start');
      const last = events.at(-1);
      if (failure !== undefined || status !== OK || last?.type !== 'run')
        throw new Error(
          `the start of ${app} over the relay answered ${JSON.stringify(status)} and ended with ${JSON.stringify({ failure, last: last?.type })}, not its run`,
        );
    },
    call: async (step) => {
      const { status, text, failure } = await tab
        .api(step.method, targetOf(app, step), step.body === undefined ? {} : { body: step.body })
        .done();
      return { status, text, failure };
    },
    feed: async (path) => {
      const call = tab.api('GET', targetOf(app, { method: 'GET', path }));
      const head = await tab.waitOn(`the head of the stream ${path}`, () => call.parts()[0]);
      if (head['status'] !== OK) throw new Error(`the stream answered ${JSON.stringify(head['status'])}, not 200`);
      return new RelayFeed(tab, call);
    },
  };
}

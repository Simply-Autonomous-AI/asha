// The daemon's host held to the shared vectors (chat step 12a, T12a; docs/plans/chat.md step 12, R40, R41, R45, R56, R106, R122, R127):
// tests/fixtures/app-shell/host-event-vectors.json says what the server writes, what the page then sees, what it asks and
// what it is given, as data alone, and the website's host (`ApiHost`, T12b) is held to a byte-identical copy of the same file.
// Here the file's cases run against `LocalHost` over the real `DaemonClient` with only `fetch` replaced by a stand-in that
// answers as each case's server steps say, an answer as `{status, failure?, text}` and a stream as a list of events in the
// relay's form `{type, data}`, which the stand-in writes as the daemon's SSE text with `sseEvent` (src/shared/sse.ts): no clock,
// no random id, no network, no model. The runner is shown to fail: a changed expectation, a request nobody answers and an answer
// for a request nobody made are each refused. That the file is well formed and that its lines are what the daemon writes are held in tests/unit/host-vector-file.test.ts (the daemon's own routes cannot be loaded beside the page's DOM).

import { isDeepStrictEqual } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, type AgreementOffer, type Attached } from '../../src/app-kit/contract.js';
import { LocalHost } from '../../src/app-shell/local-host.js';
import { DaemonClient } from '../../src/portal/client.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import {
  bodyOf,
  has,
  loadVectors,
  OK,
  type Answer,
  type Case,
  type Expects,
  type Obj,
  type Vectors,
} from '../helpers/host-vector-file.js';

const vectors = loadVectors();
const NO_CONTENT = 204;

/** A control credential as long as the daemon's: 32 bytes in hex. */
const CREDENTIAL_LENGTH = 64;
const CREDENTIAL = 'c'.repeat(CREDENTIAL_LENGTH);

// ----------------------------------------------------------------------------------------------------------- the stand-in

/** Turns of the event loop in a row in which nothing the page could see changed: the host is then let to have finished. */
const TURNS = 5;
/** A host that is still changing something after this many turns is not settling at all. */
const MOST_TURNS = 500;

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const encoder = new TextEncoder();

/** A body the stand-in can add to and end. */
interface OpenResponse {
  readonly write: (bytes: string) => void;
  readonly finish: () => void;
  readonly cut: () => void;
}

interface Waiting {
  readonly method: string;
  readonly target: string;
  readonly after: string | undefined;
  readonly body: unknown;
  /** The request's own signal: the page's abort ends a response's body as a real connection's end does. */
  readonly signal: AbortSignal | null | undefined;
  readonly resolve: (response: Response) => void;
  readonly reject: (error: unknown) => void;
}

type Settled = { readonly value: unknown } | { readonly error: unknown };

/** A page's call, what it came to, what it was told on the way, and its way to stop it. */
class Ref {
  result: Settled | undefined;
  readonly events: unknown[] = [];
  readonly steps: unknown[] = [];
  readonly ended: unknown[] = [];
  close: (() => void) | undefined;
  abort: AbortController | undefined;

  /** The page's way to stop what it opened. */
  holds(close: () => void): void {
    this.close = close;
  }

  /** The signal a request of the page is given, which the page can abort. */
  signal(): AbortSignal {
    this.abort = new AbortController();
    return this.abort.signal;
  }

  /** What `promise` comes to, once it has. */
  async await(promise: Promise<unknown>): Promise<void> {
    try {
      this.result = { value: await promise };
    } catch (error) {
      this.result = { error };
    }
  }
}

/** A wait the host asked the page's timer for. */
class Timer {
  live = true;

  constructor(
    readonly ms: number,
    private readonly handler: () => void,
  ) {}

  fire(): void {
    this.live = false;
    this.handler();
  }

  cancel(): void {
    this.live = false;
  }
}

const PADDED = '$padded';
const BYTES = '$bytes';
const WORDS = '$words';

// Words are any text that is not empty: it matches " ok" and "the key ended"; it rejects "" and "  ".
// https://regex101.com/?regex=%5CS&testString=%20ok
const SOME_WORDS = /\S/;

/** `{ [key]: char repeated }` whose JSON is exactly `bytes` bytes of UTF-8, or the file's mistake. */
function padded(spec: { readonly key: string; readonly char: string; readonly bytes: number }): Obj {
  const empty = Buffer.byteLength(JSON.stringify({ [spec.key]: '' }));
  const count = (spec.bytes - empty) / Buffer.byteLength(spec.char);
  if (!Number.isInteger(count) || count < 0)
    throw new Error(`${PADDED} cannot make exactly ${String(spec.bytes)} bytes`);
  return { [spec.key]: spec.char.repeat(count) };
}

/** A text of `char` repeated, exactly `bytes` bytes of UTF-8, or the file's mistake. */
function bytesOf(spec: { readonly char: string; readonly bytes: number }): string {
  const count = spec.bytes / Buffer.byteLength(spec.char);
  if (!Number.isInteger(count) || count < 0)
    throw new Error(`${BYTES} cannot make exactly ${String(spec.bytes)} bytes`);
  return spec.char.repeat(count);
}

/** A value of the file as the page is given or asked it: `$padded` and `$bytes` made, and `$words` any words but empty ones. */
function expanded(value: unknown, expectation: boolean): unknown {
  if (Array.isArray(value)) return value.map((each) => expanded(each, expectation));
  if (typeof value !== 'object' || value === null) return value;
  const object = value as Obj;
  if (PADDED in object) return padded(object[PADDED] as { key: string; char: string; bytes: number });
  if (BYTES in object) return bytesOf(object[BYTES] as { char: string; bytes: number });
  if (WORDS in object) return expectation ? expect.stringMatching(SOME_WORDS) : object;
  return Object.fromEntries(Object.entries(object).map(([key, each]) => [key, expanded(each, expectation)]));
}

type Caller = (session: Session, step: Obj, ref: Ref) => Promise<unknown> | undefined;

/** The signal a call is given: one the page can abort (`true`), or one that is already aborted (`"aborted"`). */
function signalOf(step: Obj, ref: Ref): { signal?: AbortSignal } {
  if (step['signal'] === true) return { signal: ref.signal() };
  if (step['signal'] !== 'aborted') return {};
  const gone = new AbortController();
  gone.abort();
  return { signal: gone.signal };
}

/** What each call of the page does to the host. */
const CALLERS: Readonly<Record<string, Caller>> = {
  run: (session) => session.host.run(),
  launch: (session, _step, ref) => session.host.launch((each) => ref.steps.push(each)),
  stop: (session) => session.host.stop(),
  describe: (session) => session.api().describe(),
  say: (session, step, ref) =>
    session.host.say(String(expanded(step['text'], false)), step['attached'] as Attached | undefined, {
      ...(expanded(step['options'] ?? {}, false) as object),
      onStart: (each) => ref.steps.push(each),
    }),
  agree: (session, step) => session.host.agree(expanded(step['offer'], false) as AgreementOffer),
  request: (session, step, ref) => {
    const signal = signalOf(step, ref);
    const body = step['body'] === undefined ? {} : { body: expanded(step['body'], false) };
    const query = step['query'] === undefined ? {} : { query: step['query'] as Record<string, string> };
    const method = step['method'] as 'GET' | 'POST' | 'PATCH' | 'DELETE';
    return session.api().request(method, String(step['path']), { ...body, ...query, ...signal });
  },
  stream: (session, step, ref) => {
    const limit = step['closeAfterEvents'] as number | undefined;
    const close = session.api().stream(
      String(step['path']),
      {
        ...(step['query'] === undefined ? {} : { query: step['query'] as Record<string, string> }),
        ...(step['after'] === undefined ? {} : { after: step['after'] as string }),
        ...signalOf(step, ref),
      },
      (event) => {
        ref.events.push(event);
        if (ref.events.length === limit) present(ref.close, 'the closer')();
      },
      (failure) => ref.ended.push(failure),
    );
    ref.holds(close);
    return undefined;
  },
  watch: (session, _step, ref) => {
    ref.holds(session.host.watch((event) => ref.events.push(event)));
    return undefined;
  },
};

/** The host over a stand-in for the daemon, one case's session. */
class Session {
  readonly made: string[] = [];
  readonly host: LocalHost;
  private readonly waiting: Waiting[] = [];
  private readonly open = new Map<string, OpenResponse>();
  private readonly refs = new Map<string, Ref>();
  private readonly timers: Timer[] = [];
  private where = '';

  constructor(file: Vectors) {
    const client = new DaemonClient({ credential: CREDENTIAL, leaving: { stayed: () => Promise.resolve() } });
    this.host = new LocalHost({
      client,
      app: file.app,
      user: file.user,
      capabilities: CAPABILITIES,
      serverMinor: 7,
      objectUrl: () => 'blob:none',
      saveBlob: () => undefined,
      setTimeout: (handler, ms) => this.timers.push(new Timer(ms, handler)) - 1,
      clearTimeout: (timer) => this.timers[timer as number]?.cancel(),
    });
  }

  api(): NonNullable<LocalHost['api']> {
    return present(this.host.api, 'the host has api.call');
  }

  /** `fetch`, as the stand-in for the daemon: a report is taken at once, every other request waits for a server step. */
  readonly fetch = (path: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (path === Routes.portalErrors) return Promise.resolve(new Response(null, { status: NO_CONTENT }));
    const after = new Headers(init?.headers).get('last-event-id') ?? undefined;
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const position = after === undefined ? '' : ` after=${after}`;
    this.made.push(`${method} ${path}${position}`);
    return new Promise((resolve, reject) => {
      const entry: Waiting = { method, target: path, after, body, signal: init?.signal, resolve, reject };
      this.waiting.push(entry);
      init?.signal?.addEventListener('abort', () => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  };

  private ref(name: unknown): Ref {
    return present(this.refs.get(String(name)), `the page's ${String(name)}`);
  }

  private opened(name: unknown): OpenResponse {
    return present(this.open.get(String(name)), `the response ${String(name)}`);
  }

  /** One step, and then everything the host does without another answer. */
  async run(step: Obj, where: string): Promise<void> {
    this.where = where;
    if (has(step, 'call')) this.call(step);
    else if (has(step, 'abort')) this.ref(step['abort']).abort?.abort();
    else if (has(step, 'close')) present(this.ref(step['close']).close, 'a closer')();
    else if (has(step, 'server')) this.serve(step['server'] as Obj);
    else if (has(step, 'write')) this.opened(step['write']).write(bodyOf(step));
    else if (has(step, 'finish')) this.opened(step['finish']).finish();
    else if (has(step, 'cut')) this.opened(step['cut']).cut();
    else if (has(step, 'tick')) this.tick(step['tick'] as number);
    else this.expect(step['expect'] as Obj);
    await this.settle();
  }

  /** What the page could see of the host and the stand-in, in one line: when it does not change the host has done what it will. */
  private snapshot(): string {
    const refs = [...this.refs.values()].map((ref) =>
      [ref.result === undefined, ref.events.length, ref.steps.length, ref.ended.length].join(),
    );
    return JSON.stringify([this.made.length, this.waiting.length, this.pending(), this.open.size, refs]);
  }

  /**
   * Lets the host do everything that needs no answer from the stand-in: the stand-in answers by promises alone, so a turn of
   * the event loop runs every step that follows from the last one, and the host is let go on until TURNS turns in a row
   * change nothing the page could see (the room for a read the platform hands over a turn later). No time passes and no
   * timer runs.
   */
  private async settle(before = this.snapshot(), quiet = 0, turns = 0): Promise<void> {
    if (quiet >= TURNS) return;
    if (turns > MOST_TURNS) throw new Error(`${this.where}: the host did not settle in ${String(MOST_TURNS)} turns`);
    await turn();
    const now = this.snapshot();
    await this.settle(now, now === before ? quiet + 1 : 0, turns + 1);
  }

  // ---- the page

  private call(step: Obj): void {
    const ref = new Ref();
    this.refs.set(String(step['as']), ref);
    const done = present(CALLERS[String(step['call'])], 'the call')(this, step, ref);
    if (done !== undefined) void ref.await(done);
  }

  // ---- the server

  private serve(server: Obj): void {
    const expects = server['expects'] as Expects;
    const want = expanded(expects.body, false);
    const at = this.waiting.findIndex(
      (each) =>
        each.method === expects.method &&
        each.target === expects.target &&
        each.after === expects.after &&
        isDeepStrictEqual(each.body, want),
    );
    if (at < 0) {
      const waiting = JSON.stringify(this.waiting.map((each) => `${each.method} ${each.target}`));
      throw new Error(
        `${this.where}: the host made no request ${JSON.stringify(expects)}; it is waiting with ${waiting}`,
      );
    }
    const request = present(this.waiting.splice(at, 1)[0], 'the request');
    if (server['fail'] === 'network') request.reject(new TypeError('fetch failed'));
    else request.resolve(this.response(server, request.signal));
  }

  private response(answer: Answer, signal: AbortSignal | null | undefined): Response {
    const headers = new Headers();
    if (answer.failure === true) headers.set('asha-failure', '1');
    if (answer.events === undefined && answer.raw === undefined) {
      const text = bodyOf(answer);
      if (text !== '') headers.set('content-type', 'application/json');
      return new Response(text, { status: answer.status ?? OK, headers });
    }
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (each) => {
        controller = each;
      },
    });
    const live = (): ReadableStreamDefaultController<Uint8Array> => present(controller, 'the stream');
    const open: OpenResponse = {
      write: (bytes) => {
        live().enqueue(encoder.encode(bytes));
      },
      finish: () => {
        live().close();
      },
      cut: () => {
        live().error(new TypeError('terminated'));
      },
    };
    const aborted = (): void => {
      controller?.error(new DOMException('aborted', 'AbortError'));
    };
    if (signal?.aborted === true) aborted();
    signal?.addEventListener('abort', aborted, { once: true });
    open.write(bodyOf(answer));
    const ends: Readonly<Record<string, () => void>> = { finish: open.finish, hold: () => undefined };
    present(ends[answer.then ?? 'finish'], 'the end')();
    if (answer.as !== undefined) this.open.set(answer.as, open);
    return new Response(body, { status: OK, headers: { 'content-type': 'text/event-stream' } });
  }

  private tick(ms: number): void {
    const timer = this.timers.find((each) => each.live && each.ms === ms);
    if (timer === undefined) {
      throw new Error(
        `${this.where}: no timer of ${String(ms)} ms is waiting; the host waits for ${JSON.stringify(this.pending())}`,
      );
    }
    timer.fire();
  }

  private pending(): number[] {
    return this.timers.filter((each) => each.live).map((each) => each.ms);
  }

  // ---- what the page was told

  private same(actual: unknown, spec: Obj, key: string): void {
    expect(JSON.parse(JSON.stringify(actual ?? null)) as unknown, this.where).toStrictEqual(expanded(spec[key], true));
  }

  private expect(spec: Obj): void {
    if (has(spec, 'result')) this.same(this.settled(spec['result']), spec, 'is');
    else if (has(spec, 'pending')) expect(this.ref(spec['pending']).result, this.where).toBeUndefined();
    else if (has(spec, 'events')) this.same(this.ref(spec['events']).events, spec, 'are');
    else if (has(spec, 'steps')) this.same(this.ref(spec['steps']).steps, spec, 'are');
    else if (has(spec, 'ended')) this.same(this.ref(spec['ended']).ended, spec, 'are');
    else if (has(spec, 'timers')) this.same(this.pending(), spec, 'timers');
    else if (has(spec, 'requests')) this.same(this.made, spec, 'requests');
    else if (has(spec, 'host')) this.same(this.property(spec['host']), spec, 'is');
    else this.same(this.waiting.length, spec, 'waiting');
  }

  /** A property of the host, an unbounded number as the word "Infinity" (JSON has none). */
  private property(name: unknown): unknown {
    const value = (this.host as unknown as Obj)[String(name)];
    return value === Number.POSITIVE_INFINITY ? 'Infinity' : value;
  }

  private settled(name: unknown): unknown {
    const result = this.ref(name).result;
    if (result === undefined) throw new Error(`${this.where}: the page's ${String(name)} has not settled`);
    if ('error' in result) throw new Error(`${this.where}: the page's ${String(name)} threw`, { cause: result.error });
    return result.value;
  }

  /** The end of the case: every stream and watch the page held is let go, and nothing is left asked and not answered. */
  finish(where: string): void {
    const left = this.waiting.map((each) => `${each.method} ${each.target}`);
    this.refs.forEach((ref) => ref.close?.());
    expect(left, `${where}: requests the host made that no server step answered`).toEqual([]);
  }
}

/** Runs one case against the host; a failure says the case and the step. */
async function runCase(file: Vectors, each: Case): Promise<void> {
  const session = new Session(file);
  vi.stubGlobal('fetch', session.fetch);
  // A rejection nothing handled is the case's own: held here, so that it fails this case and no other (leftover 21).
  const saved = process.listeners('unhandledRejection');
  const unhandled: unknown[] = [];
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', (reason) => unhandled.push(reason));
  try {
    await each.steps.reduce(async (done, step, at) => {
      await done;
      await session.run(step, `${each.id}, step ${String(at)}`);
    }, Promise.resolve());
    session.finish(each.id);
    expect(unhandled, `${each.id}: rejections that nothing handled`).toEqual([]);
  } finally {
    process.removeAllListeners('unhandledRejection');
    saved.forEach((listener) => process.on('unhandledRejection', listener));
    vi.unstubAllGlobals();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------------------------------------------------------ tests

const forLocal = (each: Case): boolean => each.hosts === undefined || each.hosts.includes('local');
const forWebsiteOnly = (each: Case): boolean => each.hosts?.length === 1 && each.hosts[0] === 'website';

/**
 * The local host fails a case of the website alone at the step the case names (its `failsAt`): the steps before it are held to
 * the local host and are right, the half after is the website's alone.
 */
const failsAtItsStep = (each: Case): Promise<void> =>
  expect(runCase(vectors, each)).rejects.toThrow(`${each.id}, step ${String(each.failsAt)}:`);

describe('LocalHost holds to the vectors', () => {
  it.each(vectors.cases.filter(forLocal).map((each) => [each.id, each] as const))('%s', async (_id, each) => {
    await runCase(vectors, each);
  });

  // A case only the website's host holds is one the local host fails today by a fault the case's `why` names: when the
  // fault is mended the case goes to both hosts, and this is the test that says so.
  it.each(vectors.cases.filter(forWebsiteOnly).map((each) => [each.id, each] as const))(
    'is not passed today, so it stays a case of the website alone: %s',
    async (_id, each) => {
      await failsAtItsStep(each);
    },
  );

  it('is shown to fail: a case of the website alone that names the wrong step is refused', async () => {
    const each = present(vectors.cases.find(forWebsiteOnly), 'a case of the website alone');
    await expect(failsAtItsStep({ ...each, failsAt: (each.failsAt ?? 0) + 1 })).rejects.toThrow();
  });

  it('is shown to fail: a case whose expected result is changed is refused, naming the case and the step', async () => {
    const has2 = (step: Obj): boolean => has(step, 'expect') && has(step['expect'], 'result');
    const wrong = present(
      vectors.cases.find((each) => forLocal(each) && each.steps.some(has2)),
      'a case that expects a result',
    );
    const at = wrong.steps.findIndex(has2);
    const changed: Case = {
      ...wrong,
      steps: wrong.steps.map((step, index) =>
        index === at
          ? { expect: { ...(step['expect'] as Obj), is: { ok: false, reason: 'failed', detail: 'a changed word' } } }
          : step,
      ),
    };
    await expect(runCase(vectors, changed)).rejects.toThrow(`${wrong.id}, step ${String(at)}`);
  });

  it('is shown to fail: a request no server step answers, and one a server step expects that is never made, are each refused', async () => {
    const quiet: Case = { id: 'x', finds: 'x', source: 'x', steps: [{ call: 'run', as: 'r' }] };
    await expect(runCase(vectors, quiet)).rejects.toThrow('no server step answered');
    const absent: Case = {
      ...quiet,
      steps: [{ server: { expects: { method: 'GET', target: '/v1/nothing' }, status: OK, text: '' } }],
    };
    await expect(runCase(vectors, absent)).rejects.toThrow('the host made no request');
  });
});

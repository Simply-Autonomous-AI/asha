// The relay's frames out for an application's own API (docs/plans/chat.md; the Part 2 list S1, S-c, S-e, S-f, S-h,
// S-n, N1, N4, N10; R40, R103, R116, R122, R136, R184, R195): ApiOut frames what the daemon answered or streamed as
// `api_res` and `api_end`, keeps the frames that wait past the lane to 64 and 1 MiB with room for four of a live stream's
// largest parts, paces a stream's parts with no timer while it is idle, joins a stream's waiting plain events where its
// caller's joiner says (a joiner that throws ends the stream), takes the held secrets out of every string again, ends
// when the session is gone, ends every open call with one bare `switch_off` end at the channels' off, latched in the
// relay so an off and on again loses none (read as the page reads them: no call is left without its end), and
// hands its frames to the channel relay's `queueApi`, which keeps at most 4 of them in the session's lane, lets the live
// ones use at most 786,432 bytes of the minute and, while a live frame, a chat frame or model output left in the last
// 5 s, the rest 524,288. Two sinks: a recording one, which takes every frame at once (the framing), and the real
// ChannelRelay with the session's lane modelled as the publisher keeps it (a queue of 8 for these kinds, the oldest
// dropped past it), on a clock of the test's own: no test waits for real time.

import { describe, expect, it } from 'vitest';

import {
  API_IDS_KEPT,
  API_PARTS_SURE_BYTES,
  API_STREAM_PART_MS,
  ApiOut,
  type ApiJoin,
  type ApiOutSink,
  type DaemonResponse,
} from '../../src/daemon/cloud/api-out.js';
import {
  API_LIMITS,
  apiEndBody,
  apiEndOk,
  apiResBody,
  apiResOk,
  type ApiEvent,
  type ApiFailure,
} from '../../src/daemon/cloud/api-frames.js';
import { cleaner } from '../../src/daemon/cloud/channel-content.js';
import { paddedSize } from '../../src/daemon/cloud/relay-crypto.js';
import { kindOf, type HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import { SessionContent } from '../../src/daemon/cloud/session-content.js';
import type { WatchEvent } from '../../src/shared/protocol.js';
import { sseEvent } from '../../src/shared/sse.js';
import { SECRET, message, world, type World } from '../helpers/channel-relay-world.js';
import { RecordingLogger } from '../helpers/fakes.js';

type Fields = Record<string, unknown>;

/** A clock of the test's own: timers run as `advance` reaches them, and the async reads between them settle. */
class Clock {
  at = 1_000_000;
  /** Timers run so far. */
  ran = 0;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** Timers set and neither run nor cancelled. */
  pending(): number {
    return this.timers.filter((each) => !each.cancelled).length;
  }

  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => !each.cancelled && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    this.ran += 1;
    due.run();
    await settle();
    await this.advance(until - this.at);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

interface Taken {
  readonly kind: 'api_res' | 'api_end';
  /** The frame as it is written, `k` included. */
  readonly body: Fields;
  readonly live: boolean;
}

/** A sink that takes every frame it is given, as long as `holding` is below the 2 a mark the relay may hold. */
class RecordingSink implements ApiOutSink {
  readonly frames: Taken[] = [];
  /** What `held` answers, for either mark. */
  holding = 0;
  refuse = false;
  /** The session is gone: `held` says so. */
  gone = false;
  attempts = 0;

  queue(kind: 'api_res' | 'api_end', body: Readonly<Fields>, live: boolean): boolean {
    this.attempts += 1;
    if (this.refuse) return false;
    this.frames.push({ kind, body: { k: kind, ...body }, live });
    return true;
  }

  held(): number | undefined {
    return this.gone ? undefined : this.holding;
  }

  /** The channels: off now, and what an off cut, as the relay latches it until a look takes it. */
  off = false;
  cut: Map<string, number> | undefined;
  readonly watchers = new Set<() => void>();

  look(): { readonly off: boolean; readonly cut: ReadonlyMap<string, number> | undefined } | undefined {
    if (this.gone) return undefined;
    const cut = this.cut;
    this.cut = undefined;
    return { off: this.off, cut };
  }

  /** The bare end the relay builds from an id and a count (R195). */
  switchOff(id: string, count: number, live: boolean): boolean {
    this.frames.push({ kind: 'api_end', body: { k: 'api_end', id, count, failure: SWITCH_OFF }, live });
    return !this.gone;
  }

  onCut(watcher: () => void): () => void {
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  }

  /** The channels go off: what the relay held of each call is counted as cut, and the looks are told. */
  turnOff(lost: Readonly<Record<string, number>> = {}): void {
    this.off = true;
    this.cut = new Map(Object.entries(lost));
    this.watchers.forEach((watcher) => {
      watcher();
    });
  }
}

/** A daemon stream the test writes, a chunk at a time; it counts the stops it is given. */
class Source {
  stopped = 0;
  private readonly items: (string | Error | null)[] = [];
  private wake: (() => void) | undefined;
  readonly chunks: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({ next: () => this.next() }),
  };

  readonly stop = (): void => {
    this.stopped += 1;
  };

  push(text: string): void {
    this.items.push(text);
    this.wake?.();
  }

  end(): void {
    this.items.push(null);
    this.wake?.();
  }

  fail(error: Error): void {
    this.items.push(error);
    this.wake?.();
  }

  private async next(): Promise<IteratorResult<string>> {
    while (this.items.length === 0) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    const item = this.items.shift();
    if (item === null || item === undefined) return { done: true, value: undefined };
    if (item instanceof Error) throw item;
    return { done: false, value: item };
  }
}

const SWITCH_OFF = {
  code: 'switch_off',
  // R237: the words say a call the off ended may have done what it asked, never that it was not sent.
  message:
    "The website's switch was turned off, so the call was ended: if it had reached the application, what it asked may already have been done.",
  retryable: false,
};

const JSON_HEAD = { 'content-type': 'application/json' };
const SSE_HEAD = { 'content-type': 'text/event-stream', 'cache-control': 'no-store' };
const FAILURE_HEAD = { 'content-type': 'application/json', 'asha-failure': '1' };

function answer(status: number, text: string, head: Readonly<Record<string, string>> = JSON_HEAD): DaemonResponse {
  return { status, head, text };
}

function stream(source: Source, head: Readonly<Record<string, string>> = SSE_HEAD, status = 200): DaemonResponse {
  return { status, head, chunks: source.chunks, stop: source.stop };
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** One event as the daemon writes it in its SSE: `event: <type>` and its JSON on one `data:` line. */
const sse = (event: Readonly<Record<string, unknown>> & { readonly type: string }): string => sseEvent(event);

function setup(secrets: readonly string[] = [SECRET]): {
  out: ApiOut;
  sink: RecordingSink;
  clock: Clock;
  logger: RecordingLogger;
} {
  const sink = new RecordingSink();
  const clock = new Clock();
  const logger = new RecordingLogger();
  const out = new ApiOut({ sink, clock, logger, secrets: () => secrets, cal: 'cal-1' });
  return { out, sink, clock, logger };
}

const resOf = (sink: RecordingSink, id: string): Fields[] =>
  sink.frames.filter((each) => each.kind === 'api_res' && each.body['id'] === id).map((each) => each.body);
const endsOf = (sink: RecordingSink, id: string): Fields[] =>
  sink.frames.filter((each) => each.kind === 'api_end' && each.body['id'] === id).map((each) => each.body);
const eventsOf = (frames: readonly Fields[]): Fields[] => frames.flatMap((each) => each['events'] as Fields[]);
const textOf = (frames: readonly Fields[]): string => frames.map((each) => String(each['text'])).join('');

/** The SSE text of the daemon's application stream line `{type:'event', at, event}`. */
const appEvent = (at: string, event: unknown): string => sse({ type: 'event', at, event });

/** A model's text piece as the watch stream writes it, with ids of real length. */
const piece = (text: string, call = '0d3b2f5e-8c1a-4f7e-9b2d-6a5c4e3f2a1b'): string =>
  sse({
    type: 'model_delta',
    handle: 'assistant-1',
    conversation: 'chat-01JFZ8Q4X6V7N2M3K5P9R0T1',
    call,
    seq: 0,
    part: 'text',
    text,
  });

/** The joiner T8b gives the watch stream, as the tests write it: two text pieces of one model call, one text. */
const joinPieces: ApiJoin = (earlier, later) => {
  const a = earlier.data as Fields;
  const b = later.data as Fields;
  const same = ['handle', 'conversation', 'call', 'part'].every((key) => a[key] === b[key]);
  if (earlier.type !== 'model_delta' || later.type !== 'model_delta' || !same) return undefined;
  return { type: 'model_delta', data: { ...a, text: `${String(a['text'])}${String(b['text'])}` } };
};

/** The texts of a stream's model pieces, frame by frame. */
const piecesOf = (frames: readonly Fields[]): string[][] =>
  frames.map((frame) => (frame['events'] as ApiEvent[]).map((each) => String((each.data as Fields)['text'])));

/** Every frame of a call is of its form, and the end comes once, after the call's last `api_res`. */
function wellFormed(sink: RecordingSink, id: string): void {
  const own = sink.frames.filter((each) => each.body['id'] === id);
  own.forEach((each) => {
    expect(each.kind === 'api_res' ? apiResOk(each.body) : apiEndOk(each.body)).toBe(true);
  });
  expect(own.filter((each) => each.kind === 'api_end')).toHaveLength(1);
  expect(own.at(-1)?.kind).toBe('api_end');
  expect(own.at(-1)?.body['count']).toBe(own.length - 1);
  own.slice(0, -1).forEach((each, part) => {
    expect(each.body['part']).toBe(part);
  });
}

describe('an answer (S1, N10, R40)', () => {
  it('a 64 KB answer in 4 parts rebuilt, count 4', async () => {
    const { out, sink } = setup();
    const text = `{"text":"${'a'.repeat(65_536 - 11)}"}`;
    expect(bytes(text)).toBe(65_536);
    expect(out.begin('r1', false)).toBe('begun');
    await out.respond('r1', answer(200, text));
    const parts = resOf(sink, 'r1');
    expect(parts.map((each) => bytes(String(each['text'])))).toEqual([16_384, 16_384, 16_384, 16_384]);
    expect(parts.map((each) => [each['part'], each['parts'], each['status']])).toEqual([
      [0, 4, 200],
      [1, 4, undefined],
      [2, 4, undefined],
      [3, 4, undefined],
    ]);
    expect(textOf(parts)).toBe(text);
    expect(endsOf(sink, 'r1')).toEqual([{ k: 'api_end', id: 'r1', count: 4 }]);
    wellFormed(sink, 'r1');
  });

  it('cuts a part on a character, never inside one; four parts hold 21,844 characters of three bytes and not 21,845', async () => {
    const { out, sink } = setup();
    const fits = '€'.repeat(21_844);
    out.begin('r1', false);
    await out.respond('r1', answer(200, fits));
    expect(resOf(sink, 'r1').map((each) => bytes(String(each['text'])))).toEqual([16_383, 16_383, 16_383, 16_383]);
    expect(textOf(resOf(sink, 'r1'))).toBe(fits);
    // 65,535 bytes, under the answer's 65,536, yet four parts of at most 16,384 bytes cut on a character hold only 65,532.
    out.begin('r2', false);
    await out.respond('r2', answer(200, `${fits}€`));
    expect(resOf(sink, 'r2')).toEqual([]);
    expect(endsOf(sink, 'r2')).toEqual([
      {
        k: 'api_end',
        id: 'r2',
        count: 0,
        failure: { code: 'too_large', message: 'the answer is larger than a page is sent', retryable: false },
      },
    ]);
  });

  it('an empty answer (a 204) is one part with its status, and the end counts it', async () => {
    const { out, sink } = setup();
    out.begin('r1', false);
    await out.respond('r1', answer(204, ''));
    expect(resOf(sink, 'r1')).toEqual([{ k: 'api_res', id: 'r1', part: 0, parts: 1, status: 204, text: '' }]);
    expect(endsOf(sink, 'r1')).toEqual([{ k: 'api_end', id: 'r1', count: 1 }]);
  });

  it('fits any text of 65,527 bytes in four parts, four-byte characters at their worst; 65,531 bytes may not fit (M1)', async () => {
    const { out, sink } = setup();
    // Each of the first three parts ends a byte short of a character: 16,381 bytes, so 9 bytes of the 65,536 are lost.
    const worst = (last: number): string => `${'😀'.repeat(4_095)}a`.repeat(3) + '😀'.repeat(last);
    expect(bytes(worst(4_096))).toBe(API_PARTS_SURE_BYTES);
    out.begin('r1', false);
    await out.respond('r1', answer(200, worst(4_096)));
    expect(resOf(sink, 'r1').map((each) => bytes(String(each['text'])))).toEqual([16_381, 16_381, 16_381, 16_384]);
    expect(bytes(worst(4_097))).toBe(65_531);
    out.begin('r2', false);
    await out.respond('r2', answer(200, worst(4_097)));
    expect(endsOf(sink, 'r2').map((each) => (each['failure'] as Fields)['code'])).toEqual(['too_large']);
  });

  it('ends an answer over 65,536 bytes too_large, and stops reading it', async () => {
    const { out, sink } = setup();
    const source = new Source();
    out.begin('r1', false);
    const done = out.respond('r1', stream(source, JSON_HEAD));
    source.push('a'.repeat(40_000));
    source.push('a'.repeat(30_000));
    await done;
    expect(source.stopped).toBe(1);
    expect(endsOf(sink, 'r1')[0]?.['failure']).toMatchObject({ code: 'too_large', retryable: false });
    expect(resOf(sink, 'r1')).toEqual([]);
  });

  it("a container's 404 for a stream path is an api_res answer, not a stream (N10)", async () => {
    const { out, sink } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source, JSON_HEAD, 404));
    source.push('{"code":"not_found",');
    source.push('"message":"no such feed"}');
    source.end();
    await done;
    expect(resOf(sink, 's1')).toEqual([
      { k: 'api_res', id: 's1', part: 0, parts: 1, status: 404, text: '{"code":"not_found","message":"no such feed"}' },
    ]);
    expect(endsOf(sink, 's1')).toEqual([{ k: 'api_end', id: 's1', count: 1 }]);
  });

  it("an asha-failure answer is api_end, a container's 401 is api_res (R40)", async () => {
    const { out, sink } = setup();
    const failure = { code: 'unauthenticated', message: 'the key has ended', retryable: false };
    out.begin('d1', false);
    await out.respond('d1', answer(401, JSON.stringify(failure), FAILURE_HEAD));
    expect(sink.frames.filter((each) => each.body['id'] === 'd1')).toEqual([
      { kind: 'api_end', body: { k: 'api_end', id: 'd1', count: 0, failure }, live: false },
    ]);
    // The same body from a container, which can set no header of the daemon's: the application's own answer.
    out.begin('c1', false);
    await out.respond('c1', answer(401, JSON.stringify(failure)));
    expect(resOf(sink, 'c1')).toEqual([
      { k: 'api_res', id: 'c1', part: 0, parts: 1, status: 401, text: JSON.stringify(failure) },
    ]);
    expect(endsOf(sink, 'c1')).toEqual([{ k: 'api_end', id: 'c1', count: 1 }]);
  });

  it("keeps a failure's message within 200 bytes, cut with the marker, and its wait", async () => {
    const { out, sink } = setup();
    const long = { code: 'busy', message: 'x'.repeat(300), retryable: true, retryAfterMs: 2_000 };
    out.begin('d1', false);
    await out.respond('d1', answer(503, JSON.stringify(long), FAILURE_HEAD));
    const failure = endsOf(sink, 'd1')[0]?.['failure'] as ApiFailure;
    expect(bytes(failure.message)).toBeLessThanOrEqual(200);
    // The marker is 36 bytes, so 164 of the message stay.
    expect(failure.message).toBe(`${'x'.repeat(164)} [transcript cut: 300 bytes in full]`);
    expect(failure).toMatchObject({ code: 'busy', retryable: true, retryAfterMs: 2_000 });
  });

  it('ends api_failed for a failure of the daemon not of its form, and copies no field it does not name', async () => {
    const { out, sink, logger } = setup();
    out.begin('d1', false);
    await out.respond('d1', answer(500, '{"code":"Not A Code","message":"m","retryable":false}', FAILURE_HEAD));
    expect(endsOf(sink, 'd1')[0]?.['failure']).toMatchObject({ code: 'api_failed', retryable: false });
    expect(logger.entries.filter((each) => each.event === 'cloud.api_call_failed')).toHaveLength(1);
    out.begin('d2', false);
    await out.respond(
      'd2',
      answer(500, '{"code":"internal","message":"m","retryable":false,"stack":"at x"}', FAILURE_HEAD),
    );
    expect(endsOf(sink, 'd2')[0]?.['failure']).toEqual({ code: 'internal', message: 'm', retryable: false });
  });
});

describe('a stream (S1, S-c, S-e, N4)', () => {
  it('sends its head at once, then packs its events, at most 64 to a frame, in their order, at a part each 500 ms', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    await clock.advance(0);
    expect(resOf(sink, 's1')).toEqual([{ k: 'api_res', id: 's1', part: 0, status: 200, events: [] }]);
    source.push(Array.from({ length: 130 }, (_, i) => appEvent(`p${String(i)}`, { n: i })).join(''));
    await clock.advance(0);
    // Two full parts leave as they fill; the last two events wait for the part's pace.
    expect(resOf(sink, 's1').map((each) => (each['events'] as unknown[]).length)).toEqual([0, 64, 64]);
    await clock.advance(API_STREAM_PART_MS);
    expect(resOf(sink, 's1').map((each) => (each['events'] as unknown[]).length)).toEqual([0, 64, 64, 2]);
    source.push(sse({ type: 'end' }));
    await done;
    await clock.advance(API_STREAM_PART_MS);
    const events = eventsOf(resOf(sink, 's1'));
    expect(events.slice(0, 130)).toEqual(
      Array.from({ length: 130 }, (_, i) => ({
        id: `p${String(i)}`,
        type: 'event',
        data: { type: 'event', at: `p${String(i)}`, event: { n: i } },
      })),
    );
    // The stream's own end line passes through as an event, with no id, and api_end follows it.
    expect(events.at(-1)).toEqual({ type: 'end', data: { type: 'end' } });
    resOf(sink, 's1').forEach((each) => {
      expect((each['events'] as unknown[]).length).toBeLessThanOrEqual(API_LIMITS.events);
      expect(bytes(JSON.stringify(each['events']))).toBeLessThanOrEqual(API_LIMITS.eventsTotal);
    });
    expect(source.stopped).toBe(1);
    wellFormed(sink, 's1');
  });

  it('maps a line’s position `at` to the event’s id for an event and a reset, and gives none to any other line', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    source.push(
      [
        appEvent('7.1', { a: 1 }),
        sse({ type: 'reset', at: '7.2' }),
        // A watch event's `at` is a time, not a position: no event of the channel's stream has an id.
        sse({ type: 'message', at: '2026-01-01T00:00:00.000Z', message: message({ text: 'hi' }) }),
        sse({ type: 'end', at: '7.3', failure: { code: 'released', message: 'm', retryable: false } }),
      ].join(''),
    );
    await done;
    await clock.advance(API_STREAM_PART_MS);
    expect(eventsOf(resOf(sink, 's1')).map((each) => [each['type'], each['id']])).toEqual([
      ['event', '7.1'],
      ['reset', '7.2'],
      ['message', undefined],
      ['end', undefined],
    ]);
    // The end's failure is the stream's own and stays in its event: the call itself ended as a frame of the relay.
    expect(endsOf(sink, 's1')).toEqual([{ k: 'api_end', id: 's1', count: 2 }]);
  });

  it('puts an event of the SDK’s largest size through whole, three of them to a frame', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    const largest = { text: 'a'.repeat(16_384 - 11) };
    expect(bytes(JSON.stringify(largest))).toBe(16_384);
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    source.push(Array.from({ length: 6 }, (_, i) => appEvent(`p${String(i)}`, largest)).join(''));
    source.end();
    await done;
    await clock.advance(API_STREAM_PART_MS);
    const parts = resOf(sink, 's1');
    expect(parts.map((each) => (each['events'] as unknown[]).length)).toEqual([0, 3, 3]);
    eventsOf(parts).forEach((each) => {
      expect((each['data'] as Fields)['event']).toEqual(largest);
    });
    wellFormed(sink, 's1');
  });

  it('a 40 KB reply arrives with its text cut at a character and the marker; the application’s own answer returns it whole (N4)', async () => {
    const { out, sink, clock } = setup();
    const whole = 'é'.repeat(20_480);
    expect(bytes(whole)).toBe(40_960);
    const reply = message({ id: 'r-1', from: 'hewo-1', kind: 'output', text: whole });
    const source = new Source();
    out.begin('s1', true);
    const done = out.respond('s1', stream(source));
    source.push(sse({ type: 'message', message: reply }));
    source.end();
    await done;
    await clock.advance(API_STREAM_PART_MS);
    const [event] = eventsOf(resOf(sink, 's1'));
    const text = String(((event?.['data'] as Fields)['message'] as Fields)['text']);
    const marker = ' [transcript cut: 40960 bytes in full]';
    expect(text.endsWith(marker)).toBe(true);
    const kept = text.slice(0, -marker.length);
    expect(kept).toBe('é'.repeat(kept.length));
    expect(bytes(JSON.stringify(event))).toBeLessThanOrEqual(API_LIMITS.event);
    // Cut to fit, not shorter: one more character would not.
    expect(bytes(JSON.stringify(event)) + 2).toBeGreaterThan(API_LIMITS.event);
    // The saved message, read as an answer, is whole.
    out.begin('a1', false);
    await out.respond('a1', answer(200, JSON.stringify({ messages: [reply] })));
    const parts = resOf(sink, 'a1');
    expect(parts).toHaveLength(3);
    const read = JSON.parse(textOf(parts)) as { messages: { text: string }[] };
    expect(read.messages[0]?.text).toBe(whole);
  });

  it('a data line that is not JSON ends api_failed, after the good events before it', async () => {
    const { out, sink, clock, logger } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    source.push(`${appEvent('p1', { ok: 1 })}event: event\ndata: {"type":"event", not json\n\n${appEvent('p2', {})}`);
    await done;
    await clock.advance(API_STREAM_PART_MS);
    expect(eventsOf(resOf(sink, 's1')).map((each) => each['id'])).toEqual(['p1']);
    expect(endsOf(sink, 's1')).toEqual([
      {
        k: 'api_end',
        id: 's1',
        count: 2,
        failure: { code: 'api_failed', message: 'the stream was not in its format', retryable: false },
      },
    ]);
    expect(source.stopped).toBe(1);
    expect(logger.entries.filter((each) => each.event === 'cloud.api_call_failed')).toEqual([
      { level: 'warn', event: 'cloud.api_call_failed', fields: { cal: 'cal-1', why: 'format' } },
    ]);
  });

  it('ends api_failed for an event whose type apiEventProblem refuses, with one log line naming the type (R136)', async () => {
    const { out, sink, clock, logger } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    source.push(`${appEvent('p1', {})}event: Bad-Type\ndata: {"type":"Bad-Type"}\n\n${appEvent('p2', {})}`);
    await done;
    await clock.advance(API_STREAM_PART_MS);
    expect(eventsOf(resOf(sink, 's1')).map((each) => each['id'])).toEqual(['p1']);
    expect(endsOf(sink, 's1')[0]?.['failure']).toEqual({
      code: 'api_failed',
      message: 'the stream held an event the relay does not carry',
      retryable: false,
    });
    const lines = logger.entries.filter((each) => each.event === 'cloud.api_call_failed');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toEqual({
      cal: 'cal-1',
      why: 'event',
      problem:
        'the event type "Bad-Type" is not a lower-case letter and up to 39 lower-case letters, digits and underscores',
    });
  });

  it('ends a stream that breaks off api_failed and retryable', async () => {
    const { out, sink, logger } = setup();
    const source = new Source();
    out.begin('s1', false);
    const done = out.respond('s1', stream(source));
    source.fail(new Error('socket hang up'));
    await done;
    expect(endsOf(sink, 's1')).toEqual([
      {
        k: 'api_end',
        id: 's1',
        count: 1,
        failure: { code: 'api_failed', message: 'the stream broke off; connect again', retryable: true },
      },
    ]);
    expect(logger.entries.find((each) => each.event === 'cloud.api_call_failed')?.fields['why']).toBe('read');
  });
});

describe('a stream, fix round 1: what it read before a break, its timer, its joins (I2, I3, M4)', () => {
  it('a stream that breaks off sends the events it read before the break, then its end', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true);
    const done = out.respond('s1', stream(source));
    await clock.advance(0);
    // Within the head's 500 ms: the piece waits in the open part when the stream breaks.
    source.push(piece('read before the break'));
    await clock.advance(10);
    source.fail(new Error('socket hang up'));
    await done;
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['read before the break']]);
    expect(endsOf(sink, 's1').map((each) => each['count'])).toEqual([2]);
  });

  it('leaves no timer once nothing waits and no stream is open', async () => {
    const { out, clock } = setup();
    out.begin('r1', false);
    await out.respond('r1', answer(200, 'x'));
    await clock.advance(1_000);
    expect(clock.pending()).toBe(0);
  });

  it('leaves no timer while an open stream is idle; its next event sets one, and its part leaves at its pace', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true);
    void out.respond('s1', stream(source));
    await clock.advance(5_000);
    expect(resOf(sink, 's1')).toHaveLength(1);
    expect(clock.pending()).toBe(0);
    // Its pace passed long ago: the piece leaves at once, and nothing is left to look at again.
    source.push(piece('awake'));
    await clock.advance(0);
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['awake']]);
    expect(clock.pending()).toBe(0);
    source.push(piece('again'));
    await clock.advance(0);
    expect(clock.pending()).toBe(1);
    await clock.advance(API_STREAM_PART_MS);
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['awake'], ['again']]);
    expect(clock.pending()).toBe(0);
  });

  it('looks again each 250 ms while a stream’s part waits for the relay, its pace long passed: never sooner', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true);
    void out.respond('s1', stream(source));
    await clock.advance(0);
    sink.holding = 2;
    // Its first part waits in the list for the relay; the next event waits in the open part behind it.
    source.push(piece('one'));
    await clock.advance(API_STREAM_PART_MS);
    source.push(piece('two'));
    await clock.advance(API_STREAM_PART_MS);
    const before = clock.ran;
    await clock.advance(1_000);
    expect(clock.ran - before).toBe(4);
  });

  it('joins two events that wait next to each other as `join` says, in order; one already in a part is never touched', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    const joins: [string, string][] = [];
    const join: ApiJoin = (earlier, later) => {
      joins.push([earlier.type, later.type]);
      return joinPieces(earlier, later);
    };
    out.begin('s1', true, join);
    void out.respond('s1', stream(source));
    await clock.advance(API_STREAM_PART_MS);
    source.push(
      piece('a') +
        piece('b') +
        piece('c', 'other-call') +
        piece('d', 'other-call') +
        appEvent('7', {}) +
        piece('e', 'other-call'),
    );
    await clock.advance(API_STREAM_PART_MS);
    // The part above is sealed: a piece of the same call after it starts an event of its own.
    source.push(piece('f', 'other-call'));
    await clock.advance(API_STREAM_PART_MS);
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['ab', 'cd', 'undefined', 'e'], ['f']]);
    expect(eventsOf(resOf(sink, 's1')).map((each) => each['type'])).toEqual([
      'model_delta',
      'model_delta',
      'event',
      'model_delta',
      'model_delta',
    ]);
    // Asked of each event and the one waiting before it in its part, and of no other pair: never the first of a part,
    // nor a pair with a positioned event in it (review 2's Minor).
    expect(joins).toEqual([
      ['model_delta', 'model_delta'],
      ['model_delta', 'model_delta'],
      ['model_delta', 'model_delta'],
    ]);
  });

  it('makes no join past an event’s 17,408 bytes or not of an event’s form: both go whole, nothing cut', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    const bad: ApiJoin = () => ({ type: 'Not A Type', data: {} });
    out.begin('s1', true, joinPieces);
    out.begin('s2', true, bad);
    void out.respond('s1', stream(source));
    const other = new Source();
    void out.respond('s2', stream(other));
    await clock.advance(API_STREAM_PART_MS);
    const half = 'h'.repeat(9_000);
    source.push(piece(half) + piece(half) + piece('tail'));
    other.push(piece('x') + piece('y'));
    await clock.advance(API_STREAM_PART_MS);
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], [half, `${half}tail`]]);
    expect(piecesOf(resOf(sink, 's2'))).toEqual([[], ['x', 'y']]);
  });

  it('cleans a join of whole secrets again: two pieces that together hold one send it redacted', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true, joinPieces);
    void out.respond('s1', stream(source));
    await clock.advance(API_STREAM_PART_MS);
    source.push(piece(`key ${SECRET.slice(0, 10)}`) + piece(`${SECRET.slice(10)} done`));
    await clock.advance(API_STREAM_PART_MS);
    const sent = JSON.stringify(sink.frames);
    expect(sent).not.toContain(SECRET);
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['key [redacted] done']]);
  });
});

describe('fix round 2: a joiner that throws, what a joiner is offered, a part never overfull, an off (N1, N2, R195)', () => {
  const JOIN_FAILED = {
    code: 'api_failed',
    message: "the server could not join the stream's events",
    retryable: false,
  };
  const throwing: ApiJoin = () => {
    throw new Error(`the joiner broke on ${SECRET}`);
  };

  it('a joiner that throws ends a stream read in chunks api_failed, not retryable, logged with none of its words (N1)', async () => {
    const { out, sink, clock, logger } = setup();
    const source = new Source();
    out.begin('s1', true, throwing);
    const done = out.respond('s1', stream(source));
    await clock.advance(0);
    source.push(piece('a') + piece('b'));
    await done;
    expect(source.stopped).toBe(1);
    // The event before the join went; the join and what follows did not.
    expect(piecesOf(resOf(sink, 's1'))).toEqual([[], ['a']]);
    expect(endsOf(sink, 's1')).toEqual([{ k: 'api_end', id: 's1', count: 2, failure: JOIN_FAILED }]);
    const lines = logger.entries.filter((each) => each.event === 'cloud.api_call_failed');
    expect(lines.map((each) => each.fields)).toEqual([{ cal: 'cal-1', why: 'join' }]);
    expect(JSON.stringify(logger.entries)).not.toContain('broke');
  });

  it('a joiner that throws on a stream given whole as text: the same end, and respond settles (N1)', async () => {
    const { out, sink, logger } = setup();
    out.begin('s1', true, throwing);
    await expect(
      out.respond('s1', { status: 200, head: SSE_HEAD, text: piece('a') + piece('b') }),
    ).resolves.toBeUndefined();
    expect(endsOf(sink, 's1')).toEqual([{ k: 'api_end', id: 's1', count: 2, failure: JOIN_FAILED }]);
    expect(JSON.stringify(logger.entries)).not.toContain('broke');
  });

  it('offers a joiner only two plain events, never one with an id, a reset or an end, and as frozen copies (the Minor)', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    const offered: string[] = [];
    const greedy: ApiJoin = (earlier, later) => {
      offered.push(`${earlier.type}+${later.type}`);
      return { type: 'model_delta', data: { text: 'joined' } };
    };
    out.begin('s1', true, greedy);
    void out.respond('s1', stream(source));
    await clock.advance(0);
    source.push(
      piece('a') + appEvent('7', {}) + sse({ type: 'reset', at: '8' }) + piece('b') + piece('c') + sse({ type: 'end' }),
    );
    await clock.advance(API_STREAM_PART_MS);
    expect(offered).toEqual(['model_delta+model_delta']);
    expect(eventsOf(resOf(sink, 's1')).map((each) => [each['type'], each['id']])).toEqual([
      ['model_delta', undefined],
      ['event', '7'],
      ['reset', '8'],
      ['model_delta', undefined],
      ['end', undefined],
    ]);
    // A joiner that writes to what it is given meets a frozen copy: it throws, and ends the call as one that throws.
    const writer: ApiJoin = (earlier) => {
      (earlier.data as Fields)['text'] = SECRET;
      return undefined;
    };
    const other = new Source();
    out.begin('s2', true, writer);
    void out.respond('s2', stream(other));
    await clock.advance(0);
    other.push(piece('x') + piece('y'));
    await clock.advance(API_STREAM_PART_MS);
    expect(piecesOf(resOf(sink, 's2'))).toEqual([[], ['x']]);
    expect(endsOf(sink, 's2')[0]?.['failure']).toEqual(JOIN_FAILED);
    expect(JSON.stringify(sink.frames)).not.toContain(SECRET);
  });

  it('many joins in one part never overfill it: 70 pieces of 1,000 bytes go whole, over two parts (PV3)', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true, joinPieces);
    void out.respond('s1', stream(source));
    await clock.advance(API_STREAM_PART_MS);
    source.push(piece('x'.repeat(1_000)).repeat(70));
    await clock.advance(API_STREAM_PART_MS * 4);
    expect(endsOf(sink, 's1')).toEqual([]);
    const parts = resOf(sink, 's1');
    expect(parts.length).toBeGreaterThan(2);
    parts.forEach((part) => {
      expect(apiResOk(part)).toBe(true);
    });
    expect(piecesOf(parts).flat().join('')).toBe('x'.repeat(70_000));
  });

  it('at a cut, each open call ends switch_off counting its parts handed less those the relay dropped, and stays usable (R195)', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true);
    void out.respond('s1', stream(source));
    await clock.advance(0);
    source.push(piece('one'));
    await clock.advance(API_STREAM_PART_MS);
    source.push(piece('two'));
    await clock.advance(API_STREAM_PART_MS);
    // Three parts handed; the relay dropped the last two at the off.
    expect(resOf(sink, 's1')).toHaveLength(3);
    out.begin('waits', false);
    sink.turnOff({ s1: 2 });
    expect(source.stopped).toBe(1);
    expect(endsOf(sink, 's1')).toEqual([{ k: 'api_end', id: 's1', count: 1, failure: SWITCH_OFF }]);
    expect(endsOf(sink, 'waits')).toEqual([{ k: 'api_end', id: 'waits', count: 0, failure: SWITCH_OFF }]);
    expect(out.begin('new', false)).toBe('off');
    expect(endsOf(sink, 'new')).toEqual([{ k: 'api_end', id: 'new', count: 0, failure: SWITCH_OFF }]);
    sink.off = false;
    expect(out.begin('later', false)).toBe('begun');
    await out.respond('later', answer(200, 'yes'));
    expect(endsOf(sink, 'later')).toEqual([{ k: 'api_end', id: 'later', count: 1 }]);
  });
});

describe('the caller’s stop of a call (T8b review 1, I2)', () => {
  it('is told of every end that is not the daemon’s own, at once, with its reason, and of none other', async () => {
    const { out, sink, clock } = setup();
    const told: string[] = [];
    const stopOf =
      (id: string) =>
      (why: string): void => {
        told.push(`${id} ${why}`);
      };
    ['waits', 'streams', 'cancelled', 'failed', 'answered', 'refused'].forEach((id) => {
      out.begin(id, id === 'streams', undefined, stopOf(id));
    });
    const source = new Source();
    void out.respond('streams', stream(source));
    await out.respond('answered', answer(200, 'yes'));
    // The daemon's own failure is its end: the caller's stop is not told.
    await out.respond(
      'refused',
      answer(429, JSON.stringify({ code: 'busy', message: 'later', retryable: true }), FAILURE_HEAD),
    );
    out.cancel('cancelled');
    out.fail('failed', { code: 'timeout', message: 'late', retryable: true });
    await clock.advance(0);
    expect(told).toEqual(['cancelled hung_up', 'failed timeout']);
    sink.turnOff();
    expect(told.slice(2).toSorted((a, b) => a.localeCompare(b))).toEqual(['streams switch_off', 'waits switch_off']);
    expect(source.stopped).toBe(1);
    // A close tells each call it still holds.
    sink.off = false;
    out.begin('open', false, undefined, stopOf('open'));
    out.close();
    expect(told.at(-1)).toBe('open closed');
    expect(told).toHaveLength(5);
  });
});

describe('what leaves (N1, R103, R116, R122; T7a review 2)', () => {
  it('redacts a held secret in an answer body, an event text and a failure message in every frame, before the cut', async () => {
    const { out, sink, clock } = setup();
    const clean = cleaner(() => [SECRET]);
    // The secret straddles the first part's end: redacted before the cut, it is in no part, whole or in halves.
    const head = '{"note":"';
    const body = `${head}${'a'.repeat(16_384 - head.length - 10)}${SECRET}${'b'.repeat(20_000)}"}`;
    out.begin('a1', false);
    await out.respond('a1', answer(200, body));
    const parts = resOf(sink, 'a1');
    expect(textOf(parts)).toBe(clean(body));
    expect(textOf(parts)).toContain('[redacted]');

    const source = new Source();
    out.begin('s1', true);
    const done = out.respond('s1', stream(source));
    source.push(
      sse({ type: 'message', message: message({ text: `the key is ${SECRET}.` }) }) +
        appEvent('p1', { [SECRET]: [`x${SECRET}y`] }),
    );
    source.end();
    await done;
    await clock.advance(API_STREAM_PART_MS);

    out.begin('d1', false);
    await out.respond(
      'd1',
      answer(
        500,
        JSON.stringify({ code: 'internal', message: `failed with ${SECRET}`, retryable: false }),
        FAILURE_HEAD,
      ),
    );
    expect(endsOf(sink, 'd1')[0]?.['failure']).toMatchObject({ message: 'failed with [redacted]' });
    const halves = [SECRET.slice(0, 12), SECRET.slice(12)];
    sink.frames.forEach((each) => {
      const written = JSON.stringify(each.body);
      expect(written).not.toContain(SECRET);
      expect(written).not.toContain(halves[0]);
      expect(written).not.toContain(halves[1]);
    });
    expect(eventsOf(resOf(sink, 's1')).map((each) => each['data'])).toEqual([
      { type: 'message', message: message({ text: 'the key is [redacted].' }) },
      { type: 'event', at: 'p1', event: { '[redacted]': ['x[redacted]y'] } },
    ]);
  });

  it('finds a secret JSON escapes in the answer’s text', async () => {
    const quoted = 'pa"ss\\word-4471-zq';
    const { out, sink } = setup([quoted]);
    const body = JSON.stringify({ password: quoted, other: 'kept' });
    out.begin('a1', false);
    await out.respond('a1', answer(200, body));
    expect(JSON.parse(textOf(resOf(sink, 'a1')))).toEqual({ password: '[redacted]', other: 'kept' });
  });

  it('redacts a model piece for whole secrets only, never at its edges, as the saved message is (T7a M1)', async () => {
    const { out, sink, clock } = setup();
    // Each edge looks like a half of the secret. A piece's edges are not the text's: SessionContent held back any half.
    const edged = `${SECRET.slice(-6)} and then ${SECRET.slice(0, 7)}`;
    const source = new Source();
    out.begin('s1', true);
    const done = out.respond('s1', stream(source));
    source.push(
      sse({ type: 'model_delta', handle: 'h', call: 'c1', part: 'text', text: edged }) +
        sse({ type: 'model_delta', handle: 'h', call: 'c1', part: 'text', text: `a ${SECRET} b` }) +
        sse({ type: 'message', message: message({ text: edged }) }),
    );
    source.end();
    await done;
    await clock.advance(API_STREAM_PART_MS);
    const data = eventsOf(resOf(sink, 's1')).map((each) => each['data'] as Fields);
    expect(data[0]?.['text']).toBe(edged);
    expect(data[1]?.['text']).toBe('a [redacted] b');
    // A whole text is cleaned as the saved message was: both its edges.
    expect((data[2]?.['message'] as Fields)['text']).toBe('[redacted] and then [redacted]');
  });

  it('a reasoning delta never reaches ApiOut and uses no byte; one that did would end the call, unsent', async () => {
    const content = new SessionContent(
      cleaner(() => [SECRET]),
      () => [SECRET],
    );
    const piece = { type: 'model_delta', handle: 'h', conversation: 'k1', call: 'c1', seq: 0 } as const;
    const events: WatchEvent[] = [
      { ...piece, part: 'thinking', text: 'a private plan of the model, which no page is given' },
      { ...piece, seq: 1, part: 'tool_args', index: 0, name: 'search', text: '{"query":"private"}' },
      { ...piece, seq: 2, part: 'text', text: 'Here is the answer you asked for, in full words.' },
      { type: 'model_done', handle: 'h', conversation: 'k1', call: 'c1', outcome: 'ok', model: 'm' },
    ];
    const written = events.flatMap((each) => content.watched(each)).map((each) => sseEvent(each as { type: string }));
    const onlyText = new SessionContent(
      cleaner(() => [SECRET]),
      () => [SECRET],
    );
    const textAlone = [events[2], events[3]]
      .flatMap((each) => (each === undefined ? [] : onlyText.watched(each)))
      .map((each) => sseEvent(each as { type: string }));
    expect(written).toEqual(textAlone);

    const run = async (lines: readonly string[]): Promise<RecordingSink> => {
      const { out, sink, clock } = setup();
      const source = new Source();
      out.begin('s1', true);
      const done = out.respond('s1', stream(source));
      source.push(lines.join(''));
      source.end();
      await done;
      await clock.advance(API_STREAM_PART_MS);
      return sink;
    };
    const sent = await run(written);
    const total = (sink: RecordingSink): number =>
      sink.frames.reduce((sum, each) => sum + bytes(JSON.stringify(each.body)), 0);
    expect(eventsOf(resOf(sent, 's1')).map((each) => [each['type'], (each['data'] as Fields)['part']])).toEqual([
      ['model_delta', 'text'],
      ['model_delta', 'text'],
      ['model_done', undefined],
    ]);
    expect(JSON.stringify(sent.frames)).not.toContain('private');
    expect(total(sent)).toBe(total(await run(textAlone)));

    // ApiOut's own guard: a reasoning piece handed to it is a defect upstream, ends the call and is sent nowhere.
    const { out, sink, clock, logger } = setup();
    const source = new Source();
    out.begin('s2', true);
    const done = out.respond('s2', stream(source));
    source.push(sse({ type: 'model_delta', handle: 'h', call: 'c1', part: 'thinking', text: 'private plan' }));
    await done;
    await clock.advance(API_STREAM_PART_MS);
    expect(JSON.stringify(sink.frames)).not.toContain('private');
    expect(endsOf(sink, 's2')[0]?.['failure']).toMatchObject({ code: 'api_failed' });
    expect(logger.entries.find((each) => each.event === 'cloud.api_call_failed')?.fields['why']).toBe('piece');
  });
});

describe('calls: ids, cancels, the session’s end, a sink that refuses (S-h, R136)', () => {
  const NOT_RUNNING: ApiFailure = { code: 'not_running', message: 'the team is not running', retryable: false };

  it('ignores a repeated id while its call runs and after it ended, and forgets the oldest past 1,024', async () => {
    const { out, sink } = setup();
    expect(out.begin('a', false)).toBe('begun');
    expect(out.begin('a', false)).toBe('repeated');
    await out.respond('a', answer(200, '{}'));
    expect(out.begin('a', true)).toBe('repeated');
    expect(endsOf(sink, 'a')).toHaveLength(1);
    for (let i = 0; i < API_IDS_KEPT - 1; i += 1) {
      out.begin(`b${String(i)}`, false);
      out.fail(`b${String(i)}`, NOT_RUNNING);
    }
    expect(out.begin('a', false)).toBe('repeated');
    out.begin('c', false);
    expect(out.begin('a', false)).toBe('begun');
    expect(API_IDS_KEPT).toBe(1_024);
  });

  it('drops a cancelled call’s waiting frames, its end too, and ends it once; a cancel of an unknown call does nothing', async () => {
    const { out, sink, clock } = setup();
    sink.holding = 2;
    out.begin('r1', false);
    await out.respond('r1', answer(200, 'x'.repeat(40_000)));
    expect(out.waiting).toEqual({ frames: 4, bytes: expect.any(Number) as number });
    out.cancel('r1');
    out.cancel('r1');
    out.cancel('nobody');
    expect(out.waiting.frames).toBe(1);
    sink.holding = 0;
    await clock.advance(250);
    expect(sink.frames).toEqual([
      {
        kind: 'api_end',
        body: {
          k: 'api_end',
          id: 'r1',
          count: 0,
          failure: { code: 'hung_up', message: 'the page cancelled the call', retryable: false },
        },
        live: false,
      },
    ]);
    expect(out.begin('r1', false)).toBe('repeated');
  });

  it('sends nothing more for a session that ends in mid-answer, stops its streams and leaves no timer', async () => {
    const { out, sink, clock } = setup();
    sink.holding = 2;
    const source = new Source();
    out.begin('s1', true);
    const done = out.respond('s1', stream(source));
    out.begin('r1', false);
    await out.respond('r1', answer(200, 'x'.repeat(40_000)));
    source.push(appEvent('p1', {}));
    await clock.advance(0);
    expect(clock.pending()).toBeGreaterThan(0);
    out.close();
    expect(source.stopped).toBe(1);
    expect(clock.pending()).toBe(0);
    expect(out.waiting).toEqual({ frames: 0, bytes: 0 });
    sink.holding = 0;
    source.push(appEvent('p2', {}));
    source.end();
    await done;
    await clock.advance(5_000);
    expect(sink.frames).toEqual([]);
    // A response that lands after the end is stopped and sends nothing; nothing new begins.
    const late = new Source();
    expect(out.begin('s2', false)).toBe('closed');
    await out.respond('r1', stream(late));
    expect(late.stopped).toBe(1);
    expect(sink.frames).toEqual([]);
  });

  it('takes a refusal of the sink as the session’s end: nothing more is given it, every stream is stopped', async () => {
    const { out, sink, clock, logger } = setup();
    sink.refuse = true;
    const source = new Source();
    out.begin('s1', true);
    void out.respond('s1', stream(source));
    out.begin('r1', false);
    await out.respond('r1', answer(200, 'x'.repeat(40_000)));
    await clock.advance(5_000);
    expect(sink.attempts).toBe(1);
    expect(source.stopped).toBe(1);
    expect(clock.pending()).toBe(0);
    expect(logger.entries.filter((each) => each.event === 'cloud.api_sink_refused')).toHaveLength(1);
  });

  it('a session gone without close(): `held` says so, and the next chunk, a heartbeat too, stops an idle stream (M5)', async () => {
    const { out, sink, clock } = setup();
    const source = new Source();
    out.begin('s1', true);
    void out.respond('s1', stream(source));
    await clock.advance(1_000);
    const before = sink.frames.length;
    sink.gone = true;
    source.push(': heartbeat\n\n');
    await clock.advance(0);
    expect(source.stopped).toBe(1);
    expect(clock.pending()).toBe(0);
    expect(out.begin('s2', false)).toBe('closed');
    expect(sink.frames).toHaveLength(before);
  });

  it('logs a response for a call it never began, and stops it', async () => {
    const { out, sink, logger } = setup();
    const source = new Source();
    await out.respond('zz', stream(source));
    expect(source.stopped).toBe(1);
    expect(sink.frames).toEqual([]);
    expect(logger.entries.filter((each) => each.event === 'cloud.api_unknown_call')).toHaveLength(1);
  });
});

describe('the waiting list past the lane (S-h): 64 frames and 1 MiB, with room kept for the live frames', () => {
  it('keeps room for a live stream’s head and four of its largest parts when the answers fill theirs to the byte (M3)', async () => {
    const { out, sink, clock } = setup();
    sink.holding = 2;
    let calls = 0;
    // Answers, each as large as still fits, until not one byte more does.
    for (const size of [65_536, 16_000, 8_000, 4_000, 2_000, 1_000, 500, 250, 125, 60, 30, 15, 8, 4, 2, 1]) {
      for (let admitted = true; admitted;) {
        const before = out.waiting.bytes;
        calls += 1;
        out.begin(`r${String(calls)}`, false);
        await out.respond(`r${String(calls)}`, answer(200, 'x'.repeat(size)));
        admitted = out.waiting.bytes > before;
      }
    }
    const filled = out.waiting.bytes;
    const source = new Source();
    out.begin('live', true);
    const done = out.respond('live', stream(source));
    // Four events of 16,300 bytes of text fill a part: 65,5xx bytes of events, the most a part holds.
    for (let i = 0; i < 16; i += 1) source.push(appEvent(`p${String(i)}`, { text: 'y'.repeat(16_300) }));
    source.end();
    await done;
    const live = out.waiting.bytes - filled;
    expect(live).toBeGreaterThan(4 * 65_500);
    sink.holding = 0;
    await clock.advance(5_000);
    expect(endsOf(sink, 'live')).toEqual([{ k: 'api_end', id: 'live', count: 5 }]);
    expect(eventsOf(resOf(sink, 'live'))).toHaveLength(16);
  });

  it('ends the next call busy when the answers fill their share, and still takes every live frame', async () => {
    const { out, sink, clock } = setup();
    sink.holding = 2;
    const text = 'x'.repeat(65_536);
    for (let i = 0; i < 16; i += 1) {
      out.begin(`r${String(i)}`, false);
      await out.respond(`r${String(i)}`, answer(200, text));
    }
    // An answer of 4 parts is 65,765 to 65,769 bytes of frames: eleven fill 723,419 of the answers' 786,432, a twelfth
    // would pass it. The other five end busy, alone.
    expect(out.waiting).toEqual({ frames: 11 * 5 + 5, bytes: 723_419 });
    const source = new Source();
    out.begin('live', true);
    const done = out.respond('live', stream(source));
    for (let i = 0; i < 3; i += 1) {
      source.push(appEvent(`p${String(i)}`, { text: 'y'.repeat(16_000) }));
      await clock.advance(API_STREAM_PART_MS);
    }
    source.end();
    await done;
    await clock.advance(API_STREAM_PART_MS);
    sink.holding = 0;
    await clock.advance(1_000);
    expect(eventsOf(resOf(sink, 'live')).map((each) => each['id'])).toEqual(['p0', 'p1', 'p2']);
    // While its head waited, its three events were packed into one part.
    expect(endsOf(sink, 'live')[0]).toEqual({ k: 'api_end', id: 'live', count: 2 });
    expect(
      sink.frames
        .filter((each) => each.kind === 'api_end' && each.body['failure'] === undefined)
        .map((each) => each.body['id']),
    ).toEqual(['live', ...Array.from({ length: 11 }, (_, i) => `r${String(i)}`)]);
    // Live frames went first; the busy ends went in the order the calls came.
    const firstAnswer = sink.frames.findIndex((each) => each.body['id'] !== 'live');
    expect(sink.frames.slice(0, firstAnswer).every((each) => each.live)).toBe(true);
    expect(
      sink.frames.filter((each) => each.kind === 'api_end' && each.body['failure'] !== undefined).map((e) => e.body),
    ).toEqual(
      [11, 12, 13, 14, 15].map((i) => ({
        k: 'api_end',
        id: `r${String(i)}`,
        count: 0,
        failure: {
          code: 'busy',
          message: 'the server has too many answers waiting for this page; try again shortly',
          retryable: true,
          retryAfterMs: 2_000,
        },
      })),
    );
  });
});

// ---------------------------------------------------------------- through the relay, the session's lane modelled

interface Published {
  readonly at: number;
  readonly kind: string;
  readonly body: Fields;
}

/** A session whose lane is the publisher's: a queue per kind (8 for these kinds), the oldest dropped past it, a request of up to 5 frames at a time, each taking `publishMs`. */
interface Lane {
  readonly sent: { at: number; kind: string; body: Fields; bytes: number }[];
  readonly published: Published[];
  dropped: number;
  /** The most `api_res` and `api_end` frames ever waiting in the lane at once. */
  mostApi: number;
}

/** `told: false` leaves ApiOut untold of an off, so it learns it at its next look alone (the relay's latch, R195). */
async function laneWorld(publishMs: number, told = true): Promise<{ w: World; lane: Lane; out: ApiOut }> {
  const w = world();
  // The relay reads the channels' mode at its start: off until then, and nothing of the API leaves while it is off.
  await w.relay.start();
  const lane: Lane = { sent: [], published: [], dropped: 0, mostApi: 0 };
  const waiting: { kind: string; body: Fields }[] = [];
  let inFlight = false;
  const publish = (): void => {
    if (inFlight || waiting.length === 0) return;
    inFlight = true;
    const taken = waiting.splice(0, 5);
    w.clock.schedule(() => {
      taken.forEach((each) => lane.published.push({ at: w.clock.now(), ...each }));
      inFlight = false;
      publish();
    }, publishMs);
  };
  w.relay.opened({
    sid: 's1',
    cal: 'cal-s1',
    role: 'owner',
    waiting: (kind) => waiting.filter((each) => each.kind === kind).length,
    reads: () => new Set(),
    send: (frame: Exclude<HostFrame, { readonly kind: 'host_bye' }>) => {
      if (!('body' in frame)) throw new Error('not a frame of these kinds');
      const body = { k: frame.kind, ...frame.body };
      const same = waiting.filter((each) => each.kind === frame.kind);
      const oldest = same[0];
      if (same.length >= (kindOf(frame.kind)?.queue ?? 5) && oldest !== undefined) {
        waiting.splice(waiting.indexOf(oldest), 1);
        lane.dropped += 1;
      }
      waiting.push({ kind: frame.kind, body });
      lane.sent.push({ at: w.clock.now(), kind: frame.kind, body, bytes: paddedSize(bytes(JSON.stringify(body))) });
      const api = waiting.filter((each) => each.kind === 'api_res' || each.kind === 'api_end').length;
      lane.mostApi = Math.max(lane.mostApi, api);
      publish();
      return true;
    },
  });
  const out = new ApiOut({
    sink: {
      queue: (kind, body, live) => w.relay.queueApi('s1', kind, body, live),
      held: (live) => w.relay.apiHeld('s1', live),
      look: () => w.relay.apiSwitch('s1'),
      switchOff: (id, count, live) => w.relay.apiSwitchOff('s1', id, count, live),
      onCut: (watcher) => (told ? w.relay.onApiCut('s1', watcher) : () => undefined),
    },
    clock: w.clock,
    logger: w.logger,
    secrets: () => [SECRET],
    cal: 'cal-s1',
  });
  return { w, lane, out };
}

const isApi = (kind: string): boolean => kind === 'api_res' || kind === 'api_end';

const setMode = (w: World, mode: 'on' | 'off'): void => {
  w.settings = w.settings === undefined ? undefined : { ...w.settings, mode };
};

/**
 * The page's reading of what reached it (web's `ApiCalls`, S-f, with the harness's own checks of each frame's form): a call
 * is over once it holds its end and the frames the end counts, an answer all its parts and a stream its parts from 0 below
 * the count, and then reads as its failure's code or `ok`; `bad_frames` where the frames do not fit the count, which the
 * page ends a call with; `open` where it still waits.
 */
function pageReads(frames: readonly { readonly kind: string; readonly body: Fields }[]): Record<string, string> {
  const calls = new Map<string, { parts: Fields[]; end: Fields | undefined }>();
  frames
    .filter((frame) => isApi(frame.kind))
    .forEach((frame) => {
      expect(frame.kind === 'api_res' ? apiResOk(frame.body) : apiEndOk(frame.body)).toBe(true);
      const id = String(frame.body['id']);
      const call = calls.get(id) ?? { parts: [], end: undefined };
      calls.set(id, call);
      if (frame.kind === 'api_end') call.end = frame.body;
      else call.parts.push(frame.body);
    });
  const read = ({ parts, end }: { parts: Fields[]; end: Fields | undefined }): string => {
    if (end === undefined) return 'open';
    const count = Number(end['count']);
    const failure = end['failure'] as Fields | undefined;
    const over = typeof failure?.['code'] === 'string' ? failure['code'] : 'ok';
    const head = parts.find((part) => 'parts' in part);
    if (head !== undefined) {
      if (Number(head['parts']) !== count) return 'bad_frames';
      return parts.length === count ? over : 'open';
    }
    const held = new Set(parts.map((part) => Number(part['part'])));
    if ([...held].some((part) => part >= count)) return 'bad_frames';
    return Array.from({ length: count }, (_, part) => held.has(part)).every(Boolean) ? over : 'open';
  };
  return Object.fromEntries([...calls].map(([id, call]) => [id, read(call)]));
}

/** A bare end of the off (R195): its id, its count and the failure, nothing of the application. */
const bareOff = (body: Fields): boolean =>
  Object.keys(body)
    .sort((a, b) => a.localeCompare(b))
    .join() === 'count,failure,id,k' && JSON.stringify(body['failure']) === JSON.stringify(SWITCH_OFF);

describe('through the relay: the lane, the rank and the minute (S-h, S-n, M3)', () => {
  it('at most 4 frames in the lane; 16 calls ending in one turn put 16 ends in order, dropped 0', async () => {
    // AppSync slow to answer: a request takes 2 s, so the relay's 4 a second would fill the kind's queue of 8.
    const { w, lane, out } = await laneWorld(2_000);
    const failure: ApiFailure = { code: 'not_running', message: 'the team is not running', retryable: false };
    for (let i = 0; i < 16; i += 1) {
      out.begin(`e${String(i)}`, false);
      out.fail(`e${String(i)}`, failure);
    }
    await w.clock.advance(60_000);
    expect(lane.published.map((each) => each.body['id'])).toEqual(
      Array.from({ length: 16 }, (_, i) => `e${String(i)}`),
    );
    expect(lane.published.every((each) => each.kind === 'api_end' && each.body['count'] === 0)).toBe(true);
    expect(lane.dropped).toBe(0);
    expect(lane.mostApi).toBe(4);
  });

  it('refuses a frame for a session that is not open, and says it holds none: the session is gone', async () => {
    const { w } = await laneWorld(100);
    expect(w.relay.queueApi('nobody', 'api_end', { id: 'x', count: 0 }, false)).toBe(false);
    expect(w.relay.apiHeld('nobody', false)).toBeUndefined();
    expect(w.relay.apiHeld('s1', false)).toBe(0);
  });

  it('at the off every open call ends with one bare switch_off end counting what left; nothing else of the API leaves after the ch_list off (R195)', async () => {
    const { w, lane, out } = await laneWorld(2_000);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    for (let i = 0; i < 6; i += 1) {
      out.begin(`r${String(i)}`, false);
      void out.respond(`r${String(i)}`, answer(200, 'x'.repeat(40_000)));
    }
    // A call still with the daemon when the mode drops: nothing of it made yet.
    out.begin('slow', false);
    await w.clock.advance(500);
    source.push(piece('before the off'));
    await w.clock.advance(100);
    // The lane is slow: frames wait in the relay and in ApiOut when the mode drops.
    expect(w.relay.apiHeld('s1', false)).toBeGreaterThan(0);
    expect(out.waiting.frames).toBeGreaterThan(0);
    setMode(w, 'off');
    await w.clock.advance(2_000);
    const off = lane.sent.findIndex((each) => each.kind === 'ch_list' && each.body['mode'] === 'off');
    expect(off).toBeGreaterThan(-1);
    expect(source.stopped).toBe(1);
    expect(out.waiting).toEqual({ frames: 0, bytes: 0 });
    expect(w.relay.queueApi('s1', 'api_end', { id: 'late', count: 0 }, false)).toBe(false);
    expect(w.relay.apiSwitch('s1')).toEqual({ off: true, cut: undefined });
    // The daemon's answer comes after: stopped, and nothing more of it.
    const late = new Source();
    await out.respond('slow', stream(late));
    expect(late.stopped).toBe(1);
    source.push(piece('after the off'));
    await w.clock.advance(120_000);
    const after = lane.sent.slice(off).filter((each) => isApi(each.kind));
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((each) => each.kind !== 'api_end' || !bareOff(each.body))).toEqual([]);
    // The page: every call ended, none left waiting.
    expect(pageReads(lane.published)).toEqual({
      live: 'switch_off',
      r0: 'ok',
      r1: 'switch_off',
      r2: 'switch_off',
      r3: 'switch_off',
      r4: 'switch_off',
      r5: 'switch_off',
      slow: 'switch_off',
    });
    expect(w.logger.entries.filter((each) => each.event === 'cloud.api_unknown_call')).toEqual([]);
  });

  it('an end the relay held at the off leaves again as a bare switch_off end, counting the parts that left (PV1)', async () => {
    const { w, lane, out } = await laneWorld(3_000);
    for (let i = 0; i < 7; i += 1) w.relay.queueApi('s1', 'api_end', { id: `f${String(i)}`, count: 0 }, false);
    await w.clock.advance(100);
    out.begin('r', false);
    await out.respond('r', answer(200, 'small'));
    // f4 to f6 wait in the relay behind a full lane, and r's part and end in ApiOut, behind them.
    expect(w.relay.apiHeld('s1', false)).toBe(3);
    expect(out.waiting.frames).toBe(2);
    setMode(w, 'off');
    await w.clock.advance(60_000);
    const off = lane.sent.findIndex((each) => each.kind === 'ch_list' && each.body['mode'] === 'off');
    const after = lane.sent.slice(off).filter((each) => isApi(each.kind));
    // f4 had gone into the lane at the off; f5 and f6, ends the relay dropped, leave again bare, and r ends bare too.
    expect(after.map((each) => [each.body['id'], each.body['count'], bareOff(each.body)])).toEqual([
      ['f5', 0, true],
      ['f6', 0, true],
      ['r', 0, true],
    ]);
    expect(pageReads(lane.published)['r']).toBe('switch_off');
  });

  it('the relay counts a held end again by what left: the parts it dropped come off its count, the rest it holds goes (R195)', async () => {
    const { w, lane } = await laneWorld(3_000, false);
    for (let i = 0; i < 3; i += 1) w.relay.queueApi('s1', 'api_end', { id: `f${String(i)}`, count: 0 }, false);
    const part = (n: number): Fields =>
      apiResBody({ id: 'q', part: n, ...(n === 0 ? { status: 200 } : {}), events: [{ type: 'event', data: { n } }] });
    [0, 1, 2].forEach((n) => w.relay.queueApi('s1', 'api_res', part(n), true));
    w.relay.queueApi('s1', 'api_end', apiEndBody({ id: 'q', count: 3 }), true);
    w.relay.queueApi('s1', 'api_res', apiResBody({ id: 'n', part: 0, parts: 1, status: 200, text: 'held' }), false);
    await w.clock.advance(100);
    // The lane took f0 to f2 and q's first part; the rest waits here.
    expect(lane.sent.map((each) => each.body['id'])).toEqual(['f0', 'f1', 'f2', 'q']);
    setMode(w, 'off');
    await w.clock.advance(10_000);
    // A second part of q left before the off; its third and its end were dropped, and the end leaves bare, counting 2.
    expect(lane.sent.slice(4).map((each) => [each.kind, each.body['id'], each.body['count']])).toEqual([
      ['api_res', 'q', undefined],
      ['ch_list', undefined, undefined],
      ['api_end', 'q', 2],
    ]);
    expect(pageReads(lane.published)['q']).toBe('switch_off');
    // n had no end here: what it lost waits for ApiOut's look (untold here), and until then the relay takes nothing new.
    expect(w.relay.queueApi('s1', 'api_end', { id: 'g', count: 0 }, false)).toBe(false);
    expect(w.relay.apiSwitch('s1')).toEqual({ off: true, cut: new Map([['n', 1]]) });
    expect(w.relay.apiSwitch('s1')).toEqual({ off: true, cut: undefined });
  });

  it('an off and on again before ApiOut looks: its next look ends the calls of before, and a call after the on is answered (RV1)', async () => {
    const { w, lane, out } = await laneWorld(3_000, false);
    for (let i = 0; i < 4; i += 1) w.relay.queueApi('s1', 'api_end', { id: `f${String(i)}`, count: 0 }, false);
    await w.clock.advance(100);
    const source = new Source();
    out.begin('s', true);
    void out.respond('s', stream(source));
    out.begin('r', false);
    await out.respond('r', answer(200, 'small'));
    await w.clock.advance(600);
    source.push(piece('dropped at the off'));
    await w.clock.advance(600);
    expect(out.waiting).toEqual({ frames: 0, bytes: 0 });
    setMode(w, 'off');
    await w.clock.advance(2_000);
    setMode(w, 'on');
    await w.clock.advance(2_000);
    // Untold, it has not looked: the relay keeps what it cut and takes nothing new until it does.
    expect(w.relay.queueApi('s1', 'api_end', { id: 'g', count: 0 }, false)).toBe(false);
    expect(out.begin('after', false)).toBe('begun');
    expect(source.stopped).toBe(1);
    await out.respond('after', answer(200, 'answered'));
    await w.clock.advance(60_000);
    const read = pageReads(lane.published);
    expect({ s: read['s'], r: read['r'], after: read['after'] }).toEqual({
      s: 'switch_off',
      r: 'switch_off',
      after: 'ok',
    });
    expect(Object.values(read).filter((each) => each === 'open')).toEqual([]);
  });

  it('two offs and ons before ApiOut looks: the second keeps what the first cut, and the stream it ended reads switch_off (G4)', async () => {
    const { w, lane, out } = await laneWorld(3_000, false);
    for (let i = 0; i < 5; i += 1) w.relay.queueApi('s1', 'api_end', { id: `f${String(i)}`, count: 0 }, false);
    await w.clock.advance(100);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    await w.clock.advance(600);
    source.push(piece('held at the first off'));
    await w.clock.advance(600);
    for (let round = 0; round < 2; round += 1) {
      setMode(w, 'off');
      await w.clock.advance(2_000);
      setMode(w, 'on');
      await w.clock.advance(2_000);
    }
    // Untold, it looks at the stream's next chunk alone: what the first off cut must still be latched then.
    source.push(': heartbeat\n\n');
    await w.clock.advance(30_000);
    expect(pageReads(lane.sent)['live']).toBe('switch_off');
  });

  it('a call begun while the channels are off is answered switch_off, told from a repeated id; one after the on is answered (RV2)', async () => {
    const { w, lane, out } = await laneWorld(100);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    await w.clock.advance(1_000);
    setMode(w, 'off');
    await w.clock.advance(2_000);
    expect(source.stopped).toBe(1);
    expect(out.begin('x', false)).toBe('off');
    expect(out.begin('x', false)).toBe('repeated');
    expect(out.begin('live', true)).toBe('repeated');
    setMode(w, 'on');
    await w.clock.advance(2_000);
    expect(out.begin('y', false)).toBe('begun');
    await out.respond('y', answer(200, 'answered'));
    await w.clock.advance(5_000);
    expect(pageReads(lane.published)).toEqual({ live: 'switch_off', x: 'switch_off', y: 'ok' });
  });

  it('a stream begun in the off’s tick, before ApiOut looks, is answered switch_off, and the one before it ended (RV2)', async () => {
    const { w, lane, out } = await laneWorld(100, false);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    await w.clock.advance(1_000);
    setMode(w, 'off');
    await w.clock.advance(2_000);
    // Untold and idle, the stream still runs: its next look ends it.
    expect(source.stopped).toBe(0);
    expect(out.begin('next', true)).toBe('off');
    expect(source.stopped).toBe(1);
    setMode(w, 'on');
    await w.clock.advance(2_000);
    expect(out.begin('after', true)).toBe('begun');
    const after = new Source();
    void out.respond('after', stream(after));
    await w.clock.advance(1_000);
    after.push(sse({ type: 'end' }));
    await w.clock.advance(5_000);
    expect(pageReads(lane.published)).toEqual({ live: 'switch_off', next: 'switch_off', after: 'ok' });
  });

  it('the live minute lets go of what is a minute old: a live stream still moves in its third minute (PV2)', async () => {
    const { w, lane, out } = await laneWorld(150);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    // 80 pieces a second, no joiner: past the 786,432 of a minute, so the bound holds it from about 53 s on.
    for (let i = 0; i < 750; i += 1) {
      source.push(Array.from({ length: 16 }, (_, j) => piece(` w${String(i)}.${String(j)}`)).join(''));
      await w.clock.advance(200);
    }
    const live = lane.sent.filter((each) => each.body['id'] === 'live');
    expect(live.filter((each) => each.at > w.clock.now() - 30_000).length).toBeGreaterThan(10);
    expect(live.filter((each) => each.kind === 'api_end')).toEqual([]);
  });

  it('a chat frame alone holds the answers to their share for 5 s (I2)', async () => {
    const { w, lane } = await laneWorld(100);
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    // What the subscription sent is older than 5 s.
    await w.clock.advance(6_000);
    w.daemon.emit('chat', { type: 'message', message: message({}) as never });
    await w.clock.advance(0);
    expect(lane.sent.at(-1)?.kind).toBe('ch_event');
    const events = Array.from({ length: 4 }, (_, i) => ({ type: 'event', data: { n: i, text: 'x'.repeat(15_000) } }));
    for (let i = 0; i < 12; i += 1)
      w.relay.queueApi('s1', 'api_res', { id: `b${String(i)}`, part: 0, status: 200, events }, false);
    await w.clock.advance(3_000);
    const api = lane.sent.filter((each) => isApi(each.kind));
    expect(api.length).toBeGreaterThan(0);
    expect(api.reduce((sum, each) => sum + each.bytes, 0)).toBeLessThanOrEqual(524_288);
  });

  it('model output alone, a ch_delta, holds the answers to their share for 5 s (I2)', async () => {
    const { w, lane } = await laneWorld(100);
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: message({}) as never });
    // Every chat frame so far is older than 5 s; then a model's piece.
    await w.clock.advance(6_000);
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'k',
      seq: 0,
      part: 'text',
      // Long enough that the relay's redactor lets most of it go before the model's end.
      text: 'thinking aloud '.repeat(20),
    });
    await w.clock.advance(300);
    expect(lane.sent.at(-1)?.kind).toBe('ch_delta');
    expect(lane.sent.filter((each) => each.kind !== 'ch_delta').every((each) => each.at < w.clock.now() - 5_000)).toBe(
      true,
    );
    const events = Array.from({ length: 4 }, (_, i) => ({ type: 'event', data: { n: i, text: 'x'.repeat(15_000) } }));
    for (let i = 0; i < 12; i += 1)
      w.relay.queueApi('s1', 'api_res', { id: `b${String(i)}`, part: 0, status: 200, events }, false);
    await w.clock.advance(3_000);
    const api = lane.sent.filter((each) => isApi(each.kind));
    expect(api.length).toBeGreaterThan(0);
    expect(api.reduce((sum, each) => sum + each.bytes, 0)).toBeLessThanOrEqual(524_288);
  });

  it('ranks the queued frames by the live mark: a live frame that came last leaves first', async () => {
    const { w, lane } = await laneWorld(2_000);
    const end = (id: string): Fields => ({ id, count: 0 });
    // Fill the lane: 4 frames wait for the slow request.
    for (let i = 0; i < 5; i += 1) w.relay.queueApi('s1', 'api_end', end(`f${String(i)}`), false);
    // f0 is in the slow request, f1 to f4 wait in the lane: the lane is full, whatever the rate allows.
    await w.clock.advance(1_000);
    expect(lane.sent).toHaveLength(5);
    for (let i = 0; i < 3; i += 1) w.relay.queueApi('s1', 'api_end', end(`n${String(i)}`), false);
    w.relay.queueApi('s1', 'api_res', { id: 'l0', part: 0, status: 200, events: [] }, true);
    expect(w.relay.apiHeld('s1', false)).toBe(3);
    expect(w.relay.apiHeld('s1', true)).toBe(1);
    await w.clock.advance(20_000);
    const after = lane.sent.map((each) => each.body['id']).slice(5);
    expect(after).toEqual(['l0', 'n0', 'n1', 'n2']);
    expect(lane.dropped).toBe(0);
  });

  it('16 answers loading: a streamed reply’s first frame and each of its events leave within 1 s', async () => {
    const { w, lane, out } = await laneWorld(100);
    for (let i = 0; i < 16; i += 1) {
      out.begin(`r${String(i)}`, false);
      void out.respond(`r${String(i)}`, answer(200, 'x'.repeat(65_536)));
    }
    await w.clock.advance(3_000);
    const source = new Source();
    out.begin('live', true);
    const openedAt = w.clock.now();
    void out.respond('live', stream(source));
    const pushedAt: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      await w.clock.advance(300);
      source.push(sse({ type: 'model_delta', handle: 'h', call: 'c', part: 'text', text: `piece ${String(i)}` }));
      pushedAt.push(w.clock.now());
    }
    await w.clock.advance(2_000);
    const live = lane.published.filter((each) => each.body['id'] === 'live');
    expect((live[0]?.at ?? Infinity) - openedAt).toBeLessThanOrEqual(1_000);
    const arrived = pushedAt.map((_, i) => {
      const frame = live.find((each) =>
        (each.body['events'] as Fields[]).some((e) => (e['data'] as Fields)['text'] === `piece ${String(i)}`),
      );
      return (frame?.at ?? Infinity) - (pushedAt[i] ?? 0);
    });
    expect(Math.max(...arrived)).toBeLessThanOrEqual(1_000);
    expect(lane.dropped).toBe(0);
  });

  it('lifts the answers’ bound 5 s after the last live frame: they may use the minute beyond 524,288 bytes', async () => {
    const { w, lane, out } = await laneWorld(100);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    await w.clock.advance(1_000);
    source.end();
    await w.clock.advance(1_000);
    const liveLast = Math.max(...lane.sent.filter((each) => each.body['id'] === 'live').map((each) => each.at));
    await w.clock.advance(5_000);
    for (let i = 0; i < 16; i += 1) {
      out.begin(`r${String(i)}`, false);
      void out.respond(`r${String(i)}`, answer(200, `${String(i).padStart(2, '0')}${'x'.repeat(40_000)}`));
    }
    await w.clock.advance(60_000);
    const answers = lane.sent.filter((each) => isApi(each.kind) && each.body['id'] !== 'live');
    expect(answers[0]?.at).toBeGreaterThanOrEqual(liveLast + 5_000);
    const busiest = Math.max(
      ...answers.map((frame) =>
        answers.filter((each) => each.at <= frame.at && each.at > frame.at - 60_000).reduce((s, e) => s + e.bytes, 0),
      ),
    );
    // All 64 frames of the 16 answers in one minute: three parts and an end each, padded 20,480 + 20,480 + 8,192 + 1,024,
    // so 802,816 bytes, over the 524,288 a live frame in the last 5 s would hold them to.
    expect({ frames: answers.length, busiest }).toEqual({ frames: 64, busiest: 802_816 });
  });

  it('counts the API frames in the session’s 1 MiB of the minute, once each', async () => {
    const { w, lane } = await laneWorld(100);
    const events = Array.from({ length: 4 }, (_, i) => ({ type: 'event', data: { n: i, text: 'x'.repeat(15_000) } }));
    for (let i = 0; i < 24; i += 1) {
      w.relay.queueApi('s1', 'api_res', { id: `b${String(i)}`, part: 0, status: 200, events }, false);
    }
    await w.clock.advance(59_000);
    const first = lane.sent.filter((each) => isApi(each.kind));
    const padded = first[0]?.bytes ?? 0;
    expect(padded).toBe(61_440);
    // 17 frames of 61,440 are 1,044,480 bytes; an 18th would pass 1,048,576 until the first leaves the minute.
    expect(first).toHaveLength(17);
    await w.clock.advance(80_000);
    expect(lane.sent.filter((each) => isApi(each.kind))).toHaveLength(24);
    expect(lane.dropped).toBe(0);
  });

  it('the 16 answers use at most 524,288 bytes of a minute while a live frame went in the last 5 s; neither starves', async () => {
    const { w, lane, out } = await laneWorld(100);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    const ends: { id: string; at: number }[] = [];
    for (let i = 0; i < 16; i += 1) {
      out.begin(`r${String(i)}`, false);
      void out.respond(`r${String(i)}`, answer(200, `${String(i).padStart(2, '0')}${'x'.repeat(40_000)}`));
    }
    // The chat's live text: a model piece every 250 ms for four minutes.
    const pushedAt: number[] = [];
    for (let i = 0; i < 960; i += 1) {
      source.push(
        sse({ type: 'model_delta', handle: 'h', call: 'c', part: 'text', text: `${String(i)} ${'w'.repeat(60)}` }),
      );
      pushedAt.push(w.clock.now());
      await w.clock.advance(250);
      lane.published
        .filter(
          (each) =>
            each.kind === 'api_end' && each.body['id'] !== 'live' && !ends.some((e) => e.id === each.body['id']),
        )
        .forEach((each) => ends.push({ id: String(each.body['id']), at: each.at }));
    }
    await w.clock.advance(2_000);
    const sent = lane.sent.filter((each) => isApi(each.kind));
    const liveSent = sent.filter((each) => each.body['id'] === 'live');
    const answers = sent.filter((each) => each.body['id'] !== 'live');
    // The rule, at every answer frame sent while a live frame went in the 5 s before it.
    answers.forEach((frame) => {
      const liveBefore = liveSent.some((each) => each.at <= frame.at && each.at > frame.at - 5_000);
      if (!liveBefore) return;
      const minute = answers.filter((each) => each.at <= frame.at && each.at > frame.at - 60_000);
      expect(minute.reduce((sum, each) => sum + each.bytes, 0)).toBeLessThanOrEqual(524_288);
    });
    // The session's whole minute, every kind: 1 MiB.
    lane.sent.forEach((frame) => {
      const minute = lane.sent.filter((each) => each.at <= frame.at && each.at > frame.at - 60_000);
      expect(minute.reduce((sum, each) => sum + each.bytes, 0)).toBeLessThanOrEqual(1_048_576);
    });
    // Neither starves: every live piece left within 1 s, and every answer ended, none of them busy.
    const live = lane.published.filter((each) => each.body['id'] === 'live');
    const latest = pushedAt.map((at, i) => {
      const frame = live.find((each) =>
        (each.body['events'] as Fields[]).some((e) =>
          String((e['data'] as Fields)['text']).startsWith(`${String(i)} `),
        ),
      );
      return (frame?.at ?? Infinity) - at;
    });
    expect(Math.max(...latest)).toBeLessThanOrEqual(1_000);
    expect(ends.map((each) => each.id)).toEqual(Array.from({ length: 16 }, (_, i) => `r${String(i)}`));
    expect(lane.published.filter((each) => each.kind === 'api_end' && each.body['failure'] !== undefined)).toEqual([]);
    expect(lane.dropped).toBe(0);
    expect(lane.mostApi).toBeLessThanOrEqual(4);
    // The numbers of this run (the test's clock, so the same each run): the answers' busiest minute is within one frame
    // of their 524,288, so that bound is what paced them; the last of them ended 69.85 s in; the slowest live piece took
    // 850 ms, the first, which came just after the head: its part's 500 ms, then the group's next turn (the relay's own
    // tick at 500 ms gave its turn to an answer's frame), then the request's 100 ms; and the session's busiest minute,
    // every kind, was 645,120 of its 1,048,576.
    const minuteOf = (frames: typeof sent, frame: (typeof sent)[number]): number =>
      frames.filter((each) => each.at <= frame.at && each.at > frame.at - 60_000).reduce((sum, e) => sum + e.bytes, 0);
    expect({
      answersBusiest: Math.max(...answers.map((frame) => minuteOf(answers, frame))),
      lastAnswerEndedS: ((ends.at(-1)?.at ?? 0) - (pushedAt[0] ?? 0)) / 1_000,
      slowestLiveMs: Math.max(...latest),
      sessionBusiest: Math.max(...lane.sent.map((frame) => minuteOf(lane.sent, frame))),
      liveFrames: liveSent.length,
    }).toEqual({
      answersBusiest: 522_240,
      lastAnswerEndedS: 69.85,
      slowestLiveMs: 850,
      sessionBusiest: 645_120,
      liveFrames: 481,
    });
  });

  it('live streams fill at most 786,432 bytes of a session’s minute, so an answer begun at 60 s ends within 30 s (I3)', async () => {
    const { w, lane, out } = await laneWorld(150);
    const source = new Source();
    out.begin('live', true);
    void out.respond('live', stream(source));
    const start = w.clock.now();
    let askedAt = 0;
    // A fast model with no joiner: 100 pieces a second, 20 each 200 ms, for 90 s; its frames reach the 786,432 at about
    // 42 s, so the answer is asked while they hold it.
    for (let i = 0; i < 450; i += 1) {
      if (i === 300) {
        askedAt = w.clock.now();
        out.begin('ans', false);
        void out.respond('ans', answer(200, 'x'.repeat(30_000)));
      }
      source.push(Array.from({ length: 20 }, (_, j) => piece(` w${String(i)}.${String(j)}`)).join(''));
      await w.clock.advance(200);
    }
    await w.clock.advance(5_000);
    const live = lane.sent.filter((each) => each.body['id'] === 'live');
    const busiest = Math.max(
      ...live.map((frame) =>
        live.filter((each) => each.at <= frame.at && each.at > frame.at - 60_000).reduce((s, e) => s + e.bytes, 0),
      ),
    );
    expect(busiest).toBeLessThanOrEqual(786_432);
    // The bound held them: their busiest minute is within one part of it.
    expect(busiest).toBeGreaterThan(786_432 - 122_880);
    const ended = lane.sent.find((each) => each.body['id'] === 'ans' && each.kind === 'api_end');
    expect(ended?.body['failure']).toBeUndefined();
    expect((ended?.at ?? Infinity) - askedAt).toBeLessThanOrEqual(30_000);
    expect(askedAt - start).toBe(60_000);
  });

  it('100 pieces a second for five minutes, joined: never more than 2 s behind, never busy; an answer begun at 60 s ends within 30 s (I3)', async () => {
    const { w, lane, out } = await laneWorld(150);
    const source = new Source();
    out.begin('live', true, joinPieces);
    void out.respond('live', stream(source));
    const start = w.clock.now();
    let whole = '';
    const chunks: { at: number; upTo: number }[] = [];
    let askedAt = 0;
    for (let i = 0; i < 3_000; i += 1) {
      if (i === 600) {
        askedAt = w.clock.now();
        out.begin('ans', false);
        void out.respond('ans', answer(200, 'x'.repeat(30_000)));
      }
      const texts = Array.from({ length: 10 }, (_, j) => ` w${String(i)}.${String(j)}`);
      source.push(texts.map((text) => piece(text)).join(''));
      whole += texts.join('');
      chunks.push({ at: w.clock.now(), upTo: whole.length });
      await w.clock.advance(100);
    }
    await w.clock.advance(5_000);
    // The text as the page gets it, frame by frame as they were published: all of it, in order.
    let shown = '';
    const shownAt: { at: number; upTo: number }[] = [];
    lane.published
      .filter((each) => each.body['id'] === 'live' && each.kind === 'api_res')
      .forEach((frame) => {
        shown += piecesOf([frame.body]).flat().join('');
        shownAt.push({ at: frame.at, upTo: shown.length });
      });
    expect(shown).toBe(whole);
    const behind = chunks.map((chunk) => (shownAt.find((each) => each.upTo >= chunk.upTo)?.at ?? Infinity) - chunk.at);
    expect(Math.max(...behind)).toBeLessThanOrEqual(2_000);
    const ends = lane.sent.filter((each) => each.kind === 'api_end');
    expect(ends.filter((each) => each.body['id'] === 'live')).toEqual([]);
    const ended = ends.find((each) => each.body['id'] === 'ans');
    expect(ended?.body['failure']).toBeUndefined();
    expect((ended?.at ?? Infinity) - askedAt).toBeLessThanOrEqual(30_000);
    expect(askedAt - start).toBe(60_000);
    expect(lane.dropped).toBe(0);
  });
});

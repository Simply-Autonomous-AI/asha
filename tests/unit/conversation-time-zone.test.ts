// The person's time zone through the daemon (docs/plans/chat-vera.md R3, A3): `POST /v1/conversations` takes an optional
// `timeZone`, checks it and never refuses for it. A good zone reaches the agent on its input, and no copy a watcher, the
// transcript, the pending record, a log line or the stream is given; a zone that is not a string, is over 64 characters, is not
// of the zone form or is not known to `Intl` (`Etc/Unknown` among them) is dropped, the message still accepted and posted with
// none, with exactly one `conversation.time_zone_dropped` that names the reason and never the value. The server and its
// channel are the real ones (tests/helpers/server-harness.ts); the daemon's restart runs on the in-memory store as
// tests/unit/channel-redeliver-thread.test.ts's does.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { zoneProblem } from '../../src/daemon/agents/time-zone.js';
import { PendingRecord } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type Delivery, type WatchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { DISK_LOAD_TIMEOUT_MS, assetTar, harness, type Harness } from '../helpers/persistence.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { MemoryStateFs } from '../helpers/state-fakes.js';

vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const ZONE = 'America/Chicago';
const NOW = '2026-12-20T04:30:00.000Z';
const DELIVERY_MS = 60_000;
const LONGEST = 64;

describe('zoneProblem: why a value is not a zone the daemon can use', () => {
  it.each([
    [ZONE, undefined],
    ['UTC', undefined],
    ['Etc/GMT+6', undefined],
    ['A'.repeat(LONGEST), 'unknown'],
    ['A'.repeat(LONGEST + 1), 'too-long'],
    [7, 'not-a-string'],
    [null, 'not-a-string'],
    [{}, 'not-a-string'],
    ['', 'form'],
    ['/etc/localtime', 'form'],
    ['CST6CDT,M3.2.0,M11.1.0', 'form'],
    ['America/Chi cago', 'form'],
    ['Etc/Unknown', 'unknown'],
    ['Mars/Olympus', 'unknown'],
  ])('%j is %s', (value, reason) => {
    expect(zoneProblem(value)).toBe(reason);
  });
});

let h: ServerHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.useRealTimers();
});

/** `lab` with hewo-1 on it, and the deliveries it is given. */
function lab(): { readonly delivered: Delivery[] } {
  const delivered: Delivery[] = [];
  present(h, 'h')
    .channels.get('lab')
    .join('hewo', { deliver: (d) => delivered.push(d), deliveryTimeoutMs: DELIVERY_MS });
  return { delivered };
}

/** A message to hewo-1 with the body's own fields, its stream read to the `posted` event and then hung up. */
async function sent(body: Record<string, unknown>): Promise<{ status: number; events: Record<string, unknown>[] }> {
  const response = await present(h, 'h').request(Routes.conversations, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'lab', user: 'alice', to: 'hewo-1', message: 'weather today?', ...body }),
  });
  if (response.status !== 200) return { status: response.status, events: [] };
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const events: Record<string, unknown>[] = [];
  while (!events.some((event) => event['type'] === 'posted')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    events.push(...(sse.push(text.decode(chunk.value, { stream: true })) as Record<string, unknown>[]));
  }
  await reader.cancel();
  return { status: response.status, events };
}

const dropped = (): unknown[] =>
  present(h, 'h')
    .logger.entries.filter((entry) => entry.event === 'conversation.time_zone_dropped')
    .map((entry) => [entry.level, entry.fields]);

describe('POST /v1/conversations {timeZone} (R3, A3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  });

  it('gives the agent the zone on its input, and no watcher, stream or log line anything of it', async () => {
    h = await serverHarness({});
    const { delivered } = lab();
    const watched: WatchEvent[] = [];
    h.channels.get('lab').watchAll((event) => watched.push(event));
    const { status, events } = await sent({ timeZone: ZONE });
    expect(status).toBe(200);
    expect(delivered.map((d) => [d.message.text, d.message.timeZone])).toEqual([['weather today?', ZONE]]);
    // The message the stream, the watchers and the log are told is the message without it.
    const posted = events.find((event) => event['type'] === 'posted') as { message: Record<string, unknown> };
    expect('timeZone' in posted.message).toBe(false);
    const told = watched.flatMap((event) => (event.type === 'message' ? [event.message] : []));
    expect(told.map((m) => 'timeZone' in m)).toEqual([false]);
    expect(dropped()).toEqual([]);
    expect(JSON.stringify([events, watched, h.logger.entries])).not.toContain(ZONE);
  });

  it('a body with no zone gives the agent an input with no key timeZone, and logs nothing about a zone', async () => {
    h = await serverHarness({});
    const { delivered } = lab();
    expect((await sent({})).status).toBe(200);
    expect(delivered.map((d) => 'timeZone' in d.message)).toEqual([false]);
    expect(dropped()).toEqual([]);
  });

  it.each([
    ['Mars/Olympus', 'unknown'],
    ['Etc/Unknown', 'unknown'],
    ['A'.repeat(LONGEST + 1), 'too-long'],
    [7, 'not-a-string'],
    ['/etc/localtime', 'form'],
  ])(
    'drops %j with one time_zone_dropped (%s), the answer still 200 and the message posted without it',
    async (value, reason) => {
      h = await serverHarness({});
      const { delivered } = lab();
      const { status, events } = await sent({ timeZone: value });
      expect(status).toBe(200);
      expect(events.map((event) => event['type'])).toContain('posted');
      expect(delivered.map((d) => [d.message.text, 'timeZone' in d.message])).toEqual([['weather today?', false]]);
      expect(dropped()).toEqual([['info', { channel: 'lab', reason }]]);
      // No field of any log line holds the value.
      expect(JSON.stringify(h.logger.entries)).not.toContain(String(value));
    },
  );

  it('logs the drop once where the message is posted: a replay of the same send under its key posts nothing and logs nothing', async () => {
    h = await serverHarness({});
    const { delivered } = lab();
    const first = await sent({ key: 'k1', timeZone: 'Mars/Olympus' });
    const again = await sent({ key: 'k1', timeZone: 'Mars/Olympus' });
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(delivered.map((d) => d.message.text)).toEqual(['weather today?']);
    expect(dropped()).toEqual([['info', { channel: 'lab', reason: 'unknown' }]]);
  });

  it('logs nothing for a zone dropped from a message that was not posted', async () => {
    h = await serverHarness({});
    lab();
    const refused = await sent({ to: 'nobody-9', timeZone: 'Mars/Olympus' });
    expect(refused.events.map((event) => event['type'])).not.toContain('posted');
    expect(dropped()).toEqual([]);
  });

  it('is allowed beside an answer to an ask and used by nothing: the answer is never refused for a zone', async () => {
    h = await serverHarness({});
    const { delivered } = lab();
    const first = await sent({});
    const conversation = (first.events.find((e) => e['type'] === 'posted') as { message: { conversation: string } })
      .message.conversation;
    h.channels.get('lab').postToConversation({
      from: 'hewo-1',
      kind: 'output',
      conversation,
      text: 'which day?',
      asks: true,
      parentSpanId: 'b'.repeat(16),
    });
    const answer = await sent({ conversation, to: undefined, timeZone: ZONE, message: 'Tuesday' });
    expect(answer.status).toBe(200);
    expect(delivered.map((d) => [d.message.text, 'timeZone' in d.message])).toEqual([
      ['weather today?', false],
      ['Tuesday', false],
    ]);
  });
});

describe('the zone after a restart (R3: never in the pending record)', () => {
  const IDENTITY = { channel: 'main', team: null, name: 'keeper' };
  const START = Date.parse('2026-09-28T00:00:00.000Z');
  const FIRST_AND_SECOND = 2;
  let fs: MemoryStateFs;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: START });
    fs = new MemoryStateFs();
  });

  async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
  }

  async function received(world: Harness, container: string, n: number): Promise<Delivery[]> {
    await flush();
    const inbox = present(world.inbox.get(container), `inbox for ${container}`);
    expect(inbox).toHaveLength(n);
    return inbox;
  }

  it('gives the agent the zone with the input, writes none to its record, and a re-send after a restart carries none', async () => {
    const first = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await first.supervisor.launchNew('keeper', first.main, first.sink);
    const container = first.container();
    const contents = present(first.runtime.contents.get(container), 'runtime contents');
    contents.set('/memory', assetTar('memory', { 'u1/facts.json': '{"fact":"blue"}' }));
    contents.set('/workspace', assetTar('workspace', { 'notes.md': 'kept' }));
    first.input('saved one', 'ivy');
    const [savedOne] = await received(first, container, 1);
    first.ack(container, present(savedOne, 'the first delivery'));
    await flush();
    const claimed = first.main.claimUser('ivy');
    first.main.postToConversation({
      from: claimed.id,
      kind: 'input',
      text: 'do task 3',
      key: 'send-7',
      timeZone: ZONE,
    });
    const inbox = await received(first, container, FIRST_AND_SECOND);
    expect(inbox.map((d) => d.message.timeZone)).toEqual([undefined, ZONE]);
    // The record of unsaved deliveries has the text and the key, and nothing of the zone.
    const written = await PendingRecord.load({ fs: first.fs, dir: first.state.agentDir(IDENTITY) });
    expect(written.entries.map((e) => [e.text, e.key])).toEqual([['do task 3', 'send-7']]);
    expect(JSON.stringify(written.entries)).not.toContain(ZONE);
    expect(JSON.stringify(first.logger.entries)).not.toContain(ZONE);

    const second = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      idPrefix: 'run2-',
    });
    const watched: WatchEvent[] = [];
    second.main.watchAll((event) => watched.push(event));
    await second.supervisor.launchNew('keeper', second.main, second.sink);
    const [resent] = await received(second, second.container(), 1);
    expect([resent?.message.text, resent?.message.key, 'timeZone' in present(resent, 'the re-send').message]).toEqual([
      'do task 3',
      'send-7',
      false,
    ]);
    expect(JSON.stringify([watched, second.logger.entries])).not.toContain(ZONE);
    expect(
      JSON.stringify((await PendingRecord.load({ fs: second.fs, dir: second.state.agentDir(IDENTITY) })).entries),
    ).not.toContain(ZONE);
  });
});

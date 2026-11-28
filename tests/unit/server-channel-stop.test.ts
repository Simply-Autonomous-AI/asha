// `POST /v1/channel/stop` on the real server (docs/plans/archive/portal-demo-stop.md R1, R6): its refusals, and its stream of
// ChannelStopEvent, with a stand-in for the supervisor's channel stop and for the idle model servers' stop.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, ChannelStopFailed, type AgentSupervisor } from '../../src/daemon/agents/index.js';
import { ChannelRequestInvalid } from '../../src/daemon/channel/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { DaemonServerProps } from '../../src/daemon/server.js';
import { Routes, type ChannelStopEvent } from '../../src/shared/protocol.js';
import { SSE_CONTENT_TYPE } from '../../src/shared/sse.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { diskFull, failingErrorRecord, readThenFail, unhandledRejections } from '../helpers/stream-cut.js';

let h: ServerHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The `data:` of each SSE event in a body, in order. */
function eventsOf(text: string): ChannelStopEvent[] {
  return text
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data: ')))
    .filter((line): line is string => line !== undefined)
    .map((line) => JSON.parse(line.slice('data: '.length)) as ChannelStopEvent);
}

/** A supervisor stand-in with two agents on `p05-1`, recording each stopChannel call. */
function supervisor(
  stop: AgentSupervisor['stopChannel'] = (_name, _source, stopped) => {
    stopped('lead-1');
    stopped('worker-a-1');
    return Promise.resolve(['lead-1', 'worker-a-1']);
  },
) {
  const calls: [string, string][] = [];
  const stand: Partial<AgentSupervisor> = {
    hasAgentsOn: (channel: string) => channel === 'p05-1',
    agentsOn: (channel: string) => (channel === 'p05-1' ? ['lead-1', 'worker-a-1'] : []),
    stopChannel: (name, source, stopped) => {
      calls.push([name, source]);
      return stop(name, source, stopped);
    },
  };
  return { stand, calls };
}

const post = (body: unknown) =>
  present(h, 'h').request(Routes.channelStop, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** A response's headers, but its `date`, which is the wall clock's (as server-conversations.test.ts reads them). */
function headersOf(headers: Headers): Record<string, string> {
  const all = Object.fromEntries(headers.entries());
  expect(typeof all['date']).toBe('string');
  delete all['date'];
  return all;
}

/** A JSON answer whole: its status, its headers (but `date`) and its body. */
async function answered(response: Response): Promise<{ status: number; headers: unknown; body: unknown }> {
  return { status: response.status, headers: headersOf(response.headers), body: await response.json() };
}

/** The headers of a JSON refusal to fetch, which keeps its connection alive. */
const JSON_HEADERS = {
  'content-type': 'application/json',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
};

describe('POST /v1/channel/stop', () => {
  it('streams stopping, each agent stopped, each idle model server stopped, then stopped', async () => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>().mockResolvedValue(['tiny-model']);
    h = await serverHarness(stand, { stopIdleModels });

    const response = await post({ channel: 'p05-1', source: 'portal' });

    expect([response.status, headersOf(response.headers)]).toEqual([
      200,
      {
        'content-type': SSE_CONTENT_TYPE,
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
      },
    ]);
    // The body whole, as the CLI and the portal read it: each event's `event:` and `data:` lines.
    expect(await response.text()).toBe(
      'event: stopping\ndata: {"type":"stopping","channel":"p05-1","handles":["lead-1","worker-a-1"]}\n\n' +
        'event: agent_stopped\ndata: {"type":"agent_stopped","handle":"lead-1"}\n\n' +
        'event: agent_stopped\ndata: {"type":"agent_stopped","handle":"worker-a-1"}\n\n' +
        'event: model_server_stopped\ndata: {"type":"model_server_stopped","model":"tiny-model"}\n\n' +
        'event: stopped\ndata: {"type":"stopped","channel":"p05-1","handles":["lead-1","worker-a-1"],"modelServers":["tiny-model"]}\n\n',
    );
    expect([calls, stopIdleModels.mock.calls]).toEqual([[['p05-1', 'portal']], [[]]]);
    // The stop and the idle stop log for themselves, in the supervisor and the model servers: the route adds nothing.
    expect(h.logger.entries).toEqual([]);
  });

  it('answers 404 unknown_channel for a channel with no agent, stopping nothing', async () => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });

    const response = await post({ channel: 'quiet', source: 'cli' });

    expect(await answered(response)).toEqual({
      status: 404,
      headers: JSON_HEADERS,
      body: { error: 'no agent is on channel "quiet"', reason: 'unknown_channel' },
    });
    expect([calls, stopIdleModels.mock.calls, h.logger.entries]).toEqual([[], [], []]);
  });

  it.each([
    [{ source: 'portal' }, 'channel must be a non-empty string'],
    [{ channel: 'Not A Name', source: 'portal' }, 'channel must be a channel name (/^[a-z][a-z0-9-]{0,31}$/)'],
    [{ channel: 'p05-1' }, 'source must be portal or cli'],
    [{ channel: 'p05-1', source: 'web' }, 'source must be portal or cli'],
    [{ channel: 'p05-1', source: 'cli', extra: 1 }, 'unknown field(s): extra'],
  ])('refuses %j with 400, stopping nothing', async (body, error) => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });

    const response = await post(body);

    expect(await answered(response)).toEqual({ status: 400, headers: JSON_HEADERS, body: { error } });
    expect([calls, stopIdleModels.mock.calls, h.logger.entries]).toEqual([[], [], []]);
  });

  it('refuses a request without the credential with 401, stopping nothing', async () => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });

    const response = await fetch(`${h.base}${Routes.channelStop}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'p05-1', source: 'cli' }),
    });

    expect(await answered(response)).toEqual({
      status: 401,
      headers: { ...JSON_HEADERS, 'www-authenticate': 'Bearer' },
      body: { error: 'missing control credential; the CLI reads it from daemon.json' },
    });
    expect([calls, stopIdleModels.mock.calls]).toEqual([[], []]);
    // The refusal's record, written at once: the first of its window (RefusalLog).
    expect(h.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'http.refused',
        fields: { method: 'POST', path: Routes.channelStop, reason: 'credential_missing', api: 'v1', count: 1 },
      },
    ]);
  });

  it('answers 503 stopping while the daemon stops', async () => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels, stopping: () => true });

    const response = await post({ channel: 'p05-1', source: 'cli' });

    expect(await answered(response)).toEqual({
      status: 503,
      headers: JSON_HEADERS,
      body: { error: 'the daemon is stopping', reason: 'stopping' },
    });
    expect([calls, stopIdleModels.mock.calls, h.logger.entries]).toEqual([[], [], []]);
  });

  it("ends with one error event when the channel's stop fails, and stops no model server", async () => {
    const { stand, calls } = supervisor(() =>
      Promise.reject(new ChannelStopFailed('p05-1', 'lead-1 still running after the stop')),
    );
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });

    const events = eventsOf(await (await post({ channel: 'p05-1', source: 'portal' })).text());

    expect(events).toEqual([
      { type: 'stopping', channel: 'p05-1', handles: ['lead-1', 'worker-a-1'] },
      {
        type: 'error',
        reason: 'channel_stop_failed',
        detail: 'the stop of channel p05-1 failed: lead-1 still running after the stop',
      },
    ]);
    expect([calls, stopIdleModels.mock.calls]).toEqual([[['p05-1', 'portal']], []]);
    // The failure is logged where it happened, in the supervisor (agent.channel_stop_failed): the route adds nothing.
    expect(h.logger.entries).toEqual([]);
  });

  it("ends with one error event, logged, when the idle model servers' stop fails after the agents stopped", async () => {
    const { stand, calls } = supervisor();
    const failure = new Error('llama-server would not stop');
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>().mockRejectedValue(failure);
    h = await serverHarness(stand, { stopIdleModels });

    const events = eventsOf(await (await post({ channel: 'p05-1', source: 'cli' })).text());

    expect(events).toEqual([
      { type: 'stopping', channel: 'p05-1', handles: ['lead-1', 'worker-a-1'] },
      { type: 'agent_stopped', handle: 'lead-1' },
      { type: 'agent_stopped', handle: 'worker-a-1' },
      {
        type: 'error',
        reason: 'channel_stop_failed',
        detail: "its agents stopped, but the idle model servers' stop failed: llama-server would not stop",
      },
    ]);
    expect([calls, stopIdleModels.mock.calls]).toEqual([[['p05-1', 'cli']], [[]]]);
    expect(h.logger.entries).toEqual([
      { level: 'error', event: 'model_server.stop_idle_failed', fields: { channel: 'p05-1', error: failure } },
    ]);
  });

  it('goes on after its reader hangs up: the agents stopped, then the idle model servers, nothing logged, nothing unhandled', async () => {
    const rejections = unhandledRejections();
    try {
      const stopping = Promise.withResolvers<string[]>();
      let tell!: (handle: string) => void;
      const { stand, calls } = supervisor((_name, _source, stopped) => {
        tell = stopped;
        return stopping.promise;
      });
      const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>().mockResolvedValue(['tiny-model']);
      // The server's own count of the request's end (idle-shutdown R3): its response closed, as the hang-up closes it.
      const closed = Promise.withResolvers<undefined>();
      h = await serverHarness(stand, {
        stopIdleModels,
        activity: () => () => {
          closed.resolve(undefined);
        },
      });
      const hangUp = new AbortController();
      const response = await present(h, 'h').request(Routes.channelStop, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'p05-1', source: 'cli' }),
        signal: hangUp.signal,
      });
      const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        'event: stopping\ndata: {"type":"stopping","channel":"p05-1","handles":["lead-1","worker-a-1"]}\n\n',
      );

      hangUp.abort();
      await closed.promise;
      // The stop, still going, tells its handles and ends; then the idle model servers are stopped, as for a reader.
      // What follows the stop's end is the route's own turns alone, each a microtask: one event-loop turn ends them.
      tell('lead-1');
      tell('worker-a-1');
      stopping.resolve(['lead-1', 'worker-a-1']);
      await rejections.settled();

      expect([calls, stopIdleModels.mock.calls]).toEqual([[['p05-1', 'cli']], [[]]]);
      expect([h.logger.entries, rejections.seen]).toEqual([[], []]);
    } finally {
      rejections.stop();
    }
  });
});

describe('POST /v1/channel/stop: a failure that is no ChannelStopFailed', () => {
  it("an idle model servers' stop that rejects with no Error: one error event, its detail the value as a string; logged", async () => {
    const { stand, calls } = supervisor();
    const stopIdleModels = vi
      .fn<DaemonServerProps['stopIdleModels']>()
      .mockRejectedValue('llama-server would not stop');
    h = await serverHarness(stand, { stopIdleModels });

    const events = eventsOf(await (await post({ channel: 'p05-1', source: 'cli' })).text());

    expect(events).toEqual([
      { type: 'stopping', channel: 'p05-1', handles: ['lead-1', 'worker-a-1'] },
      { type: 'agent_stopped', handle: 'lead-1' },
      { type: 'agent_stopped', handle: 'worker-a-1' },
      {
        type: 'error',
        reason: 'channel_stop_failed',
        detail: "its agents stopped, but the idle model servers' stop failed: llama-server would not stop",
      },
    ]);
    expect(calls).toEqual([['p05-1', 'cli']]);
    expect(stopIdleModels.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'model_server.stop_idle_failed',
        fields: { channel: 'p05-1', error: 'llama-server would not stop' },
      },
    ]);
  });

  it('a channel stop that fails otherwise (a defect): logged http.handler_failed, and the stream cut after stopping, never ended as if whole', async () => {
    const defect = new Error('the supervisor lost lead-1');
    const stopping = Promise.withResolvers<string[]>();
    const { stand, calls } = supervisor(() => stopping.promise);
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });

    const response = await post({ channel: 'p05-1', source: 'portal' });
    const read = await readThenFail(response, () => {
      stopping.reject(defect);
    });

    // The connection cut, as the CLI reads it (`✗ … before it was done (other side closed)`), never a clean end.
    expect(read).toEqual({
      first: 'event: stopping\ndata: {"type":"stopping","channel":"p05-1","handles":["lead-1","worker-a-1"]}\n\n',
      then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' },
    });
    expect(calls).toEqual([['p05-1', 'portal']]);
    expect(stopIdleModels.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: { method: 'POST', url: Routes.channelStop, error: defect },
      },
    ]);
  });
});

describe("createDaemonServer's catch, after the stop's head has gone: the response cut first, whatever was thrown, and nothing left unhandled", () => {
  const STOPPING = 'event: stopping\ndata: {"type":"stopping","channel":"p05-1","handles":["lead-1","worker-a-1"]}\n\n';
  const CUT = 'TypeError: terminated (UND_ERR_SOCKET: other side closed)';

  /**
   * The stop read past `stopping`, its stopChannel then rejecting with `thrown` once `beforeFailing` has run; fetched
   * with `signal`, which an unhandled rejection aborts.
   */
  async function stopThatFails(signal: AbortSignal, thrown: unknown, beforeFailing: (harness: ServerHarness) => void) {
    const stopping = Promise.withResolvers<string[]>();
    const { stand, calls } = supervisor(() => stopping.promise);
    const stopIdleModels = vi.fn<DaemonServerProps['stopIdleModels']>();
    h = await serverHarness(stand, { stopIdleModels });
    const response = await h.request(Routes.channelStop, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'p05-1', source: 'cli' }),
      signal,
    });
    const harness = h;
    const read = await readThenFail(response, () => {
      beforeFailing(harness);
      stopping.reject(thrown);
    });
    return { read, calls, stopIdleModels, logger: harness.logger };
  }

  it.each([
    ['AgentRequestInvalid, answered 400 before a head', new AgentRequestInvalid('lead-1 is not on channel p05-1')],
    ['ChannelRequestInvalid, answered 409 before a head', new ChannelRequestInvalid('channel p05-1 holds no lead-1')],
  ])(
    'a client error thrown once the stream has begun (%s): cut, never a JSON answer, logged http.handler_failed, no unhandled rejection',
    async (_label, thrown) => {
      const rejections = unhandledRejections();
      try {
        const { read, calls, stopIdleModels, logger } = await stopThatFails(rejections.signal, thrown, () => undefined);
        expect(read).toEqual({ first: STOPPING, then: { cut: CUT } });
        await rejections.settled();
        expect(rejections.seen).toEqual([]);
        expect(calls).toEqual([['p05-1', 'cli']]);
        expect(stopIdleModels.mock.calls).toEqual([]);
        expect(logger.entries).toEqual([
          {
            level: 'error',
            event: 'http.handler_failed',
            fields: { method: 'POST', url: Routes.channelStop, error: thrown },
          },
        ]);
      } finally {
        rejections.stop();
      }
    },
  );

  it("a defect whose http.handler_failed the log cannot write (ENOSPC): cut before the write, the write's failure not thrown on (the log has echoed the record with it), no unhandled rejection", async () => {
    const rejections = unhandledRejections();
    try {
      const defect = new Error('the supervisor lost lead-1');
      const full = diskFull();
      let error: ReturnType<typeof failingErrorRecord> | undefined;
      const { read, calls, stopIdleModels, logger } = await stopThatFails(rejections.signal, defect, (harness) => {
        error = failingErrorRecord(harness.logger, 'http.handler_failed', full);
      });
      expect(read).toEqual({ first: STOPPING, then: { cut: CUT } });
      await rejections.settled();
      expect(rejections.seen).toEqual([]);
      expect(calls).toEqual([['p05-1', 'cli']]);
      expect(stopIdleModels.mock.calls).toEqual([]);
      expect(present(error, 'the failing record').mock.calls).toEqual([
        ['http.handler_failed', { method: 'POST', url: Routes.channelStop, error: defect }],
      ]);
      expect(logger.entries).toEqual([]);
    } finally {
      rejections.stop();
    }
  });
});

// A control route's SSE stream on a response whose reader has gone already (src/daemon/server.ts `controlStream`;
// docs/plans/chat.md step 9, fix round 1, finding I1): a route that awaits before it opens its stream, such as the one
// that looks an upload up, can find its page hung up when it gets there. The response's `close` has been emitted by
// then, so the stream finishes at once, however it is used: its `onEnd` runs once (a user claim given back), its
// heartbeat interval is cleared and its listener on the application key is let go; its writes go nowhere and nothing is
// written to the gone page. A stream on a response that is open is as it was: open until its reader hangs up, then
// finished once.

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { controlStream, type DaemonServerProps } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { trackIntervals, type IntervalTracker } from '../helpers/intervals.js';
import { until } from '../helpers/until.js';

/** The heartbeat period of these streams: nothing here waits for one. */
const HEARTBEAT_MS = 60_000;
const ROUTE = { route: '/v1/test', channel: 'lab' };

let server: Server | undefined;
let tracker: IntervalTracker | undefined;
afterEach(async () => {
  tracker?.restore();
  tracker = undefined;
  const closing = server;
  server = undefined;
  if (closing !== undefined) await new Promise((resolve) => closing.close(resolve));
});

/** The props controlStream reads: a log, the heartbeat, and the key store, whose listeners are counted. */
function propsOf(): { readonly props: DaemonServerProps; readonly listeners: { held: number } } {
  const listeners = { held: 0 };
  const props = {
    logger: new RecordingLogger(),
    heartbeatMs: HEARTBEAT_MS,
    appKeys: {
      onEnd: () => {
        listeners.held += 1;
        return () => {
          listeners.held -= 1;
        };
      },
    },
  };
  return { props: props as never, listeners };
}

/** Waits for `request` to end, however it ends: a hung-up request is the test's own doing, not a failure. */
async function silently(request: Promise<unknown>): Promise<void> {
  try {
    await request;
  } catch {
    // Aborted by the client's own hang-up, or closed by the server; either is what the test asks for.
  }
}

/** A request the server holds, its response, and the client's way to hang up. */
async function requested(): Promise<{ readonly res: ServerResponse; readonly hangUp: () => void }> {
  const arrived = Promise.withResolvers<ServerResponse>();
  server = createServer((_req, res) => {
    arrived.resolve(res);
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = present(server.address(), 'the address') as AddressInfo;
  const client = new AbortController();
  // The client's request is never awaited: its answer never comes, and its end is the hang-up the test makes.
  void silently(fetch(`http://127.0.0.1:${String(port)}/`, { signal: client.signal }));
  return {
    res: await arrived.promise,
    hangUp: () => {
      client.abort();
    },
  };
}

describe('controlStream on a response that has closed already', () => {
  it('finishes at once: onEnd once, no interval, no listener on the key, ended, and nothing written', async () => {
    tracker = trackIntervals(HEARTBEAT_MS);
    const { props, listeners } = propsOf();
    const { res, hangUp } = await requested();
    hangUp();
    await until(() => {
      expect(res.destroyed).toBe(true);
    });
    const ends: string[] = [];
    const stream = controlStream(
      props,
      res,
      ROUTE,
      () => {
        ends.push('end');
      },
      { id: 'key-1' } as never,
    );
    expect(ends).toEqual(['end']);
    expect([stream.ended(), tracker.live(), listeners.held]).toEqual([true, 0, 0]);
    // Used as the route uses it afterwards: no throw, nothing more told, nothing written to the page that left.
    stream.write({ type: 'phase' });
    stream.end();
    expect(ends).toEqual(['end']);
    expect(res.writableLength).toBe(0);
  });

  it('is the same without a key, and for a response that was closed by the server', async () => {
    tracker = trackIntervals(HEARTBEAT_MS);
    const { props } = propsOf();
    const { res } = await requested();
    res.destroy();
    await until(() => {
      expect(res.destroyed).toBe(true);
    });
    let ends = 0;
    const stream = controlStream(props, res, ROUTE, () => {
      ends += 1;
    });
    expect([ends, stream.ended(), tracker.live()]).toEqual([1, true, 0]);
  });
});

describe('controlStream on a response that is open', () => {
  it('stays open, holding its interval and its key listener, until the reader hangs up, then finishes once', async () => {
    tracker = trackIntervals(HEARTBEAT_MS);
    const { props, listeners } = propsOf();
    const { res, hangUp } = await requested();
    let ends = 0;
    const stream = controlStream(
      props,
      res,
      ROUTE,
      () => {
        ends += 1;
      },
      { id: 'key-1' } as never,
    );
    expect([ends, stream.ended(), tracker.live(), listeners.held]).toEqual([0, false, 1, 1]);
    hangUp();
    await until(() => {
      expect(ends).toBe(1);
    });
    expect([stream.ended(), tracker.live(), listeners.held]).toEqual([true, 0, 0]);
    stream.end();
    expect(ends).toBe(1);
  });
});

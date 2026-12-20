// The daemon's slow-request line (src/daemon/server.ts, SLOW_REQUEST_MS): a request whose response has sent no head
// SLOW_REQUEST_MS (5,000 ms) after it came is logged `http.slow_request` at info, once, while it is still open — its
// method, its route as a log record names a path (the query dropped, every credential redacted) and how long it has
// waited — so a request heading for an agent's 10,000 ms bound is on record before the agent gives up on it. A stream,
// whose head goes at once, and a quick answer are never logged, however long the stream stays open. fx-i1 at 3d2f15714
// lost an agent to a request the daemon kept no record of; the daemon had no access log. The server's timer is the prop
// `schedule` and its clock the prop `now`, so the test fires the one and moves the other rather than wait.

import { request as httpRequest, type ClientRequest } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SLOW_REQUEST_MS } from '../../src/daemon/server.js';
import { Routes } from '../../src/shared/protocol.js';
import { ManualSchedule } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

let h: ServerHarness | undefined;
const opened: ClientRequest[] = [];

afterEach(async () => {
  opened.splice(0).forEach((r) => r.destroy());
  await h?.close();
  h = undefined;
});

/** The clock's first reading: any time; only the difference is logged. */
const START = 1_000;
/** The agents' bound on a request to the daemon (images' requestTimeoutMs). */
const AGENT_REQUEST_MS = 10_000;
/** The threshold's share of the agents' bound. */
const SHARE_OF_AGENT_BOUND = 0.5;
/** How far past the threshold the clock reads when the timer fires (a timer may fire late). */
const LATE_MS = 7;

/** A clock that reads START once, then START + `ms` ever after: a request that has waited `ms`. */
function took(ms: number): () => number {
  let reads = 0;
  return () => (reads++ === 0 ? START : START + ms);
}

/** The server with a manual timer and a clock that reads SLOW_REQUEST_MS + LATE_MS after a request's arrival. */
async function slowServer(): Promise<{ harness: ServerHarness; timers: ManualSchedule }> {
  const timers = new ManualSchedule();
  const harness = await serverHarness({}, { schedule: timers.schedule, now: took(SLOW_REQUEST_MS + LATE_MS) });
  h = harness;
  return { harness, timers };
}

/** Resolves once the server holds a slow-request timer for each of `n` requests. */
async function armed(timers: ManualSchedule, n: number): Promise<void> {
  await vi.waitFor(() => {
    expect(timers.pending().filter((ms) => ms === SLOW_REQUEST_MS)).toHaveLength(n);
  });
}

const slowLines = (harness: ServerHarness) => harness.logger.entries.filter((e) => e.event === 'http.slow_request');

describe('http.slow_request', () => {
  it('the threshold is 5,000 ms: half the agents’ 10,000 ms request bound', () => {
    expect(SLOW_REQUEST_MS).toBe(AGENT_REQUEST_MS * SHARE_OF_AGENT_BOUND);
  });

  it('a request whose head is not sent within the threshold is logged once, before it closes — method, route without its query, ms', async () => {
    const { harness, timers } = await slowServer();
    // A send whose body never finishes: the route waits on it, and no head goes.
    const req = httpRequest(new URL(`${Routes.conversations}?token=${harness.credential}`, harness.base), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${harness.credential}`,
        'content-type': 'application/json',
        'content-length': '100',
      },
    });
    req.on('error', () => undefined);
    opened.push(req);
    req.write('{"channel":');
    await armed(timers, 1);
    timers.fire(SLOW_REQUEST_MS);
    expect(harness.activity.ended, 'still open when the line is written').toBe(0);
    expect(slowLines(harness)).toEqual([
      {
        level: 'info',
        event: 'http.slow_request',
        fields: {
          method: 'POST',
          route: Routes.conversations,
          ms: SLOW_REQUEST_MS + LATE_MS,
        },
      },
    ]);
    expect(JSON.stringify(harness.logger.entries)).not.toContain(harness.credential);
    req.destroy();
    await vi.waitFor(() => {
      expect(harness.activity.ended).toBe(1);
    });
    expect(slowLines(harness), 'once: nothing more at its close').toHaveLength(1);
  });

  // What a slow line may name of its path (the review of 0ff228124, R1-I1): loggedPath's route, as every http record's,
  // never the path as sent. The timer is fired as it is armed, inside the request's arrival before any route has
  // answered, so any path is a request with no head yet — one carrying the credential, and an application's API call
  // carrying a chat's id, the one a model call that answers only at its end would be.
  it('names the route as loggedPath does: the credential redacted, an application’s API path cut, never the query', async () => {
    const { harness, timers } = await slowServer();
    timers.onChange(() => {
      timers.fire(SLOW_REQUEST_MS);
    });
    const chatId = 'chat-7f3a9c2e41';
    await (await harness.request(`${Routes.health}/${harness.credential}?token=${harness.credential}`)).text();
    await (await harness.request(`${Routes.apps}/notes/api/chat/${chatId}?user=${chatId}`)).text();
    expect(slowLines(harness).map((e) => [e.fields['method'], e.fields['route']])).toEqual([
      ['GET', `${Routes.health}/<credential>`],
      ['GET', `${Routes.apps}/notes/api/*`],
    ]);
    const written = JSON.stringify(slowLines(harness));
    expect([written.includes(harness.credential), written.includes(chatId), written.includes('?')]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('a stream, its head sent at once, held open past the threshold writes no line, nor at its close', async () => {
    const { harness, timers } = await slowServer();
    const response = await harness.request(`${Routes.channel}?name=main`);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    timers.fire(SLOW_REQUEST_MS);
    expect(slowLines(harness)).toEqual([]);
    await response.body?.cancel();
    await vi.waitFor(() => {
      expect(harness.activity.ended).toBe(1);
    });
    expect(slowLines(harness)).toEqual([]);
  });

  it('a quick answer writes none, and leaves no timer behind', async () => {
    const { harness, timers } = await slowServer();
    await (await harness.request(Routes.health)).text();
    await vi.waitFor(() => {
      expect(harness.activity.ended).toBe(1);
    });
    expect(timers.pending()).toEqual([]);
    timers.fire();
    expect(slowLines(harness)).toEqual([]);
  });
});

// The uploader's HEAD on the daemon's own file route (docs/plans/archive/applications.md R121; the website's
// files-tab-redesign R4, Q8, R35): 200 is held, 404 is not, and anything else, or no answer within 10 s, is a failure,
// never a `gone` (review U1). Run against a real server on loopback.

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { loopbackHeld } from '../../src/daemon/cloud/artifacts-wiring.js';
import type { Schedule } from '../../src/daemon/refusal-log/index.js';
import { Routes } from '../../src/shared/protocol.js';

const CREDENTIAL = 'a-control-credential';
const HEAD_MS = 10_000;
const OK = 200;
const NOT_FOUND = 404;
const FAILED = 500;
const STOPPING = 503;
const UNAUTHORISED = 401;
const HEX_PAIRS = 16;
const TWO_HEADS = 2;

interface Asked {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: IncomingHttpHeaders['authorization'];
}

let server: Server | undefined;

afterEach(async () => {
  const open = server;
  server = undefined;
  if (open !== undefined) {
    open.closeAllConnections();
    await new Promise<void>((resolve) =>
      open.close(() => {
        resolve();
      }),
    );
  }
});

/** A loopback server answering each request with `status`, or never when `status` is null; what it was asked. */
async function route(status: number | null): Promise<{ readonly port: number; readonly asked: Asked[] }> {
  const asked: Asked[] = [];
  const made = createServer((req, res) => {
    asked.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (status !== null) {
      res.writeHead(status);
      res.end();
    }
  });
  server = made;
  await new Promise<void>((resolve) =>
    made.listen(0, '127.0.0.1', () => {
      resolve();
    }),
  );
  return { port: (made.address() as AddressInfo).port, asked };
}

/** A schedule that runs nothing by itself: each timer is held until the case fires it; each cancel is counted. */
function heldTimers() {
  const timers: { readonly ms: number; readonly run: () => void }[] = [];
  const cancels = { count: 0 };
  const schedule: Schedule = (run, ms) => {
    timers.push({ ms, run });
    return () => {
      cancels.count += 1;
    };
  };
  return { schedule, timers, cancels };
}

describe("loopbackHeld: a HEAD on the daemon's file route (review U1)", () => {
  const ID = 'a1'.repeat(HEX_PAIRS);

  it('200 is true and 404 is false, each one HEAD by the id with the control credential, its timer set at 10 s and cancelled', async () => {
    const ok = await route(OK);
    const timers = heldTimers();
    expect(await loopbackHeld(() => ok.port, CREDENTIAL, timers.schedule)(ID)).toBe(true);
    await new Promise<void>((resolve) =>
      server?.close(() => {
        resolve();
      }),
    );
    server = undefined;
    const missing = await route(NOT_FOUND);
    expect(await loopbackHeld(() => missing.port, CREDENTIAL, timers.schedule)(ID)).toBe(false);
    const one: Asked = { method: 'HEAD', url: `${Routes.channelFiles}/${ID}`, authorization: `Bearer ${CREDENTIAL}` };
    expect([ok.asked, missing.asked, timers.timers.map((timer) => timer.ms), timers.cancels.count]).toEqual([
      [one],
      [one],
      [HEAD_MS, HEAD_MS],
      TWO_HEADS,
    ]);
  });

  it('the id is sent escaped, so it names one path segment', async () => {
    const ok = await route(NOT_FOUND);
    expect(await loopbackHeld(() => ok.port, CREDENTIAL, heldTimers().schedule)('a/b?c')).toBe(false);
    expect(ok.asked.map((each) => each.url)).toEqual([`${Routes.channelFiles}/a%2Fb%3Fc`]);
  });

  it.each([FAILED, STOPPING, UNAUTHORISED])('%i is a failure naming the status, never an answer', async (status) => {
    const answering = await route(status);
    const timers = heldTimers();
    await expect(loopbackHeld(() => answering.port, CREDENTIAL, timers.schedule)(ID)).rejects.toEqual(
      new Error(`the daemon's file route answered a HEAD ${String(status)}`),
    );
    expect(timers.cancels.count).toBe(1);
  });

  it('no answer within 10 s is a failure naming the bound', async () => {
    const silent = await route(null);
    const timers = heldTimers();
    const asked = loopbackHeld(() => silent.port, CREDENTIAL, timers.schedule)(ID);
    await expect.poll(() => silent.asked.length).toBe(1);
    timers.timers[0]?.run();
    await expect(asked).rejects.toEqual(
      new Error(`the daemon's file route did not answer a HEAD within ${String(HEAD_MS)} ms`),
    );
    expect(timers.cancels.count).toBe(1);
  });
});

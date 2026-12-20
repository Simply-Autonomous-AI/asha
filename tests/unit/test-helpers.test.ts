// The integration helpers' own decisions (the 3d-modeler code review's R1-DESIGN-009 and R1-RELIABILITY-005): an
// in-process agent run as a fake container's process — its end exits the container 0, its failure is kept and exits
// it 1, and a run that kept one fails at its end naming each (tests/helpers/daemon-fakes.ts); and the unused-path
// record's daemon port named only where it is a port — `ensureReady <port>` and a URL's — never inside an image digest
// or another number (tests/helpers/unused-path.ts); and the fake copy-in refusing an archive whose header the
// parser refuses (R1-DESIGN-005); and a stop that lands during a restore removing the container, never starting it,
// as the real runtime does (R3-DESIGN-005); and the manual schedule running one delay's timers alone, so a test can
// end a call's 15 seconds and leave every other timer waiting (docs/plans/chat.md, step 12c).

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ContainerStoppedBeforeStart, type ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import {
  applyTar,
  asContainer,
  assertNoAgentFailed,
  FakeRuntime,
  isCutStream,
  type FakeVolume,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule } from '../helpers/fakes.js';
import { nameDaemonPort } from '../helpers/unused-path.js';

/** A fake runtime's `exit`, recorded, and the containers it has stopped. */
function exits(stops: readonly string[] = []) {
  const calls: [string, number][] = [];
  return {
    calls,
    runtime: {
      stops,
      exit: (name: string, code: number) => {
        calls.push([name, code]);
      },
    },
  };
}

describe('an in-process agent as a fake container: its end exits it, its failure is kept, never swallowed', () => {
  it('exits the container 0 when the agent loop ends, keeping no failure', async () => {
    const { calls, runtime } = exits();
    const failures: unknown[] = [];
    await asContainer(Promise.resolve(), runtime, 'hewo-1', failures);
    expect([calls, failures]).toEqual([[['hewo-1', 0]], []]);
    expect(() => {
      assertNoAgentFailed(failures);
    }).not.toThrow();
  });

  it('takes a cut stream after its container was stopped as its end, keeping nothing and exiting nothing', async () => {
    const { calls, runtime } = exits(['hewo-1']);
    const failures: unknown[] = [];
    await asContainer(Promise.reject(cutStream()), runtime, 'hewo-1', failures);
    expect([calls, failures]).toEqual([[], []]);
  });

  // R11-RELIABILITY-001: once its container was stopped, only the cut stream is its end; a refused ack, a request
  // reset under it, or a "terminated" with no closed socket under it is a failure, kept, the stop having exited it.
  it.each([
    ['a refused ack', new Error('harness rejected /agent/v1/channel/ack: HTTP 401')],
    ['a request reset under it', new TypeError('fetch failed', { cause: coded('ECONNRESET') })],
    ['"terminated" with no cause', new TypeError('terminated')],
    ['"terminated" over another cause', new TypeError('terminated', { cause: coded('ECONNRESET') })],
    ['an Error, not a TypeError, over a closed socket', new Error('terminated', { cause: coded('UND_ERR_SOCKET') })],
  ])('keeps %s after its container was stopped, exiting nothing', async (_what, error) => {
    const { calls, runtime } = exits(['hewo-1']);
    const failures: unknown[] = [];
    await asContainer(Promise.reject(error), runtime, 'hewo-1', failures);
    expect(calls).toEqual([]);
    expect(failures).toEqual([error]);
    expect(failures[0]).toBe(error);
  });

  it("keeps a failure and leaves the container up when the harness keeps a crashed agent's container running", async () => {
    const { calls, runtime } = exits();
    const failures: unknown[] = [];
    const boom = new Error('boom');
    await asContainer(Promise.reject(boom), runtime, 'hewo-1', failures, 'keep-running');
    expect(calls).toEqual([]);
    expect(failures).toEqual([boom]);
  });

  it('keeps a failure, exits the container 1, and fails the run at its end naming each', async () => {
    // hewo-3 was stopped; hewo-1 and hewo-2 were not, so their failures are theirs.
    const { calls, runtime } = exits(['hewo-3']);
    const failures: unknown[] = [];
    const boom = new Error('boom');
    await asContainer(Promise.reject(boom), runtime, 'hewo-1', failures);
    await asContainer(Promise.reject(new Error('bang')), runtime, 'hewo-2', failures);
    expect(calls).toEqual([
      ['hewo-1', 1],
      ['hewo-2', 1],
    ]);
    expect(failures[0]).toBe(boom);
    expect(() => {
      assertNoAgentFailed(failures);
    }).toThrow('2 in-process agent(s) failed: boom; bang');
  });
});

/** An error whose `code` is `code`, as Node's socket errors carry one. */
function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** What undici's body read rejects with when the daemon closes the stream under it (Node 22, 2026-10-27). */
function cutStream(): TypeError {
  return new TypeError('terminated', { cause: coded('UND_ERR_SOCKET') });
}

describe('a cut stream, told apart by its type and its cause’s code (isCutStream)', () => {
  it.each([
    ['the cut stream', cutStream(), true],
    ['"terminated" with no cause', new TypeError('terminated'), false],
    ['"terminated" over a reset', new TypeError('terminated', { cause: coded('ECONNRESET') }), false],
    ['"fetch failed" over a closed socket', new TypeError('fetch failed', { cause: coded('UND_ERR_SOCKET') }), false],
    ['an Error over a closed socket', new Error('terminated', { cause: coded('UND_ERR_SOCKET') }), false],
    ['a cause with no code', new TypeError('terminated', { cause: new Error('closed') }), false],
    ['a string cause', new TypeError('terminated', { cause: 'UND_ERR_SOCKET' }), false],
    ['a non-error', 'terminated', false],
  ])('%s: %s', (_what, error, cut) => {
    expect(isCutStream(error)).toBe(cut);
  });
});

/** A container started on `runtime` whose in-process agent took its process from processOf, and that exit. */
function inProcess(runtime: FakeRuntime, name: string) {
  const spec = { name } as ContainerSpec;
  const { exited } = runtime.start(spec);
  const terms: string[] = [];
  const process = runtime.processOf(name);
  const stopListening = process.onTerminate(() => terms.push(name));
  return { exited, terms, process, stopListening };
}

describe("an in-process agent's process as its container's: a drain stop sends SIGTERM and waits for its exit", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends SIGTERM on a drain stop, and the stop returns only once the agent exits, with its code', async () => {
    const runtime = new FakeRuntime();
    const agent = inProcess(runtime, 'hewo-1');
    let returned = false;
    const stop = runtime.stop('hewo-1', 'drain', 70).then(() => (returned = true));
    await Promise.resolve();
    expect(agent.terms).toEqual(['hewo-1']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    agent.process.exit(143);
    await stop;
    expect([returned, await agent.exited]).toEqual([true, 143]);
  });

  it('a kill sends no SIGTERM and exits 137 at once', async () => {
    const runtime = new FakeRuntime();
    const agent = inProcess(runtime, 'hewo-1');
    await runtime.stop('hewo-1', 'kill');
    expect([agent.terms, await agent.exited]).toEqual([[], 137]);
  });

  it('a drain of an agent that stopped listening exits 143 at once, sending nothing', async () => {
    const runtime = new FakeRuntime();
    const agent = inProcess(runtime, 'hewo-1');
    agent.stopListening();
    await runtime.stop('hewo-1', 'drain', 70);
    expect([agent.terms, await agent.exited]).toEqual([[], 143]);
  });

  it('signals only the container stopped, and an old listener’s removal leaves a newer one', async () => {
    const runtime = new FakeRuntime();
    const one = inProcess(runtime, 'hewo-1');
    const two = inProcess(runtime, 'hewo-2');
    const newer: string[] = [];
    runtime.processOf('hewo-1').onTerminate(() => newer.push('newer'));
    one.stopListening();
    const stop = runtime.stop('hewo-1', 'drain', 70);
    await Promise.resolve();
    expect([one.terms, two.terms, newer]).toEqual([[], [], ['newer']]);
    one.process.exit(143);
    await stop;
    expect(await one.exited).toBe(143);
  });

  it('fails the stop, naming the container, when the agent has not exited 15 s after its SIGTERM', async () => {
    vi.useFakeTimers();
    const runtime = new FakeRuntime();
    const agent = inProcess(runtime, 'hewo-1');
    const stop = runtime.stop('hewo-1', 'drain', 70);
    const failed = expect(stop).rejects.toThrow('FakeRuntime: hewo-1 had not exited 15000 ms after its SIGTERM');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(agent.terms).toEqual(['hewo-1']);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
  });
});

describe("the fake copy-in's archive: one whose header is not a tar's fails, never dropped", () => {
  const volume = (): FakeVolume => ({ labels: {}, entries: new Map(), rootOwner: '0:0' });

  it('refuses an archive whose header is not a tar header, applying nothing', async () => {
    const into = volume();
    const garbage = Buffer.alloc(1_536, 0x41);
    await expect(applyTar(into, garbage)).rejects.toThrow("the fake copy-in's archive is not a well-formed tar: ");
    expect([into.entries.size, into.rootOwner]).toEqual([0, '0:0']);
  });
});

describe("the unused-path record's daemon port: named only where it is a port", () => {
  it('names the port in ensureReady and in a URL, and nowhere else', () => {
    const port = 12_345;
    expect(nameDaemonPort('ensureReady 12345', port)).toBe('ensureReady <daemon-port>');
    expect(nameDaemonPort('"ASHA_URL":"http://127.0.0.1:12345"', port)).toBe(
      '"ASHA_URL":"http://127.0.0.1:<daemon-port>"',
    );
    expect(nameDaemonPort('http://127.0.0.1:12345/v1/x', port)).toBe('http://127.0.0.1:<daemon-port>/v1/x');
    for (const text of [
      'asha-image-greeter-image:8b74a6234112345cd',
      'start asha-x-12345',
      'http://127.0.0.1:123456/',
      'ensureReady 123450',
    ])
      expect(nameDaemonPort(text, port), text).toBe(text);
  });
});

describe('a fake container stopped while its restore is still being read (R3-DESIGN-005)', () => {
  /** A spec whose restore archive yields one chunk once `release` is called. */
  function held(name: string) {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spec: ContainerSpec = {
      name,
      image: 'img',
      env: {},
      logFile: '/dev/null',
      files: [],
      channelVolume: 'vol',
      archive: async function* () {
        await gate;
        yield new Uint8Array(1_024);
      },
    };
    return {
      spec,
      release: () => {
        release();
      },
    };
  }

  it('removes it, never starting it, and rejects its exit ContainerStoppedBeforeStart, as the real runtime does', async () => {
    const runtime = new FakeRuntime();
    const started: string[] = [];
    runtime.onStart = (spec) => started.push(spec.name);
    const { spec, release } = held('c1');
    const { exited } = runtime.start(spec);
    await runtime.stop('c1', 'drain', 70);
    release();
    await expect(exited).rejects.toThrow(new ContainerStoppedBeforeStart('c1'));
    expect([started, runtime.calls]).toEqual([[], ['start c1', 'stop c1 drain 70']]);
  });

  it("starts it when the stop comes after the restore, and its exit is the stop's", async () => {
    const runtime = new FakeRuntime();
    const started: string[] = [];
    runtime.onStart = (spec) => started.push(spec.name);
    const { spec, release } = held('c2');
    const { exited } = runtime.start(spec);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.stop('c2', 'kill');
    expect([await exited, started]).toEqual([137, ['c2']]);
  });
});

describe("the manual schedule's fire(ms): the timers of that delay run, the others wait", () => {
  it('runs only the timers of the delay it is given, once each, and leaves the others pending', () => {
    const manual = new ManualSchedule();
    const ran: string[] = [];
    manual.schedule(() => ran.push('long-1'), 15_000);
    manual.schedule(() => ran.push('short'), 2_000);
    manual.schedule(() => ran.push('long-2'), 15_000);
    const cancelled = manual.schedule(() => ran.push('cancelled'), 15_000);
    cancelled();
    manual.fire(15_000);
    expect(ran).toEqual(['long-1', 'long-2']);
    expect(manual.pending()).toEqual([2_000]);
    manual.fire(15_000);
    expect(ran).toEqual(['long-1', 'long-2']);
    manual.fire();
    expect(ran).toEqual(['long-1', 'long-2', 'short']);
    expect(manual.pending()).toEqual([]);
  });

  it('runs every timer when it is given no delay, as before', () => {
    const manual = new ManualSchedule();
    const ran: number[] = [];
    manual.schedule(() => ran.push(1), 1);
    manual.schedule(() => ran.push(2), 2);
    manual.fire();
    expect(ran).toEqual([1, 2]);
    expect(manual.pending()).toEqual([]);
  });
});

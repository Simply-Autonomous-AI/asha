// The egress proxy's control channel (src/egress-proxy/control.ts; docs/plans/archive/extension-modules.md R6 (e); the round-1
// code review of 2026-11-05, R1-COVERAGE-005): the daemon's orders on stdin and each one's answer on stdout, against
// streams and a fake proxy. The ready line comes first, and stdin's end ends the process.

import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { serveControl } from '../../src/egress-proxy/control.js';

/** A control channel on streams: what it wrote, how the process exited, and each line it is sent, read. */
function channel(proxy: { listen?: () => Promise<void>; close?: () => Promise<void> } = {}) {
  const stdin = new PassThrough();
  const stdout: unknown[] = [];
  const stderr: unknown[] = [];
  const exit = vi.fn<(code: number) => void>();
  const listen = vi.fn<(address: string, port: number, module: string, hosts: readonly string[]) => Promise<void>>(
    proxy.listen ?? (() => Promise.resolve()),
  );
  const close = vi.fn<(address: string) => Promise<void>>(proxy.close ?? (() => Promise.resolve()));
  serveControl(
    {
      stdin,
      stdout: { write: (text: string) => stdout.push(JSON.parse(text)) },
      stderr: { write: (text: string) => stderr.push(JSON.parse(text)) },
      exit,
    },
    { listen, close },
  );
  return {
    stdin,
    stdout,
    stderr,
    exit,
    listen,
    close,
    /** Sends `line` and waits for `count` more answers than the ready line. */
    send: async (line: string, count = 1) => {
      stdin.write(`${line}\n`);
      await vi.waitFor(
        () => {
          expect(stdout.length + stderr.length).toBeGreaterThanOrEqual(1 + count);
        },
        { timeout: 2_000, interval: 1 },
      );
    },
  };
}

const READY = { op: 'ready', address: '' };

describe('serveControl (R6 (e))', () => {
  it('says ready first, before any order, and has asked the proxy for nothing', () => {
    const c = channel();
    expect(c.stdout).toEqual([READY]);
    expect(c.stderr).toEqual([]);
    expect(c.listen.mock.calls).toEqual([]);
    expect(c.close.mock.calls).toEqual([]);
    expect(c.exit.mock.calls).toEqual([]);
  });

  it('listen: the proxy listens on the address at its one port, for the module and its hosts, and it answers listening', async () => {
    const c = channel();
    await c.send(JSON.stringify({ op: 'listen', address: '203.0.113.3', module: 'mod', hosts: ['a.test', 'b.test'] }));
    expect(c.listen.mock.calls).toEqual([['203.0.113.3', 3128, 'mod', ['a.test', 'b.test']]]);
    expect(c.stdout).toEqual([READY, { op: 'listening', address: '203.0.113.3' }]);
    expect(c.stderr).toEqual([]);
  });

  it('listen with no hosts is an order: a module that may reach nothing', async () => {
    const c = channel();
    await c.send(JSON.stringify({ op: 'listen', address: '203.0.113.3', module: 'mod', hosts: [] }));
    expect(c.listen.mock.calls).toEqual([['203.0.113.3', 3128, 'mod', []]]);
    expect(c.stdout).toEqual([READY, { op: 'listening', address: '203.0.113.3' }]);
  });

  it('a listen that fails answers failed, with the address and why', async () => {
    const c = channel({ listen: () => Promise.reject(new Error('already listening on 203.0.113.3')) });
    await c.send(JSON.stringify({ op: 'listen', address: '203.0.113.3', module: 'mod', hosts: [] }));
    expect(c.stdout).toEqual([
      READY,
      { op: 'failed', address: '203.0.113.3', detail: 'already listening on 203.0.113.3' },
    ]);
  });

  it('close: the proxy closes the address, and it answers closed', async () => {
    const c = channel();
    await c.send(JSON.stringify({ op: 'close', address: '203.0.113.3' }));
    expect(c.close.mock.calls).toEqual([['203.0.113.3']]);
    expect(c.listen.mock.calls).toEqual([]);
    expect(c.stdout).toEqual([READY, { op: 'closed', address: '203.0.113.3' }]);
  });

  it.each([
    ['an unknown op', { op: 'open', address: '203.0.113.3' }, '203.0.113.3'],
    ['a listen with no module', { op: 'listen', address: '203.0.113.3', hosts: [] }, '203.0.113.3'],
    [
      'a listen whose module is not text',
      { op: 'listen', address: '203.0.113.3', module: 1, hosts: [] },
      '203.0.113.3',
    ],
    ['a listen with no hosts', { op: 'listen', address: '203.0.113.3', module: 'mod' }, '203.0.113.3'],
    [
      'a listen whose hosts is no list',
      { op: 'listen', address: '203.0.113.3', module: 'mod', hosts: 'a' },
      '203.0.113.3',
    ],
    [
      'a listen with a host not text',
      { op: 'listen', address: '203.0.113.3', module: 'mod', hosts: ['a', 1] },
      '203.0.113.3',
    ],
    ['no op and an address not text', { address: 5 }, ''],
    ['a listen with no address, which would listen on every interface', { op: 'listen', module: 'mod', hosts: [] }, ''],
    ['a listen with an empty address', { op: 'listen', address: '', module: 'mod', hosts: [] }, ''],
    ['a listen whose address is not text', { op: 'listen', address: 5, module: 'mod', hosts: [] }, ''],
    ['a close with no address', { op: 'close' }, ''],
    ['a close with an empty address', { op: 'close', address: '' }, ''],
    ['a line that is no object', 7, ''],
    ['a line that is JSON null, which is no order and no crash', null, ''],
    ['a line that is a list', [], ''],
  ])('%s answers failed, asking the proxy nothing', async (_, order, address) => {
    const c = channel();
    await c.send(JSON.stringify(order));
    expect(c.stdout).toEqual([READY, { op: 'failed', address, detail: 'not an order this proxy takes' }]);
    expect(c.listen.mock.calls).toEqual([]);
    expect(c.close.mock.calls).toEqual([]);
  });

  it('a line that is not JSON is a record on stderr and no answer, and the next order is still served', async () => {
    const c = channel();
    await c.send('{nope');
    expect(c.stdout).toEqual([READY]);
    expect(c.stderr).toEqual([{ event: 'egress.control_invalid', detail: expect.stringContaining('JSON') as string }]);
    await c.send(JSON.stringify({ op: 'close', address: '203.0.113.3' }), 2);
    expect(c.stdout).toEqual([READY, { op: 'closed', address: '203.0.113.3' }]);
  });

  it('two orders in flight are each answered, in the order they finish', async () => {
    let finishFirst = (): void => undefined;
    const pending = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const results = [pending, Promise.resolve()];
    const c = channel({ listen: () => results.shift() ?? Promise.resolve() });
    await c.send(JSON.stringify({ op: 'listen', address: '10.0.0.1', module: 'a', hosts: [] }), 0);
    await c.send(JSON.stringify({ op: 'listen', address: '203.0.113.2', module: 'b', hosts: [] }));
    expect(c.stdout).toEqual([READY, { op: 'listening', address: '203.0.113.2' }]);
    finishFirst();
    await vi.waitFor(() => {
      expect(c.stdout).toEqual([
        READY,
        { op: 'listening', address: '203.0.113.2' },
        { op: 'listening', address: '10.0.0.1' },
      ]);
    });
  });

  it("stdin's end ends the process with 0", async () => {
    const c = channel();
    c.stdin.end();
    await vi.waitFor(() => {
      expect(c.exit.mock.calls).toEqual([[0]]);
    });
    expect(c.stdout).toEqual([READY]);
  });
});

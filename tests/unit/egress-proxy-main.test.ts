// The egress proxy's entry point (src/egress-proxy/main.ts; docs/plans/archive/extension-modules.md R6 (e); the round-1 code
// review of 2026-11-05, R1-COVERAGE-005): it makes the proxy with the system resolver, net.connect, the fixed refused
// ranges, stderr for its records and the real clock, and serves it on this process. The proxy, the control channel, the
// resolver and connect are faked, so the import listens on nothing.

import { afterEach, expect, it, vi } from 'vitest';

import { REFUSED_RANGES, realTimer, type EgressProxyProps } from '../../src/egress-proxy/proxy.js';
import { present } from '../../src/shared/assert-present.js';

const fakes = vi.hoisted(() => ({
  serveControl: vi.fn<(proc: unknown, proxy: unknown) => void>(),
  resolve4: vi.fn<(host: string) => Promise<string[]>>(),
  connect: vi.fn<(options: unknown) => unknown>(),
}));

vi.mock('../../src/egress-proxy/control.js', () => ({ serveControl: fakes.serveControl }));
vi.mock('../../src/egress-proxy/proxy.js', async (original) => ({
  ...(await original<object>()),
  EgressProxy: class {
    constructor(readonly props: unknown) {}
  },
}));
vi.mock('node:dns/promises', () => ({ resolve4: fakes.resolve4 }));
vi.mock('node:net', async (original) => ({ ...(await original<object>()), connect: fakes.connect }));

afterEach(() => {
  vi.restoreAllMocks();
});

it("serves on this process one proxy, made of the system's resolver and connect, the fixed ranges, stderr and the real clock", async () => {
  await import('../../src/egress-proxy/main.js');
  expect(fakes.serveControl.mock.calls).toHaveLength(1);
  const [proc, proxy] = present(fakes.serveControl.mock.calls[0], 'the one serveControl call');
  expect(proc).toBe(process);
  const { props } = proxy as { props: EgressProxyProps };
  expect(props.refused).toBe(REFUSED_RANGES);
  expect(props.setTimer).toBe(realTimer);

  fakes.resolve4.mockResolvedValue(['8.8.8.8']);
  await expect(props.resolve4('api.example.test')).resolves.toEqual(['8.8.8.8']);
  expect(fakes.resolve4.mock.calls).toEqual([['api.example.test']]);

  const socket = { fake: 'a socket' };
  fakes.connect.mockReturnValue(socket);
  expect(props.dial('8.8.8.8', 443)).toBe(socket);
  expect(fakes.connect.mock.calls).toEqual([[{ host: '8.8.8.8', port: 443 }]]);

  const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const record = { event: 'egress.refused', module: 'm', host: 'h', rule: 'port' } as const;
  props.log(record);
  expect(written.mock.calls).toEqual([[`${JSON.stringify(record)}\n`]]);
  written.mockRestore();

  vi.spyOn(Date, 'now').mockReturnValue(1_234);
  expect(props.now()).toBe(1_234);
});

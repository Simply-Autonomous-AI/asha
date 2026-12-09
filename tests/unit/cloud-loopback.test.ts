// Cloud Connect end to end over loopback (docs/plans/archive/cloud-connect-binding.md; the web plan's R17, R39, A19): the
// production wiring of `asha --login` — runCli's table, the real HTTPS client over `fetch`, the real key, secret store
// and binding file — binds one ASHA_HOME against a fake cloud on 127.0.0.1 (the only address besides https the client
// accepts), then the daemon's own start call, `startCloud`, given that home and no terminal, checks in, signed over the
// raw path exactly as sent and verified by the fake against the key `bind/start` sent, its next check-in armed on a
// timer that keeps no process alive (the daemon's idle exit); `--logout` unbinds it.

import { createPublicKey, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { allowLoopbackCloud } from '../../src/daemon/cloud/client.js';
import { HARDWARE_NOTICE } from '../../src/daemon/cloud/host-facts.js';
import { startCloud } from '../../src/daemon/cloud/index.js';
import type { CheckinScheduler } from '../../src/daemon/cloud/scheduler.js';
import { canonicalBytes } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths, insideGitTree } from '../../src/shared/paths.js';
import { NOT_INTERACTIVE, NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

interface Seen {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly verified: boolean;
  readonly body: string;
}

/** The fake cloud: the four host routes, every signed one verified against the key bind/start was sent. */
async function fakeCloud(): Promise<{ origin: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  let publicKey: string | undefined;
  let polls = 0;
  const body = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      req.on('end', () => {
        resolve(text);
      });
    });
  const server = createServer((req, res) => {
    void body(req).then((text) => {
      const path = req.url ?? '';
      const timestamp = String(req.headers['x-sa-timestamp'] ?? '');
      const signature = String(req.headers['x-sa-signature'] ?? '');
      const verified =
        publicKey !== undefined &&
        signature !== '' &&
        verify(
          null,
          canonicalBytes({ method: req.method ?? '', path, rawQuery: '', body: text, timestamp }),
          createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' }),
          Buffer.from(signature, 'base64url'),
        );
      seen.push({ path, authorization: req.headers.authorization, verified, body: text });
      const send = (status: number, value?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      };
      if (path === '/hosts/bind/start') {
        publicKey = (JSON.parse(text) as { publicKey: string }).publicKey;
        send(200, {
          deviceCode: 'D'.repeat(43),
          userCode: 'BCDF-GHJK',
          verificationUri: `${origin}/account/hosts/bind`,
          expiresIn: 600,
          interval: 5,
        });
      } else if (path === '/hosts/bind/poll') {
        polls += 1;
        send(
          200,
          polls < 2
            ? { status: 'pending' }
            : {
                status: 'bound',
                hostId: 'H'.repeat(22),
                token: 'loop.token.0123456789',
                expiresAt: '2026-12-26T00:00:00.000Z',
                userName: 'testuser2',
              },
        );
      } else if (path === '/hosts/checkin') send(200, { interval: 3600 });
      else if (path === '/hosts/unbind') send(204);
      else send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { origin, seen, server };
}

let server: Server | undefined;
// The fake cloud is on 127.0.0.1, which only a test's switch admits (R17).
beforeAll(() => {
  allowLoopbackCloud(true);
});
afterAll(() => {
  allowLoopbackCloud(false);
});
afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else
      server.close(() => {
        resolve();
      });
  });
  server = undefined;
});

const HARDWARE = { model: 'Mac Studio', chip: 'Apple M3 Ultra', cpuCores: 32, diskBytes: 3_996_329_328_640 };

describe('bind one home, then its daemon checks in with no terminal (R39, A19)', () => {
  it('login → startCloud check-in, signed and verified → logout', async () => {
    const cloud = await fakeCloud();
    server = cloud.server;
    const home = await mkdtemp(join(tmpdir(), 'asha-cloud-loop-'));
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      env: { ASHA_HOME: home },
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      fetch: globalThis.fetch,
      root: home,
      version: '0.2.7',
      build: 'loop-build',
      pid: process.pid,
      startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
      createLogger: () => new RecordingLogger(),
      dependencies: () => {
        throw new Error('dependencies not expected');
      },
      shutdownSignals: () => () => undefined,
      exitWhenHeld: () => {
        throw new Error('exitWhenHeld not expected');
      },
      spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
      kill: () => undefined,
      isAlive: () => false,
      processRunning: () => false,
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      processCommand: () => Promise.resolve(null),
      timing: {
        serverStartMs: 200,
        serverStopMs: 200,
        streamIdleMs: 200,
        pollMs: 1,
        uploadAnswerMs: 1,
        downloadIdleMs: 1,
      },
      ...NOT_INTERACTIVE,
      ...NO_PORTAL,
      // `--login` asks whether daemon.json is there, to say when a running daemon checks in.
      pathExists: (path) =>
        stat(path).then(
          () => true,
          () => false,
        ),
      loginName: () => 'olga',
      cwd: () => home,
      homeDir: () => home,
    };
    expect(await runCli(['--login', 'no-browser', `cloud=${cloud.origin}`], ctx)).toBe(EXIT.ok);
    expect(err).toEqual([]);
    expect(out.at(-1)).toBe('Bound to testuser2.\n');
    expect(cloud.seen.map((s) => [s.path, s.verified])).toEqual([
      ['/hosts/bind/start', false],
      ['/hosts/bind/poll', true],
      ['/hosts/bind/poll', true],
    ]);

    // The daemon's start call, as compose makes it, with that home: it checks in at once.
    // Every timer it makes, kept to see whether the next check-in's keeps the process alive.
    const made: { ms: number | undefined; timer: NodeJS.Timeout }[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback: () => void, ms?: number) => {
      const timer = realSetTimeout(callback, ms);
      made.push({ ms, timer });
      return timer;
    });
    const logger = new RecordingLogger();
    const paths = harnessPaths({ ASHA_HOME: home });
    let checkin: ReturnType<typeof startCloud>;
    try {
      checkin = startCloud({
        paths,
        logger,
        pid: process.pid,
        isAlive: () => false,
        insideGitTree,
        version: '0.2.7',
        build: 'loop-build',
        lastActivity: () => Date.now(),
        // host-facts R5: this login printed the hardware notice, so the check-in carries what the reader gives.
        hardwareReader: { read: () => Promise.resolve(HARDWARE) },
      });
      await expect.poll(() => logger.events(), { timeout: 5_000 }).toEqual(['cloud.checkin']);
      // The next check-in is armed, an hour off, on a timer that keeps nothing alive: a bound daemon's idle exit is
      // unchanged by its outbound check-ins, which never count as its activity (startCloud is given only a reader of it).
      await (checkin as CheckinScheduler).idle();
    } finally {
      spy.mockRestore();
    }
    const next = made.filter((m) => m.ms === 3_600_000);
    expect(next.map((m) => m.timer.hasRef())).toEqual([false]);
    await checkin.stop();
    const seen = cloud.seen.at(-1);
    expect([seen?.path, seen?.authorization, seen?.verified]).toEqual([
      '/hosts/checkin',
      'Bearer loop.token.0123456789',
      true,
    ]);
    expect(JSON.parse(seen?.body ?? '{}')).toEqual({
      version: '0.2.7',
      build: 'loop-build',
      platform: expect.any(String) as unknown,
      uptime: expect.any(Number) as unknown,
      state: 'idle',
      usedInLast24h: true,
      hardware: HARDWARE,
    });
    // The login said so first, before the code (host-facts R7), and bind/start carried none of it (R5).
    expect(out.join('').indexOf(HARDWARE_NOTICE)).toBeGreaterThan(-1);
    expect(out.join('').indexOf(HARDWARE_NOTICE)).toBeLessThan(out.join('').indexOf('To bind this server'));
    const started = JSON.parse(cloud.seen.find((each) => each.path === '/hosts/bind/start')?.body ?? '{}') as object;
    expect(Object.keys(started).sort(byCodeUnit)).toEqual(['name', 'platform', 'publicKey', 'version']);

    out.length = 0;
    expect(await runCli(['--logout'], ctx)).toBe(EXIT.ok);
    expect(cloud.seen.at(-1)).toEqual(expect.objectContaining({ path: '/hosts/unbind', verified: true, body: '' }));
    expect(out[0]).toBe('Unbound: the SimplyAutonomous.AI cloud has removed this server.\n');
  });
});

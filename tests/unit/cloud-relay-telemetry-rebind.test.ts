// A second binding and the limit's line in `--cloud status` (the web plan's R27 and R49; A11's "a second binding after
// `telemetry off` and `--logout` prints the lines and stores on", A23's "`asha --cloud status` prints the scope and the
// time"). cloud-relay-cli.test.ts holds the first binding's questions and one scope of the limit line; this file runs
// the whole sequence on one ASHA_HOME (bind, turn telemetry off, unbind, bind again) and all three scopes.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cloud, login, logout, type LoginIo } from '../../src/cli/login.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const LINES = [
  'This server measures its load every 15 seconds while it runs and keeps the last 15 minutes in memory only.',
  "While this server's page is open, the account you bind can see it, starting with the minutes it holds:",
  'CPU use, GPU use, memory, free disk, the number of running agents and the ids of the loaded models.',
  'While memory is low, you alone also see the short names of the programs using the most memory.',
  'It travels encrypted between your browser and your server and is stored nowhere.',
  'Turn it off at any time on this machine:  asha --cloud telemetry off',
].join('\n');
const LIVE_PID = 111;
const QUESTION =
  "Bound to testuser2. If this is your own account, press Enter to let its browser see this server's load; Ctrl-C leaves it off.";

type Ctx = Parameters<typeof cloud>[0];

/** How many times `word` is in `text`. */
const occurrences = (text: string, word: string): number => text.split(word).length - 1;

/** One `asha` process's view of an ASHA_HOME: its own fake cloud, terminal and output, over files others share. */
async function process(options: { home?: string; terminal: boolean; typed?: string[] }) {
  const home = options.home ?? (await mkdtemp(join(tmpdir(), 'asha-cloud-rebind-')));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const typed = [...(options.typed ?? [])];
  const fake = new FakeCloud();
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    LIVE_PID,
    () => false,
    () => Promise.resolve(false),
  );
  const relay = new RelayFiles(paths.cloudDir);
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => out.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.7',
    progress: () => undefined,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => new Promise<void>(() => undefined),
    input: {
      isTerminal: options.terminal,
      lines: {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            const line = typed.shift();
            return Promise.resolve(
              line === undefined ? { done: true as const, value: undefined } : { done: false as const, value: line },
            );
          },
          return: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
      },
    },
  } as unknown as Ctx;
  return { home, out, fake, store, relay, io, ctx, text: () => out.join('') };
}

describe('a second binding after telemetry was turned off and the server unbound (R27, A11)', () => {
  it('prints the lines before the code, asks, and stores telemetry on', async () => {
    // The first binding, with no terminal and no `agree`: telemetry off. Then the switch turned on and off by hand.
    const first = await process({ terminal: false });
    first.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    first.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(first.ctx, ['no-browser'], first.io)).resolves.toBe(0);
    await expect(first.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await expect(cloud(first.ctx, ['telemetry', 'on'], first.io)).resolves.toBe(0);
    await expect(first.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    await expect(cloud(first.ctx, ['telemetry', 'off'], first.io)).resolves.toBe(0);
    await expect(first.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    // The server unbound: no binding is left on the machine.
    await expect(logout(first.ctx, [], first.io)).resolves.toBe(0);
    await expect(first.store.read()).resolves.toBeUndefined();

    // The second binding, the same machine, at a terminal: the lines before the code, the account named after the
    // approval, then the question, and Enter stores telemetry on.
    const second = await process({ home: first.home, terminal: true, typed: [''] });
    second.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    second.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(second.ctx, ['no-browser'], second.io)).resolves.toBe(0);
    const text = second.text();
    expect(text.indexOf(LINES)).toBeGreaterThan(-1);
    expect(text.indexOf(LINES)).toBeLessThan(text.indexOf(STARTED.userCode));
    expect(text.indexOf(STARTED.userCode)).toBeLessThan(text.indexOf(QUESTION));
    expect(text).toContain(`${QUESTION}\nTelemetry is on for this server.\n`);
    expect(occurrences(text, LINES)).toBe(1);
    await expect(second.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    await expect(second.store.read()).resolves.toMatchObject({ binding: { hostId: HOST_ID, userName: 'testuser2' } });
  });

  it('stores telemetry on for a second binding made without a terminal and with agree, off without it', async () => {
    const first = await process({ terminal: false });
    first.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    first.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(first.ctx, ['no-browser', 'agree'], first.io)).resolves.toBe(0);
    await expect(first.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    await expect(cloud(first.ctx, ['telemetry', 'off'], first.io)).resolves.toBe(0);
    await expect(logout(first.ctx, [], first.io)).resolves.toBe(0);

    const without = await process({ home: first.home, terminal: false });
    without.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    without.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(without.ctx, ['no-browser'], without.io)).resolves.toBe(0);
    await expect(without.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await expect(logout(without.ctx, [], without.io)).resolves.toBe(0);

    const agreed = await process({ home: first.home, terminal: false });
    agreed.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    agreed.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(agreed.ctx, ['no-browser', 'agree'], agreed.io)).resolves.toBe(0);
    await expect(agreed.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
  });
});

describe("--cloud status's limit line (R49, A23)", () => {
  async function capped(scope: 'server' | 'account' | 'caller' | undefined, until: string) {
    const w = await process({ terminal: false });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await login(w.ctx, ['no-browser', 'agree'], w.io);
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-28T23:59:00.000Z',
      state: 'standing_by',
      sessions: 0,
      subscribedAt: '2026-11-28T11:59:00.000Z',
      ...(scope === undefined ? {} : { capped: { scope, until } }),
    });
    w.out.length = 0;
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    return w.text();
  }

  it.each([
    ['server', '2026-11-29T00:00:00.000Z'],
    ['account', '2026-11-29T00:00:00.000Z'],
    ['caller', '2026-12-01T00:00:00.000Z'],
  ] as const)('prints the scope %s and the time it ends, after the doorbell line', async (scope, until) => {
    const text = await capped(scope, until);
    expect(text).toContain(
      [
        'relay:          standing by',
        'open sessions:  0',
        'doorbell:       subscribed 2026-11-28T11:59:00.000Z',
        '',
      ].join('\n') + `limit reached:  ${scope}, until ${until}\n`,
    );
    expect(occurrences(text, 'limit reached')).toBe(1);
  });

  it('prints no limit line when none is reached', async () => {
    const text = await capped(undefined, '');
    expect(text).toContain('relay:          standing by\nopen sessions:  0\n');
    expect(text).not.toContain('limit reached');
  });
});

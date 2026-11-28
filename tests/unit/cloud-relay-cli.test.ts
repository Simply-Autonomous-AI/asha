// The command line of Cloud Connect 2 (the web plan's R21, R27, R49; A9's `live` and `status` clauses, A11's login
// and status clauses, A23's status clause): `--login`'s telemetry lines and question, with and without a terminal and
// the word `agree`; `--cloud live on|off` and `--cloud telemetry on|off`, bound and unbound; and `--cloud status`'s
// relay lines. Against the fake cloud, typed lines and a Ctrl-C the test sends, with the real binding store and relay
// files in a temporary ASHA_HOME.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cloud, login, type LoginIo } from '../../src/cli/login.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const LINES = [
  "While you have this server's page open, the account you bind can also see its load:",
  'CPU, memory, free disk, the number of running agents and the ids of the loaded models,',
  'every 15 seconds, encrypted between your browser and your server and stored nowhere.',
  'Turn it off at any time on this machine:  asha --cloud telemetry off',
].join('\n');
const QUESTION =
  "Bound to testuser2. If this is your own account, press Enter to let its browser see this server's load; Ctrl-C leaves it off.";
async function world(options: { terminal?: boolean; typed?: (string | null)[] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-relay-cli-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const typed = [...(options.typed ?? [])];
  let interrupt: () => void = () => undefined;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const fake = new FakeCloud();
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    111,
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
    stderr: (text: string) => err.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.7',
    progress: () => undefined,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    input: {
      isTerminal: options.terminal ?? true,
      lines: {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            const line = typed.shift();
            if (line === null) {
              interrupt();
              return new Promise<IteratorResult<string>>(() => undefined);
            }
            return Promise.resolve(
              line === undefined ? { done: true as const, value: undefined } : { done: false as const, value: line },
            );
          },
          return: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
      },
    },
  } as unknown as Parameters<typeof cloud>[0];
  return { home, out, err, fake, store, relay, io, ctx, text: () => out.join('') };
}

async function bindFirst(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await w.store.save(
    {
      cloud: 'https://api-beta.simplyautonomous.ai',
      hostId: HOST_ID,
      name: 'lab-mac',
      userName: 'testuser2',
      tokenExpiresAt: '2026-12-28T12:00:00.000Z',
      boundAt: '2026-11-28T11:00:00.000Z',
    },
    newHostKey().privateKey,
    'host.token.value',
  );
}

describe("--login's telemetry agreement (R27, A11)", () => {
  it('prints the lines before the code where relay is true, and Enter at the question turns telemetry on', async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    const text = w.text();
    expect(text.indexOf(LINES)).toBeGreaterThan(-1);
    expect(text.indexOf(LINES)).toBeLessThan(text.indexOf(STARTED.userCode));
    expect(text).toContain(`${QUESTION}\nTelemetry is on for this server.\n`);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: true });
  });

  it('keeps the binding with telemetry off at a Ctrl-C', async () => {
    const w = await world({ typed: [null] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(`${QUESTION}\nTelemetry is off for this server.\n`);
    await expect(w.store.readBinding()).resolves.toMatchObject({ hostId: HOST_ID });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
  });

  it.each([
    [['no-browser', 'agree'], true],
    [['no-browser'], false],
  ])('without a terminal, %j stores telemetry %s and asks nothing', async (args, telemetry) => {
    const w = await world({ terminal: false });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, args, w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(QUESTION);
    expect(w.text()).toContain(`Bound to testuser2.\nTelemetry is ${telemetry ? 'on' : 'off'} for this server.\n`);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry });
  });

  it('prints nothing of telemetry and stores it off where relay is not true, agree or not', async () => {
    const w = await world({ typed: [''] });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toMatch(/telemetry/i);
    expect(w.text()).toContain('Bound to testuser2.\n');
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
  });

  it("does not print the lines apart where channels is true too, project 3's agreement carrying them", async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true, channels: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(LINES);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: true });
  });

  it('refuses agree given twice', async () => {
    const w = await world();
    await expect(login(w.ctx, ['agree', 'agree'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe('--login takes only no-browser, agree and cloud=<address>, each once: "agree"\n');
  });
});

describe('--cloud live and telemetry (R21, R27)', () => {
  it('say the host is not bound and exit non-zero on an unbound host', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(1);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toBe(
      'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n'.repeat(2),
    );
  });

  it('store each switch for this binding, the other kept', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: false, telemetry: true });
    await expect(cloud(w.ctx, ['live', 'on'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'off'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
    expect(w.text()).toBe(
      [
        'Live is off for this server.',
        'Telemetry is on for this server.',
        'Live is on for this server.',
        'Telemetry is off for this server.',
        '',
      ].join('\n'),
    );
  });

  it.each([[['live']], [['live', 'maybe']], [['telemetry', 'on', 'now']], [['ring']]])('refuses %j', async (args) => {
    const w = await world();
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe('--cloud takes status, live on|off or telemetry on|off\n');
  });
});

describe("--cloud status's relay lines (R21, R27, R49)", () => {
  it('says a binding with no switches of its own has telemetry off and prints the command', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'live:           on',
        'telemetry:      off (asha --cloud telemetry on turns it on)',
        'relay:          not reported by the daemon yet',
        '',
      ].join('\n'),
    );
  });

  it("prints the daemon's state, open sessions, the doorbell's time, and a cap's scope and time", async () => {
    const w = await world();
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true });
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'in_session',
      sessions: 2,
      subscribedAt: '2026-11-28T11:59:00.000Z',
      capped: { scope: 'account', until: '2026-11-29T00:00:00.000Z' },
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'live:           on',
        'telemetry:      on',
        'relay:          in session',
        'open sessions:  2',
        'doorbell:       subscribed 2026-11-28T11:59:00.000Z',
        'limit reached:  account, until 2026-11-29T00:00:00.000Z',
        '',
      ].join('\n'),
    );
  });

  it("says when the stage's relay is off", async () => {
    const w = await world();
    await bindFirst(w);
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      relayOff: true,
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      "relay:          off: this stage's relay is not enabled\nopen sessions:  0\ndoorbell:       not subscribed\n",
    );
  });
});

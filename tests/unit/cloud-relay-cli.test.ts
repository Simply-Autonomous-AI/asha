// The command line of Cloud Connect 2 (the web plan's R21, R27, R49; A9's `live` and `status` clauses, A11's login
// and status clauses, A23's status clause): `--login`'s telemetry lines and question, with and without a terminal and
// the word `agree`; `--cloud live on|off` and `--cloud telemetry on|off`, bound and unbound; and `--cloud status`'s
// relay lines. Against the fake cloud, typed lines and a Ctrl-C the test sends, with the real binding store and relay
// files in a temporary ASHA_HOME.

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SHARING_STATEMENTS, TELEMETRY_LINES, cloud, login, logout, type LoginIo } from '../../src/cli/login.js';
import { AGREEMENT_NUMBER } from '../../src/daemon/cloud/agreement-number.js';
import { HARDWARE_NOTICE, HARDWARE_NOTICE_NUMBER, HostFactsFile } from '../../src/daemon/cloud/host-facts.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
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
  const hostFacts = new HostFactsFile(paths.cloudDir);
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    hostFacts,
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
  return { home, paths, out, err, fake, store, relay, hostFacts, io, ctx, text: () => out.join('') };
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

/** What a login that binds sends the cloud: bind/start with its four fields, then one poll for the device code. */
function expectBindCalls(w: Awaited<ReturnType<typeof world>>): void {
  expect(w.fake.calls.map((call) => [call.route, call.cloud, call.body])).toEqual([
    [
      'start',
      'https://api.simplyautonomous.ai',
      { name: 'lab-mac', platform: 'linux x64', publicKey: expect.any(String) as unknown, version: '0.2.7' },
    ],
    ['poll', 'https://api.simplyautonomous.ai', { deviceCode: STARTED.deviceCode }],
  ]);
}

describe("--login's telemetry agreement (R27, A11)", () => {
  // The lines are pinned to the agreement number they are text of (host-facts R10, A8) in cloud-channel-settings.test.ts.
  it('holds the lines the tests below look for', () => {
    expect(TELEMETRY_LINES).toBe(LINES);
  });

  // host-facts R7, R9 (A6): the hardware notice, on a stage that offers no relay and on one that offers it without
  // channels (cloud-channels-cli.test.ts has the stage with channels).
  it.each([
    ['no relay', STARTED],
    ['the relay without channels', { ...STARTED, relay: true as const }],
  ])(
    'prints the hardware notice once, after the server is named and before bind/start, with %s',
    async (_name, started) => {
      const w = await world({ typed: [''] });
      w.fake.starts.push({ kind: 'ok', value: started });
      w.fake.polls.push({ kind: 'ok', value: BOUND });
      const before: string[] = [];
      const bindStart = w.fake.bindStart.bind(w.fake);
      w.fake.bindStart = (...args) => {
        before.push(w.text());
        return bindStart(...args);
      };
      await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
      expectBindCalls(w);
      const text = w.text();
      expect(text.split(HARDWARE_NOTICE)).toHaveLength(2);
      expect(before).toEqual([
        `This server is named lab-mac, after this computer; you can rename it on the website.\n${HARDWARE_NOTICE}\n`,
      ]);
      expect(text.indexOf(HARDWARE_NOTICE)).toBeLessThan(text.indexOf('To bind this server'));
      // R5: bind/start's body is the four keys it always was.
      expect(Object.keys(w.fake.calls[0]?.body ?? {}).sort(byCodeUnit)).toEqual([
        'name',
        'platform',
        'publicKey',
        'version',
      ]);
      await expect(w.hostFacts.stored(HOST_ID)).resolves.toMatchObject({ notice: HARDWARE_NOTICE_NUMBER });
    },
  );

  it('pins the hardware notice to its number: the words change only with HARDWARE_NOTICE_NUMBER', () => {
    expect([HARDWARE_NOTICE_NUMBER, createHash('sha256').update(HARDWARE_NOTICE).digest('hex')]).toEqual([
      1,
      '3830e004b13d209062d4f6dda603019d8ed3e8e12067bbfa22f2aa1baad09458',
    ]);
  });

  it('prints the lines before the code where relay is true, and Enter at the question turns telemetry on', async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expectBindCalls(w);
    const text = w.text();
    expect(text.indexOf(LINES)).toBeGreaterThan(-1);
    expect(text.indexOf(LINES)).toBeLessThan(text.indexOf(STARTED.userCode));
    expect(text).toContain(`${QUESTION}\nTelemetry is on for this server.\n`);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    // host-facts R8, R11 (A7, A9): the text naming CPU use and GPU use is stored as agreed, mode 0600.
    const factsFile = join(w.paths.cloudDir, 'host-facts.json');
    await expect(readFile(factsFile, 'utf8')).resolves.toBe(
      `{\n  "hostId": "${HOST_ID}",\n  "notice": 1,\n  "usageText": ${String(AGREEMENT_NUMBER)}\n}\n`,
    );
    expect((await stat(factsFile)).mode & 0o777).toBe(0o600);
    // And --logout removes it with the binding.
    await expect(logout(w.ctx, [], w.io)).resolves.toBe(0);
    await expect(stat(factsFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the binding with telemetry off at a Ctrl-C', async () => {
    const w = await world({ typed: [null] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expectBindCalls(w);
    expect(w.text()).toContain(`${QUESTION}\nTelemetry is off for this server.\n`);
    await expect(w.store.readBinding()).resolves.toMatchObject({ hostId: HOST_ID });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: 1, usageText: null });
  });

  it.each([
    [['no-browser', 'agree'], true],
    [['no-browser', 'agree=testuser2'], true],
    // An agree=<user name> naming another account opens nothing (the security review of 2026-11-30, M1).
    [['no-browser', 'agree=scammer'], false],
    [['no-browser'], false],
  ])('without a terminal, %j stores telemetry %s and asks nothing', async (args, telemetry) => {
    const w = await world({ terminal: false });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, args, w.io)).resolves.toBe(0);
    expectBindCalls(w);
    expect(w.text()).not.toContain(QUESTION);
    expect(w.text()).toContain(`Bound to testuser2.\nTelemetry is ${telemetry ? 'on' : 'off'} for this server.\n`);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry,
      sharing: false,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      notice: 1,
      usageText: telemetry ? AGREEMENT_NUMBER : null,
    });
  });

  it('prints nothing of telemetry and stores it off where relay is not true, agree or not', async () => {
    const w = await world({ typed: [''] });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    expectBindCalls(w);
    expect(w.text()).not.toMatch(/telemetry/i);
    expect(w.text()).toContain('Bound to testuser2.\n');
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: 1, usageText: null });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
  });

  it('refuses agree given twice', async () => {
    const w = await world();
    await expect(login(w.ctx, ['agree', 'agree'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '--login takes only no-browser, agree or agree=<user name>, user=<id> and cloud=<address>, each once: "agree"\n',
    );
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

  it('turns telemetry on without agreeing to the usage text (host-facts R11)', async () => {
    const w = await world();
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(0);
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: null, usageText: null });
  });

  it('store each switch for this binding, the other kept', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: false,
      telemetry: true,
      sharing: false,
    });
    await expect(cloud(w.ctx, ['live', 'on'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'off'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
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

  // Asked for what already holds, a plain success that changes nothing (the owner, 2026-12-01): each switch at its
  // stored value, and at the defaults with nothing stored (live on, telemetry and sharing off), relay.json untouched.
  // Sharing asked on when it is on already says its six statements after its line (R213): an owner who agreed before
  // the applications' words were added is told them.
  it('say each switch already holds, storing nothing, and sharing on says its six statements again', async () => {
    const w = await world();
    await bindFirst(w);
    const relayFile = join(w.paths.cloudDir, 'relay.json');
    await expect(cloud(w.ctx, ['live', 'on'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'off'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['sharing', 'off'], w.io)).resolves.toBe(0);
    await expect(stat(relayFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await w.relay.writeSettings({ hostId: HOST_ID, live: false, telemetry: true, sharing: true });
    const before = await readFile(relayFile, 'utf8');
    await expect(cloud(w.ctx, ['live', 'off'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(0);
    await expect(cloud(w.ctx, ['sharing', 'on'], w.io)).resolves.toBe(0);
    await expect(readFile(relayFile, 'utf8')).resolves.toBe(before);
    expect({ out: w.text(), err: w.err }).toEqual({
      out: [
        '✓ live already on',
        '✓ telemetry already off',
        '✓ sharing already off',
        '✓ live already off',
        '✓ telemetry already on',
        '✓ sharing already on',
        '',
        ...SHARING_STATEMENTS.flatMap((statement) => [statement, '']),
      ].join('\n'),
      err: [],
    });
  });

  it.each([[['live']], [['live', 'maybe']], [['telemetry', 'on', 'now']], [['ring']]])('refuses %j', async (args) => {
    const w = await world();
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off or sharing on|off, hardware on [agree]|off\n',
    );
  });
});

describe("--cloud sharing (Cloud Connect 5's R13, R14; A6)", () => {
  it('says the host is not bound and exits non-zero on an unbound host, for either verb', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['sharing', 'on'], w.io)).resolves.toBe(1);
    await expect(cloud(w.ctx, ['sharing', 'off'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toBe(
      'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n'.repeat(2),
    );
    expect(w.text()).toBe('');
  });

  it('prints its six statements before sharing takes effect, then stores it on; off stores it off and says what follows', async () => {
    const w = await world();
    await bindFirst(w);
    let printedBeforeWrite = '';
    const write = w.relay.writeSettings.bind(w.relay);
    let writes = 0;
    w.relay.writeSettings = async (settings) => {
      if (writes === 0) printedBeforeWrite = w.text();
      writes += 1;
      await write(settings);
    };
    await expect(cloud(w.ctx, ['sharing', 'on'], w.io)).resolves.toBe(0);
    expect(SHARING_STATEMENTS).toHaveLength(6);
    expect(printedBeforeWrite).toBe(`${SHARING_STATEMENTS.join('\n\n')}\n\n`);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: true,
    });
    await expect(cloud(w.ctx, ['sharing', 'off'], w.io)).resolves.toBe(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ sharing: false });
    expect(w.text().slice(printedBeforeWrite.length)).toBe(
      [
        'Sharing is on for this server.',
        'Sharing is off for this server.',
        "The daemon closes every operator's session within 5 seconds and checks in at once.",
        '',
      ].join('\n'),
    );
  });

  it('names in its statements what an operator can send and cause, both statements of D-0040 (a), shared agents and what each can notice', () => {
    const text = SHARING_STATEMENTS.join(' ');
    [
      'send messages',
      'stop a channel',
      'run code on this machine',
      'GPU, memory and disk',
      'start further agents',
      'only the conversations they started themselves',
      'You can read everything at this machine',
      'one working state for everyone',
      'that an agent is busy',
    ].forEach((phrase) => {
      expect(text).toContain(phrase);
    });
  });

  // The owner's answer of 2026-12-16 (`chat-api-legal-sentences` (a)): the second statement keeps its sentence and adds
  // one, in one string. The website's `INVITE_FORM_SENTENCES[1]` holds the same string byte for byte.
  it('says in its second statement what an operator can send and, after it, what an operator can use', () => {
    expect(SHARING_STATEMENTS).toHaveLength(6);
    expect(SHARING_STATEMENTS[1]).toBe(
      "An operator can send messages to this server's agents, answer them when they ask, and stop a channel, which stops its work for everyone on it. An operator can also use the applications on this server that have an API of their own, which may start their team when the operator sends them a message, and use outside services you have set up on this server, at your cost; asha --cloud apps off turns that off.",
    );
  });

  it('prints whether sharing is on and each shared person by user name, role and daemon user', async () => {
    const w = await world();
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: false, sharing: true });
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      shared: [{ userName: 'bea', role: 'operator', user: `c${'b'.repeat(31)}` }],
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('sharing:        on\n');
    expect(w.text()).toContain(`shared with:    bea, operator, user=c${'b'.repeat(31)}\n`);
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
        'sharing:        off (asha --cloud sharing on turns it on)',
        'hardware:       off (asha --cloud hardware on turns it on)',
        'relay:          not reported by the daemon yet',
        '',
      ].join('\n'),
    );
  });

  it("prints the daemon's state, open sessions, the doorbell's time, and a cap's scope and time", async () => {
    const w = await world();
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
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
        'sharing:        off (asha --cloud sharing on turns it on)',
        'hardware:       off (asha --cloud hardware on turns it on)',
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

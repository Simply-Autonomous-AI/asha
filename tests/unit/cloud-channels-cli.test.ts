// Cloud Connect 3's command line (the web plan cloud-connect-live-channels, "The agreement at login"; R1, R2, R25,
// R36): `--login`'s agreement where `bind/start` offers `relay` and `channels`, at a terminal and without one, with
// and without the word `agree` and `user=<id>`, and its second question naming the account; `--cloud channels
// off|watch|on`, lowering asking nothing and raising past the stored agreement first asking the mint whether the stage
// allows channels; and `--cloud status`'s three channel lines. Against the fake cloud and a fake mint, typed lines and
// a Ctrl-C the test sends, with the real binding store, relay files and channels.json in a temporary ASHA_HOME.

import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { LINES, cloud, login, type LoginIo } from '../../src/cli/login.js';
import { encodeQr, renderQr } from '../../src/cli/qr.js';
import { AGREEMENT_NUMBER, ChannelFiles, agreementText } from '../../src/daemon/cloud/channel-settings.js';
import {
  ArtifactFiles,
  FILES_AGREEMENT_NUMBER,
  filesAgreementText,
} from '../../src/daemon/cloud/artifacts-settings.js';
import type { RequestSigner } from '../../src/daemon/cloud/client.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import type { RelayGrant, RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { LockHeld } from '../../src/daemon/process/index.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const AT = '2026-11-28T12:00:00.000Z';
const HOST_ID = BOUND.hostId;
const OTHER = `c${'0'.repeat(31)}`;
const OTHER_WORDS = `${OTHER} has the form of another account's id on a shared server (c and 31 hexadecimal characters); choose another with user=<id>`;
const QUESTION =
  "Bound to testuser2. If this is your own account, press Enter to let its browser read and write this server's channels and see its load; Ctrl-C leaves them off.";
const LAST_ON = "testuser2's browser can now read and write this server's channels. asha --logout undoes the binding.";
const LAST_OFF =
  "testuser2's browser cannot read or write this server's channels: asha --cloud channels on opens them. asha --logout undoes the binding.";
const OFFERED = { kind: 'ok', value: { ...STARTED, relay: true, channels: true } } as const;
const DEFAULT = 'https://api.simplyautonomous.ai';
const BETA = 'https://api-beta.simplyautonomous.ai';
/** The signature's timestamp at START, in seconds. */
const STAMP = String(START / 1000);
// A lock path built at test time, not a home folder (oss-release R11).
const LOCK_FILE = join('asha-home', 'cloud', 'cloud.lock');
const CLOUD_USAGE =
  '--cloud takes status, live on|off, telemetry on|off or channels off|watch|on with user=<id> and agree\n';

function grant(channels: boolean, artifacts = false): RelayGrant {
  return {
    token: 'relay.token.value',
    stage: 'beta',
    acct: 'a'.repeat(32),
    hst: 'b'.repeat(32),
    ocal: 'c'.repeat(40),
    lifetimeSeconds: 300,
    keys: new Map(),
    hosts: {
      http: 'abc.appsync-api.us-west-2.amazonaws.com',
      realtime: 'abc.appsync-realtime-api.us-west-2.amazonaws.com',
    },
    channels,
    artifacts,
    grants: [],
  };
}

interface MintCall {
  readonly cloud: string;
  readonly hostId: string;
  readonly hostToken: string;
  readonly offsetMs: number;
}

interface WorldOptions {
  readonly terminal?: boolean;
  readonly typed?: (string | null)[];
  readonly loginName?: string;
  /** Each sleep moves the clock on by its length, so `--login`'s 2 minutes without an answer can pass. */
  readonly clockMoves?: boolean;
  /** Cloud Connect 4's artifacts.json given to the commands (its R3). */
  readonly files?: boolean;
}

async function world(options: WorldOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-channels-cli-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const typed = [...(options.typed ?? [])];
  let interrupt: () => void = () => undefined;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const fake = new FakeCloud();
  const clock = { now: START, slept: [] as number[] };
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    111,
    () => false,
    () => Promise.resolve(false),
  );
  const relay = new RelayFiles(paths.cloudDir);
  const channels = new ChannelFiles(paths.cloudDir);
  const artifacts = new ArtifactFiles(paths.cloudDir);
  const mint: RelayTokenAnswer[] = [];
  const minted: MintCall[] = [];
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    channels,
    ...(options.files === true ? { artifacts } : {}),
    relayToken: (cloudAt: string, hostId: string, signer: RequestSigner, hostToken: string) => {
      minted.push({
        cloud: cloudAt,
        hostId,
        hostToken,
        offsetMs: (signer as unknown as { offsetMs: number }).offsetMs,
      });
      const answer = mint.shift();
      if (answer === undefined) throw new Error('the fake mint has no answer scripted');
      return Promise.resolve(answer);
    },
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => clock.now,
    sleep: (ms: number) => {
      if (options.clockMoves === true) {
        clock.slept.push(ms);
        clock.now += ms;
      }
      return Promise.resolve();
    },
    version: '0.2.7',
    progress: () => undefined,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    loginName: () => options.loginName ?? 'olga',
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
  const channelsFile = join(paths.cloudDir, 'channels.json');
  const fileExists = () =>
    stat(channelsFile).then(
      () => true,
      () => false,
    );
  return {
    home,
    paths,
    out,
    err,
    clock,
    fake,
    store,
    relay,
    channels,
    artifacts,
    mint,
    minted,
    io,
    ctx,
    fileExists,
    text: () => out.join(''),
    errors: () => err.join(''),
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function bindFirst(w: World): Promise<void> {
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

describe("--login's agreement where bind/start offers channels (R1)", () => {
  it('prints the text after bind/start and before the code, then Enter twice stores on, the agreement and telemetry on', async () => {
    const w = await world({ typed: ['', ''] });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    const text = w.text();
    expect(text.indexOf(agreementText('olga'))).toBeGreaterThan(text.indexOf('This server is named lab-mac'));
    expect(text.indexOf(agreementText('olga'))).toBeLessThan(text.indexOf(STARTED.userCode));
    expect(text).not.toContain('Turn it off at any time on this machine:  asha --cloud telemetry off');
    expect(text).toContain(`${QUESTION}\nTelemetry is on for this server.\n${LAST_ON}\n`);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: AGREEMENT_NUMBER, at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: true });
  });

  it('stops with nothing bound at a Ctrl-C before the code', async () => {
    const w = await world({ typed: [null] });
    w.fake.starts.push(OFFERED);
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(130);
    expect(w.text()).toContain(agreementText('olga'));
    expect(w.text()).not.toContain(STARTED.userCode);
    expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
    await expect(w.store.readBinding()).resolves.toBeUndefined();
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('stops with nothing bound when the terminal closes before Enter', async () => {
    const w = await world({ typed: [] });
    w.fake.starts.push(OFFERED);
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(1);
    expect(w.text()).not.toContain(STARTED.userCode);
    expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('keeps the binding with channels and telemetry off, the agreement stored, at a Ctrl-C at the second question', async () => {
    const w = await world({ typed: ['', null] });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(`${QUESTION}\nTelemetry is off for this server.\n${LAST_OFF}\n`);
    await expect(w.store.readBinding()).resolves.toMatchObject({ hostId: HOST_ID });
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'off',
      agreement: { number: AGREEMENT_NUMBER, at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
  });

  it.each([[true], [false]])(
    'with agree (terminal %s) waits for nothing and asks no second question',
    async (terminal) => {
      const w = await world({ terminal, typed: [] });
      w.fake.starts.push(OFFERED);
      w.fake.polls.push({ kind: 'ok', value: BOUND });
      await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
      expect(w.text()).toContain(agreementText('olga'));
      expect(w.text()).not.toContain(QUESTION);
      expect(w.text()).toContain(`Bound to testuser2.\nTelemetry is on for this server.\n${LAST_ON}\n`);
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'on',
        agreement: { number: AGREEMENT_NUMBER, at: AT, how: 'flag' },
        user: 'olga',
      });
      await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: true });
    },
  );

  it('without a terminal or agree prints the text, shows no code, binds nothing and exits with the usage code', async () => {
    const w = await world({ terminal: false });
    w.fake.starts.push(OFFERED);
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(2);
    expect(w.text()).toContain(agreementText('olga'));
    expect(w.text()).not.toContain(STARTED.userCode);
    expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
    await expect(w.store.readBinding()).resolves.toBeUndefined();
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('names and stores the user given with user=<id>', async () => {
    const w = await world({ terminal: false });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree', 'user=bob'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(agreementText('bob'));
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ user: 'bob' });
  });

  it("refuses a user=<id> of another account's form before anything is started", async () => {
    const w = await world();
    await expect(login(w.ctx, [`user=${OTHER}`], w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(`✗ user=: ${OTHER_WORDS}\n`);
    expect(w.fake.calls).toEqual([]);
  });

  it('refuses a login name that cannot be the user in the command line words, binding nothing', async () => {
    const w = await world({ terminal: false, loginName: OTHER });
    w.fake.starts.push(OFFERED);
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(
      `✗ your login name "${OTHER}" converts to "${OTHER}", which cannot be a user ID: ${OTHER_WORDS}; type user=<id> to choose one\n`,
    );
    expect(w.text()).not.toContain(STARTED.userCode);
    expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
    await expect(w.store.readBinding()).resolves.toBeUndefined();
  });

  it('binds as before, that login name and all, where channels is not offered, writing no channels.json', async () => {
    const w = await world({ terminal: false, loginName: OTHER });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toMatch(/channels/);
    expect(w.text()).toContain('Bound to testuser2.\nTelemetry is on for this server.\n');
    await expect(w.fileExists()).resolves.toBe(false);
  });

  describe('on a bound server, with a login name that cannot be the user (R1, R54)', () => {
    const REFUSAL = `✗ your login name "${OTHER}" converts to "${OTHER}", which cannot be a user ID: ${OTHER_WORDS}; type user=<id> to choose one\n`;
    const PROMPT =
      'This server is bound to testuser2. Press Enter to unbind it and bind again, or Ctrl-C to keep it.\n';
    const NAMED = 'This server is named lab-mac, after this computer; you can rename it on the website.\n';
    const UNBOUND =
      "Unbound: the SimplyAutonomous.AI cloud has removed this server.\nRemoved this server's key, token and binding from this machine.\n";
    const TELEMETRY = [
      "While you have this server's page open, the account you bind can also see its load:",
      'CPU, memory, free disk, the number of running agents and the ids of the loaded models,',
      'every 15 seconds, encrypted between your browser and your server and stored nowhere.',
      'Turn it off at any time on this machine:  asha --cloud telemetry off\n',
    ].join('\n');
    const CODE = [
      `To bind this server, open ${STARTED.verificationUri} and enter the code ${STARTED.userCode}`,
      `Or scan this with your phone:\n${renderQr(encodeQr(STARTED.verificationUri))}`,
      'Then approve the binding from the email SimplyAutonomous.AI sends you. Waiting…\n',
    ].join('\n');
    const TEXT_NOT_OFFERED = `${PROMPT}${NAMED}${UNBOUND}${TELEMETRY}${CODE}Bound to testuser2. If this is your own account, press Enter to let its browser see this server's load; Ctrl-C leaves it off.\nTelemetry is off for this server.\n`;
    const TEXT_CAN_BE_USER = `${PROMPT}${UNBOUND}${NAMED}${agreementText('olga')}\n${CODE}Bound to testuser2.\nTelemetry is on for this server.\n${LAST_ON}\n`;

    /** What is on disk for the binding: the file, the secret store's file, and what the store reads from them. */
    async function onDisk(w: World) {
      return {
        binding: await readFile(w.paths.cloudBindingFile, 'utf8'),
        secrets: await readFile(join(w.home, 'secrets', 'cloud.json'), 'utf8'),
        read: await w.store.read(),
      };
    }

    it('where channels is offered: refuses before anything is removed, the binding, key and token unchanged, no unbind sent', async () => {
      const w = await world({ typed: [''], loginName: OTHER });
      await bindFirst(w);
      const before = await onDisk(w);
      expect(before.read?.token).toBe('host.token.value');
      w.fake.starts.push(OFFERED);
      await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(1);
      expect(w.errors()).toBe(REFUSAL);
      expect(w.text()).toBe(`${PROMPT}${NAMED}`);
      expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
      await expect(onDisk(w)).resolves.toEqual(before);
      await expect(w.fileExists()).resolves.toBe(false);
    });

    it('where the cloud does not answer bind/start until the input ends: gives up with the binding, key and token unchanged, no unbind sent', async () => {
      const w = await world({ typed: [''], loginName: OTHER, clockMoves: true });
      await bindFirst(w);
      const before = await onDisk(w);
      // The client's own words for its bounded request timing out (client.ts), at every try for 2 minutes.
      const noAnswer = { kind: 'unreachable', detail: 'no answer within 30 s' } as const;
      for (let i = 0; i < 8; i += 1) w.fake.starts.push(noAnswer);
      await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(1);
      expect(w.clock.slept).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
      expect(w.text()).toBe(
        `${PROMPT}${NAMED}${LINES.unreachable}\nStill no answer. Press Enter to keep trying, or Ctrl-C to stop.\n`,
      );
      expect(w.errors()).toBe('');
      expect(w.fake.calls.map((call) => call.route)).toEqual(Array.from({ length: 8 }, () => 'start'));
      await expect(onDisk(w)).resolves.toEqual(before);
    });

    it('where the cloud answers 404 to bind/start: nothing is removed either', async () => {
      const w = await world({ typed: [''], loginName: OTHER });
      await bindFirst(w);
      const before = await onDisk(w);
      w.fake.starts.push({ kind: 'unexpected', status: 404, detail: 'not found' });
      await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(1);
      expect(w.errors()).toBe(
        '✗ https://api.simplyautonomous.ai does not offer Cloud Connect yet (it answered 404 to /hosts/bind/start); name another with cloud=<address>\n',
      );
      expect(w.text()).toBe(`${PROMPT}${NAMED}`);
      expect(w.fake.calls.map((call) => call.route)).toEqual(['start']);
      await expect(onDisk(w)).resolves.toEqual(before);
    });

    it('where channels is not offered and the old binding cannot be removed after bind/start: says the unbind is not finished, exit 1, no code shown, no poll', async () => {
      // The clock moves, so a regression that polls on ends at the code's expiry rather than hanging the run.
      const w = await world({ typed: [''], loginName: OTHER, clockMoves: true });
      await bindFirst(w);
      w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
      const io: LoginIo = {
        ...w.io,
        store: {
          read: () => w.store.read(),
          readBinding: () => w.store.readBinding(),
          readStatus: () => w.store.readStatus(),
          save: (binding, key, token) => w.store.save(binding, key, token),
          remove: () => Promise.reject(new LockHeld(LOCK_FILE, 4242)),
        },
      };
      await expect(login(w.ctx, ['no-browser', 'agree'], io)).resolves.toBe(1);
      expect(w.errors()).toBe(
        `✗ the unbind is not finished: ${LOCK_FILE} is held by live process 4242, so the key and token may still be on this machine. Run asha --logout again.\n`,
      );
      expect(w.text()).toBe(`${PROMPT}${NAMED}Unbound: the SimplyAutonomous.AI cloud has removed this server.\n`);
      expect(w.fake.calls.map((call) => call.route)).toEqual(['start', 'unbind']);
    });

    it('where channels is not offered: asks bind/start first, then unbinds at the old binding’s cloud, then binds as before (the refusal is for channels only)', async () => {
      const w = await world({ typed: [''], loginName: OTHER });
      await bindFirst(w);
      const key = newHostKey();
      const io: LoginIo = { ...w.io, newKey: () => key };
      w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true } });
      w.fake.polls.push({
        kind: 'ok',
        value: { ...BOUND, token: 'host.token.second', hostId: 'BBBBBBBBBBBBBBBBBBBBBB' },
      });
      await expect(login(w.ctx, ['no-browser', 'agree'], io)).resolves.toBe(0);
      expect(w.errors()).toBe('');
      expect(w.fake.calls).toEqual([
        {
          route: 'start',
          cloud: DEFAULT,
          body: { publicKey: key.publicKey, name: 'lab-mac', platform: 'linux x64', version: '0.2.7' },
        },
        // The fake checks a signature against the key `bind/start` was last sent, the new one: the old key's signature
        // on an unbind is cli-login.test.ts's to check.
        { route: 'unbind', cloud: BETA, body: null, token: 'host.token.value', timestamp: STAMP, signed: false },
        { route: 'poll', cloud: DEFAULT, body: { deviceCode: STARTED.deviceCode }, timestamp: STAMP, signed: true },
      ]);
      expect(w.text()).toBe(TEXT_NOT_OFFERED);
      const bound = await w.store.read();
      expect(bound?.binding).toEqual({
        cloud: DEFAULT,
        hostId: 'BBBBBBBBBBBBBBBBBBBBBB',
        name: 'lab-mac',
        userName: 'testuser2',
        tokenExpiresAt: BOUND.expiresAt,
        boundAt: AT,
      });
      expect(bound?.token).toBe('host.token.second');
      await expect(w.fileExists()).resolves.toBe(false);
    });

    it('with a login name that can be the user: unbinds first at the old binding’s cloud, as before (R54), and binds the new host', async () => {
      const w = await world({ typed: [''] });
      await bindFirst(w);
      w.fake.starts.push(OFFERED);
      w.fake.polls.push({
        kind: 'ok',
        value: { ...BOUND, token: 'host.token.second', hostId: 'BBBBBBBBBBBBBBBBBBBBBB' },
      });
      await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
      expect(w.fake.calls.map((call) => [call.route, call.cloud, call.token])).toEqual([
        ['unbind', BETA, 'host.token.value'],
        ['start', DEFAULT, undefined],
        ['poll', DEFAULT, undefined],
      ]);
      expect(w.errors()).toBe('');
      expect(w.text()).toBe(TEXT_CAN_BE_USER);
      const bound = await w.store.read();
      expect([bound?.binding.hostId, bound?.token]).toEqual(['BBBBBBBBBBBBBBBBBBBBBB', 'host.token.second']);
    });
  });

  it('treats channels without relay as no channels', async () => {
    const w = await world({ terminal: false });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, channels: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(agreementText('olga'));
    expect(w.text()).toContain('Bound to testuser2.\n');
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('refuses user= given twice', async () => {
    const w = await world();
    await expect(login(w.ctx, ['user=a', 'user=b'], w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(
      '--login takes only no-browser, agree, user=<id> and cloud=<address>, each once: "user=b"\n',
    );
  });
});

describe('--cloud channels off|watch|on (R36)', () => {
  it('says the host is not bound and exits non-zero on an unbound host', async () => {
    const w = await world();
    for (const mode of ['off', 'watch', 'on']) await expect(cloud(w.ctx, ['channels', mode], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(
      'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n'.repeat(3),
    );
    expect(w.minted).toEqual([]);
  });

  it('turning down asks nothing and asks the cloud nothing, the user and telemetry kept', async () => {
    const w = await world({ typed: [] });
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true });
    const agreement = { number: AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement, user: 'bob' });
    await expect(cloud(w.ctx, ['channels', 'watch'], w.io)).resolves.toBe(0);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'watch',
      agreement,
      user: 'bob',
    });
    await expect(cloud(w.ctx, ['channels', 'off'], w.io)).resolves.toBe(0);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ mode: 'off', agreement });
    expect(w.text()).toBe(
      [
        "Channels are watch-only for this server: its account's browser can read them, not write to them.",
        'Channels are off for this server.',
        '',
      ].join('\n'),
    );
    expect(w.minted).toEqual([]);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: true });
  });

  it('turning off with nothing stored stores off, no agreement and the converted login name', async () => {
    const w = await world({ loginName: 'Olga.K' });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['channels', 'off'], w.io)).resolves.toBe(0);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'off',
      agreement: null,
      user: 'olga-k',
    });
  });

  it('turning up past no agreement asks the mint, prints the text, and stores the agreement at Enter', async () => {
    const w = await world({ typed: [''] });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([
      { cloud: 'https://api-beta.simplyautonomous.ai', hostId: HOST_ID, hostToken: 'host.token.value', offsetMs: 0 },
    ]);
    expect(w.text()).toBe(
      `${agreementText('olga')}\nChannels are on for this server: its account's browser can read and write them.\n`,
    );
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: AGREEMENT_NUMBER, at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
  });

  it('corrects the clock and asks again after a clock_skew', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'clock_skew', serverTime: START + 60_000 }, { kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'watch', 'agree'], w.io)).resolves.toBe(0);
    expect(w.minted.map((call) => call.offsetMs)).toEqual([0, 60_000]);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({
      mode: 'watch',
      agreement: { number: AGREEMENT_NUMBER, at: AT, how: 'flag' },
    });
  });

  it.each<[RelayTokenAnswer, string]>([
    [
      { kind: 'ok', grant: grant(false) },
      "✗ this stage does not allow channels for this server's account, so nothing is changed\n",
    ],
    [{ kind: 'off' }, "✗ this stage's relay is not enabled, so nothing is changed\n"],
    [
      { kind: 'unreachable', detail: 'no answer within 30 s' },
      '✗ cannot ask the cloud whether this stage allows channels (no answer within 30 s), so nothing is changed\n',
    ],
    [
      { kind: 'unbound', code: 'unbound' },
      '✗ cannot ask the cloud whether this stage allows channels (the cloud no longer knows this server: unbound), so nothing is changed\n',
    ],
  ])('when the mint answers %j, says so and changes nothing', async (answer, words) => {
    const w = await world({ typed: [''] });
    await bindFirst(w);
    w.mint.push(answer);
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(words);
    expect(w.text()).toBe('');
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('without a terminal or agree prints the text, stores nothing and exits with the usage code', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(2);
    expect(w.text()).toBe(`${agreementText('olga')}\n`);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('stores nothing at a Ctrl-C', async () => {
    const w = await world({ typed: [null] });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(130);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('turning up within the stored agreement asks nothing', async () => {
    const w = await world({ typed: [] });
    await bindFirst(w);
    const agreement = { number: AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'terminal' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'off', agreement, user: 'olga' });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([]);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement,
      user: 'olga',
    });
  });

  it('changes the stored user with user=<id>, and names it in the text', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on', 'user=bob', 'agree'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(agreementText('bob'));
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ user: 'bob' });
  });

  it("refuses a user=<id> of another account's form", async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['channels', 'off', `user=${OTHER}`], w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(`✗ user=: ${OTHER_WORDS}\n`);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it.each([
    [['channels']],
    [['channels', 'maybe']],
    [['channels', 'on', 'now']],
    [['channels', 'on', 'agree', 'agree']],
  ])('refuses %j', async (args) => {
    const w = await world();
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(CLOUD_USAGE);
  });
});

describe("--cloud status's channel lines (R36)", () => {
  it('says not agreed, off and the login name with nothing stored', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'channels:       off (asha --cloud channels on turns them on)',
        'agreement:      not agreed',
        'website user:   olga',
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['on', 'terminal', "on: this account's browser can read and write them", 'at the terminal'],
    ['watch', 'flag', "watch: this account's browser can read them, not write to them", 'with the word agree'],
  ] as const)('prints %s, the agreement given %s, and the stored user', async (mode, how, words, given) => {
    const w = await world();
    await bindFirst(w);
    await w.channels.write({
      hostId: HOST_ID,
      mode,
      agreement: { number: AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how },
      user: 'bob',
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        `channels:       ${words}`,
        `agreement:      2026-11-27T10:00:00.000Z, text ${String(AGREEMENT_NUMBER)}, ${given}`,
        'website user:   bob',
        '',
      ].join('\n'),
    );
  });
});

// Cloud Connect 4's command line (the web plan cloud-connect-artifacts, "When file storage is on"; R2, R3; A2's
// agreement part): the files text at `--login` after project 3's where `bind/start` offers `artifacts`, and
// `--cloud artifacts on|off` and `--cloud status`'s two lines.
const FILES_OFFERED = { kind: 'ok', value: { ...STARTED, relay: true, channels: true, artifacts: true } } as const;
const FILES_ON =
  'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.\n';

describe("--login's files agreement where bind/start offers artifacts (files plan R3)", () => {
  it("shows the files text after project 3's and before the code, and Enter stores the switch on with it", async () => {
    const w = await world({ typed: ['', '', ''], files: true });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    const text = w.text();
    expect(text.indexOf(filesAgreementText())).toBeGreaterThan(text.indexOf(agreementText('olga')));
    expect(text.indexOf(filesAgreementText())).toBeLessThan(text.indexOf(STARTED.userCode));
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' },
    });
  });

  it('declined with no, binds with file storage off and changes nothing else', async () => {
    const w = await world({ typed: ['', 'no', ''], files: true });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement: null });
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ mode: 'on' });
  });

  it('with the word agree off a terminal, stores the agreement given by the flag', async () => {
    const w = await world({ terminal: false, files: true });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'flag' },
    });
  });

  it('shows no files text and writes no artifacts.json where bind/start does not offer it', async () => {
    const w = await world({ typed: ['', ''], files: true });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(filesAgreementText());
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });
});

describe('--cloud artifacts on|off (files plan R3)', () => {
  it('off asks nothing and asks the cloud nothing', async () => {
    const w = await world({ files: true });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['artifacts', 'off'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([]);
    expect(w.text()).toBe('File storage is off for this server: no new file is copied to the website.\n');
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement: null });
  });

  it('on without the agreement asks the mint, prints the text and stores it at Enter', async () => {
    const w = await world({ typed: [''], files: true });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toHaveLength(1);
    expect(w.text()).toBe(`${filesAgreementText()}\n${FILES_ON}`);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' },
    });
  });

  it.each([
    ['no channels', grant(false, true), "this stage does not allow channels for this server's account"],
    ['no artifacts', grant(true, false), "this stage does not allow file storage for this server's account"],
  ])('on where the stage gives %s changes nothing', async (_name, given, words) => {
    const w = await world({ files: true });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: given });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(`✗ ${words}, so nothing is changed\n`);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('on without a terminal or agree prints the text, stores nothing and exits with the usage code', async () => {
    const w = await world({ terminal: false, files: true });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(2);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('on within the current agreement asks nothing', async () => {
    const w = await world({ files: true });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: false, agreement });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([]);
    expect(w.text()).toBe(FILES_ON);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: true, agreement });
  });

  it('refuses other words with the usage line naming artifacts', async () => {
    const w = await world({ files: true });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['artifacts', 'maybe'], w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(
      '--cloud takes status, live on|off, telemetry on|off, channels off|watch|on with user=<id> and agree, or artifacts on [agree]|off\n',
    );
  });
});

describe("--cloud status's file-storage lines (files plan R3)", () => {
  it.each([
    [undefined, ['file storage:   off (asha --cloud artifacts on turns it on)', 'files agreed:   not agreed']],
    [
      { on: true, number: FILES_AGREEMENT_NUMBER },
      [
        'file storage:   on: returned files are copied to the website for 7 days',
        `files agreed:   2026-11-27T10:00:00.000Z, text ${String(FILES_AGREEMENT_NUMBER)}, at the terminal`,
      ],
    ],
    [
      { on: false, number: FILES_AGREEMENT_NUMBER },
      [
        'file storage:   off (asha --cloud artifacts on turns it on)',
        `files agreed:   2026-11-27T10:00:00.000Z, text ${String(FILES_AGREEMENT_NUMBER)}, at the terminal`,
      ],
    ],
  ])('with %j stored prints its two lines', async (stored, lines) => {
    const w = await world({ files: true });
    await bindFirst(w);
    if (stored !== undefined)
      await w.artifacts.write({
        hostId: HOST_ID,
        on: stored.on,
        agreement: { number: stored.number, at: '2026-11-27T10:00:00.000Z', how: 'terminal' },
      });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(`${lines.join('\n')}\n`);
  });
});

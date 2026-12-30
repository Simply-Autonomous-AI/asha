// Cloud Connect 3's command line (the web plan cloud-connect-live-channels, "The agreement at login"; R1, R2, R25,
// R36): `--login`'s agreement where `bind/start` offers `relay` and `channels`, at a terminal and without one, with
// and without the word `agree` and `user=<id>`, and its second question naming the account; `--cloud channels
// off|watch|on`, lowering asking nothing and raising past the stored agreement first asking the mint whether the stage
// allows channels; and `--cloud status`'s three channel lines. Against the fake cloud and a fake mint, typed lines and
// a Ctrl-C the test sends, with the real binding store, relay files and channels.json in a temporary ASHA_HOME.

import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  AGREEMENT_NUMBER,
  OLDEST_ACCEPTED_AGREEMENT,
  storedAgreement,
} from '../../src/daemon/cloud/agreement-number.js';
import { LINES, SHARING_STATEMENTS, cloud, login, logout, type LoginIo } from '../../src/cli/login.js';
import {
  ChannelFiles,
  NOTICE_OUTSIDE_SERVICES,
  NOTICE_USE_ROW,
  agreementText,
} from '../../src/daemon/cloud/channel-settings.js';
import { HARDWARE_NOTICE, HostFactsFile } from '../../src/daemon/cloud/host-facts.js';
import { AppsFiles } from '../../src/daemon/cloud/apps-settings.js';
import { InferenceFiles } from '../../src/daemon/cloud/inference-settings.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  ArtifactFiles,
  FILES_AGREEMENT_NUMBER,
  filesAgreementText,
} from '../../src/daemon/cloud/artifacts-settings.js';
import type { RequestSigner } from '../../src/daemon/cloud/client.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import type { RelayGrant, RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { LicenceAgreementInvalid } from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { harnessPaths } from '../../src/shared/paths.js';
import type { AgreementHow, AgreementOffer } from '../../src/shared/protocol.js';
import {
  FILES_NEEDING,
  LICENCES_CHANGED_FILES_LINE,
  LICENCES_NOT_AGREED_FILES_LINE,
  LICENCES_NO_TERMINAL_LINE,
  LICENCES_QUESTION_FILES,
  EXIT,
  agreementText as licenceText,
} from '../../src/shared/lines.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';
import { typedLines } from '../helpers/typed-stdin.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
const AT = '2026-11-28T12:00:00.000Z';
const HOST_ID = BOUND.hostId;
const OTHER = `c${'0'.repeat(31)}`;
const OTHER_WORDS = `${OTHER} has the form of another account's id on a shared server (c and 31 hexadecimal characters); choose another with user=<id>`;
const QUESTION = 'Bound to testuser2. If this is your own account: turn on all Cloud Connect features? [Y/n]';
/** cloud-connect-all R8: the line after a no, or a binding whose features stay off. */
const ALL_OFF = 'Cloud Connect features are off for this server. To turn them all on: asha --cloud all on';
const LAST_ON = "testuser2's browser can now read and write this server's channels. asha --logout undoes the binding.";
const LAST_OFF =
  "testuser2's browser cannot read or write this server's channels: asha --cloud channels on opens them. asha --logout undoes the binding.";
const MODE_ON = "Channels are on for this server: its account's browser can read and write them.";
const MODE_WATCH = "Channels are watch-only for this server: its account's browser can read them, not write to them.";
const OFFERED = { kind: 'ok', value: { ...STARTED, relay: true, channels: true } } as const;
const CLOUD_USAGE =
  '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off or channels off|watch|on with user=<id> and agree or agree=<user name>, hardware on [agree]|off\n';
/** The question raising the mode asks at a terminal (the security review of 2026-11-30, M1). */
const RAISE_ON =
  "This server is bound to testuser2. If this is your own account, press Enter to let its browser read and write this server's channels; Ctrl-C changes nothing.";
const RAISE_WATCH =
  "This server is bound to testuser2. If this is your own account, press Enter to let its browser read this server's channels; Ctrl-C changes nothing.";
const RAISE_NO_NAME =
  '✗ without a terminal, channels open only with agree=<user name>, naming the account this server is bound to, so nothing is changed\n';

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
    uploads: false,
    bucket: undefined,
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
  /** The thumbnail container's notice: already agreed (the default), or outstanding with `LICENCE_OFFER` to ask. */
  readonly licence?: 'agreed' | 'outstanding' | 'changing';
  /** `--accept-all-licenses` was given. */
  readonly acceptAllLicenses?: boolean;
  /** apps.json and inference.json given to the commands, as `asha --cloud all` reaches them (cloud-connect-all). */
  readonly every?: boolean;
  /** The catalogue's chat model ids, as `inference on` asks for them. */
  readonly chat?: readonly string[];
}

/** What the daemon's check would offer for the thumbnail container's notice in a home with no agreement. */
const LICENCE_OFFER: AgreementOffer = {
  licences: [],
  notices: [THUMBNAILER_NOTICE],
  digest: 'f0a8b471be7a1023e81bf22d7b9f04522516dd9fee7f2c6a387f00811385357d',
};

interface AgreedCall {
  readonly offer: AgreementOffer;
  readonly how: AgreementHow;
}

// The texts this line reads, as numbers of their own: a stored 5 and a stored 6 are read (6 at text 5's scope,
// FM-E06-S01-T07), and a stored 7 is not.
const TEXT_5 = 5;
const TEXT_6 = 6;
const TEXT_7 = 7;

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
  const hostFacts = new HostFactsFile(paths.cloudDir);
  const artifacts = new ArtifactFiles(paths.cloudDir);
  const apps = new AppsFiles(paths.cloudDir);
  const inference = new InferenceFiles(paths.cloudDir);
  const mint: RelayTokenAnswer[] = [];
  const minted: MintCall[] = [];
  const licence = { agreed: (options.licence ?? 'agreed') === 'agreed', calls: [] as AgreedCall[] };
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    channels,
    hostFacts,
    ...(options.every === true
      ? { apps, inference: { files: inference, chatModels: () => Promise.resolve(new Set(options.chat ?? [])) } }
      : {}),
    ...(options.files === true
      ? {
          artifacts,
          thumbnailer: {
            outstanding: () => Promise.resolve(licence.agreed ? undefined : LICENCE_OFFER),
            agree: (offer: AgreementOffer, how: AgreementHow) => {
              licence.calls.push({ offer, how });
              licence.agreed = options.licence !== 'changing';
              return Promise.resolve(options.licence !== 'changing');
            },
          },
        }
      : {}),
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
    terminal: { stdout: true, stderr: true },
    acceptAllLicenses: options.acceptAllLicenses ?? false,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    loginName: () => options.loginName ?? 'olga',
    input: {
      isTerminal: options.terminal ?? true,
      lines: typedLines(typed, interrupt),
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
    hostFacts,
    artifacts,
    apps,
    inference,
    licence,
    mint,
    minted,
    io,
    ctx,
    fileExists,
    text: () => out.join(''),
    errors: () => err.join(''),
    /** How many typed lines no question read. */
    typedLeft: () => typed.length,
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
  // A binding made by `--login` has the notice stored with it (host-facts R8): hardware on, as the tests below expect.
  await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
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
    // host-facts R7 (A6): the hardware notice once, after the server is named and before the agreement and the code.
    expect(text.split(HARDWARE_NOTICE)).toHaveLength(2);
    expect(text.indexOf(HARDWARE_NOTICE)).toBeGreaterThan(text.indexOf('This server is named lab-mac'));
    expect(text.indexOf(HARDWARE_NOTICE)).toBeLessThan(text.indexOf(agreementText('olga')));
    expect(Object.keys(w.fake.calls[0]?.body ?? {}).sort(byCodeUnit)).toEqual([
      'name',
      'platform',
      'publicKey',
      'version',
    ]);
    expect(text).not.toContain('Turn it off at any time on this machine:  asha --cloud telemetry off');
    expect(text).toContain(`${QUESTION}\nTelemetry is on for this server.\n${LAST_ON}\n`);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    // host-facts R8, R11 (A7, A9): the notice's number, and the present text as agreed with telemetry on.
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      notice: 1,
      usageText: storedAgreement(AGREEMENT_NUMBER),
    });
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
    expect(w.text()).toContain(`${QUESTION}\nTelemetry is off for this server.\n${LAST_OFF}\n${ALL_OFF}\n`);
    await expect(w.store.readBinding()).resolves.toMatchObject({ hostId: HOST_ID });
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'off',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: 1, usageText: null });
  });

  // The security review of 2026-11-30, M1: the word agree stands for the first Enter only. At a terminal the question
  // naming the bound account is always asked; without one, only agree=<user name> naming that account opens channels.
  it.each([['agree'], ['agree=testuser2']])(
    'with %s at a terminal waits for no Enter at the text but still asks the second question: Enter opens them',
    async (word) => {
      const w = await world({ typed: [''] });
      w.fake.starts.push(OFFERED);
      w.fake.polls.push({ kind: 'ok', value: BOUND });
      await expect(login(w.ctx, ['no-browser', word], w.io)).resolves.toBe(0);
      expect(w.text()).toContain(agreementText('olga'));
      expect(w.text()).toContain(`${QUESTION}\nTelemetry is on for this server.\n${LAST_ON}\n`);
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'on',
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
        user: 'olga',
      });
    },
  );

  it.each([['agree'], ['agree=testuser2']])(
    'with %s at a terminal, a Ctrl-C at the second question leaves channels and telemetry off',
    async (word) => {
      const w = await world({ typed: [null] });
      w.fake.starts.push(OFFERED);
      w.fake.polls.push({ kind: 'ok', value: BOUND });
      await expect(login(w.ctx, ['no-browser', word], w.io)).resolves.toBe(0);
      expect(w.text()).toContain(`${QUESTION}\nTelemetry is off for this server.\n${LAST_OFF}\n${ALL_OFF}\n`);
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'off',
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
        user: 'olga',
      });
      await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        live: true,
        telemetry: false,
        sharing: false,
      });
    },
  );

  it('without a terminal, agree=<the bound account> opens channels and telemetry, asking nothing', async () => {
    const w = await world({ terminal: false });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree=testuser2'], w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(QUESTION);
    expect(w.text()).toContain(`Bound to testuser2.\nTelemetry is on for this server.\n${LAST_ON}\n`);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
  });

  it.each([
    [
      'agree',
      'Channels stay off: without a terminal they open only with agree=<user name>, naming the account just bound.',
    ],
    ['agree=scammer', 'Channels stay off: agree=scammer does not name the account just bound.'],
    ['agree=TestUser2', 'Channels stay off: agree=TestUser2 does not name the account just bound.'],
  ])('without a terminal, %s binds with channels and telemetry off and says why', async (word, why) => {
    const w = await world({ terminal: false });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', word], w.io)).resolves.toBe(0);
    expect(w.text()).not.toContain(QUESTION);
    expect(w.text()).toContain(
      `Bound to testuser2.\n${why}\nTelemetry is off for this server.\n${LAST_OFF}\n${ALL_OFF}\n`,
    );
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'off',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
  });

  it.each([[['agree', 'agree=testuser2']], [['agree=a', 'agree=b']], [['agree=']]])(
    'refuses %j: agree or agree=<user name>, once, with a name',
    async (words) => {
      const w = await world();
      await expect(login(w.ctx, words, w.io)).resolves.toBe(2);
      expect(w.errors()).toBe(
        `--login takes only no-browser, agree or agree=<user name>, user=<id> and cloud=<address>, each once: ${JSON.stringify(words.at(-1))}\n`,
      );
      expect(w.fake.calls).toEqual([]);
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

  // FM-E02-S01-T02 (docs/plans/server.md#fleet-readings, R1, A10): reading a 5 changes what is read, never what is stored.
  it('stores the number 5 at a login (text 5, FM-E02-S01-T02 R11), in channels.json and in host-facts.json', async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push(OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    const channels = JSON.parse(await readFile(join(w.paths.cloudDir, 'channels.json'), 'utf8')) as {
      agreement: { number: number };
    };
    const facts = JSON.parse(await readFile(join(w.paths.cloudDir, 'host-facts.json'), 'utf8')) as {
      usageText: number;
    };
    const stored = [channels.agreement.number, facts.usageText];
    expect(stored).toEqual([5, 5]);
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

  // R54 as the owner amended it on 2026-12-01: --login on a bound server is a plain success that asks nothing, sends
  // nothing and changes nothing — the binding, its key and token, and its switches byte for byte, sharing included —
  // whatever the login name; another account is bound by asha --logout, then asha --login.
  describe('on a bound server (R54)', () => {
    const NEW_HOST = 'BBBBBBBBBBBBBBBBBBBBBB';
    const ALREADY = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';

    /** What is on disk for the binding: the file, the secret store's file, the relay's switches, and the store's read. */
    async function onDisk(w: World) {
      return {
        binding: await readFile(w.paths.cloudBindingFile, 'utf8'),
        secrets: await readFile(join(w.home, 'secrets', 'cloud.json'), 'utf8'),
        relay: await readFile(join(w.paths.cloudDir, 'relay.json'), 'utf8'),
        read: await w.store.read(),
      };
    }

    it.each([
      ['a login name that can be the user', 'olga', true],
      ['a login name that cannot be the user', OTHER, true],
      ['no terminal', 'olga', false],
    ])(
      'with %s: says it is already bound, asking and sending nothing, changing nothing',
      async (_, loginName, terminal) => {
        const w = await world({ typed: ['', '', ''], loginName, terminal });
        await bindFirst(w);
        await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: true });
        const before = await onDisk(w);
        w.fake.starts.push(OFFERED);
        await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
        expect({ out: w.text(), err: w.errors(), calls: w.fake.calls, typedLeft: w.typedLeft() }).toEqual({
          out: `${ALREADY}Off for this server: channels. To turn them all on: asha --cloud all on\n`,
          err: '',
          calls: [],
          typedLeft: 3,
        });
        await expect(onDisk(w)).resolves.toEqual(before);
        await expect(w.fileExists()).resolves.toBe(false);
      },
    );

    for (const how of [
      { name: 'with the word agree', args: ['no-browser', 'agree'], typed: ['', ''] },
      { name: 'with Enter at both questions', args: ['no-browser'], typed: ['', '', ''] },
    ]) {
      it(`binding again after asha --logout ${how.name} stores the new host's sharing off and never on, where channels are offered`, async () => {
        const w = await world({ typed: how.typed });
        await bindFirst(w);
        await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: true });
        await expect(logout(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
        w.fake.starts.push(OFFERED);
        w.fake.polls.push({ kind: 'ok', value: { ...BOUND, token: 'host.token.second', hostId: NEW_HOST } });
        await expect(login(w.ctx, how.args, w.io)).resolves.toBe(0);
        const fresh = { hostId: NEW_HOST, live: true, telemetry: true, sharing: false };
        await expect(w.relay.settings(NEW_HOST)).resolves.toEqual(fresh);
        const raw = JSON.parse(await readFile(join(w.paths.cloudDir, 'relay.json'), 'utf8')) as unknown;
        expect(raw).toEqual(fresh);
        await expect(w.channels.settings(NEW_HOST, 'nobody')).resolves.toMatchObject({ mode: 'on' });
      });
    }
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
      '--login takes only no-browser, agree or agree=<user name>, user=<id> and cloud=<address>, each once: "user=b"\n',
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
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
    const agreement = {
      number: storedAgreement(AGREEMENT_NUMBER),
      at: '2026-11-27T10:00:00.000Z',
      how: 'flag',
    } as const;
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
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
  });

  // Asked for what already holds, a plain success that asks and stores nothing (the owner, 2026-12-01).
  it('turning off with nothing stored says channels are already off, storing nothing', async () => {
    const w = await world({ typed: [''] });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['channels', 'off'], w.io)).resolves.toBe(0);
    expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
      out: '✓ channels already off\n',
      err: '',
      minted: [],
      typedLeft: 1,
    });
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it.each(['watch', 'on'] as const)(
    'asked for %s where it is stored, with the current agreement and the same user, says so and asks, mints and stores nothing',
    async (mode) => {
      const w = await world({ typed: ['', ''] });
      await bindFirst(w);
      const agreement = {
        number: storedAgreement(AGREEMENT_NUMBER),
        at: '2026-11-27T10:00:00.000Z',
        how: 'terminal',
      } as const;
      await w.channels.write({ hostId: HOST_ID, mode, agreement, user: 'olga' });
      const before = await readFile(join(w.paths.cloudDir, 'channels.json'), 'utf8');
      await expect(cloud(w.ctx, ['channels', mode], w.io)).resolves.toBe(EXIT.ok);
      expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
        out: `✓ channels already ${mode}\n`,
        err: '',
        minted: [],
        typedLeft: 2,
      });
      await expect(readFile(join(w.paths.cloudDir, 'channels.json'), 'utf8')).resolves.toBe(before);
    },
  );

  // Text 1 is the one agreed before 2026-12-02, which did not name applications and their jobs' progress.
  it.each([
    ['text 1, the earlier one', 1],
    ['text 2, before CPU use and GPU use were named', 2],
    ['a later number', TEXT_7],
  ])('asked for on where it is stored under %s, asks for the current text again (R36)', async (_name, number) => {
    const w = await world({ typed: ['', ''] });
    await bindFirst(w);
    const older = { number: storedAgreement(number), at: '2026-11-27T10:00:00.000Z', how: 'terminal' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement: older, user: 'olga' });
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect({ out: w.text(), minted: w.minted.length, typedLeft: w.typedLeft() }).toEqual({
      out: `${agreementText('olga')}\n${RAISE_ON}\n${MODE_ON}\n`,
      minted: 1,
      typedLeft: 0,
    });
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
      user: 'olga',
    });
  });

  it('turning up past no agreement asks the mint, prints the text, and stores the agreement at Enter', async () => {
    const w = await world({ typed: ['', ''] });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([
      { cloud: 'https://api-beta.simplyautonomous.ai', hostId: HOST_ID, hostToken: 'host.token.value', offsetMs: 0 },
    ]);
    expect(w.text()).toBe(
      `${agreementText('olga')}\n${RAISE_ON}\nChannels are on for this server: its account's browser can read and write them.\n`,
    );
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
  });

  it('corrects the clock and asks again after a clock_skew', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'clock_skew', serverTime: START + 60_000 }, { kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'watch', 'agree=testuser2'], w.io)).resolves.toBe(0);
    expect(w.minted.map((call) => call.offsetMs)).toEqual([0, 60_000]);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({
      mode: 'watch',
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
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

  it('when the mint answers clock_skew twice, says the clock is off and changes nothing', async () => {
    const w = await world({ typed: [''] });
    await bindFirst(w);
    w.mint.push({ kind: 'clock_skew', serverTime: START + 60_000 }, { kind: 'clock_skew', serverTime: START + 60_000 });
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(1);
    expect({ err: w.errors(), out: w.text(), asked: w.minted.length }).toEqual({
      err: "✗ cannot ask the cloud whether this stage allows channels (this machine's clock is off from the cloud's), so nothing is changed\n",
      out: '',
      asked: 2,
    });
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it.each([
    ['the binding', (w: World) => w.paths.cloudBindingFile],
    ['channels.json', (w: World) => join(w.paths.cloudDir, 'channels.json')],
  ])('with %s unreadable, says why, exit 1, asking and minting nothing', async (_, file) => {
    const w = await world({ typed: ['', ''] });
    await bindFirst(w);
    await writeFile(file(w), 'not json');
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
      out: '',
      minted: [],
      typedLeft: 2,
    });
    expect(w.errors()).toMatch(/^✗ .*\n$/);
    expect(w.errors()).toContain(file(w));
  });

  it('with nothing stored and a login name that cannot be the user, refuses it, exit 1, asking and storing nothing', async () => {
    const w = await world({ typed: ['', ''], loginName: OTHER });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
      out: '',
      err: `✗ your login name "${OTHER}" converts to "${OTHER}", which cannot be a user ID: ${OTHER_WORDS}; type user=<id> to choose one\n`,
      minted: [],
      typedLeft: 2,
    });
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

  // The security review of 2026-11-30, M1: an agreement stored with channels left off (a Ctrl-C at --login's second
  // question, or agree without the account's name) is not enough to open them; raising names the account again.
  it.each([
    ['on', RAISE_ON],
    ['watch', RAISE_WATCH],
  ] as const)(
    'turning up to %s within the stored agreement asks the mint nothing, names the account and takes Enter',
    async (mode, question) => {
      const w = await world({ typed: [''] });
      await bindFirst(w);
      const agreement = {
        number: storedAgreement(AGREEMENT_NUMBER),
        at: '2026-11-27T10:00:00.000Z',
        how: 'terminal',
      } as const;
      await w.channels.write({ hostId: HOST_ID, mode: 'off', agreement, user: 'olga' });
      await expect(cloud(w.ctx, ['channels', mode], w.io)).resolves.toBe(0);
      expect(w.minted).toEqual([]);
      expect(w.text()).toBe(`${question}\n${mode === 'on' ? MODE_ON : MODE_WATCH}\n`);
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
        hostId: HOST_ID,
        mode,
        agreement,
        user: 'olga',
      });
    },
  );

  it.each([
    [[null], 130],
    [[], 1],
  ] as const)(
    'turning up within the stored agreement changes nothing at %j at the account question',
    async (typed, exit) => {
      const w = await world({ typed: [...typed] });
      await bindFirst(w);
      const agreement = {
        number: storedAgreement(AGREEMENT_NUMBER),
        at: '2026-11-27T10:00:00.000Z',
        how: 'terminal',
      } as const;
      const stored = { hostId: HOST_ID, mode: 'watch', agreement, user: 'olga' } as const;
      await w.channels.write(stored);
      await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(exit);
      expect(w.text()).toBe(`${RAISE_ON}\n`);
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual(stored);
    },
  );

  it.each([
    [[], RAISE_NO_NAME],
    [['agree'], RAISE_NO_NAME],
    [['agree=scammer'], '✗ agree=scammer does not name the account this server is bound to, so nothing is changed\n'],
  ])(
    'without a terminal, turning up within the stored agreement with %j changes nothing and says why',
    async (extra, why) => {
      const w = await world({ terminal: false });
      await bindFirst(w);
      const agreement = {
        number: storedAgreement(AGREEMENT_NUMBER),
        at: '2026-11-27T10:00:00.000Z',
        how: 'flag',
      } as const;
      const stored = { hostId: HOST_ID, mode: 'off', agreement, user: 'olga' } as const;
      await w.channels.write(stored);
      await expect(cloud(w.ctx, ['channels', 'on', ...extra], w.io)).resolves.toBe(2);
      expect(w.errors()).toBe(why);
      expect(w.text()).toBe('');
      await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual(stored);
    },
  );

  it('without a terminal, agree=<the bound account> turns up within the stored agreement', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    const agreement = {
      number: storedAgreement(AGREEMENT_NUMBER),
      at: '2026-11-27T10:00:00.000Z',
      how: 'flag',
    } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'watch', agreement, user: 'olga' });
    await expect(cloud(w.ctx, ['channels', 'on', 'agree=testuser2'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(`${MODE_ON}\n`);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ mode: 'on', agreement });
  });

  it('without a terminal, plain agree past no agreement prints the text, then refuses for want of the name, storing nothing', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on', 'agree'], w.io)).resolves.toBe(2);
    expect(w.text()).toBe(`${agreementText('olga')}\n`);
    expect(w.errors()).toBe(RAISE_NO_NAME);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('keeping the same mode asks nothing, a user=<id> change included', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    const agreement = {
      number: storedAgreement(AGREEMENT_NUMBER),
      at: '2026-11-27T10:00:00.000Z',
      how: 'flag',
    } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement, user: 'olga' });
    await expect(cloud(w.ctx, ['channels', 'on', 'user=bob'], w.io)).resolves.toBe(0);
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement,
      user: 'bob',
    });
  });

  it('changes the stored user with user=<id>, and names it in the text', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    w.mint.push({ kind: 'ok', grant: grant(true) });
    await expect(cloud(w.ctx, ['channels', 'on', 'user=bob', 'agree=testuser2'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(agreementText('bob'));
    await expect(w.channels.settings(HOST_ID, 'nobody')).resolves.toMatchObject({ user: 'bob' });
  });

  it.each(['off', 'watch', 'on'])("refuses a user=<id> of another account's form on channels %s", async (mode) => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['channels', mode, `user=${OTHER}`], w.io)).resolves.toBe(2);
    expect(w.errors()).toBe(`✗ user=: ${OTHER_WORDS}\n`);
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it.each([
    [['channels']],
    [['channels', 'maybe']],
    [['channels', 'on', 'now']],
    [['channels', 'on', 'agree', 'agree']],
    [['channels', 'on', 'agree', 'agree=testuser2']],
    [['channels', 'on', 'agree=']],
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
      agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-11-27T10:00:00.000Z', how },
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

  // FM-E02-S01-T02 (docs/plans/server.md#fleet-readings, R1, A10) and FM-E06-S01-T07: a stored 5 and a stored 6 are
  // accepted (6 at text 5's scope), and only a number above the readable bound, such as 7, is called older.
  it.each([
    [TEXT_5, "on: this account's browser can read and write them", `text ${String(TEXT_5)}, at the terminal`],
    [TEXT_6, "on: this account's browser can read and write them", `text ${String(TEXT_6)}, at the terminal`],
    [
      TEXT_7,
      `off until agreed: on is stored without the current agreement (asha --cloud channels on shows it)`,
      `text ${String(TEXT_7)}, at the terminal; not the current text ${String(AGREEMENT_NUMBER)}, so channels stay off`,
    ],
  ])('says a stored %s by its own number, older only when it is refused', async (number, mode, words) => {
    const w = await world();
    await bindFirst(w);
    await w.channels.write({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: storedAgreement(number), at: '2026-12-20T10:00:00.000Z', how: 'terminal' },
      user: 'bob',
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [`channels:       ${mode}`, `agreement:      2026-12-20T10:00:00.000Z, ${words}`, 'website user:   bob', ''].join(
        '\n',
      ),
    );
  });

  it('keeps asking nothing under a stored 5 for channels on, which stays stored as 5', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    const held = {
      number: storedAgreement(TEXT_5),
      at: '2026-12-20T10:00:00.000Z',
      how: 'terminal',
    } as const;
    const record = { hostId: HOST_ID, mode: 'on', agreement: held, user: 'olga' } as const;
    await w.channels.write(record);
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
      out: '✓ channels already on\n',
      err: '',
      minted: [],
      typedLeft: 1,
    });
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual(record);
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

  it.each([
    ['agree=testuser2, naming the bound account, stores it on', 'agree=testuser2', true],
    ['the bare word agree stores it off: nothing is turned on for an account nobody named', 'agree', false],
  ])('off a terminal, the agreement is given by the flag and %s', async (_, word, on) => {
    const w = await world({ terminal: false, files: true });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', word], w.io)).resolves.toBe(0);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on,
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
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement });
    await expect(cloud(w.ctx, ['artifacts', 'off'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([]);
    expect(w.text()).toBe('File storage is off for this server: no new file is copied to the website.\n');
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement });
  });

  // Asked for what already holds, a plain success that asks and stores nothing (the owner, 2026-12-01).
  it('off with nothing stored says file storage is already off, storing nothing', async () => {
    const w = await world({ files: true });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['artifacts', 'off'], w.io)).resolves.toBe(0);
    expect({ out: w.text(), minted: w.minted }).toEqual({ out: '✓ file storage already off\n', minted: [] });
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('on where it is on with the current agreement and the notice agreed says so, asking, minting and storing nothing', async () => {
    const w = await world({ files: true, typed: ['', 'yes'] });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
      out: '✓ file storage already on\n',
      err: '',
      minted: [],
      typedLeft: 2,
    });
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: true, agreement });
  });

  it('on where it is on under another files text asks for the current one again', async () => {
    const w = await world({ files: true, typed: [''] });
    await bindFirst(w);
    const older = { number: FILES_AGREEMENT_NUMBER + 1, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement: older });
    w.mint.push({ kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(`${filesAgreementText()}\n${FILES_ON}`);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' },
    });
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
      '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off, channels off|watch|on with user=<id> and agree or agree=<user name>, or artifacts on [agree]|off, hardware on [agree]|off\n',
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

// The thumbnail container's notice at the one act that makes thumbnails run (licence-agreement R11, A11): switching
// Cloud Connect 4's file storage on, by `--cloud artifacts on` or at `--login`, is refused until the notice at its
// fingerprint is agreed — through the daemon's own check (R3's lists), shown on stderr, `yes` at a terminal or
// `--accept-all-licenses` (R6) — and nothing is stored while it is not.
describe("the thumbnail container's notice at --cloud artifacts on (licence-agreement R11; A11)", () => {
  const MINTED = { kind: 'ok', grant: grant(true, true) } as const;
  const SHOWN = licenceText(LICENCE_OFFER, FILES_NEEDING);

  it('on with the notice outstanding shows it after the files text, asks for yes, agrees it and stores the switch on', async () => {
    const w = await world({ typed: ['', 'yes'], files: true, licence: 'outstanding' });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect(w.text()).toBe(`${filesAgreementText()}\n${FILES_ON}`);
    expect(w.errors()).toBe(`${SHOWN}${LICENCES_QUESTION_FILES}`);
    expect(w.licence.calls).toEqual([{ offer: LICENCE_OFFER, how: 'terminal' }]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' },
    });
  });

  it('any answer but yes agrees nothing and stores nothing, not even the files agreement', async () => {
    const w = await world({ typed: ['', 'maybe'], files: true, licence: 'outstanding' });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(`${SHOWN}${LICENCES_QUESTION_FILES}${LICENCES_NOT_AGREED_FILES_LINE}`);
    expect(w.licence.calls).toEqual([]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('with --accept-all-licenses and the word agree, off a terminal, agrees by the flag without asking', async () => {
    const w = await world({ terminal: false, files: true, licence: 'outstanding', acceptAllLicenses: true });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on', 'agree'], w.io)).resolves.toBe(0);
    expect(w.errors()).toBe(SHOWN);
    expect(w.licence.calls).toEqual([{ offer: LICENCE_OFFER, how: 'flag' }]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toMatchObject({ on: true });
  });

  it("off a terminal and without the flag is refused with R6's line, and nothing is stored", async () => {
    const w = await world({ terminal: false, files: true, licence: 'outstanding' });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on', 'agree'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(LICENCES_NO_TERMINAL_LINE);
    expect(w.licence.calls).toEqual([]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('a notice that changed while it was shown is not agreed: said, and nothing is stored', async () => {
    const w = await world({ typed: ['', 'yes'], files: true, licence: 'changing' });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(1);
    expect(w.errors()).toBe(`${SHOWN}${LICENCES_QUESTION_FILES}${LICENCES_CHANGED_FILES_LINE}`);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('with the files agreement current it asks the notice alone, and not the mint', async () => {
    const w = await world({ typed: ['yes'], files: true, licence: 'outstanding' });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: false, agreement });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect(w.minted).toEqual([]);
    expect(w.text()).toBe(FILES_ON);
    expect(w.errors()).toBe(`${SHOWN}${LICENCES_QUESTION_FILES}`);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: true, agreement });
  });

  // Already on holds only with no notice outstanding (the owner, 2026-12-01): an outstanding notice is asked.
  it('on where it is on with the current agreement but the notice outstanding asks the notice, not "already on"', async () => {
    const w = await world({ typed: ['yes'], files: true, licence: 'outstanding' });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement });
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(0);
    expect({ out: w.text(), err: w.errors(), minted: w.minted }).toEqual({
      out: FILES_ON,
      err: `${SHOWN}${LICENCES_QUESTION_FILES}`,
      minted: [],
    });
    expect(w.licence.calls).toEqual([{ offer: LICENCE_OFFER, how: 'terminal' }]);
  });

  it('on where it is on with a notice file that cannot be read is not "already on": the refusal is said, nothing stored', async () => {
    const w = await world({ typed: ['yes'], files: true });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement });
    const invalid = new LicenceAgreementInvalid('/home/licences.json', 'not JSON');
    const io: LoginIo = {
      ...w.io,
      thumbnailer: { outstanding: () => Promise.reject(invalid), agree: () => Promise.resolve(false) },
    };
    await expect(cloud(w.ctx, ['artifacts', 'on'], io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), err: w.errors(), typedLeft: w.typedLeft() }).toEqual({
      out: '',
      err: `✗ ${invalid.message}\n`,
      typedLeft: 1,
    });
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: true, agreement });
  });

  it('on where it is on rethrows any other failure reading the notice', async () => {
    const w = await world({ files: true });
    await bindFirst(w);
    const agreement = { number: FILES_AGREEMENT_NUMBER, at: '2026-11-27T10:00:00.000Z', how: 'flag' as const };
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement });
    const failure = new Error('EIO: i/o error, read');
    const io: LoginIo = {
      ...w.io,
      thumbnailer: { outstanding: () => Promise.reject(failure), agree: () => Promise.resolve(false) },
    };
    await expect(cloud(w.ctx, ['artifacts', 'on'], io)).rejects.toBe(failure);
  });

  it('off asks nothing of the notice', async () => {
    const w = await world({ files: true, licence: 'outstanding' });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['artifacts', 'off'], w.io)).resolves.toBe(0);
    expect(w.errors()).toBe('');
    expect(w.licence.calls).toEqual([]);
  });

  it('a Ctrl-C while the question waits ends the command interrupted, with nothing stored', async () => {
    const w = await world({ typed: ['', null], files: true, licence: 'outstanding' });
    await bindFirst(w);
    w.mint.push(MINTED);
    await expect(cloud(w.ctx, ['artifacts', 'on'], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.licence.calls).toEqual([]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toBeUndefined();
  });
});

describe("the thumbnail container's notice at --login's files agreement (licence-agreement R11; A11)", () => {
  it('asks for it after the files text and stores the switch on once it is agreed', async () => {
    const w = await world({ typed: ['', '', 'yes', ''], files: true, licence: 'outstanding' });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.errors()).toBe(`${licenceText(LICENCE_OFFER, FILES_NEEDING)}${LICENCES_QUESTION_FILES}`);
    expect(w.licence.calls).toEqual([{ offer: LICENCE_OFFER, how: 'terminal' }]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toMatchObject({ on: true });
  });

  it('declined, the binding goes on with file storage off, and says how to switch it on', async () => {
    const w = await world({ typed: ['', '', 'no', ''], files: true, licence: 'outstanding' });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(LINES.filesStayOff);
    expect(w.licence.calls).toEqual([]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement: null });
  });

  it("off a terminal with the word agree but without the flag, file storage stays off with R6's line", async () => {
    const w = await world({ terminal: false, files: true, licence: 'outstanding' });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree'], w.io)).resolves.toBe(0);
    expect(w.errors()).toBe(LICENCES_NO_TERMINAL_LINE);
    expect(w.text()).toContain(LINES.filesStayOff);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement: null });
  });

  it('off a terminal with agree=<the bound account> and --accept-all-licenses, agrees by the flag and stores the switch on', async () => {
    const w = await world({ terminal: false, files: true, licence: 'outstanding', acceptAllLicenses: true });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree=testuser2'], w.io)).resolves.toBe(0);
    expect(w.licence.calls).toEqual([{ offer: LICENCE_OFFER, how: 'flag' }]);
    await expect(w.artifacts.stored(HOST_ID)).resolves.toMatchObject({ on: true });
  });

  it('asks nothing of the notice when the files text was declined', async () => {
    const w = await world({ typed: ['', 'no', ''], files: true, licence: 'outstanding' });
    w.fake.starts.push(FILES_OFFERED);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    expect(w.errors()).toBe('');
    expect(w.licence.calls).toEqual([]);
  });
});

// docs/plans/archive/cloud-connect-all.md: `asha --cloud all on|off`, and the question `--login` ends with.
describe('--cloud all on|off (cloud-connect-all R1 to R5)', () => {
  const EVERY_ON = '✓ Every Cloud Connect feature is on for this server.\n';
  const SHARING_ON = `${SHARING_STATEMENTS.join('\n\n')}\n\nSharing is on for this server.\n`;
  /** `apps on`'s line and, after it, the notice's use row and outside-services sentence (R213). */
  const APPS_ON = [
    'Applications you open in the website may now start their own teams on this server.',
    ...NOTICE_USE_ROW,
    ...NOTICE_OUTSIDE_SERVICES,
  ].join('\n');
  const INFERENCE_LEFT =
    'Remote inference is left off, since it needs its models named: asha --cloud all on models=<id>[,<id>…] turns it on too.\n';
  /** FM-E01-S01-T01: `hardware on`'s lines, each printed by its own command's function. */
  const HARDWARE_ASK = [
    HARDWARE_NOTICE,
    'Press Enter to let this server tell your account these details, or type no and press Enter to leave them off.',
  ];
  const HARDWARE_ON = [
    'Hardware is on for this server: its model, chip, CPU and GPU core counts, total memory, disk size and macOS version go to your account at each check-in. The daemon reads this at each check-in, so it needs no restart.',
    'Next check-in: when the daemon next starts.',
  ];
  const HARDWARE_OFF = [
    'Hardware is off for this server: no check-in carries its details. The website stops showing the details at the next check-in. The daemon reads this at each check-in, so it needs no restart.',
    'Next check-in: when the daemon next starts.',
  ];
  /** What each `all on` that reaches the channel and file steps asks the mint: once each, signed with no offset. */
  const MINTED = [0, 1].map(() => ({
    cloud: 'https://api-beta.simplyautonomous.ai',
    hostId: HOST_ID,
    hostToken: 'host.token.value',
    offsetMs: 0,
  }));
  /** `all on` at a terminal from live to apps, where every agreement is taken by Enter. */
  const TO_APPS = (): string[] => [
    'Live is on for this server.',
    agreementText('olga'),
    RAISE_ON,
    MODE_ON,
    'Telemetry is on for this server.',
    filesAgreementText(),
    'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.',
    APPS_ON,
  ];
  const STILL_OFF = (names: string): string =>
    `Still off: ${names}. Each has its own command; asha --cloud status shows them.\n`;
  const NO_TERMINAL_HARDWARE =
    'Hardware stays off: the notice above cannot be agreed to without a terminal. To agree without one: asha --cloud hardware on agree\n';
  const USAGE =
    '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off, channels off|watch|on with user=<id> and agree or agree=<user name>, or artifacts on [agree]|off, apps on|off, hardware on [agree]|off, or inference on models=<id>[,<id>…] [max=<1-4>]|off\n';

  /** A bound home with live on and everything else as a binding that agreed to nothing leaves it. */
  async function boundOff(options: WorldOptions = {}): Promise<World> {
    const w = await world({ files: true, every: true, ...options });
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: false, telemetry: false, sharing: false });
    return w;
  }

  async function stored(w: World) {
    return {
      relay: await w.relay.settings(HOST_ID),
      channels: await w.channels.stored(HOST_ID),
      artifacts: await w.artifacts.stored(HOST_ID),
      apps: await w.apps.stored(HOST_ID),
      inference: await w.inference.stored(HOST_ID),
    };
  }

  it('on, at a terminal with nothing agreed: each text by its own step, each agreement stored as its command stores it, sharing last after its six statements', async () => {
    const w = await boundOff({ typed: ['', '', ''] });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      [
        'Live is on for this server.',
        agreementText('olga'),
        RAISE_ON,
        MODE_ON,
        'Telemetry is on for this server.',
        filesAgreementText(),
        'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.',
        APPS_ON,
        '✓ hardware already on',
        `${SHARING_ON}${INFERENCE_LEFT}${EVERY_ON}`,
      ].join('\n'),
    );
    expect(w.errors()).toBe('');
    expect(w.typedLeft()).toBe(0);
    await expect(stored(w)).resolves.toEqual({
      relay: { hostId: HOST_ID, live: true, telemetry: true, sharing: true },
      channels: {
        hostId: HOST_ID,
        mode: 'on',
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
        user: 'olga',
      },
      artifacts: { hostId: HOST_ID, on: true, agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' } },
      apps: { hostId: HOST_ID, on: true },
      inference: undefined,
    });
  });

  it('on, with everything agreed and on already: asks nothing, reads no line and asks no mint', async () => {
    const w = await boundOff({ typed: ['unread'] });
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: true });
    const agreement = { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement, user: 'olga' });
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement: { ...agreement, number: FILES_AGREEMENT_NUMBER } });
    await w.apps.write({ hostId: HOST_ID, on: true });
    await w.inference.write({ hostId: HOST_ID, on: true, models: ['m'], max: 1 });
    const before = await stored(w);
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `✓ live already on\n✓ channels already on\n✓ telemetry already on\n✓ file storage already on\n${APPS_ON}\n✓ hardware already on\n✓ sharing already on\n\n${SHARING_STATEMENTS.join('\n\n')}\n${EVERY_ON}`,
    );
    expect({ typedLeft: w.typedLeft(), minted: w.minted, err: w.errors() }).toEqual({
      typedLeft: 1,
      minted: [],
      err: '',
    });
    await expect(stored(w)).resolves.toEqual(before);
  });

  it('on, off a terminal with agree=<the bound account>: every agreement by the flag, nothing asked', async () => {
    const w = await boundOff({ terminal: false });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on', 'agree=testuser2', 'user=ana'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text().endsWith(`${SHARING_ON}${INFERENCE_LEFT}${EVERY_ON}`)).toBe(true);
    await expect(stored(w)).resolves.toMatchObject({
      relay: { live: true, telemetry: true, sharing: true },
      channels: {
        mode: 'on',
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'flag' },
        user: 'ana',
      },
      artifacts: { on: true, agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'flag' } },
      apps: { on: true },
    });
  });

  it('on, where the stage refuses channels: channels, telemetry and file storage stay off, the rest are on, exit 1', async () => {
    const w = await boundOff({ typed: ['unread'] });
    w.mint.push({ kind: 'ok', grant: grant(false) }, { kind: 'ok', grant: grant(false) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.text()).toBe(
      [
        'Live is on for this server.',
        APPS_ON,
        '✓ hardware already on',
        `${SHARING_ON}${INFERENCE_LEFT}Still off: channels, telemetry, file storage. Each has its own command; asha --cloud status shows them.\n`,
      ].join('\n'),
    );
    expect(w.errors()).toBe(
      "✗ this stage does not allow channels for this server's account, so nothing is changed\n" +
        '✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to\n' +
        "✗ this stage does not allow channels for this server's account, so nothing is changed\n",
    );
    expect(w.typedLeft()).toBe(1);
    await expect(stored(w)).resolves.toEqual({
      relay: { hostId: HOST_ID, live: true, telemetry: false, sharing: true },
      channels: undefined,
      artifacts: undefined,
      apps: { hostId: HOST_ID, on: true },
      inference: undefined,
    });
  });

  // FM-E02-S01-T02 (R1, A10) and FM-E06-S01-T07: telemetryOn reads the stored number through agreementAccepted, so a
  // stored 5 or 6 counts as agreed at text 5's scope.
  it.each([TEXT_5, TEXT_6])(
    'on, under a stored text %s for channels: telemetry turns on with no text shown, no mint and no line read',
    async (number) => {
      const w = await boundOff({ typed: ['unread'], files: false });
      const held = { number: storedAgreement(number), at: '2026-12-20T10:00:00.000Z', how: 'terminal' } as const;
      await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement: held, user: 'olga' });
      await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.ok);
      expect(w.errors()).toBe('');
      expect(w.text()).toContain('Telemetry is on for this server.');
      expect(w.text()).not.toContain(agreementText('olga'));
      expect({ minted: w.minted, typedLeft: w.typedLeft() }).toEqual({ minted: [], typedLeft: 1 });
      await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ telemetry: true });
      await expect(w.channels.stored(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'on',
        agreement: held,
        user: 'olga',
      });
    },
  );

  it('on, under a stored text 7 for channels: the text is asked for again, and where the stage refuses telemetry stays off, exit 1', async () => {
    const w = await boundOff({ typed: ['unread'], files: false });
    const held = { number: storedAgreement(TEXT_7), at: '2026-12-20T10:00:00.000Z', how: 'terminal' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement: held, user: 'olga' });
    w.mint.push({ kind: 'ok', grant: grant(false) }, { kind: 'ok', grant: grant(false) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.errors()).toContain(
      '✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to\n',
    );
    expect(w.minted.length).toBeGreaterThan(0);
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ telemetry: false });
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: held,
      user: 'olga',
    });
  });

  it('on, off a terminal without agree: the texts are shown, nothing they cover is turned on, exit 2', async () => {
    const w = await boundOff({ terminal: false });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.text()).toContain(agreementText('olga'));
    expect(w.text()).toContain(filesAgreementText());
    expect(
      w
        .text()
        .endsWith(
          'Still off: channels, telemetry, file storage. Each has its own command; asha --cloud status shows them.\n',
        ),
    ).toBe(true);
    await expect(stored(w)).resolves.toMatchObject({
      relay: { live: true, telemetry: false },
      channels: undefined,
      artifacts: undefined,
      apps: { on: true },
    });
  });

  it('on, interrupted at the first question: exit 130, no step after it runs and no last line is printed', async () => {
    const w = await boundOff({ typed: [null] });
    w.mint.push({ kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(`Live is on for this server.\n${agreementText('olga')}\n`);
    await expect(stored(w)).resolves.toEqual({
      relay: { hostId: HOST_ID, live: true, telemetry: false, sharing: false },
      channels: undefined,
      artifacts: undefined,
      apps: undefined,
      inference: undefined,
    });
  });

  it('off: all eight stored off, hardware by its own command with the usage text kept, nothing asked, no mint asked', async () => {
    const w = await boundOff({ typed: ['unread'] });
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(AGREEMENT_NUMBER) });
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: true });
    const agreement = { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' } as const;
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement, user: 'olga' });
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement: { ...agreement, number: FILES_AGREEMENT_NUMBER } });
    await w.apps.write({ hostId: HOST_ID, on: true });
    await w.inference.write({ hostId: HOST_ID, on: true, models: ['m'], max: 1 });
    await expect(cloud(w.ctx, ['all', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text().endsWith('✓ Every Cloud Connect feature is off for this server.\n')).toBe(true);
    // FM-E01-S01-T01: hardware is turned off between sharing and apps, the reverse of `all on`'s order.
    const at = (text: string): number => w.text().indexOf(text);
    expect(at('Sharing is off for this server.')).toBeLessThan(at(HARDWARE_OFF[0] ?? ''));
    expect(at(HARDWARE_OFF[0] ?? '')).toBeLessThan(
      at('Applications you open in the website can no longer start teams'),
    );
    expect(w.text()).toContain(`${HARDWARE_OFF.join('\n')}\n`);
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      notice: null,
      usageText: storedAgreement(AGREEMENT_NUMBER),
    });
    expect({ typedLeft: w.typedLeft(), minted: w.minted, err: w.errors() }).toEqual({
      typedLeft: 1,
      minted: [],
      err: '',
    });
    await expect(stored(w)).resolves.toEqual({
      relay: { hostId: HOST_ID, live: false, telemetry: false, sharing: false },
      channels: { hostId: HOST_ID, mode: 'off', agreement, user: 'olga' },
      artifacts: { hostId: HOST_ID, on: false, agreement: { ...agreement, number: FILES_AGREEMENT_NUMBER } },
      apps: { hostId: HOST_ID, on: false },
      inference: { hostId: HOST_ID, on: false, models: [], max: 0 },
    });
  });

  it('on, with hardware not agreed, at a terminal: its notice after apps and before sharing, Enter agrees, the usage text is kept', async () => {
    const w = await boundOff({ typed: ['', '', '', ''] });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      [
        'Live is on for this server.',
        agreementText('olga'),
        RAISE_ON,
        MODE_ON,
        'Telemetry is on for this server.',
        filesAgreementText(),
        'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.',
        APPS_ON,
        ...HARDWARE_ASK,
        ...HARDWARE_ON,
        `${SHARING_ON}${INFERENCE_LEFT}${EVERY_ON}`,
      ].join('\n'),
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: '',
      typedLeft: 0,
      minted: MINTED,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      notice: 1,
      usageText: storedAgreement(AGREEMENT_NUMBER),
    });
  });

  it('on, off a terminal with agree=<the bound account>: the notice is shown once and agreed by the word, nothing asked', async () => {
    const w = await boundOff({ terminal: false });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on', 'agree=testuser2'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      [
        'Live is on for this server.',
        agreementText('olga'),
        MODE_ON,
        'Telemetry is on for this server.',
        filesAgreementText(),
        'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.',
        APPS_ON,
        HARDWARE_NOTICE,
        ...HARDWARE_ON,
        `${SHARING_ON}${INFERENCE_LEFT}${EVERY_ON}`,
      ].join('\n'),
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: '',
      typedLeft: 0,
      minted: MINTED,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: 1, usageText: null });
  });

  it('on, with hardware not agreed, off a terminal without agree: the notice is shown, nothing is written, hardware is among those still off, exit 2', async () => {
    const w = await boundOff({ terminal: false });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    const before = await readFile(join(w.paths.cloudDir, 'host-facts.json'), 'utf8');
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.text()).toBe(
      [
        'Live is on for this server.',
        agreementText('olga'),
        filesAgreementText(),
        APPS_ON,
        HARDWARE_NOTICE,
        `${SHARING_ON}${INFERENCE_LEFT}${STILL_OFF('channels, telemetry, file storage, hardware')}`,
      ].join('\n'),
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: `✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to\n${NO_TERMINAL_HARDWARE}`,
      typedLeft: 0,
      minted: MINTED,
    });
    await expect(readFile(join(w.paths.cloudDir, 'host-facts.json'), 'utf8')).resolves.toBe(before);
  });

  it('on, interrupted at the hardware question: exit 130, sharing is not turned on and no last line is printed', async () => {
    const w = await boundOff({ typed: ['', '', '', null] });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(
      `${[...TO_APPS(), HARDWARE_ASK.join('\n')].join('\n')}\n\nHardware stays off: nothing is changed. To turn it on: asha --cloud hardware on\n`,
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: '',
      typedLeft: 0,
      minted: MINTED,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: null, usageText: null });
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ sharing: false });
  });

  it('on, with hardware declined at its question: the others are on, hardware stays off, exit 1', async () => {
    const w = await boundOff({ typed: ['', '', '', 'no'] });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.text()).toBe(
      [
        ...TO_APPS(),
        ...HARDWARE_ASK,
        'Not agreed, so nothing is changed: hardware stays off. To turn it on: asha --cloud hardware on',
        `${SHARING_ON}${INFERENCE_LEFT}${STILL_OFF('hardware')}`,
      ].join('\n'),
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: '',
      typedLeft: 0,
      minted: MINTED,
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: null, usageText: null });
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ live: true, telemetry: true, sharing: true });
  });

  it.each([
    [['all']],
    [['all', 'maybe']],
    [['all', 'off', 'agree']],
    [['all', 'on', 'agree', 'agree=x']],
    [['all', 'on', 'now']],
    [['all', 'on', 'max=2']],
    [['all', 'on', 'models=a', 'models=b']],
  ])('%j is a usage error that changes nothing', async (args) => {
    const w = await boundOff();
    const before = await stored(w);
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(EXIT.usage);
    expect({ out: w.text(), err: w.errors() }).toEqual({ out: '', err: USAGE });
    await expect(stored(w)).resolves.toEqual(before);
  });

  it('on with models= and max=: inference is turned on last by its own command, and no line says it is left off', async () => {
    const w = await boundOff({ terminal: false, chat: ['m1', 'm2'] });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    const args = ['all', 'on', 'agree=testuser2', 'models=m1,m2', 'max=2'];
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(EXIT.ok);
    expect(
      w
        .text()
        .endsWith(
          `${SHARING_ON}Remote inference is on for this server: m1, m2, at most 2 requests at once.\nThe daemon reads it within 2 seconds.\n${EVERY_ON}`,
        ),
    ).toBe(true);
    await expect(w.inference.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      models: ['m1', 'm2'],
      max: 2,
    });
  });

  it('on with a model the catalogue does not hold: inference says so and stays off, the rest are on, exit 2', async () => {
    const w = await boundOff({ terminal: false, chat: ['m1'] });
    w.mint.push({ kind: 'ok', grant: grant(true, true) }, { kind: 'ok', grant: grant(true, true) });
    await expect(cloud(w.ctx, ['all', 'on', 'agree=testuser2', 'models=nope'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.errors()).toBe('✗ not a chat model in the catalogue: nope (see the catalogue folder of the harness)\n');
    expect(w.text().endsWith('Still off: inference. Each has its own command; asha --cloud status shows them.\n')).toBe(
      true,
    );
    await expect(stored(w)).resolves.toMatchObject({
      relay: { live: true, telemetry: true, sharing: true },
      inference: undefined,
    });
  });

  it.each([['on'], ['off']])('%s on a server that is not bound: says so, exit 1', async (word) => {
    const w = await world({ files: true, every: true });
    await expect(cloud(w.ctx, ['all', word], w.io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), err: w.errors() }).toEqual({
      out: '',
      err: 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n',
    });
  });
});

describe("--login's last question (cloud-connect-all R6 to R10)", () => {
  const FILES_AND_CHANNELS = {
    kind: 'ok',
    value: { ...STARTED, relay: true, channels: true, artifacts: true },
  } as const;

  async function answered(last: string | null) {
    const w = await world({ typed: ['', '', last], files: true, every: true });
    w.fake.starts.push(FILES_AND_CHANNELS);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    return w;
  }

  it.each([[''], ['y'], ['YES'], [' Yes ']])(
    '%j is a yes: channels, telemetry, file storage and apps on',
    async (line) => {
      const w = await answered(line);
      expect(w.text()).toContain(`${QUESTION}\nTelemetry is on for this server.\n${LAST_ON}\n`);
      expect(w.text()).not.toContain(ALL_OFF);
      await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        live: true,
        telemetry: true,
        sharing: false,
      });
      await expect(w.channels.stored(HOST_ID)).resolves.toMatchObject({ mode: 'on' });
      await expect(w.artifacts.stored(HOST_ID)).resolves.toMatchObject({ on: true });
      await expect(w.apps.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: true });
    },
  );

  it.each([['n'], ['no'], ['maybe'], [null]])(
    '%j is a no: they are stored off with each agreement kept, live stays on, and the one command is printed last',
    async (line) => {
      const w = await answered(line);
      expect(w.text().endsWith(`${QUESTION}\nTelemetry is off for this server.\n${LAST_OFF}\n${ALL_OFF}\n`)).toBe(true);
      await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        live: true,
        telemetry: false,
        sharing: false,
      });
      await expect(w.channels.stored(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'off',
        agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' },
        user: 'olga',
      });
      await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        on: false,
        agreement: { number: FILES_AGREEMENT_NUMBER, at: AT, how: 'terminal' },
      });
      await expect(w.apps.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false });
    },
  );

  it('a yes turns file storage on only where its text was agreed: declined, it stays off', async () => {
    const w = await world({ typed: ['', 'no', ''], files: true, every: true });
    w.fake.starts.push(FILES_AND_CHANNELS);
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(0);
    await expect(w.channels.stored(HOST_ID)).resolves.toMatchObject({ mode: 'on' });
    await expect(w.artifacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, agreement: null });
  });

  it('off a terminal with neither word: nothing is bound, exit 2, and stderr names the command that binds', async () => {
    const w = await world({ terminal: false, files: true, every: true });
    w.fake.starts.push(FILES_AND_CHANNELS);
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.errors()).toBe(
      'Nothing is bound: the text above cannot be agreed to without a terminal. To agree, bind and turn on all Cloud Connect features: asha --login agree=<user name>, naming your account.\n',
    );
    await expect(w.store.read()).resolves.toBeUndefined();
    await expect(w.fileExists()).resolves.toBe(false);
  });

  it('on a server already bound, names the features that are off and the one command; with none off, adds nothing', async () => {
    const w = await world({ files: true, every: true });
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: false, sharing: false });
    await w.apps.write({ hostId: HOST_ID, on: true });
    const already = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `${already}Off for this server: telemetry, channels, file storage. To turn them all on: asha --cloud all on\n`,
    );
    // FM-E01-S01-T01: hardware is the sixth, named last, once its record says no.
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    w.out.length = 0;
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `${already}Off for this server: telemetry, channels, file storage, hardware. To turn them all on: asha --cloud all on\n`,
    );
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    const agreement = { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' } as const;
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
    await w.channels.write({ hostId: HOST_ID, mode: 'on', agreement, user: 'olga' });
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement: { ...agreement, number: FILES_AGREEMENT_NUMBER } });
    w.out.length = 0;
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(already);
  });

  it('names hardware after apps in the line, where both are off, and apps without hardware where only apps is off (cloud-connect-all R10; FM-E01-S01-T02)', async () => {
    const w = await world({ typed: ['unread'], files: true, every: true });
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: false, sharing: false });
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: null });
    const already = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `${already}Off for this server: telemetry, channels, file storage, apps, hardware. To turn them all on: asha --cloud all on\n`,
    );
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    w.out.length = 0;
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `${already}Off for this server: telemetry, channels, file storage, apps. To turn them all on: asha --cloud all on\n`,
    );
    expect({ err: w.errors(), typedLeft: w.typedLeft(), minted: w.minted }).toEqual({
      err: '',
      typedLeft: 1,
      minted: [],
    });
  });

  it('counts channels off while the agreement stored with a mode of on is none, or one that no longer counts: the mode in force, not the stored one', async () => {
    const w = await world({ files: true, every: true });
    await bindFirst(w);
    const accepted = { number: storedAgreement(AGREEMENT_NUMBER), at: AT, how: 'terminal' } as const;
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
    await w.artifacts.write({ hostId: HOST_ID, on: true, agreement: { ...accepted, number: FILES_AGREEMENT_NUMBER } });
    await w.apps.write({ hostId: HOST_ID, on: true });
    const already = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';
    const off = `${already}Off for this server: channels. To turn them all on: asha --cloud all on\n`;
    const none = { hostId: HOST_ID, mode: 'on', agreement: null, user: 'olga' } as const;
    const older = { ...none, agreement: { ...accepted, number: storedAgreement(OLDEST_ACCEPTED_AGREEMENT - 1) } };
    const outputs: string[] = [];
    for (const settings of [none, older, { ...none, agreement: accepted }]) {
      await w.channels.write(settings);
      w.out.length = 0;
      await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
      outputs.push(w.text());
    }
    expect(outputs).toEqual([off, off, already]);
  });
});

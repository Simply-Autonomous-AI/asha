// Each place that decides by the login notice's number, with a present number of 4 and an oldest of 3 (docs/plans/chat.md,
// "Consent. Owner (2026-12-15): being logged in is enough"): a server whose stored number is an older one that still counts goes on as agreed and is not
// asked again, one whose number is below the oldest, or above the present one, or none, is asked, and what a login or a
// command stores is the present number. The pair is the one the new words bring, held here whatever the constants are:
// this file replaces the module that holds them, so the places run against that pair and need no change when the
// constants do. The rule itself, with the constants as they are, is in cloud-channel-settings.test.ts.
//
// The places: the relay's reading of channels.json (`effectiveMode`), whether the binding agreed to the text that names
// the load figures (`UsageAgreement`, from channels.json and from host-facts.json), `asha --cloud channels`, its
// `--cloud status` lines, `asha --cloud all on`'s telemetry step, and what `asha --login` stores.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cloud, login, type LoginIo } from '../../src/cli/login.js';
import {
  AGREEMENT_NUMBER,
  OLDEST_ACCEPTED_AGREEMENT,
  agreementAccepted,
  storedAgreement,
  type StoredAgreement,
} from '../../src/daemon/cloud/agreement-number.js';
import { ChannelFiles, agreementText, effectiveMode } from '../../src/daemon/cloud/channel-settings.js';
import type { ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import { HostFactsFile, UsageAgreement } from '../../src/daemon/cloud/host-facts.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import type { RelayGrant, RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { EXIT } from '../../src/shared/lines.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';
import { typedLines } from '../helpers/typed-stdin.js';

// The pair this file runs the places against, named where the module's replacement and the tests can both read it.
const PAIR = vi.hoisted(() => {
  const present = 4;
  const oldest = 3;
  return { present, oldest };
});

vi.mock('../../src/daemon/cloud/agreement-number.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/daemon/cloud/agreement-number.js')>();
  return {
    ...real,
    AGREEMENT_NUMBER: PAIR.present,
    OLDEST_ACCEPTED_AGREEMENT: PAIR.oldest,
    agreementAccepted: (stored: StoredAgreement | null | undefined, oldest: number = PAIR.oldest): boolean =>
      real.agreementAcceptedBetween(stored, Math.max(oldest, PAIR.oldest), PAIR.present),
  };
});

const OLDER = PAIR.oldest;
const PRESENT = PAIR.present;
/** A number below the oldest that counts, and one above the present one: both are asked again. */
const TOO_OLD = PAIR.oldest - 1;
const TOO_NEW = PAIR.present + 1;

const START = Date.parse('2026-11-28T12:00:00.000Z');
/** The lengths of the grant's account, host and caller names and its lifetime, as a relay token's are. */
const ACCOUNT_LENGTH = 32;
const CALLER_LENGTH = 40;
const LIFETIME_SECONDS = 300;
/** The process id the binding store is made for. */
const PID = 111;
const AT = '2026-11-28T12:00:00.000Z';
const AGREED_AT = '2026-11-27T10:00:00.000Z';
const HOST_ID = BOUND.hostId;
const NO_AGREEMENT_TEXT = 'Binding this server to your SimplyAutonomous.AI account';

/** The agreement as a file stores it, given by `how` at `AGREED_AT`, of text `number`. */
function agreed(number: number): NonNullable<ChannelSettings['agreement']> {
  return { number: storedAgreement(number), at: AGREED_AT, how: 'terminal' };
}

/** What the relay reads: this binding's channels, `mode`, agreed to text `number` or to none. */
function settings(mode: ChannelSettings['mode'], number: number | null): ChannelSettings {
  return { hostId: HOST_ID, mode, agreement: number === null ? null : agreed(number), user: 'olga' };
}

describe('the pair the places are run against', () => {
  it('is a present number of 4 and an oldest of 3, which the function reads', () => {
    expect([AGREEMENT_NUMBER, OLDEST_ACCEPTED_AGREEMENT]).toEqual([PRESENT, OLDER]);
    expect([TOO_OLD, OLDER, PRESENT, TOO_NEW].map((number) => agreementAccepted(storedAgreement(number)))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });
});

describe('the relay reads channels.json: effectiveMode', () => {
  it.each([OLDER, PRESENT])('a stored text %s goes on as agreed in the mode it has', (number) => {
    expect(effectiveMode(settings('on', number))).toEqual({ mode: 'on' });
    expect(effectiveMode(settings('watch', number))).toEqual({ mode: 'watch' });
    expect(effectiveMode(settings('off', number))).toEqual({ mode: 'off', reason: 'off' });
  });

  it.each([TOO_OLD, TOO_NEW, null])('a stored text %s is not agreed, in whatever mode it has', (number) => {
    expect(effectiveMode(settings('on', number))).toEqual({ mode: 'off', reason: 'not_agreed' });
    expect(effectiveMode(settings('watch', number))).toEqual({ mode: 'off', reason: 'not_agreed' });
  });
});

describe('the binding agreed to the text that names the load figures: UsageAgreement', () => {
  /** An agreement over the two files it reads: what channels.json and host-facts.json hold, or nothing. */
  function usage(channels: ChannelSettings | undefined, usageText: number | null | undefined) {
    return new UsageAgreement(
      {
        stored: () =>
          Promise.resolve(
            usageText === undefined
              ? undefined
              : { hostId: HOST_ID, notice: null, usageText: usageText === null ? null : storedAgreement(usageText) },
          ),
      },
      { stored: () => Promise.resolve(channels) },
      new RecordingLogger(),
      { elapsed: () => 0 },
    );
  }

  it.each([OLDER, PRESENT])(
    'where channels.json holds a text %s on or watched, says yes, whatever host-facts holds',
    async (number) => {
      expect(await usage(settings('on', number), null).agreed(HOST_ID)).toBe(true);
      expect(await usage(settings('watch', number), TOO_OLD).agreed(HOST_ID)).toBe(true);
    },
  );

  it.each([TOO_OLD, TOO_NEW, null])(
    'where channels.json holds a text %s, says no, whatever host-facts holds',
    async (number) => {
      expect(await usage(settings('on', number), PRESENT).agreed(HOST_ID)).toBe(false);
    },
  );

  it('where channels.json holds an agreed text with the channels off, says no: turning them off withdraws it', async () => {
    expect(await usage(settings('off', OLDER), OLDER).agreed(HOST_ID)).toBe(false);
  });

  it.each([OLDER, PRESENT])(
    'where no channels are stored, says yes for a usageText of %s in host-facts.json',
    async (number) => {
      expect(await usage(undefined, number).agreed(HOST_ID)).toBe(true);
    },
  );

  it.each([TOO_OLD, TOO_NEW, null, undefined])(
    'where no channels are stored, says no for a usageText of %s',
    async (number) => {
      expect(await usage(undefined, number).agreed(HOST_ID)).toBe(false);
    },
  );
});

// The commands, against the fake cloud and a temporary ASHA_HOME, as cloud-channels-cli.test.ts runs them.
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

function grant(channels: boolean): RelayGrant {
  return {
    token: 'relay.token.value',
    stage: 'beta',
    acct: 'a'.repeat(ACCOUNT_LENGTH),
    hst: 'b'.repeat(ACCOUNT_LENGTH),
    ocal: 'c'.repeat(CALLER_LENGTH),
    lifetimeSeconds: LIFETIME_SECONDS,
    keys: new Map(),
    hosts: {
      http: 'abc.appsync-api.us-west-2.amazonaws.com',
      realtime: 'abc.appsync-realtime-api.us-west-2.amazonaws.com',
    },
    channels,
    artifacts: false,
    uploads: false,
    bucket: undefined,
    grants: [],
  };
}

async function world(options: { readonly typed?: (string | null)[] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-agreement-places-'));
  homes.push(home);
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
    PID,
    () => false,
    () => Promise.resolve(false),
  );
  const relay = new RelayFiles(paths.cloudDir);
  const channels = new ChannelFiles(paths.cloudDir);
  const hostFacts = new HostFactsFile(paths.cloudDir);
  const mint: RelayTokenAnswer[] = [];
  const minted: string[] = [];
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
    relayToken: (_cloud: string, hostId: string) => {
      minted.push(hostId);
      const answer = mint.shift();
      if (answer === undefined) throw new Error('the fake mint has no answer scripted');
      return Promise.resolve(answer);
    },
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.7',
    progress: () => undefined,
    terminal: { stdout: true, stderr: true },
    acceptAllLicenses: false,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    loginName: () => 'olga',
    input: { isTerminal: true, lines: typedLines(typed, interrupt) },
  } as unknown as Parameters<typeof cloud>[0];
  return {
    paths,
    fake,
    relay,
    channels,
    hostFacts,
    mint,
    minted,
    io,
    ctx,
    text: () => out.join(''),
    errors: () => err.join(''),
    typedLeft: () => typed.length,
    channelsFile: () => readFile(join(paths.cloudDir, 'channels.json'), 'utf8'),
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** A binding as `asha --login` leaves it, with channels stored in `mode` agreed to text `number`. */
async function bound(w: World, mode: ChannelSettings['mode'], number: number): Promise<void> {
  await w.io.store.save(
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
  await w.channels.write(settings(mode, number));
}

describe('asha --cloud channels: whether the stored agreement covers the mode asked for', () => {
  it.each(['watch', 'on'] as const)(
    'asked for %s where a text 3 is stored in that mode: already so, nothing asked, minted or changed',
    async (mode) => {
      const w = await world({ typed: ['unread'] });
      await bound(w, mode, OLDER);
      const before = await w.channelsFile();
      await expect(cloud(w.ctx, ['channels', mode], w.io)).resolves.toBe(EXIT.ok);
      expect({ out: w.text(), err: w.errors(), minted: w.minted, typedLeft: w.typedLeft() }).toEqual({
        out: `✓ channels already ${mode}\n`,
        err: '',
        minted: [],
        typedLeft: 1,
      });
      expect(await w.channelsFile()).toBe(before);
    },
  );

  it('raised from watch to on under a stored text 3: the account is confirmed, the text is not shown again, text 3 stays stored', async () => {
    const w = await world({ typed: [''] });
    await bound(w, 'watch', OLDER);
    await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).not.toContain(NO_AGREEMENT_TEXT);
    expect(w.text()).toContain("Channels are on for this server: its account's browser can read and write them.");
    expect(w.minted).toEqual([]);
    expect(w.typedLeft()).toBe(0);
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual(settings('on', OLDER));
  });

  it('lowered under a stored text 3: nothing is asked', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, 'on', OLDER);
    await expect(cloud(w.ctx, ['channels', 'watch'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).not.toContain(NO_AGREEMENT_TEXT);
    expect({ minted: w.minted, typedLeft: w.typedLeft() }).toEqual({ minted: [], typedLeft: 1 });
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual(settings('watch', OLDER));
  });

  it.each([TOO_OLD, TOO_NEW])(
    'asked for on where a text %s is stored: the present text is shown and stored',
    async (number) => {
      const w = await world({ typed: ['', ''] });
      await bound(w, 'on', number);
      w.mint.push({ kind: 'ok', grant: grant(true) });
      await expect(cloud(w.ctx, ['channels', 'on'], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toContain(agreementText('olga'));
      expect(w.minted).toEqual([HOST_ID]);
      await expect(w.channels.stored(HOST_ID)).resolves.toEqual({
        hostId: HOST_ID,
        mode: 'on',
        agreement: { number: PRESENT, at: AT, how: 'terminal' },
        user: 'olga',
      });
    },
  );
});

describe('asha --cloud status: the mode and the agreement it says', () => {
  const ON_LINE = "channels:       on: this account's browser can read and write them";

  it.each([OLDER, PRESENT])(
    'says a text %s as agreed, with the mode it has and no word that it is not the current text',
    async (number) => {
      const w = await world();
      await bound(w, 'on', number);
      await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toContain(`${ON_LINE}\nagreement:      ${AGREED_AT}, text ${String(number)}, at the terminal\n`);
      expect(w.text()).not.toContain('not the current text');
    },
  );

  it.each([TOO_OLD, TOO_NEW])(
    'says a text %s as not agreed: off until agreed, and not the current text',
    async (number) => {
      const w = await world();
      await bound(w, 'on', number);
      await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toContain(
        'channels:       off until agreed: on is stored without the current agreement (asha --cloud channels on shows it)\n' +
          `agreement:      ${AGREED_AT}, text ${String(number)}, at the terminal; not the current text ${String(PRESENT)}, so channels stay off\n`,
      );
    },
  );
});

describe('asha --cloud all on: its telemetry step, which waits for the text that names the load figures', () => {
  it('under a stored text 3 turns telemetry on, and shows no text and asks for none', async () => {
    const w = await world();
    await bound(w, 'on', OLDER);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: false, sharing: false });
    await expect(cloud(w.ctx, ['all', 'on', 'agree=testuser2'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.errors()).toBe('');
    expect(w.text()).not.toContain(NO_AGREEMENT_TEXT);
    expect(w.minted).toEqual([]);
    expect(w.text()).toContain('Telemetry is on for this server.');
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ telemetry: true });
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual(settings('on', OLDER));
  });

  it('under a stored text 2, which the stage then refuses to renew, leaves telemetry off and says why', async () => {
    const w = await world();
    await bound(w, 'on', TOO_OLD);
    await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: false, sharing: false });
    w.mint.push({ kind: 'ok', grant: grant(false) });
    await expect(cloud(w.ctx, ['all', 'on', 'agree=testuser2'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.errors()).toContain(
      '✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to\n',
    );
    await expect(w.relay.settings(HOST_ID)).resolves.toMatchObject({ telemetry: false });
  });
});

describe('asha --login: what it stores is the present number', () => {
  it('stores the present number as the channels agreement, and as the usageText of the telemetry it turns on', async () => {
    const w = await world({ typed: ['', ''] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true, channels: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    await expect(w.channels.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      mode: 'on',
      agreement: { number: PRESENT, at: AT, how: 'terminal' },
      user: 'olga',
    });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, notice: 1, usageText: PRESENT });
  });

  it('stores the present number by the word agree too, and answers the question naming the account with Enter', async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true, channels: true } });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser', 'agree=testuser2'], w.io)).resolves.toBe(EXIT.ok);
    await expect(w.channels.stored(HOST_ID)).resolves.toMatchObject({ agreement: { number: PRESENT, how: 'flag' } });
    await expect(w.hostFacts.stored(HOST_ID)).resolves.toMatchObject({ usageText: PRESENT });
  });
});

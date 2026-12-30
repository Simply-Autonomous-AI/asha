// The renewal of an earlier agreement to text 5 at the command line (FM-E02-S01-T02, docs/plans/server.md#fleet-readings,
// R12, A13; the owner's answer (a) to D-0008, 2026-12-20): `asha --cloud telemetry on [agree]` on a server whose governing
// text is a stored 3 or 4, and the question `asha --login` asks such a bound server once per run. Each case asserts the
// exact words printed, the exact file written (or none), the number stored before and after, and that every other file
// under the home is byte-identical. The real binding store and files in a temporary ASHA_HOME, typed lines through the
// CLI's own line reader, and a Ctrl-C the test sends.

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { TELEMETRY_ONLY_PROMPT, renewalOffer, type UsageIo } from '../../src/cli/cloud-usage.js';
import { TELEMETRY_LINES, cloud, login, type LoginIo } from '../../src/cli/login.js';
import { storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { ChannelFiles, agreementText } from '../../src/daemon/cloud/channel-settings.js';
import { HostFactsFile } from '../../src/daemon/cloud/host-facts.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFileCorrupt, RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { EXIT } from '../../src/shared/lines.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';
import { typedLines } from '../helpers/typed-stdin.js';

const START = Date.parse('2026-12-21T09:00:00.000Z');
const NOW = '2026-12-21T09:00:00.000Z';
const BEFORE = '2026-12-01T10:00:00.000Z';
const HOST_ID = BOUND.hostId;
const PID = 111;
const USER = 'olga';
const TEXT_3 = 3;
const TEXT_4 = 4;
const TEXT_5 = 5;

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';
const RENEWED = 'Telemetry is on with text 5: recent minutes and, for you alone while memory is low, program names.\n';
const ALREADY_BOUND = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';
const QUESTION_4 = 'Your approval is for text 4. Show text 5 now? [Y/n]\n';
const QUESTION_3 = 'Your approval is for text 3. Show text 5 now? [Y/n]\n';
const D0055_PROMPT = 'Press Enter to agree to text 5, or Ctrl-C to stop; nothing changes.';

/** One key for every world: making one is the slowest step of a bind, and no case reads it. */
const KEY = newHostKey();
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

interface Options {
  readonly terminal?: boolean;
  readonly typed?: (string | null)[];
}

async function world(options: Options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-usage-'));
  homes.push(home);
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const typed = [...(options.typed ?? [])];
  let interrupt: () => void = () => undefined;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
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
  const io: LoginIo = {
    client: new FakeCloud(),
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    channels,
    hostFacts,
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.17',
    progress: () => undefined,
    terminal: { stdout: true, stderr: true },
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    loginName: () => USER,
    input: { isTerminal: options.terminal ?? true, lines: typedLines(typed, interrupt) },
  } as unknown as Parameters<typeof cloud>[0];
  return {
    home,
    paths,
    store,
    relay,
    channels,
    hostFacts,
    io,
    ctx,
    text: () => out.join(''),
    errors: () => err.join(''),
    typedLeft: () => typed.length,
    file: (name: string) => join(paths.cloudDir, name),
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** A server bound, with telemetry as `telemetry` says and the host facts `usageText` given (null: none stored). */
async function bound(w: World, usageText: number | null, telemetry = true): Promise<void> {
  await w.store.save(
    {
      cloud: 'https://api-beta.simplyautonomous.ai',
      hostId: HOST_ID,
      name: 'lab-mac',
      userName: 'testuser2',
      tokenExpiresAt: '2026-12-28T12:00:00.000Z',
      boundAt: '2026-12-01T11:00:00.000Z',
    },
    KEY.privateKey,
    'host.token.value',
  );
  await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry, sharing: false });
  if (usageText !== null)
    await w.hostFacts.write({
      hostId: HOST_ID,
      notice: 1,
      usageText: storedAgreement(usageText),
    });
}

/** The channels this binding holds, agreed to text `number`. */
async function withChannels(w: World, number: number, mode: 'on' | 'watch' | 'off' = 'on'): Promise<void> {
  await w.channels.write({
    hostId: HOST_ID,
    mode,
    agreement: { number: storedAgreement(number), at: BEFORE, how: 'terminal' },
    user: USER,
  });
}

/** Every file under the home, by path and content: what a renewal that stores nothing must leave as it is. */
async function files(w: World, except: readonly string[] = []): Promise<Record<string, string>> {
  const entries = (await readdir(w.home, { recursive: true, withFileTypes: true })).filter(
    (entry) => entry.isFile() && !['vm-moved.json', ...except].includes(entry.name),
  );
  return Object.fromEntries(
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(w.home.length), (await readFile(path)).toString('base64')] as const;
      }),
    ),
  );
}

/** The renewal's own view of the world, as `login` builds it. */
function usageOf(w: World): UsageIo {
  return {
    store: w.store,
    channels: w.channels,
    hostFacts: w.hostFacts,
    relay: w.relay,
    telemetryLines: TELEMETRY_LINES,
  };
}

/** What a file holds, or undefined where there is none. */
async function held(w: World, name: string): Promise<string | undefined> {
  try {
    return await readFile(w.file(name), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const FACTS = (usageText: number, offered?: number) => {
  const answered = offered === undefined ? '' : `,\n  "offered": ${String(offered)}`;
  return `{\n  "hostId": "${HOST_ID}",\n  "notice": 1,\n  "usageText": ${String(usageText)}${answered}\n}\n`;
};
const CHANNELS = (number: number, at: string, how: string, mode = 'on') =>
  `{\n  "hostId": "${HOST_ID}",\n  "mode": "${mode}",\n  "agreement": {\n    "number": ${String(number)},\n    "at": "${at}",\n    "how": "${how}"\n  },\n  "user": "${USER}"\n}\n`;
const RELAY = (telemetry: boolean) =>
  `{\n  "hostId": "${HOST_ID}",\n  "live": true,\n  "telemetry": ${String(telemetry)},\n  "sharing": false\n}\n`;

describe('asha --cloud telemetry on [agree], for a server held at text 3 or 4 (R12, A13, D-0008 (a))', () => {
  it.each([
    ['4 at a terminal, Enter', TEXT_4, true, ['']],
    ['3 at a terminal, the word agree typed', TEXT_3, true, ['agree']],
  ] as const)(
    'telemetry-only, stored %s: prints the telemetry lines, stores 5 in host-facts.json and nothing else',
    async (_name, text, terminal, typed) => {
      const w = await world({ terminal, typed: [...typed] });
      await bound(w, text);
      const before = await files(w, ['host-facts.json']);
      await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toBe(`${TELEMETRY_LINES}\n${D0055_PROMPT}\n${RENEWED}`);
      expect(w.errors()).toBe('');
      expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5));
      expect(await held(w, 'channels.json')).toBeUndefined();
      expect(w.typedLeft()).toBe(0);
      await expect(files(w, ['host-facts.json'])).resolves.toEqual(before);
    },
  );

  it('without a terminal, the word agree stores 5 and asks nothing', async () => {
    const w = await world({ terminal: false, typed: ['unread'] });
    await bound(w, TEXT_4);
    await expect(cloud(w.ctx, ['telemetry', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${TELEMETRY_LINES}\n${RENEWED}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5));
    expect(w.typedLeft()).toBe(1);
  });

  it('where channels.json holds the binding, prints the whole agreement and stores 5 there, not in host-facts.json', async () => {
    const w = await world({ typed: [''] });
    await bound(w, TEXT_4);
    await withChannels(w, TEXT_4, 'watch');
    const before = await files(w, ['channels.json']);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${agreementText(USER)}\n${RENEWED}`);
    expect(await held(w, 'channels.json')).toBe(CHANNELS(TEXT_5, NOW, 'terminal', 'watch'));
    // The facts file keeps the 4 it held: channels.json is the governing number there.
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4));
    await expect(files(w, ['channels.json'])).resolves.toEqual(before);
  });

  it('with the word agree where channels.json holds the binding, stores how: flag and keeps the mode off', async () => {
    const w = await world({ terminal: false });
    await bound(w, null);
    await withChannels(w, TEXT_3, 'off');
    await expect(cloud(w.ctx, ['telemetry', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(await held(w, 'channels.json')).toBe(CHANNELS(TEXT_5, NOW, 'flag', 'off'));
    expect(await held(w, 'host-facts.json')).toBeUndefined();
  });

  it('turns telemetry on when it was off, and changes no other switch', async () => {
    const w = await world({ typed: [''] });
    await bound(w, TEXT_4, false);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(await held(w, 'relay.json')).toBe(RELAY(true));
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5));
  });

  it.each([
    ['any other line', ['no'], EXIT.failed, true],
    ['yes', ['yes'], EXIT.failed, true],
    ['the input ending', [], EXIT.failed, true],
    ['Ctrl-C', [null], EXIT.interrupted, true],
    ['no terminal and no agree', ['unread'], EXIT.usage, false],
  ] as const)(
    'declined by %s: the text is shown, nothing is stored, every file is byte-identical',
    async (_name, typed, code, terminal) => {
      const w = await world({ terminal, typed: [...typed] });
      await bound(w, TEXT_4);
      const before = await files(w);
      await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(code);
      const prompt = terminal ? `${D0055_PROMPT}\n` : '';
      expect(w.text()).toBe(`${TELEMETRY_LINES}\n${prompt}`);
      expect(w.errors()).toBe('');
      await expect(files(w)).resolves.toEqual(before);
      expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4));
    },
  );

  it('declined with the telemetry switch off leaves it off', async () => {
    const w = await world({ typed: ['no'] });
    await bound(w, TEXT_4, false);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(await held(w, 'relay.json')).toBe(RELAY(false));
  });

  it('where the text is 5 already: shows no text, asks nothing, stores nothing, and turns the switch on as it always did', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, TEXT_5, false);
    const facts = await held(w, 'host-facts.json');
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('Telemetry is on for this server.\n');
    expect(await held(w, 'host-facts.json')).toBe(facts);
    expect(w.typedLeft()).toBe(1);
    await expect(cloud(w.ctx, ['telemetry', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('Telemetry is on for this server.\n✓ telemetry already on\n');
  });

  it('where no text is stored: the plain switch, nothing shown or asked', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, null, false);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('Telemetry is on for this server.\n');
    expect(await held(w, 'host-facts.json')).toBeUndefined();
    expect(w.typedLeft()).toBe(1);
  });

  it('on a server that is not bound: the refusal the other switches give, nothing shown', async () => {
    const w = await world({ typed: ['unread'] });
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.text()).toBe('');
    expect(w.errors()).toBe(NOT_BOUND);
    expect(w.typedLeft()).toBe(1);
  });

  it('names `telemetry on [agree]|off` in its usage, and takes no other third word', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    const before = await files(w);
    await expect(cloud(w.ctx, ['telemetry', 'on', 'maybe'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.errors()).toBe(
      '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off or channels off|watch|on with user=<id> and agree or agree=<user name>, hardware on [agree]|off\n',
    );
    expect(w.text()).toBe('');
    await expect(files(w)).resolves.toEqual(before);
  });

  it('turning telemetry off asks nothing at text 4', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, TEXT_4);
    await expect(cloud(w.ctx, ['telemetry', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('Telemetry is off for this server.\n');
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4));
    expect(w.typedLeft()).toBe(1);
  });
});

describe('the D-0055 prompt line', () => {
  it('is pinned verbatim from the owner answer', () => {
    expect(TELEMETRY_ONLY_PROMPT).toBe(D0055_PROMPT);
  });
});

describe('the words that agree, exactly as R12 says them', () => {
  it.each([['AGREE'], ['agree '], ['   '], [' ']] as const)(
    'a terminal line %j is no agreement: nothing stored, exit 1',
    async (line) => {
      const w = await world({ typed: [line] });
      await bound(w, TEXT_4);
      const before = await files(w);
      await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.failed);
      expect(w.text()).toBe(`${TELEMETRY_LINES}\n${D0055_PROMPT}\n`);
      await expect(files(w)).resolves.toEqual(before);
    },
  );

  it('the argument AGREE is no word of the command: usage, exit 2, nothing shown or stored', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    const before = await files(w);
    await expect(cloud(w.ctx, ['telemetry', 'on', 'AGREE'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.text()).toBe('');
    await expect(files(w)).resolves.toEqual(before);
  });

  it('telemetry on agree at a terminal agrees without reading a line', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, TEXT_4);
    await expect(cloud(w.ctx, ['telemetry', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${TELEMETRY_LINES}\n${RENEWED}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5));
    expect(w.typedLeft()).toBe(1);
  });
});

/** The stderr line of a file that is not what asha writes. */
const corruptLine = (w: World, name: string): string =>
  `✗ ${w.file(name)} is not what asha writes there; remove it and run the command that sets it again\n`;

describe('a file that cannot be read (R12, PRINCIPLES §11)', () => {
  it.each([['relay.json'], ['host-facts.json'], ['channels.json']] as const)(
    'a corrupt %s ends telemetry on with the exact line on stderr, exit 1, nothing shown or stored',
    async (name) => {
      const w = await world({ typed: ['unread'] });
      await bound(w, TEXT_4);
      await withChannels(w, TEXT_4);
      if (name !== 'channels.json') await rm(w.file('channels.json'));
      await writeFile(w.file(name), '{"hostId":');
      const before = await files(w);
      await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.failed);
      expect(w.text()).toBe('');
      expect(w.errors()).toBe(corruptLine(w, name));
      await expect(files(w)).resolves.toEqual(before);
      expect(w.typedLeft()).toBe(1);
    },
  );

  it('a corrupt relay.json offers nothing at login and says so on stderr', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    await writeFile(w.file('relay.json'), '{"hostId":');
    await expect(renewalOffer(w.ctx, usageOf(w), HOST_ID)).resolves.toBeUndefined();
    expect(w.errors()).toBe(corruptLine(w, 'relay.json'));
  });

  it('an error that is no corrupt file is thrown, not said', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    const io: LoginIo = {
      ...w.io,
      channels: {
        stored: () => Promise.reject(new Error('disk gone')),
        write: w.channels.write.bind(w.channels),
        report: w.channels.report.bind(w.channels),
      },
    };
    await expect(cloud(w.ctx, ['telemetry', 'on'], io)).rejects.toThrow('disk gone');
    expect(w.errors()).toBe('');
  });
});

describe('asha --login on a bound server held at text 3 or 4 (R12, A13, D-0008 (a))', () => {
  /** The lines after `already bound` that the login says of what is off: this world stores no channels or apps. */
  const OFF = 'Off for this server: channels. To turn them all on: asha --cloud all on\n';

  it('at a terminal asks the question once; a yes shows text 5, Enter stores 5, and the next login asks nothing', async () => {
    const w = await world({ typed: ['', ''] });
    await bound(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    const first = w.text();
    expect(first).toBe(`${ALREADY_BOUND}${QUESTION_4}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${RENEWED}${OFF}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5, TEXT_5));
    expect(w.typedLeft()).toBe(0);
    const after = await files(w);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text().slice(first.length)).toBe(`${ALREADY_BOUND}${OFF}`);
    await expect(files(w)).resolves.toEqual(after);
  });

  it('names text 3 for a stored 3', async () => {
    const w = await world({ typed: ['y', ''] });
    await bound(w, TEXT_3);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_3}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${RENEWED}${OFF}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5, TEXT_5));
  });

  it('where channels.json holds the binding the yes shows the whole agreement and stores 5 there', async () => {
    const w = await world({ typed: ['yes', ''] });
    await bound(w, TEXT_4);
    await withChannels(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${agreementText(USER)}\n${RENEWED}`);
    expect(await held(w, 'channels.json')).toBe(CHANNELS(TEXT_5, NOW, 'terminal'));
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
  });

  it.each([['n'], ['no'], ['later']])(
    'a %j declines: no text is shown, only the answer is recorded, exit 0, and the next login asks nothing',
    async (line) => {
      const w = await world({ typed: [line, 'unread'] });
      await bound(w, TEXT_4);
      const before = await files(w, ['host-facts.json']);
      await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${OFF}`);
      expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
      await expect(files(w, ['host-facts.json'])).resolves.toEqual(before);
      const first = w.text().length;
      await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text().slice(first)).toBe(`${ALREADY_BOUND}${OFF}`);
      expect(w.typedLeft()).toBe(1);
      expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
    },
  );

  it('after a declined offer, asha --cloud telemetry on still renews', async () => {
    const w = await world({ typed: ['n', ''] });
    await bound(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    await expect(cloud(w.ctx, ['telemetry', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${OFF}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${RENEWED}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5, TEXT_5));
  });

  it('the input ending at the question records nothing, goes on, and the next login asks again', async () => {
    const w = await world({ typed: [] });
    await bound(w, TEXT_4);
    const before = await files(w);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${OFF}`);
    await expect(files(w)).resolves.toEqual(before);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${OFF}${ALREADY_BOUND}${QUESTION_4}${OFF}`);
  });

  it('Ctrl-C at the question ends the login, exit 130, records nothing, and leaves the offer askable', async () => {
    const w = await world({ typed: [null] });
    await bound(w, TEXT_4);
    const before = await files(w);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}`);
    await expect(files(w)).resolves.toEqual(before);
    await expect(renewalOffer(w.ctx, usageOf(w), HOST_ID)).resolves.toBe('4');
  });

  it('a yes whose text is then declined renews nothing; the answer is recorded and the next login asks nothing', async () => {
    const w = await world({ typed: ['', 'no'] });
    await bound(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${OFF}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
    await expect(renewalOffer(w.ctx, usageOf(w), HOST_ID)).resolves.toBeUndefined();
  });

  it('Ctrl-C at the text after a yes ends the login, exit 130; the question was answered, so it is not asked again', async () => {
    const w = await world({ typed: ['', null] });
    await bound(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${TELEMETRY_LINES}\n${D0055_PROMPT}\n`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
  });

  it('a new binding is asked once: the record of the old one went with it', async () => {
    const w = await world({ typed: ['n', 'n'] });
    await bound(w, TEXT_4);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
    // `asha --logout` removes the file; the next bind writes its own record, as `--login` does.
    await w.hostFacts.remove();
    expect(await held(w, 'host-facts.json')).toBeUndefined();
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(TEXT_4) });
    const first = w.text().length;
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text().slice(first)).toBe(`${ALREADY_BOUND}${QUESTION_4}${OFF}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
    expect(w.typedLeft()).toBe(0);
  });

  it('hardware on or off keeps the recorded answer', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(TEXT_4), offered: TEXT_5 });
    await w.hostFacts.recordNotice(HOST_ID, true);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
  });

  it('a stored offered that is no text number is a corrupt file, never read as an answer', async () => {
    const w = await world();
    await bound(w, TEXT_4);
    await writeFile(w.file('host-facts.json'), FACTS(TEXT_4, TEXT_5).replace('"offered": 5', '"offered": "5"'));
    await expect(w.hostFacts.stored(HOST_ID)).rejects.toThrow(RelayFileCorrupt);
  });

  it('never without a terminal: nothing is asked, shown or stored', async () => {
    const w = await world({ terminal: false, typed: ['unread'] });
    await bound(w, TEXT_4);
    const before = await files(w);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${OFF}`);
    expect(w.typedLeft()).toBe(1);
    await expect(files(w)).resolves.toEqual(before);
  });

  it('never once it was answered: a record of offered 5 stops the question', async () => {
    const w = await world({ typed: ['unread'] });
    await bound(w, TEXT_4);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(TEXT_4), offered: TEXT_5 });
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${OFF}`);
    expect(w.typedLeft()).toBe(1);
  });

  it.each([
    ['the text is 5 already', TEXT_5, true],
    ['no text is stored', null, true],
    ['telemetry is off', TEXT_4, false],
  ] as const)('never where %s', async (_name, usageText, telemetry) => {
    const w = await world({ typed: ['unread'] });
    await bound(w, usageText, telemetry);
    // A record of none, so that the hardware question is not asked either.
    if (usageText === null) await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    const before = await files(w);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).not.toContain('Show text 5 now?');
    expect(w.typedLeft()).toBe(1);
    await expect(files(w)).resolves.toEqual(before);
  });
  it.each([['Y'], ['YES'], [' y ']])(
    'a %j at the offer is a yes: text 5 is shown and Enter stores it',
    async (line) => {
      const w = await world({ typed: [line, ''] });
      await bound(w, TEXT_4);
      await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
      expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${RENEWED}${OFF}`);
      expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_5, TEXT_5));
    },
  );

  it('a yes followed by the input ending at the text: exit 0, the offer recorded, nothing else stored', async () => {
    const w = await world({ typed: [''] });
    await bound(w, TEXT_4);
    const before = await files(w, ['host-facts.json']);
    await expect(login(w.ctx, [], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${QUESTION_4}${TELEMETRY_LINES}\n${D0055_PROMPT}\n${OFF}`);
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4, TEXT_5));
    await expect(files(w, ['host-facts.json'])).resolves.toEqual(before);
  });

  it('an answer that cannot be recorded is thrown, never dropped: the login does not go on as if it were', async () => {
    const w = await world({ typed: ['n'] });
    await bound(w, TEXT_4);
    const io: LoginIo = {
      ...w.io,
      hostFacts: {
        stored: w.hostFacts.stored.bind(w.hostFacts),
        write: w.hostFacts.write.bind(w.hostFacts),
        recordNotice: w.hostFacts.recordNotice.bind(w.hostFacts),
        remove: w.hostFacts.remove.bind(w.hostFacts),
        recordOffer: () => w.hostFacts.recordOffer('another-binding', TEXT_5),
      },
    };
    await expect(login(w.ctx, [], io)).rejects.toThrow('host-facts.json holds no record for this binding');
    expect(await held(w, 'host-facts.json')).toBe(FACTS(TEXT_4));
  });
});

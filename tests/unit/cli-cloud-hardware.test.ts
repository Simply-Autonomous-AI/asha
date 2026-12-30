// The hardware switch at the command line (FM-E01-S01-T01, FM-E01-S01-T02; the owner's record
// `hardware-sharing-off-switch`, answered keep-off): `asha --cloud hardware on [agree]` and `off`, with the notice shown
// and agreed to before anything is written, at a terminal, off one, with the word `agree`, declined, interrupted and at
// the input's end; the `hardware:` line of `asha --cloud status`; and the question `asha --login` asks once of a server
// that was bound before the notice existed. Each case asserts the exact output, the exact file written (or none) and
// that every other file under the home is byte-identical. The real binding store, relay and host-facts files in a
// temporary ASHA_HOME, typed lines through the CLI's own line reader, and a Ctrl-C the test sends.

import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { SHARING_STATEMENTS, cloud, login, type LoginIo } from '../../src/cli/login.js';
import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { HARDWARE_NOTICE, HostFactsFile } from '../../src/daemon/cloud/host-facts.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { EXIT } from '../../src/shared/lines.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';
import { typedLines } from '../helpers/typed-stdin.js';

const START = Date.parse('2026-12-20T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const MODE_BITS = 0o777;
const PRIVATE_MODE = 0o600;
const PID = 111;
/** An agreement text older than the current one, as a record of another binding may hold. */
const OLDER_TEXT = 3;
/** The three switches `--cloud status` prints first, and the line after them that this plan adds. */
const SWITCH_LINES = 4;
const NEXT_AT = '2026-12-20T13:00:00.000Z';

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';
const ON_LINE =
  'Hardware is on for this server: its model, chip, CPU and GPU core counts, total memory, disk size and macOS version go to your account at each check-in. The daemon reads this at each check-in, so it needs no restart.\n';
const OFF_LINE =
  'Hardware is off for this server: no check-in carries its details. The website stops showing the details at the next check-in. The daemon reads this at each check-in, so it needs no restart.\n';
const NEXT_UNKNOWN = 'Next check-in: when the daemon next starts.\n';
const NEXT_KNOWN = `Next check-in: ${NEXT_AT}.\n`;
const PRESS_ENTER =
  'Press Enter to let this server tell your account these details, or type no and press Enter to leave them off.\n';
const ASK_ON = `${HARDWARE_NOTICE}\n${PRESS_ENTER}`;
const TURN_ON = 'To turn it on: asha --cloud hardware on';
const DECLINED = `Not agreed, so nothing is changed: hardware stays off. ${TURN_ON}\n`;
const INTERRUPTED_LINE = `\nHardware stays off: nothing is changed. ${TURN_ON}\n`;
const NO_TERMINAL =
  'Hardware stays off: the notice above cannot be agreed to without a terminal. To agree without one: asha --cloud hardware on agree\n';
const USAGE =
  '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off or sharing on|off, hardware on [agree]|off\n';
const ALREADY_BOUND = '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n';
/** `--login`'s question to a server that was never asked, and its three ways of leaving the answer unrecorded. */
const LOGIN_QUESTION = 'Turn on hardware details for this server? [Y/n]\n';
const NOT_ASKED = `Hardware is off for this server: it has not been agreed to. ${TURN_ON}\n`;
const LOGIN_NO = `Hardware is off for this server. ${TURN_ON}\n`;
const OFF_FOR_HARDWARE = 'Off for this server: hardware. To turn them all on: asha --cloud all on\n';

interface Options {
  readonly terminal?: boolean;
  readonly typed?: (string | null)[];
  /** False: the harness stores no host facts (`LoginIo.hostFacts` absent). */
  readonly hostFacts?: boolean;
}

async function world(options: Options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-hardware-'));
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
  const hostFacts = new HostFactsFile(paths.cloudDir);
  const fake = new FakeCloud();
  const io: LoginIo = {
    client: fake,
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    ...(options.hostFacts === false ? {} : { hostFacts }),
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.16',
    progress: () => undefined,
    terminal: { stdout: true, stderr: true },
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
    interrupt: () => interrupted,
    loginName: () => 'olga',
    input: { isTerminal: options.terminal ?? true, lines: typedLines(typed, interrupt) },
  } as unknown as Parameters<typeof cloud>[0];
  return {
    home,
    paths,
    out,
    err,
    store,
    relay,
    hostFacts,
    fake,
    io,
    ctx,
    file: join(paths.cloudDir, 'host-facts.json'),
    text: () => out.join(''),
    errors: () => err.join(''),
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
      boundAt: '2026-12-01T11:00:00.000Z',
    },
    newHostKey().privateKey,
    'host.token.value',
  );
  await w.relay.writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
}

/**
 * Every file under the home but host-facts.json, by path and content: what a hardware command must leave alone.
 * `vm-moved.json` is the one file `--login` itself writes at the home on every run (`ensureHome`), with the time.
 */
async function others(w: World): Promise<Record<string, string>> {
  const entries = (await readdir(w.home, { recursive: true, withFileTypes: true })).filter(
    (entry) => entry.isFile() && !['host-facts.json', 'vm-moved.json'].includes(entry.name),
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

/** How many times `needle` is in `text`. */
const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const ON = (usageText: number | null = null) =>
  `{\n  "hostId": "${HOST_ID}",\n  "notice": 1,\n  "usageText": ${String(usageText)}\n}\n`;
const OFF = (usageText: number | null = null) =>
  `{\n  "hostId": "${HOST_ID}",\n  "notice": null,\n  "usageText": ${String(usageText)}\n}\n`;

/** What host-facts.json holds, or undefined where there is none. */
async function written(w: World): Promise<string | undefined> {
  try {
    return await readFile(w.file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

describe('asha --cloud hardware on [agree] (FM-E01-S01-T01)', () => {
  it('with the word agree prints the notice, asks nothing, and writes exactly {hostId, notice: 1, usageText: null}, 0600', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    const before = await others(w);
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${HARDWARE_NOTICE}\n${ON_LINE}${NEXT_UNKNOWN}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBe(ON());
    expect((await stat(w.file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    await expect(others(w)).resolves.toEqual(before);
  });

  it('at a terminal prints the notice and the question, takes Enter, writes the notice, and says the next check-in the status holds', async () => {
    const w = await world({ typed: [''] });
    await bindFirst(w);
    await w.store.writeStatus({ hostId: HOST_ID, at: '2026-12-20T12:00:00.000Z', result: 'ok', nextAt: NEXT_AT });
    const before = await others(w);
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ASK_ON}${ON_LINE}${NEXT_KNOWN}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBe(ON());
    expect(w.typedLeft()).toBe(0);
    await expect(others(w)).resolves.toEqual(before);
  });

  it('does not use the status of another binding for the next check-in', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    await w.store.writeStatus({
      hostId: 'BBBBBBBBBBBBBBBBBBBBBB',
      at: '2026-12-20T12:00:00.000Z',
      result: 'ok',
      nextAt: NEXT_AT,
    });
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${HARDWARE_NOTICE}\n${ON_LINE}${NEXT_UNKNOWN}`);
  });

  it('says a status file it cannot read, and still turns it on, exit 0: the next check-in is not known', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    await writeFile(join(w.paths.cloudDir, 'status.json'), '{"hostId":');
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${HARDWARE_NOTICE}\n${ON_LINE}`);
    expect(w.errors()).toBe(
      `⚠ ${join(w.paths.cloudDir, 'status.json')}: it is not a check-in status; run asha --logout to remove the binding, then asha --login to bind again\n`,
    );
    expect(await written(w)).toBe(ON());
  });

  it.each([['no'], ['n'], ['yes'], [' x ']])(
    'at a terminal answered %j: not agreed, nothing written, the output says it stays off and how to turn it on, exit 1',
    async (line) => {
      const w = await world({ typed: [line] });
      await bindFirst(w);
      const before = await others(w);
      await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.failed);
      expect(w.text()).toBe(`${ASK_ON}${DECLINED}`);
      expect(w.errors()).toBe('');
      expect(await written(w)).toBeUndefined();
      await expect(others(w)).resolves.toEqual(before);
    },
  );

  it('at the end of the input: not agreed, nothing written, exit 1', async () => {
    const w = await world({ typed: [] });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.text()).toBe(`${ASK_ON}${DECLINED}`);
    expect(await written(w)).toBeUndefined();
  });

  it('on Ctrl-C at the question: nothing written, the output says it stays off and how to turn it on, exit 130', async () => {
    const w = await world({ typed: [null] });
    await bindFirst(w);
    const before = await others(w);
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(`${ASK_ON}${INTERRUPTED_LINE}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
    await expect(others(w)).resolves.toEqual(before);
  });

  it('without a terminal and without agree: the notice is shown, nothing written, stderr says how to agree, exit 2', async () => {
    const w = await world({ terminal: false, typed: ['unread'] });
    await bindFirst(w);
    const before = await others(w);
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.usage);
    expect(w.text()).toBe(`${HARDWARE_NOTICE}\n`);
    expect(w.errors()).toBe(NO_TERMINAL);
    expect(await written(w)).toBeUndefined();
    expect(w.typedLeft()).toBe(1);
    await expect(others(w)).resolves.toEqual(before);
  });

  it('where it is on already: says so, shows no notice, asks nothing, and writes nothing (the file is not even rewritten)', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(AGREEMENT_NUMBER) });
    const first = await stat(w.file);
    const text = await written(w);
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.ok);
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('✓ hardware already on\n✓ hardware already on\n');
    expect(await written(w)).toBe(text);
    expect((await stat(w.file)).mtimeMs).toBe(first.mtimeMs);
    expect(w.typedLeft()).toBe(1);
  });

  it.each([
    ['no record', undefined],
    [
      'a record of another binding',
      { hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: 1, usageText: storedAgreement(OLDER_TEXT) },
    ],
    ['a notice that was not shown', { hostId: HOST_ID, notice: null, usageText: null }],
  ] as const)('with %s: writes the notice for this binding', async (_name, record) => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    if (record !== undefined) await w.hostFacts.write(record);
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(await written(w)).toBe(ON());
  });

  it('keeps the stored usage text of this binding, and drops the one of another', async () => {
    const w = await world({ terminal: false });
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) });
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(await written(w)).toBe(ON(AGREEMENT_NUMBER));
    await w.hostFacts.write({ hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: null, usageText: storedAgreement(OLDER_TEXT) });
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(await written(w)).toBe(ON());
  });

  it('on a server that is not bound: the refusal the other switches give, exit 1, nothing written, the notice not shown', async () => {
    const w = await world({ typed: ['unread'] });
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
      out: '',
      err: NOT_BOUND,
      file: undefined,
    });
    expect(w.typedLeft()).toBe(1);
  });

  it('with a host-facts.json that is not what asha writes: says so as the other switches do, exit 1, and overwrites nothing', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    await writeFile(w.file, '{"hostId":"AAAAAAAAAAAAAAAAAAAAAA","notice":1}');
    await expect(cloud(w.ctx, ['hardware', 'on'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.text()).toBe('');
    expect(w.errors()).toBe(
      `✗ ${w.file} is not what asha writes there; remove it and run the command that sets it again\n`,
    );
    expect(await written(w)).toBe('{"hostId":"AAAAAAAAAAAAAAAAAAAAAA","notice":1}');
    expect(w.typedLeft()).toBe(1);
  });
});

describe('asha --cloud hardware off (FM-E01-S01-T01)', () => {
  it('writes notice null, keeps the stored usage text, says the website stops showing the details, and changes nothing else', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(AGREEMENT_NUMBER) });
    await w.store.writeStatus({ hostId: HOST_ID, at: '2026-12-20T12:00:00.000Z', result: 'ok', nextAt: NEXT_AT });
    const before = await others(w);
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${OFF_LINE}${NEXT_KNOWN}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBe(OFF(AGREEMENT_NUMBER));
    expect((await stat(w.file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    expect(w.typedLeft()).toBe(1);
    await expect(others(w)).resolves.toEqual(before);
    await expect(w.relay.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
  });

  it('says when the daemon next starts where the status holds no next check-in', async () => {
    const w = await world();
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    await w.store.writeStatus({ hostId: HOST_ID, at: '2026-12-20T12:00:00.000Z', result: 'ok' });
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${OFF_LINE}${NEXT_UNKNOWN}`);
  });

  it('is idempotent: where it is off already it says so and writes nothing, the file not even rewritten', async () => {
    const w = await world();
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(OLDER_TEXT) });
    const first = await stat(w.file);
    const text = await written(w);
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe('✓ hardware already off\n✓ hardware already off\n');
    expect(await written(w)).toBe(text);
    expect((await stat(w.file)).mtimeMs).toBe(first.mtimeMs);
  });

  it('where no record exists writes notice null for this binding, the answer a later login does not ask again', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${OFF_LINE}${NEXT_UNKNOWN}`);
    expect(await written(w)).toBe(OFF());
  });

  it('where the record is of another binding writes this one, with no usage text', async () => {
    const w = await world();
    await bindFirst(w);
    await w.hostFacts.write({ hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: 1, usageText: storedAgreement(OLDER_TEXT) });
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(await written(w)).toBe(OFF());
  });

  it('on a server that is not bound: the refusal the other switches give, exit 1, nothing written', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.failed);
    expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
      out: '',
      err: NOT_BOUND,
      file: undefined,
    });
  });

  it('with a host-facts.json that is not what asha writes: says so, exit 1, and overwrites nothing', async () => {
    const w = await world();
    await bindFirst(w);
    await writeFile(w.file, 'not json');
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).resolves.toBe(EXIT.failed);
    expect(w.errors()).toBe(
      `✗ ${w.file} is not what asha writes there; remove it and run the command that sets it again\n`,
    );
    expect(w.text()).toBe('');
    expect(await written(w)).toBe('not json');
  });
});

describe('asha --cloud hardware with other words (FM-E01-S01-T01)', () => {
  it.each([
    [['hardware']],
    [['hardware', 'maybe']],
    [['hardware', 'off', 'agree']],
    [['hardware', 'on', 'agree', 'agree']],
    [['hardware', 'on', 'now']],
    [['hardware', 'on', 'agree=testuser2']],
  ])('%j is a usage error that names the verb and changes nothing', async (args) => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(EXIT.usage);
    expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
      out: '',
      err: USAGE,
      file: undefined,
    });
  });
});

describe("asha --cloud status's hardware line (FM-E01-S01-T01)", () => {
  async function statusLines(w: World): Promise<{ code: number; lines: string[]; err: string }> {
    const code = await cloud(w.ctx, ['status'], w.io);
    return { code, lines: w.text().split('\n'), err: w.errors() };
  }

  it('is on with the notice number once the notice is stored', async () => {
    const w = await world();
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    const status = await statusLines(w);
    expect(status.code).toBe(EXIT.ok);
    const first = status.lines.indexOf('live:           on');
    expect(status.lines.slice(first, first + SWITCH_LINES)).toEqual([
      'live:           on',
      'telemetry:      on',
      'sharing:        off (asha --cloud sharing on turns it on)',
      'hardware:       on (notice 1)',
    ]);
  });

  it.each([
    ['no record', undefined],
    ['a notice that was not shown', { hostId: HOST_ID, notice: null, usageText: null }],
    ['a record of another binding', { hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: 1, usageText: null }],
    ['a notice other than the current one', { hostId: HOST_ID, notice: 2, usageText: null }],
  ] as const)('is off, with the command that turns it on, for %s', async (_name, record) => {
    const w = await world();
    await bindFirst(w);
    if (record !== undefined) await w.hostFacts.write(record);
    const status = await statusLines(w);
    expect(status.code).toBe(EXIT.ok);
    expect(status.lines).toContain('hardware:       off (asha --cloud hardware on turns it on)');
    expect(status.lines).not.toContain('hardware:       on (notice 1)');
  });

  it('is unreadable, with the reason, for a file that is not what asha writes: the other lines are printed, exit 1', async () => {
    const w = await world();
    await bindFirst(w);
    await writeFile(w.file, '{"hostId":"AAAAAAAAAAAAAAAAAAAAAA"}');
    const status = await statusLines(w);
    expect(status.code).toBe(EXIT.failed);
    expect(status.lines).toContain(
      `hardware:       unreadable: ${w.file} is not what asha writes there; remove it and run the command that sets it again`,
    );
    expect(status.lines).toContain('live:           on');
    expect(status.err).toBe('');
  });

  it('is not printed where the harness stores no host facts', async () => {
    const w = await world({ hostFacts: false });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).not.toContain('hardware:');
  });
});

describe('asha --login on a server that is already bound (FM-E01-S01-T02)', () => {
  const login1 = (w: World) => login(w.ctx, ['no-browser'], w.io);

  it.each([[''], ['y'], ['YES'], [' Yes ']])(
    'never asked, at a terminal, %j: prints the notice and the question once, records the notice, and says the next check-in',
    async (line) => {
      const w = await world({ typed: [line] });
      await bindFirst(w);
      await w.store.writeStatus({ hostId: HOST_ID, at: '2026-12-20T12:00:00.000Z', result: 'ok', nextAt: NEXT_AT });
      const before = await others(w);
      await expect(login1(w)).resolves.toBe(EXIT.ok);
      expect(w.text()).toBe(`${ALREADY_BOUND}${HARDWARE_NOTICE}\n${LOGIN_QUESTION}${ON_LINE}${NEXT_KNOWN}`);
      expect(occurrences(w.text(), HARDWARE_NOTICE)).toBe(1);
      expect(w.errors()).toBe('');
      expect(await written(w)).toBe(ON());
      await expect(others(w)).resolves.toEqual(before);
      expect(w.fake.calls).toEqual([]);
      expect(w.typedLeft()).toBe(0);
    },
  );

  it.each([['n'], ['no'], ['maybe']])(
    'never asked, at a terminal, %j: records no, and the line that lists what is off names hardware',
    async (line) => {
      const w = await world({ typed: [line] });
      await bindFirst(w);
      const before = await others(w);
      await expect(login1(w)).resolves.toBe(EXIT.ok);
      expect(w.text()).toBe(`${ALREADY_BOUND}${HARDWARE_NOTICE}\n${LOGIN_QUESTION}${LOGIN_NO}${OFF_FOR_HARDWARE}`);
      expect(await written(w)).toBe(OFF());
      await expect(others(w)).resolves.toEqual(before);
      expect(w.fake.calls).toEqual([]);
    },
  );

  it('after a no, a later login asks nothing, writes nothing and lists hardware as off; after the command turned it on it says nothing of it', async () => {
    const w = await world({ typed: ['no', 'unread'] });
    await bindFirst(w);
    await login1(w);
    const text = await written(w);
    const first = await stat(w.file);
    w.out.length = 0;
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${OFF_FOR_HARDWARE}`);
    expect(await written(w)).toBe(text);
    expect((await stat(w.file)).mtimeMs).toBe(first.mtimeMs);
    expect(w.typedLeft()).toBe(1);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: null });
    w.out.length = 0;
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(ALREADY_BOUND);
  });

  it('with the notice stored on: honoured silently, nothing asked or written', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    await w.hostFacts.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(AGREEMENT_NUMBER) });
    const text = await written(w);
    const first = await stat(w.file);
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(ALREADY_BOUND);
    expect(await written(w)).toBe(text);
    expect((await stat(w.file)).mtimeMs).toBe(first.mtimeMs);
    expect(w.typedLeft()).toBe(1);
  });

  it('with a record of another binding: it is no record of this one, so the question is asked and this binding is recorded', async () => {
    const w = await world({ typed: ['y'] });
    await bindFirst(w);
    await w.hostFacts.write({ hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: null, usageText: storedAgreement(OLDER_TEXT) });
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(await written(w)).toBe(ON());
  });

  it('without a terminal: nothing is asked or written, the command that turns it on is printed, and hardware is listed as off', async () => {
    const w = await world({ terminal: false, typed: ['unread'] });
    await bindFirst(w);
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${NOT_ASKED}${OFF_FOR_HARDWARE}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
    expect(w.typedLeft()).toBe(1);
  });

  it('at the end of the input: nothing is recorded, it is said, and hardware is listed as off', async () => {
    const w = await world({ typed: [] });
    await bindFirst(w);
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${HARDWARE_NOTICE}\n${LOGIN_QUESTION}${NOT_ASKED}${OFF_FOR_HARDWARE}`);
    expect(await written(w)).toBeUndefined();
  });

  it('on Ctrl-C at the question: nothing is recorded, exit 130, and nothing follows', async () => {
    const w = await world({ typed: [null] });
    await bindFirst(w);
    const before = await others(w);
    await expect(login1(w)).resolves.toBe(EXIT.interrupted);
    expect(w.text()).toBe(`${ALREADY_BOUND}${HARDWARE_NOTICE}\n${LOGIN_QUESTION}${INTERRUPTED_LINE}`);
    expect(await written(w)).toBeUndefined();
    await expect(others(w)).resolves.toEqual(before);
  });

  it('with a host-facts.json that is not what asha writes: says so on stderr, asks nothing, overwrites nothing, lists hardware as off', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    await writeFile(w.file, '{}');
    await expect(login1(w)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(`${ALREADY_BOUND}${OFF_FOR_HARDWARE}`);
    expect(w.errors()).toBe(
      `⚠ ${w.file} is not what asha writes there; remove it and run the command that sets it again\n`,
    );
    expect(await written(w)).toBe('{}');
    expect(w.typedLeft()).toBe(1);
  });

  it('keeps the binding, its host id and every other switch whatever is answered', async () => {
    const w = await world({ typed: ['y'] });
    await bindFirst(w);
    await w.relay.writeSettings({ hostId: HOST_ID, live: false, telemetry: true, sharing: true });
    await w.hostFacts.write({ hostId: 'BBBBBBBBBBBBBBBBBBBBBB', notice: null, usageText: null });
    const before = await others(w);
    await login1(w);
    await expect(others(w)).resolves.toEqual(before);
    await expect(w.store.readBinding()).resolves.toMatchObject({ hostId: HOST_ID, userName: 'testuser2' });
  });
});

describe('asha --login on a server that is not bound yet (FM-E01-S01-T02)', () => {
  it('asks no hardware question: the notice is printed once and stored with the binding, as before', async () => {
    const w = await world({ typed: [''] });
    w.fake.starts.push({ kind: 'ok', value: STARTED });
    w.fake.polls.push({ kind: 'ok', value: BOUND });
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(occurrences(w.text(), HARDWARE_NOTICE)).toBe(1);
    expect(w.text()).not.toContain('Turn on hardware details');
    expect(await written(w)).toBe(ON());
  });
});

describe('an error that is not a corrupt file is rethrown, nothing swallowed (PRINCIPLES §11; R1-SEM-001)', () => {
  const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

  it('reading the binding: the command rejects with that error, shows and writes nothing', async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    const failure = eacces();
    const read = vi.spyOn(w.store, 'readBinding').mockRejectedValue(failure);
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
      out: '',
      err: '',
      file: undefined,
    });
  });

  it('reading host-facts.json for `hardware off`: the command rejects with that error, shows and writes nothing', async () => {
    const w = await world();
    await bindFirst(w);
    const failure = eacces();
    const read = vi.spyOn(w.hostFacts, 'stored').mockRejectedValue(failure);
    const record = vi.spyOn(w.hostFacts, 'recordNotice');
    await expect(cloud(w.ctx, ['hardware', 'off'], w.io)).rejects.toBe(failure);
    expect(read.mock.calls).toEqual([[HOST_ID]]);
    expect(record).not.toHaveBeenCalled();
    expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
      out: '',
      err: '',
      file: undefined,
    });
  });

  it('reading the status for the next check-in: the command rejects with that error, after the change it already made', async () => {
    const w = await world();
    await bindFirst(w);
    const failure = eacces();
    const read = vi.spyOn(w.store, 'readStatus').mockRejectedValue(failure);
    await expect(cloud(w.ctx, ['hardware', 'on', 'agree'], w.io)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(w.text()).toBe(`${HARDWARE_NOTICE}\n${ON_LINE}`);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBe(ON());
  });

  it("reading host-facts.json for `--cloud status`'s hardware line: the command rejects with that error", async () => {
    const w = await world();
    await bindFirst(w);
    const failure = eacces();
    const read = vi.spyOn(w.hostFacts, 'stored').mockRejectedValue(failure);
    await expect(cloud(w.ctx, ['status'], w.io)).rejects.toBe(failure);
    expect(read.mock.calls).toEqual([[HOST_ID]]);
    expect(w.text()).not.toContain('hardware:');
  });

  it("reading host-facts.json at `--login`'s hardware question: the login rejects with that error and asks nothing", async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    const failure = eacces();
    const read = vi.spyOn(w.hostFacts, 'stored').mockRejectedValue(failure);
    await expect(login(w.ctx, ['no-browser'], w.io)).rejects.toBe(failure);
    expect(read.mock.calls).toEqual([[HOST_ID]]);
    expect(w.text()).toBe(ALREADY_BOUND);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
    expect(w.typedLeft()).toBe(1);
  });

  it("reading host-facts.json again for `--login`'s list of what is off: the login rejects with that error", async () => {
    const w = await world({ typed: ['unread'] });
    await bindFirst(w);
    const failure = eacces();
    const read = vi
      .spyOn(w.hostFacts, 'stored')
      .mockResolvedValueOnce({ hostId: HOST_ID, notice: null, usageText: null })
      .mockRejectedValue(failure);
    await expect(login(w.ctx, ['no-browser'], w.io)).rejects.toBe(failure);
    expect(read.mock.calls).toEqual([[HOST_ID], [HOST_ID]]);
    expect(w.text()).toBe(ALREADY_BOUND);
    expect(w.errors()).toBe('');
    expect(w.typedLeft()).toBe(1);
  });
});

describe('where the harness stores no host facts there is no hardware verb, step or usage (R1-SEM-002)', () => {
  const USAGE_NONE = '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off or sharing on|off\n';

  it.each([[['hardware']], [['hardware', 'on']], [['hardware', 'on', 'agree']], [['hardware', 'off']]])(
    '%j is a usage error whose usage line does not name the verb, and writes nothing',
    async (args) => {
      const w = await world({ hostFacts: false, typed: ['unread'] });
      await bindFirst(w);
      await expect(cloud(w.ctx, args, w.io)).resolves.toBe(EXIT.usage);
      expect({ out: w.text(), err: w.errors(), file: await written(w) }).toEqual({
        out: '',
        err: USAGE_NONE,
        file: undefined,
      });
      expect(w.typedLeft()).toBe(1);
    },
  );

  it('all on has no hardware step: no notice, no question, no file', async () => {
    const w = await world({ hostFacts: false, terminal: false });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['all', 'on', 'agree'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      `✓ live already on\n✓ telemetry already on\n${SHARING_STATEMENTS.join('\n\n')}\n\nSharing is on for this server.\n✓ Every Cloud Connect feature is on for this server.\n`,
    );
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
  });

  it('all off has no hardware step: no hardware line, no file', async () => {
    const w = await world({ hostFacts: false });
    await bindFirst(w);
    await expect(cloud(w.ctx, ['all', 'off'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(
      '✓ sharing already off\nTelemetry is off for this server.\nLive is off for this server.\n✓ Every Cloud Connect feature is off for this server.\n',
    );
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
  });

  it('--login on a bound server asks no hardware question and never lists hardware as off', async () => {
    const w = await world({ hostFacts: false, typed: ['unread'] });
    await bindFirst(w);
    await expect(login(w.ctx, ['no-browser'], w.io)).resolves.toBe(EXIT.ok);
    expect(w.text()).toBe(ALREADY_BOUND);
    expect(w.errors()).toBe('');
    expect(await written(w)).toBeUndefined();
    expect(w.typedLeft()).toBe(1);
  });
});

// `ASHA_HOME/cloud/host-facts.json` (docs/plans/archive/host-facts.md R8, R11, R13; A7's file clauses): its exact keys and
// mode, a file of another binding read as none, a corrupt one logged once an hour, and the usage agreement the live
// sample's figures wait for. Then the hardware reader (R1 to R4; A1 to A3) and the gate a check-in reads it through
// (R5, R21; A13). And FM-E01-S02-T01: the reader keeps what it read and reads each fact that failed again at a later
// check-in, logging a repeated failure of the same fact at most once an hour.

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGREEMENT_NUMBER,
  OLDEST_ACCEPTED_AGREEMENT,
  storedAgreement,
} from '../../src/daemon/cloud/agreement-number.js';
import { ChannelFiles } from '../../src/daemon/cloud/channel-settings.js';
import {
  CheckinHardware,
  HARDWARE_NOTICE_NUMBER,
  HostFactsFile,
  HostFactsReader,
  UsageAgreement,
  type HostHardware,
} from '../../src/daemon/cloud/host-facts.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { CommandTimedOut, type CommandResult } from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRunner, RecordingLogger } from '../helpers/fakes.js';

const HOST_ID = 'host-1';
const HOUR_MS = 3_600_000;
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'asha-host-facts-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('host-facts.json (R8, R11)', () => {
  it('is written with exactly its three keys, mode 0600, and read back for its host only', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(3) });
    expect(await readFile(join(dir, 'cloud', 'host-facts.json'), 'utf8')).toBe(
      '{\n  "hostId": "host-1",\n  "notice": null,\n  "usageText": 3\n}\n',
    );
    expect((await stat(join(dir, 'cloud', 'host-facts.json'))).mode & 0o777).toBe(0o600);
    expect(await files.stored(HOST_ID)).toEqual({ hostId: HOST_ID, notice: null, usageText: storedAgreement(3) });
    expect(await files.stored('host-2')).toBeUndefined();
  });

  it('records the notice shown or none, keeping the usage text of this host and dropping that of another (FM-E01-S01-T01)', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    const read = async (): Promise<string> => readFile(join(dir, 'cloud', 'host-facts.json'), 'utf8');
    await files.recordNotice(HOST_ID, true);
    expect(await read()).toBe('{\n  "hostId": "host-1",\n  "notice": 1,\n  "usageText": null\n}\n');
    await files.write({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(3) });
    await files.recordNotice(HOST_ID, false);
    expect(await read()).toBe('{\n  "hostId": "host-1",\n  "notice": null,\n  "usageText": 3\n}\n');
    await files.recordNotice(HOST_ID, true);
    expect(await files.stored(HOST_ID)).toEqual({ hostId: HOST_ID, notice: 1, usageText: storedAgreement(3) });
    await files.recordNotice('host-2', false);
    expect(await read()).toBe('{\n  "hostId": "host-2",\n  "notice": null,\n  "usageText": null\n}\n');
    expect((await stat(join(dir, 'cloud', 'host-facts.json'))).mode & 0o777).toBe(0o600);
  });

  it('records no notice over a corrupt file, which it leaves as it is (FM-E01-S01-T01)', async () => {
    await writeFile(join(dir, 'host-facts.json'), '{');
    const files = new HostFactsFile(dir);
    await expect(files.recordNotice(HOST_ID, true)).rejects.toThrow('host-facts.json is not what asha writes there');
    expect(await readFile(join(dir, 'host-facts.json'), 'utf8')).toBe('{');
  });

  it('reads no file as none, and is gone after remove, which a missing file does not fail', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    expect(await files.stored(HOST_ID)).toBeUndefined();
    await files.write({ hostId: HOST_ID, notice: 1, usageText: null });
    await files.remove();
    expect(await files.stored(HOST_ID)).toBeUndefined();
    await expect(files.remove()).resolves.toBeUndefined();
  });

  it.each([
    ['not JSON', '{'],
    ['a key more', '{"hostId":"host-1","notice":null,"usageText":3,"x":1}'],
    ['a key less', '{"hostId":"host-1","usageText":3}'],
    ['a text number not whole', '{"hostId":"host-1","notice":null,"usageText":2.5}'],
    ['a text number of 0', '{"hostId":"host-1","notice":null,"usageText":0}'],
    ['a notice as a string', '{"hostId":"host-1","notice":"1","usageText":null}'],
    ['an empty host id', '{"hostId":"","notice":null,"usageText":null}'],
  ])('refuses %s as corrupt', async (_name, text) => {
    const files = new HostFactsFile(dir);
    await writeFile(join(dir, 'host-facts.json'), text);
    await expect(files.stored(HOST_ID)).rejects.toThrow('host-facts.json is not what asha writes there');
  });
});

// The texts this line reads, as numbers of their own: a stored 5 and 6 are read (6 at text 5's scope, FM-E06-S01-T07),
// and a stored 7 is not.
const TEXT_5 = 5;
const TEXT_6 = 6;
const TEXT_7 = 7;

describe('the answer to the login offer, `offered` (FM-E02-S01-T02, D-0008 (a))', () => {
  const file = (): string => join(dir, 'cloud', 'host-facts.json');
  const BASE = '{\n  "hostId": "host-1",\n  "notice": 1,\n  "usageText": 4';
  const WITH = `${BASE},\n  "offered": 5\n}\n`;
  const WITHOUT = `${BASE}\n}\n`;
  const facts = { hostId: HOST_ID, notice: 1, usageText: storedAgreement(4) };

  it('is written last, only once set, and read back with its value, mode 0600', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await files.write({ ...facts, offered: 5 });
    expect(await readFile(file(), 'utf8')).toBe(WITH);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    expect(await files.stored(HOST_ID)).toEqual({ ...facts, offered: 5 });
    await files.write(facts);
    expect(await readFile(file(), 'utf8')).toBe(WITHOUT);
    expect(await files.stored(HOST_ID)).toEqual(facts);
  });

  it('is gone when the file is written without it: a new bind does not inherit the old answer', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await files.write({ ...facts, offered: 5 });
    await files.write(facts);
    expect(await readFile(file(), 'utf8')).toBe(WITHOUT);
    expect((await files.stored(HOST_ID))?.offered).toBeUndefined();
  });

  it.each([
    ['null', 'null'],
    ['0', '0'],
    ['1.5', '1.5'],
    ['-1', '-1'],
    ['a string', '"5"'],
    ['a boolean', 'true'],
  ])('an offered of %s is a corrupt file, which stays as it is', async (_name, value) => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await mkdir(join(dir, 'cloud'), { recursive: true });
    const text = `${BASE},\n  "offered": ${value}\n}\n`;
    await writeFile(file(), text);
    await expect(files.stored(HOST_ID)).rejects.toThrow(RelayFileCorrupt);
    await expect(files.recordOffer(HOST_ID, 5)).rejects.toThrow(RelayFileCorrupt);
    expect(await readFile(file(), 'utf8')).toBe(text);
  });

  it('a key it does not know, with or without offered, is a corrupt file', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await mkdir(join(dir, 'cloud'), { recursive: true });
    await writeFile(file(), `${BASE},\n  "offered": 5,\n  "extra": 1\n}\n`);
    await expect(files.stored(HOST_ID)).rejects.toThrow(RelayFileCorrupt);
    await writeFile(file(), `${BASE},\n  "extra": 1\n}\n`);
    await expect(files.stored(HOST_ID)).rejects.toThrow(RelayFileCorrupt);
  });

  it('recordNotice keeps it, on and off', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await files.write({ ...facts, notice: null, offered: 5 });
    await files.recordNotice(HOST_ID, true);
    expect(await readFile(file(), 'utf8')).toBe(WITH);
    await files.recordNotice(HOST_ID, false);
    expect(await readFile(file(), 'utf8')).toBe(WITH.replace('"notice": 1', '"notice": null'));
  });

  it('recordOffer sets it and keeps every other field', async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    await files.write(facts);
    await files.recordOffer(HOST_ID, 5);
    expect(await readFile(file(), 'utf8')).toBe(WITH);
  });

  it("recordOffer throws where no record is stored, or only another binding's, and writes nothing", async () => {
    const files = new HostFactsFile(join(dir, 'cloud'));
    const message = 'host-facts.json holds no record for this binding to record the offer in';
    await expect(files.recordOffer(HOST_ID, 5)).rejects.toThrow(message);
    await expect(stat(file())).rejects.toThrow('ENOENT');
    await files.write({ ...facts, hostId: 'host-2' });
    await expect(files.recordOffer(HOST_ID, 5)).rejects.toThrow(message);
    expect(await readFile(file(), 'utf8')).toBe(WITHOUT.replace('host-1', 'host-2'));
  });
});

describe('the usage agreement (R13)', () => {
  function agreement(): {
    files: HostFactsFile;
    channels: ChannelFiles;
    logger: RecordingLogger;
    clock: { at: number };
    usage: UsageAgreement;
  } {
    const files = new HostFactsFile(dir);
    const channels = new ChannelFiles(dir);
    const logger = new RecordingLogger();
    const clock = { at: 0 };
    return {
      files,
      channels,
      logger,
      clock,
      usage: new UsageAgreement(files, channels, logger, { elapsed: () => clock.at }),
    };
  }

  const agreedAt = (number: number) => ({
    number: storedAgreement(number),
    at: '2026-12-02T19:28:00.000Z',
    how: 'terminal' as const,
  });

  // R8 as amended 2026-12-02: the channels agreement to text 3, whose see row names CPU use and GPU use, is the consent
  // a server bound before host-facts.json existed gave at `asha --cloud channels on` (the studio, 7:28 PM Central).
  it('holds for a channels agreement to the current text with the channels on or watched, and no host-facts.json', async () => {
    const { channels, usage } = agreement();
    await channels.write({ hostId: HOST_ID, mode: 'on', agreement: agreedAt(AGREEMENT_NUMBER), user: 'olga' });
    expect([await usage.agreed(HOST_ID), await usage.agreed('host-2')]).toEqual([true, false]);
    await channels.write({ hostId: HOST_ID, mode: 'watch', agreement: agreedAt(AGREEMENT_NUMBER), user: 'olga' });
    expect(await usage.agreed(HOST_ID)).toBe(true);
  });

  it.each([
    ['the channels turned off', 'off', AGREEMENT_NUMBER, AGREEMENT_NUMBER],
    ['an agreement to text 2', 'on', 2, AGREEMENT_NUMBER],
    ['an agreement to text 1', 'on', 1, null],
  ] as const)('is withdrawn by %s, whatever host-facts.json says', async (_name, mode, number, usageText) => {
    const { files, channels, usage } = agreement();
    await files.write({
      hostId: HOST_ID,
      notice: null,
      usageText: usageText === null ? null : storedAgreement(usageText),
    });
    await channels.write({ hostId: HOST_ID, mode, agreement: agreedAt(number), user: 'olga' });
    expect(await usage.agreed(HOST_ID)).toBe(false);
  });

  it('is withdrawn by channels with no agreement, and channels.json of another binding is read as none', async () => {
    const { files, channels, usage } = agreement();
    await channels.write({ hostId: HOST_ID, mode: 'off', agreement: null, user: 'olga' });
    expect(await usage.agreed(HOST_ID)).toBe(false);
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) });
    await channels.write({ hostId: 'host-2', mode: 'on', agreement: agreedAt(AGREEMENT_NUMBER), user: 'olga' });
    expect(await usage.agreed(HOST_ID)).toBe(true);
  });

  it('reads a corrupt channels.json as not agreed, logged once an hour', async () => {
    const { files, logger, usage } = agreement();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) });
    await writeFile(join(dir, 'channels.json'), '{"hostId":"host-1"}');
    expect([await usage.agreed(HOST_ID), await usage.agreed(HOST_ID)]).toEqual([false, false]);
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt']);
  });

  it('holds only for this host, with usageText a number that counts, and not the one before the oldest that does', async () => {
    const { files, usage } = agreement();
    expect(await usage.agreed(HOST_ID)).toBe(false);
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) });
    expect([await usage.agreed(HOST_ID), await usage.agreed('host-2')]).toEqual([true, false]);
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(OLDEST_ACCEPTED_AGREEMENT - 1) });
    expect(await usage.agreed(HOST_ID)).toBe(false);
    await files.write({ hostId: HOST_ID, notice: null, usageText: null });
    expect(await usage.agreed(HOST_ID)).toBe(false);
  });

  // FM-E02-S01-T02 (docs/plans/server.md#fleet-readings, R1, A10) and FM-E06-S01-T07: a stored 5 and a stored 6 are read
  // as agreed, text 6 at text 5's scope, and a stored 7 as none.
  it.each([
    [AGREEMENT_NUMBER, true],
    [TEXT_5, true],
    [TEXT_6, true],
    [TEXT_7, false],
  ])('reads a usageText of %s in host-facts.json as agreed: %s', async (number, agreed) => {
    const { files, usage, logger } = agreement();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(number) });
    expect(await usage.agreed(HOST_ID)).toBe(agreed);
    expect(logger.events('error')).toEqual([]);
  });

  it.each([
    [TEXT_5, true],
    [TEXT_6, true],
    [TEXT_7, false],
  ])('reads a channels agreement to text %s, channels on, as agreed: %s', async (number, agreed) => {
    const { channels, usage, logger } = agreement();
    await channels.write({ hostId: HOST_ID, mode: 'on', agreement: agreedAt(number), user: 'olga' });
    expect(await usage.agreed(HOST_ID)).toBe(agreed);
    expect(logger.events('error')).toEqual([]);
  });

  it('reads a corrupt file as not agreed, logged as cloud.host_facts_corrupt once an hour', async () => {
    const { logger, clock, usage } = agreement();
    await writeFile(join(dir, 'host-facts.json'), '{"hostId":"host-1","usageText":3,"cpu":"Apple M4 Pro"}');
    expect([await usage.agreed(HOST_ID), await usage.agreed(HOST_ID)]).toEqual([false, false]);
    clock.at = HOUR_MS - 1;
    await usage.agreed(HOST_ID);
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt']);
    clock.at = HOUR_MS;
    await usage.agreed(HOST_ID);
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt', 'cloud.host_facts_corrupt']);
    // The file's text never reaches the log.
    expect(JSON.stringify(logger.entries)).not.toContain('Apple M4 Pro');
  });

  // Fleet-readings R5, R7: the text in force, which the grant reads.
  it('is the channels agreement where channels.json holds this binding, host-facts.json whatever it says apart', async () => {
    const { files, channels, usage } = agreement();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(TEXT_5) });
    await channels.write({ hostId: HOST_ID, mode: 'on', agreement: agreedAt(AGREEMENT_NUMBER), user: 'olga' });
    expect(await usage.text(HOST_ID)).toBe(storedAgreement(AGREEMENT_NUMBER));
    await channels.write({ hostId: HOST_ID, mode: 'watch', agreement: agreedAt(TEXT_5), user: 'olga' });
    expect(await usage.text(HOST_ID)).toBe(storedAgreement(TEXT_5));
  });

  it('is none for channels off or with no agreement, and for another binding with none stored', async () => {
    const { files, channels, usage } = agreement();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(TEXT_5) });
    await channels.write({ hostId: HOST_ID, mode: 'off', agreement: agreedAt(TEXT_5), user: 'olga' });
    expect(await usage.text(HOST_ID)).toBeNull();
    await channels.write({ hostId: HOST_ID, mode: 'on', agreement: null, user: 'olga' });
    expect(await usage.text(HOST_ID)).toBeNull();
    expect(await usage.text('host-2')).toBeNull();
  });

  it("is host-facts.json's usageText with no channels.json for the binding, or none there", async () => {
    const { files, usage } = agreement();
    expect(await usage.text(HOST_ID)).toBeNull();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(4) });
    expect(await usage.text(HOST_ID)).toBe(storedAgreement(4));
    await files.write({ hostId: HOST_ID, notice: null, usageText: null });
    expect(await usage.text(HOST_ID)).toBeNull();
  });

  it('is none for a corrupt file, logged once an hour with the corrupt-file error', async () => {
    const { logger, clock, usage } = agreement();
    await writeFile(join(dir, 'host-facts.json'), '{"hostId":"host-1","usageText":3,"cpu":"Apple M4 Pro"}');
    expect(await usage.text(HOST_ID)).toBeNull();
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt']);
    expect(logger.entries[0]?.fields['error']).toBeInstanceOf(RelayFileCorrupt);
    expect(await usage.text(HOST_ID)).toBeNull();
    clock.at = HOUR_MS - 1;
    expect(await usage.text(HOST_ID)).toBeNull();
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt']);
    clock.at = HOUR_MS;
    expect(await usage.text(HOST_ID)).toBeNull();
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt', 'cloud.host_facts_corrupt']);
  });

  it('throws what is not a corrupt file, and logs nothing of it', async () => {
    const logger = new RecordingLogger();
    const denied = new Error('EACCES: permission denied, open host-facts.json');
    const usage = new UsageAgreement({ stored: () => Promise.reject(denied) }, new ChannelFiles(dir), logger, {
      elapsed: () => 0,
    });
    await expect(usage.text(HOST_ID)).rejects.toBe(denied);
    await expect(usage.agreed(HOST_ID)).rejects.toBe(denied);
    expect(logger.entries).toEqual([]);
  });
});

// R1 to R4, R21 (A1, A2, A3, A13): the hardware reader on a scripted runner, and the gate a check-in reads it through.
const PROFILER = '/usr/sbin/system_profiler -json -detailLevel mini SPHardwareDataType';
const IOREG_LINE = '/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator';
const PROFILE = '{"SPHardwareDataType":[{"machine_name":"Mac Studio","chip_type":"Apple M3 Ultra"}]}';
const accelerator = (cores: string): string =>
  `+-o AGXAcceleratorG15X  <class AGXAcceleratorG15X>\n    {\n      "gpu-core-count" = ${cores}\n      "model" = "Apple M3 Ultra"\n    }\n`;
const STUDIO: HostHardware = {
  model: 'Mac Studio',
  chip: 'Apple M3 Ultra',
  cpuCores: 32,
  gpuCores: 80,
  memoryBytes: 274_877_906_944,
  diskBytes: 3_996_329_328_640,
  os: 'macOS 26.5.2',
};

interface Script {
  readonly profiler?: CommandResult | Error;
  readonly ioreg?: CommandResult | Error;
  readonly name?: CommandResult | Error;
  readonly version?: CommandResult | Error;
  readonly platform?: NodeJS.Platform;
  readonly cpus?: number | (() => number);
  readonly totalmem?: number | (() => number);
  readonly disk?: () => Promise<number>;
}

/** What a script's `cpus` or `totalmem` gives now: a number, or what its function returns. */
const given = (value: number | (() => number) | undefined, fallback: number): number =>
  typeof value === 'function' ? value() : (value ?? fallback);

function hardwareReader(script: Script = {}): {
  runner: FakeRunner;
  logger: RecordingLogger;
  clock: { at: number };
  reader: HostFactsReader;
} {
  const runner = new FakeRunner()
    .on(PROFILER, script.profiler ?? ok(PROFILE))
    .on(IOREG_LINE, script.ioreg ?? ok(accelerator('80')))
    .on('/usr/bin/sw_vers -productName', script.name ?? ok('macOS\n'))
    .on('/usr/bin/sw_vers -productVersion', script.version ?? ok('26.5.2\n'));
  const logger = new RecordingLogger();
  const clock = { at: 0 };
  const reader = new HostFactsReader({
    runner,
    platform: script.platform ?? 'darwin',
    cpus: () => given(script.cpus, 32),
    totalmem: () => given(script.totalmem, 274_877_906_944),
    diskBytes: script.disk ?? (() => Promise.resolve(3_996_329_328_640)),
    logger,
    clock: { elapsed: () => clock.at },
  });
  return { runner, logger, clock, reader };
}

/** Each `cloud.host_fact_unread` line as level, fact and reason. */
const unread = (logger: RecordingLogger): string[] =>
  logger.entries
    .filter((entry) => entry.event === 'cloud.host_fact_unread')
    .map((entry) => `${entry.level} ${String(entry.fields['fact'])} ${String(entry.fields['reason'])}`)
    .sort(byCodeUnit);

const without = (...facts: (keyof HostHardware)[]): HostHardware =>
  Object.fromEntries(Object.entries(STUDIO).filter(([name]) => !(facts as string[]).includes(name)));

describe('the hardware reader (R1 to R4)', () => {
  it('reads the seven facts, each from its one source, every command bounded at 5,000 ms, and logs nothing (A1)', async () => {
    const { runner, logger, reader } = hardwareReader();
    expect(await reader.read()).toEqual(STUDIO);
    expect(JSON.stringify(await reader.read())).toBe(
      '{"model":"Mac Studio","chip":"Apple M3 Ultra","cpuCores":32,"gpuCores":80,"memoryBytes":274877906944,"diskBytes":3996329328640,"os":"macOS 26.5.2"}',
    );
    expect(runner.lines().sort(byCodeUnit)).toEqual([
      '/usr/bin/sw_vers -productName',
      '/usr/bin/sw_vers -productVersion',
      IOREG_LINE,
      PROFILER,
    ]);
    expect(runner.calls.map((call) => call.options)).toEqual(Array.from({ length: 4 }, () => ({ timeoutMs: 5000 })));
    expect(logger.entries).toEqual([]);
  });

  it('reads a fact that read once no more: a second read of a complete object runs no command and logs nothing (R21)', async () => {
    const { runner, logger, reader } = hardwareReader();
    expect(await reader.read()).toEqual(STUDIO);
    expect(await reader.read()).toEqual(STUDIO);
    expect(await reader.read()).toEqual(STUDIO);
    expect(runner.calls).toHaveLength(4);
    expect(logger.entries).toEqual([]);
  });

  it('parses the ioreg text recorded on a Mac to its gpu-core-count of 20', async () => {
    const text = await readFile(join('tests', 'fixtures', 'cloud', 'ioreg-accelerator.txt'), 'utf8');
    expect((await hardwareReader({ ioreg: ok(text) }).reader.read())?.gpuCores).toBe(20);
  });

  it('never takes, logs or throws a serial number, a hardware UUID or a provisioning UDID (A2)', async () => {
    const identifiers = ['SERIAL-FIXTURE-1', 'UUID-FIXTURE-1', 'UDID-FIXTURE-1'];
    const { logger, reader } = hardwareReader({
      profiler: ok(
        '{"SPHardwareDataType":[{"machine_name":"Mac Studio","chip_type":"Apple M3 Ultra","serial_number":"SERIAL-FIXTURE-1","platform_UUID":"UUID-FIXTURE-1","provisioning_UDID":"UDID-FIXTURE-1","model_number":"MODEL-FIXTURE-1"}]}',
      ),
      ioreg: { code: 1, stdout: '', stderr: identifiers.join(' ') },
      name: new Error(`sw_vers could not start: ${identifiers.join(' ')}`),
    });
    const hardware = await reader.read();
    expect(hardware).toEqual(without('gpuCores', 'os'));
    const said = JSON.stringify([
      hardware,
      logger.entries.map((entry) => ({ ...entry, error: String((entry.fields['error'] as Error | undefined)?.stack) })),
    ]);
    for (const identifier of [...identifiers, 'MODEL-FIXTURE-1']) expect(said).not.toContain(identifier);
    expect(unread(logger)).toEqual(['error gpuCores exit', 'error os exit']);
  });

  it.each<[string, Script, (keyof HostHardware)[], string[]]>([
    [
      'a chip of 65 characters',
      { profiler: ok(`{"SPHardwareDataType":[{"machine_name":"Mac Studio","chip_type":"${'x'.repeat(65)}"}]}`) },
      ['chip'],
      ['error chip invalid'],
    ],
    [
      'a chip holding a control character',
      { profiler: ok('{"SPHardwareDataType":[{"machine_name":"Mac Studio","chip_type":"M3\\u0007"}]}') },
      ['chip'],
      ['error chip invalid'],
    ],
    ...['\\u001f', '\\u007f', '\\u0085', '\\u009f'].map(
      (character): [string, Script, (keyof HostHardware)[], string[]] => [
        `a chip holding the control character ${character}`,
        { profiler: ok(`{"SPHardwareDataType":[{"machine_name":"Mac Studio","chip_type":"M3${character}"}]}`) },
        ['chip'],
        ['error chip invalid'],
      ],
    ),
    [
      'an os name and version of 65 characters',
      { name: ok('x'.repeat(32)), version: ok('y'.repeat(32)) },
      ['os'],
      ['error os invalid'],
    ],
    [
      'a model that is a number',
      { profiler: ok('{"SPHardwareDataType":[{"machine_name":7,"chip_type":"Apple M3 Ultra"}]}') },
      ['model'],
      ['error model invalid'],
    ],
    [
      'no chip_type',
      { profiler: ok('{"SPHardwareDataType":[{"machine_name":"Mac Studio"}]}') },
      ['chip'],
      ['error chip parse'],
    ],
    [
      'a profile that is not JSON',
      { profiler: ok('Hardware: SERIAL') },
      ['model', 'chip'],
      ['error chip parse', 'error model parse'],
    ],
    [
      'a profile with no entry',
      { profiler: ok('{"SPHardwareDataType":[]}') },
      ['model', 'chip'],
      ['error chip parse', 'error model parse'],
    ],
    [
      'system_profiler exiting 1',
      { profiler: { code: 1, stdout: PROFILE, stderr: '' } },
      ['model', 'chip'],
      ['error chip exit', 'error model exit'],
    ],
    ['gpu-core-count 0', { ioreg: ok(accelerator('0')) }, ['gpuCores'], ['error gpuCores invalid']],
    ['gpu-core-count 1,025', { ioreg: ok(accelerator('1025')) }, ['gpuCores'], ['error gpuCores invalid']],
    ['gpu-core-count 1.5', { ioreg: ok(accelerator('1.5')) }, ['gpuCores'], ['error gpuCores invalid']],
    [
      'no gpu-core-count',
      { ioreg: ok('+-o AGXAcceleratorG15X  <class>\n    {\n    }\n') },
      ['gpuCores'],
      ['error gpuCores parse'],
    ],
    [
      'two IOAccelerator entries',
      { ioreg: ok(accelerator('80') + accelerator('80')) },
      ['gpuCores'],
      ['error gpuCores accelerators'],
    ],
    ['no IOAccelerator entry', { ioreg: ok('') }, ['gpuCores'], ['error gpuCores accelerators']],
    ['memory of 2^50 + 1 bytes', { totalmem: 2 ** 50 + 1 }, ['memoryBytes'], ['error memoryBytes invalid']],
    ['no core', { cpus: 0 }, ['cpuCores'], ['error cpuCores invalid']],
    ['1,025 cores', { cpus: 1_025 }, ['cpuCores'], ['error cpuCores invalid']],
    ['a disk of 0 bytes', { disk: () => Promise.resolve(0) }, ['diskBytes'], ['error diskBytes invalid']],
    [
      'a disk past 2^53 - 1 bytes',
      { disk: () => Promise.resolve(2 ** 53) },
      ['diskBytes'],
      ['error diskBytes invalid'],
    ],
    [
      'a disk that cannot be read',
      { disk: () => Promise.reject(new Error('ENOENT /Users/someone/.asha')) },
      ['diskBytes'],
      ['error diskBytes read'],
    ],
    ['sw_vers exiting 1', { name: { code: 1, stdout: '', stderr: '' } }, ['os'], ['error os exit']],
    ['sw_vers printing nothing', { version: ok('\n') }, ['os'], ['error os invalid']],
    ['sw_vers not found', { name: new Error('spawn ENOENT') }, ['os'], ['error os exit']],
    [
      "the runner's own timeout",
      { ioreg: new CommandTimedOut('/usr/sbin/ioreg', [], 5000) },
      ['gpuCores'],
      ['error gpuCores timeout'],
    ],
  ])(
    'leaves out exactly what %s spoils, logged once with its reason and no value (A3)',
    async (_name, script, gone, lines) => {
      const { logger, reader } = hardwareReader(script);
      expect(await reader.read()).toEqual(without(...gone));
      expect(unread(logger)).toEqual(lines);
      expect(JSON.stringify(logger.entries)).not.toMatch(/SERIAL|someone|M3\\u0007|xxxxx/);
    },
  );

  // R11: every existing bound is kept, from the accepting side: the largest and smallest value each fact allows is read.
  it.each([
    [
      'the longest text and the largest counts',
      {
        profiler: ok(`{"SPHardwareDataType":[{"machine_name":"${'m'.repeat(64)}","chip_type":"${'c'.repeat(64)}"}]}`),
        ioreg: ok(accelerator('1024')),
        name: ok('x'.repeat(31)),
        version: ok('y'.repeat(32)),
        cpus: 1_024,
        totalmem: 2 ** 50,
        disk: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
      },
      {
        model: 'm'.repeat(64),
        chip: 'c'.repeat(64),
        cpuCores: 1_024,
        gpuCores: 1_024,
        memoryBytes: 2 ** 50,
        diskBytes: Number.MAX_SAFE_INTEGER,
        os: `${'x'.repeat(31)} ${'y'.repeat(32)}`,
      },
    ],
    [
      'the shortest text and the smallest counts, and the characters just outside the control ranges',
      {
        profiler: ok('{"SPHardwareDataType":[{"machine_name":"m","chip_type":" M3\u00a0"}]}'),
        ioreg: ok(accelerator('1')),
        name: ok('m'),
        version: ok('1'),
        cpus: 1,
        totalmem: 1,
        disk: () => Promise.resolve(1),
      },
      { model: 'm', chip: ' M3\u00a0', cpuCores: 1, gpuCores: 1, memoryBytes: 1, diskBytes: 1, os: 'm 1' },
    ],
  ] as const)('keeps %s, logging nothing (R11)', async (_name, script, expected) => {
    const { logger, reader } = hardwareReader(script);
    expect(await reader.read()).toEqual(expected);
    expect(logger.entries).toEqual([]);
  });

  it('gives up on a system_profiler that does not answer within 5,000 ms, and keeps the rest (A3)', async () => {
    vi.useFakeTimers();
    try {
      const { runner, logger, reader } = hardwareReader();
      const real = runner.run.bind(runner);
      runner.run = (command, args, options) =>
        command === '/usr/sbin/system_profiler' ? new Promise(() => undefined) : real(command, args, options);
      const reading = reader.read();
      await vi.advanceTimersByTimeAsync(4_999);
      let settled = false;
      void reading.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await reading).toEqual(without('model', 'chip'));
      expect(unread(logger)).toEqual(['error chip timeout', 'error model timeout']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a file system that does not answer within 5,000 ms, and keeps the rest', async () => {
    vi.useFakeTimers();
    try {
      const { logger, reader } = hardwareReader({ disk: () => new Promise(() => undefined) });
      const reading = reader.read();
      let settled = false;
      void reading.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await reading).toEqual(without('diskBytes'));
      expect(unread(logger)).toEqual(['error diskBytes timeout']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('on another platform reads only the cores, the memory and the disk, the four Mac facts logged at warn (A3)', async () => {
    const { runner, logger, reader } = hardwareReader({ platform: 'linux' });
    expect(await reader.read()).toEqual({ cpuCores: 32, memoryBytes: 274_877_906_944, diskBytes: 3_996_329_328_640 });
    expect(runner.calls).toEqual([]);
    expect(unread(logger)).toEqual([
      'warn chip platform',
      'warn gpuCores platform',
      'warn model platform',
      'warn os platform',
    ]);
  });

  it('gives no object at all when every fact fails (A3)', async () => {
    const failed = { code: 1, stdout: '', stderr: '' };
    const { reader } = hardwareReader({
      profiler: failed,
      ioreg: failed,
      name: failed,
      cpus: 0,
      totalmem: 0,
      disk: () => Promise.resolve(0),
    });
    expect(await reader.read()).toBeUndefined();
  });
});

// FM-E01-S02-T01: a fact that could not be read is read again at a later check-in; a fact that was read is kept.
describe('the hardware reader reads a failed fact again (FM-E01-S02-T01)', () => {
  const failed: CommandResult = { code: 1, stdout: '', stderr: '' };
  const PRODUCT = '/usr/bin/sw_vers -productName';
  const VERSION = '/usr/bin/sw_vers -productVersion';
  const count = (runner: FakeRunner, line: string): number => runner.lines().filter((each) => each === line).length;

  it('reads again only the fact whose read failed, keeps the others, and gives the complete object (system_profiler timing out at boot)', async () => {
    const { runner, logger, reader } = hardwareReader();
    runner.first(PROFILER, new CommandTimedOut('/usr/sbin/system_profiler', [], 5000), ok(PROFILE));
    expect(await reader.read()).toEqual(without('model', 'chip'));
    expect(runner.lines().sort(byCodeUnit)).toEqual([PRODUCT, VERSION, IOREG_LINE, PROFILER].sort(byCodeUnit));
    expect(unread(logger)).toEqual(['error chip timeout', 'error model timeout']);
    // The next check-in: one more command, the profiler's, and nothing of the three that were read.
    expect(await reader.read()).toEqual(STUDIO);
    expect(runner.lines().slice(4)).toEqual([PROFILER]);
    expect(runner.calls.map((call) => call.options)).toEqual(Array.from({ length: 5 }, () => ({ timeoutMs: 5000 })));
    expect(unread(logger)).toEqual(['error chip timeout', 'error model timeout']);
    // Complete now: no further command, whatever is asked.
    expect(await reader.read()).toEqual(STUDIO);
    expect(JSON.stringify(await reader.read())).toBe(
      '{"model":"Mac Studio","chip":"Apple M3 Ultra","cpuCores":32,"gpuCores":80,"memoryBytes":274877906944,"diskBytes":3996329328640,"os":"macOS 26.5.2"}',
    );
    expect(runner.calls).toHaveLength(5);
  });

  it('never reads a fact that was read, whatever fails around it: three reads with sw_vers failing each time', async () => {
    const { runner, logger, reader } = hardwareReader({ name: failed });
    for (let read = 0; read < 3; read += 1) expect(await reader.read()).toEqual(without('os'));
    expect([count(runner, PROFILER), count(runner, IOREG_LINE)]).toEqual([1, 1]);
    // `os` is one fact of two commands: both run at each attempt.
    expect([count(runner, PRODUCT), count(runner, VERSION)]).toEqual([3, 3]);
    expect(unread(logger)).toEqual(['error os exit']);
  });

  it('keeps model when only chip failed, and reads the profiler again for the chip alone: a second answer never replaces a fact read', async () => {
    const { runner, logger, reader } = hardwareReader();
    runner.first(
      PROFILER,
      ok('{"SPHardwareDataType":[{"machine_name":"Mac Studio"}]}'),
      ok('{"SPHardwareDataType":[{"machine_name":"Mac mini","chip_type":"Apple M3 Ultra"}]}'),
    );
    expect(await reader.read()).toEqual(without('chip'));
    expect(unread(logger)).toEqual(['error chip parse']);
    expect(await reader.read()).toEqual(STUDIO);
    expect(count(runner, PROFILER)).toBe(2);
    expect(unread(logger)).toEqual(['error chip parse']);
  });

  it('tries every fact again when none was read, and a fact that failed on its value reads when its value is good', async () => {
    const cores = { value: 0 };
    const memory = { value: 0 };
    const { runner, reader } = hardwareReader({
      profiler: failed,
      ioreg: failed,
      name: failed,
      cpus: () => cores.value,
      totalmem: () => memory.value,
      disk: () => Promise.resolve(0),
    });
    expect(await reader.read()).toBeUndefined();
    expect(runner.calls).toHaveLength(4);
    cores.value = 32;
    expect(await reader.read()).toEqual({ cpuCores: 32 });
    memory.value = 274_877_906_944;
    expect(await reader.read()).toEqual({ cpuCores: 32, memoryBytes: 274_877_906_944 });
    // cpuCores and memoryBytes read once each; the three commands and the disk are tried at every read.
    expect(runner.calls).toHaveLength(12);
  });

  it('shares one reading between callers that ask while it is in flight', async () => {
    const { runner, reader } = hardwareReader();
    const [first, second] = await Promise.all([reader.read(), reader.read()]);
    expect([first, second]).toEqual([STUDIO, STUDIO]);
    expect(runner.calls).toHaveLength(4);
  });

  it('logs a fact that fails again at most once an hour, each fact apart, from the last line written (fake clock)', async () => {
    const { runner, logger, clock, reader } = hardwareReader({ name: failed });
    const minute = 60_000;
    const lines = (): string[] => unread(logger);
    await reader.read();
    expect(lines()).toEqual(['error os exit']);
    // Inside the hour: silent, however often it is read.
    for (const at of [30 * minute, HOUR_MS - 1]) {
      clock.at = at;
      await reader.read();
    }
    expect(lines()).toEqual(['error os exit']);
    // The hour passed since the last line: written again, and the hour counts from it.
    clock.at = HOUR_MS;
    await reader.read();
    expect(lines()).toEqual(['error os exit', 'error os exit']);
    clock.at = 2 * HOUR_MS - 1;
    await reader.read();
    expect(lines()).toEqual(['error os exit', 'error os exit']);
    clock.at = 2 * HOUR_MS;
    await reader.read();
    expect(lines()).toEqual(['error os exit', 'error os exit', 'error os exit']);
    // The failures were attempts all the same: sw_vers ran at each of the six reads.
    expect(count(runner, PRODUCT)).toBe(6);
    // Each fact has its own hour: two that fail together are written together, and again only an hour on.
    const other = hardwareReader({ name: failed, ioreg: failed });
    other.clock.at = 5 * minute;
    await other.reader.read();
    expect(unread(other.logger)).toEqual(['error gpuCores exit', 'error os exit']);
    other.clock.at = 5 * minute + HOUR_MS - 1;
    await other.reader.read();
    expect(unread(other.logger)).toEqual(['error gpuCores exit', 'error os exit']);
  });

  it('keeps the level, the event and the fields of the first line, and the line holds no value and no output', async () => {
    const { logger, reader } = hardwareReader({
      name: new Error('sw_vers could not start: SERIAL-FIXTURE-1'),
    });
    await reader.read();
    await reader.read();
    expect(logger.entries).toHaveLength(1);
    expect(logger.entries[0]).toMatchObject({ level: 'error', event: 'cloud.host_fact_unread' });
    expect(Object.keys(logger.entries[0]?.fields ?? {}).sort(byCodeUnit)).toEqual(['error', 'fact', 'reason']);
    expect(logger.entries[0]?.fields['fact']).toBe('os');
    expect(logger.entries[0]?.fields['reason']).toBe('exit');
    expect(JSON.stringify(logger.entries.map((entry) => (entry.fields['error'] as Error).message))).not.toContain(
      'SERIAL',
    );
  });

  it('on another platform attempts only the three facts it can read, tries a failed one again, and says the four Mac facts are skipped once', async () => {
    const cores = { value: 0 };
    const { runner, logger, reader } = hardwareReader({ platform: 'linux', cpus: () => cores.value });
    expect(await reader.read()).toEqual({ memoryBytes: 274_877_906_944, diskBytes: 3_996_329_328_640 });
    expect(unread(logger)).toEqual([
      'error cpuCores invalid',
      'warn chip platform',
      'warn gpuCores platform',
      'warn model platform',
      'warn os platform',
    ]);
    cores.value = 32;
    expect(await reader.read()).toEqual({ cpuCores: 32, memoryBytes: 274_877_906_944, diskBytes: 3_996_329_328_640 });
    expect(await reader.read()).toEqual({ cpuCores: 32, memoryBytes: 274_877_906_944, diskBytes: 3_996_329_328_640 });
    expect(runner.calls).toEqual([]);
    expect(unread(logger)).toHaveLength(5);
  });
});

describe("a check-in's hardware, by the binding's notice (R5, R8, R21; A13)", () => {
  function gate() {
    const files = new HostFactsFile(dir);
    const made = hardwareReader();
    const hardware = new CheckinHardware(files, made.reader, made.logger, { elapsed: () => made.clock.at });
    return { files, hardware, ...made };
  }

  it('reads nothing with no file, a file of another binding, or a notice not shown: no command runs', async () => {
    const { files, runner, hardware } = gate();
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    await files.write({ hostId: 'host-2', notice: HARDWARE_NOTICE_NUMBER, usageText: null });
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(3) });
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    await files.write({ hostId: HOST_ID, notice: HARDWARE_NOTICE_NUMBER + 1, usageText: storedAgreement(3) });
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    expect(runner.calls).toEqual([]);
  });

  // FM-E01-S02-T01, R-j: the file is read at each check-in, so a notice stored or withdrawn while the daemon runs takes
  // effect at the next one, with no restart; the reader behind it reads once.
  it('reads host-facts.json at every check-in: a notice stored then withdrawn takes effect with no restart, and the reader is not asked after', async () => {
    const { files, runner, hardware } = gate();
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    await files.write({ hostId: HOST_ID, notice: HARDWARE_NOTICE_NUMBER, usageText: storedAgreement(3) });
    expect(await hardware.of(HOST_ID)).toEqual(STUDIO);
    await files.write({ hostId: HOST_ID, notice: null, usageText: storedAgreement(3) });
    expect(await hardware.of(HOST_ID)).toBeUndefined();
    await files.write({ hostId: HOST_ID, notice: HARDWARE_NOTICE_NUMBER, usageText: storedAgreement(3) });
    expect(await hardware.of(HOST_ID)).toEqual(STUDIO);
    // Withdrawn, the reader is not asked at all; stored again, it still holds what it read: four commands in all.
    expect(runner.calls).toHaveLength(4);
  });

  it('reads each command once over two check-ins of a binding whose login printed the notice', async () => {
    const { files, runner, hardware } = gate();
    await files.write({ hostId: HOST_ID, notice: HARDWARE_NOTICE_NUMBER, usageText: null });
    expect([await hardware.of(HOST_ID), await hardware.of(HOST_ID)]).toEqual([STUDIO, STUDIO]);
    expect(runner.lines().sort(byCodeUnit)).toEqual([
      '/usr/bin/sw_vers -productName',
      '/usr/bin/sw_vers -productVersion',
      IOREG_LINE,
      PROFILER,
    ]);
  });

  it('reads a corrupt file as none, logged as cloud.host_facts_corrupt once an hour, and runs no command', async () => {
    const { runner, logger, clock, hardware } = gate();
    await writeFile(join(dir, 'host-facts.json'), '{"hostId":"host-1","notice":1}');
    expect([await hardware.of(HOST_ID), await hardware.of(HOST_ID)]).toEqual([undefined, undefined]);
    clock.at = HOUR_MS - 1;
    await hardware.of(HOST_ID);
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt']);
    clock.at = HOUR_MS;
    await hardware.of(HOST_ID);
    expect(logger.events('error')).toEqual(['cloud.host_facts_corrupt', 'cloud.host_facts_corrupt']);
    expect(runner.calls).toEqual([]);
  });

  it('reads a host-facts.json that cannot be read at all as none, logged once an hour: the check-in is not stopped', async () => {
    const { runner, logger, clock, hardware } = gate();
    // A folder where the file belongs: readFile fails with EISDIR, which is neither "no file" nor a corrupt one.
    await mkdir(join(dir, 'host-facts.json'));
    expect([await hardware.of(HOST_ID), await hardware.of(HOST_ID)]).toEqual([undefined, undefined]);
    expect(
      logger.entries.map((entry) => [entry.level, entry.event, entry.fields['fact'], entry.fields['reason']]),
    ).toEqual([['error', 'cloud.host_fact_unread', 'all', 'notice']]);
    clock.at = HOUR_MS;
    await hardware.of(HOST_ID);
    expect(logger.events('error')).toEqual(['cloud.host_fact_unread', 'cloud.host_fact_unread']);
    expect(runner.calls).toEqual([]);
  });
});

// `ASHA_HOME/cloud/host-facts.json` (docs/plans/archive/host-facts.md R8, R11, R13; A7's file clauses): its exact keys and
// mode, a file of another binding read as none, a corrupt one logged once an hour, and the usage agreement the live
// sample's figures wait for. Then the hardware reader (R1 to R4; A1 to A3) and the gate a check-in reads it through
// (R5, R21; A13).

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
  readonly cpus?: number;
  readonly totalmem?: number;
  readonly disk?: () => Promise<number>;
}

function hardwareReader(script: Script = {}): { runner: FakeRunner; logger: RecordingLogger; reader: HostFactsReader } {
  const runner = new FakeRunner()
    .on(PROFILER, script.profiler ?? ok(PROFILE))
    .on(IOREG_LINE, script.ioreg ?? ok(accelerator('80')))
    .on('/usr/bin/sw_vers -productName', script.name ?? ok('macOS\n'))
    .on('/usr/bin/sw_vers -productVersion', script.version ?? ok('26.5.2\n'));
  const logger = new RecordingLogger();
  const reader = new HostFactsReader({
    runner,
    platform: script.platform ?? 'darwin',
    cpus: () => script.cpus ?? 32,
    totalmem: () => script.totalmem ?? 274_877_906_944,
    diskBytes: script.disk ?? (() => Promise.resolve(3_996_329_328_640)),
    logger,
  });
  return { runner, logger, reader };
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

  it('reads once for the daemon: a second read runs no command and logs nothing more (R21)', async () => {
    const { runner, logger, reader } = hardwareReader({ version: { code: 1, stdout: '', stderr: '' } });
    expect(await reader.read()).toEqual(without('os'));
    expect(await reader.read()).toEqual(without('os'));
    expect(runner.calls).toHaveLength(4);
    expect(unread(logger)).toEqual(['error os exit']);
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

describe("a check-in's hardware, by the binding's notice (R5, R8, R21; A13)", () => {
  function gate() {
    const files = new HostFactsFile(dir);
    const made = hardwareReader();
    const clock = { at: 0 };
    const hardware = new CheckinHardware(files, made.reader, made.logger, { elapsed: () => clock.at });
    return { files, clock, hardware, ...made };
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

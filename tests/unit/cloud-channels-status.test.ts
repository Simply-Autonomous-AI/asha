// What `asha --cloud status` shows of the website (the web plan cloud-connect-live-channels, R36, A1): each open
// website session by its caller's hash and when it opened, and the time, caller and action of the last say, answer or
// stop from the website. The daemon's relay reports both (ChannelReport); the daemon writes them to
// `ASHA_HOME/cloud/channel-status.json` and the command line reads that file.

import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import { channelLines } from '../../src/cli/cloud-channels.js';
import {
  ChannelFiles,
  channelReporter,
  type ChannelSettings,
  type WebsiteReport,
} from '../../src/daemon/cloud/channel-settings.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { RecordingLogger } from '../helpers/fakes.js';

const HOST = 'host-1';
const CAL_HEX = 40;
const CAL_ONE = 'a'.repeat(CAL_HEX);
const CAL_TWO = 'b'.repeat(CAL_HEX);
const AT = '2026-11-29T20:00:00.000Z';
const OPENED_ONE = '2026-11-29T19:00:00.000Z';
const OPENED_TWO = '2026-11-29T19:30:00.000Z';
const LAST_AT = '2026-11-29T19:45:00.000Z';
const OCTAL_PRIVATE = '600';
const OCTAL_MASK = 0o777;
const OCTAL_RADIX = 8;
const OLD_LINES = 3;
const SETTINGS: ChannelSettings = {
  hostId: HOST,
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'user-a',
};
const REPORT: WebsiteReport = {
  hostId: HOST,
  at: AT,
  sessions: [
    { cal: CAL_ONE, openedAt: OPENED_ONE },
    { cal: CAL_TWO, openedAt: OPENED_TWO },
  ],
  last: { at: LAST_AT, cal: CAL_TWO, action: 'say' },
};

async function files(): Promise<{ readonly dir: string; readonly files: ChannelFiles }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-channel-status-'));
  return { dir, files: new ChannelFiles(dir) };
}

describe("the daemon's report of the website, in channel-status.json (R36)", () => {
  it('is stored for its binding, 0600, and read back whole', async () => {
    const w = await files();
    await expect(w.files.report(HOST)).resolves.toBeUndefined();
    await w.files.writeReport(REPORT);
    await expect(w.files.report(HOST)).resolves.toEqual(REPORT);
    expect(((await stat(join(w.dir, 'channel-status.json'))).mode & OCTAL_MASK).toString(OCTAL_RADIX)).toBe(
      OCTAL_PRIVATE,
    );
  });

  it("reads none for another binding's, and a report of no session and no action", async () => {
    const w = await files();
    await w.files.writeReport(REPORT);
    await expect(w.files.report('another-host')).resolves.toBeUndefined();
    const empty = { hostId: HOST, at: AT, sessions: [], last: null };
    await w.files.writeReport(empty);
    await expect(w.files.report(HOST)).resolves.toEqual(empty);
  });

  it.each([
    ['a field more', { ...REPORT, extra: 1 }],
    ['an action that is not say, answer or stop', { ...REPORT, last: { ...REPORT.last, action: 'launch' } }],
    ['a session with no opening time', { ...REPORT, sessions: [{ cal: CAL_ONE }] }],
    ['a time that is not a time', { ...REPORT, at: 'yesterday' }],
    ['sessions that are not a list', { ...REPORT, sessions: 'two' }],
  ])('refuses a file with %s', async (_what, value) => {
    const w = await files();
    await writeFile(join(w.dir, 'channel-status.json'), JSON.stringify(value));
    await expect(w.files.report(HOST)).rejects.toThrow(RelayFileCorrupt);
  });
});

describe("the daemon's writer of that report", () => {
  it('writes each report with the binding it is for and the time, in the order they were made', async () => {
    const w = await files();
    const logger = new RecordingLogger();
    const written: string[] = [];
    const report = channelReporter({
      files: {
        writeReport: async (each) => {
          await w.files.writeReport(each);
          written.push(each.at);
        },
      },
      hostId: () => Promise.resolve(HOST),
      logger,
      now: () => Date.parse(AT),
    });
    report({ sessions: [{ cal: CAL_ONE, openedAt: OPENED_ONE }], last: null });
    report({ sessions: [], last: { at: LAST_AT, cal: CAL_ONE, action: 'stop' } });
    await report.flushed();
    expect(written).toEqual([AT, AT]);
    await expect(w.files.report(HOST)).resolves.toEqual({
      hostId: HOST,
      at: AT,
      sessions: [],
      last: { at: LAST_AT, cal: CAL_ONE, action: 'stop' },
    });
    expect(logger.entries).toEqual([]);
  });

  it('writes nothing for an unbound host, and logs a write that fails, never throwing', async () => {
    const logger = new RecordingLogger();
    let written = 0;
    const unbound = channelReporter({
      files: {
        writeReport: () => {
          written += 1;
          return Promise.resolve();
        },
      },
      hostId: () => Promise.resolve(undefined),
      logger,
      now: () => Date.parse(AT),
    });
    unbound({ sessions: [], last: null });
    await unbound.flushed();
    expect(written).toBe(0);
    const broken = channelReporter({
      files: { writeReport: () => Promise.reject(new Error('disk full')) },
      hostId: () => Promise.resolve(HOST),
      logger,
      now: () => Date.parse(AT),
    });
    broken({ sessions: [], last: null });
    await broken.flushed();
    expect(logger.entries.map((each) => [each.level, each.event])).toEqual([['error', 'cloud.channel_report_failed']]);
  });
});

describe("--cloud status's website lines (R36)", () => {
  const ctx = { loginName: () => 'olga' } as Parameters<typeof channelLines>[0];

  async function lines(report: WebsiteReport | undefined): Promise<string[]> {
    const w = await files();
    await w.files.write(SETTINGS);
    if (report !== undefined) await w.files.writeReport(report);
    return channelLines(ctx, w.files, HOST);
  }

  it('says each open session by its caller and when it opened, and the last action with its time and caller', async () => {
    expect((await lines(REPORT)).slice(OLD_LINES)).toEqual([
      `website:        2 sessions open, as of ${AT}`,
      `                caller ${CAL_ONE}, opened ${OPENED_ONE}`,
      `                caller ${CAL_TWO}, opened ${OPENED_TWO}`,
      `last action:    say by caller ${CAL_TWO} at ${LAST_AT}`,
    ]);
  });

  it('says one session in the singular, and no session and no action in words', async () => {
    expect(
      (await lines({ ...REPORT, sessions: [{ cal: CAL_ONE, openedAt: OPENED_ONE }], last: null })).slice(OLD_LINES),
    ).toEqual([
      `website:        1 session open, as of ${AT}`,
      `                caller ${CAL_ONE}, opened ${OPENED_ONE}`,
      'last action:    none from the website since the daemon started',
    ]);
    expect((await lines({ ...REPORT, sessions: [], last: null })).slice(OLD_LINES)).toEqual([
      `website:        no session open, as of ${AT}`,
      'last action:    none from the website since the daemon started',
    ]);
  });

  it('says the daemon has not reported yet when it has written nothing for this binding', async () => {
    expect((await lines(undefined)).slice(OLD_LINES)).toEqual([
      'website:        not reported by the daemon yet',
      'last action:    not reported by the daemon yet',
    ]);
  });

  it('keeps the three lines it printed before, first', async () => {
    expect((await lines(REPORT)).slice(0, OLD_LINES)).toEqual([
      "channels:       on: this account's browser can read and write them",
      `agreement:      2026-11-28T10:00:00.000Z, text ${String(AGREEMENT_NUMBER)}, at the terminal`,
      'website user:   user-a',
    ]);
  });
});

describe('the file is the daemon’s alone to write', () => {
  it('is named channel-status.json and is not the stored mode, agreement and user', async () => {
    const w = await files();
    await w.files.write(SETTINGS);
    await w.files.writeReport(REPORT);
    expect(JSON.parse(await readFile(join(w.dir, 'channels.json'), 'utf8'))).toEqual(SETTINGS);
    expect(JSON.parse(await readFile(join(w.dir, 'channel-status.json'), 'utf8'))).toEqual(REPORT);
  });
});

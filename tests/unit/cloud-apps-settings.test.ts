// An application's launch switch at the machine (docs/plans/archive/applications.md, Version 1, R64; A46's settings half): the
// file's exact shape at 0600, off unless stored on for this binding, a corrupt file refused, the relay's read off and
// logged where it cannot be read, and the command's words.

import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AppsFiles, appsSwitch, readAppsCommand } from '../../src/daemon/cloud/apps-settings.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { RecordingLogger } from '../helpers/fakes.js';

const HOST = 'h'.repeat(32);
const OTHER = 'x'.repeat(32);
const MODE_BITS = 0o777;
const PRIVATE_MODE = 0o600;

async function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'asha-apps-settings-'));
}

describe('ASHA_HOME/cloud/apps.json (R64)', () => {
  it('writes exactly {hostId, on} at 0600 and reads it back for this binding', async () => {
    const dir = await folder();
    const files = new AppsFiles(dir);
    await files.write({ hostId: HOST, on: true });
    const file = join(dir, 'apps.json');
    expect(await readFile(file, 'utf8')).toBe(`{\n  "hostId": "${HOST}",\n  "on": true\n}\n`);
    expect((await stat(file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    await expect(files.stored(HOST)).resolves.toEqual({ hostId: HOST, on: true });
    await expect(files.on(HOST)).resolves.toBe(true);
  });

  it('reads off with no file, and off for another binding', async () => {
    const files = new AppsFiles(await folder());
    await expect(files.on(HOST)).resolves.toBe(false);
    await files.write({ hostId: OTHER, on: true });
    await expect(files.stored(HOST)).resolves.toBeUndefined();
    await expect(files.on(HOST)).resolves.toBe(false);
  });

  it.each([
    ['another key', `{"hostId":"${HOST}","on":true,"user":"u"}`],
    ['on not a boolean', `{"hostId":"${HOST}","on":"yes"}`],
    ['an empty host id', '{"hostId":"","on":true}'],
    ['no JSON', 'on'],
  ])('refuses a file with %s', async (_name, text) => {
    const dir = await folder();
    await writeFile(join(dir, 'apps.json'), text);
    await expect(new AppsFiles(dir).stored(HOST)).rejects.toBeInstanceOf(RelayFileCorrupt);
  });
});

describe("the relay's read of the switch (R63)", () => {
  it('is the bound host’s stored switch, off unbound, and off and logged for a file it cannot read', async () => {
    const dir = await folder();
    const files = new AppsFiles(dir);
    const logger = new RecordingLogger();
    let bound: string | undefined = HOST;
    const read = appsSwitch(files, () => Promise.resolve(bound), logger);
    await expect(read()).resolves.toBe(false);
    await files.write({ hostId: HOST, on: true });
    await expect(read()).resolves.toBe(true);
    bound = undefined;
    await expect(read()).resolves.toBe(false);
    bound = HOST;
    await writeFile(join(dir, 'apps.json'), 'not json');
    await expect(read()).resolves.toBe(false);
    expect(logger.entries.map((each) => [each.level, each.event])).toEqual([
      ['error', 'cloud.apps_settings_unreadable'],
    ]);
  });

  it('logs a damaged file once while it stays damaged, read at every 2 s tick, and again after it was read well (T9 review, M1)', async () => {
    const dir = await folder();
    const files = new AppsFiles(dir);
    const logger = new RecordingLogger();
    const read = appsSwitch(files, () => Promise.resolve(HOST), logger);
    await writeFile(join(dir, 'apps.json'), 'not json');
    expect(await Promise.all([read(), read(), read()])).toEqual([false, false, false]);
    await files.write({ hostId: HOST, on: true });
    await expect(read()).resolves.toBe(true);
    await writeFile(join(dir, 'apps.json'), 'still not json');
    await expect(read()).resolves.toBe(false);
    await expect(read()).resolves.toBe(false);
    expect(logger.entries.map((each) => each.event)).toEqual([
      'cloud.apps_settings_unreadable',
      'cloud.apps_settings_unreadable',
    ]);
  });
});

describe('asha --cloud apps, its words (R64)', () => {
  it('reads on and off', () => {
    expect([readAppsCommand(['on']), readAppsCommand(['off'])]).toEqual([
      { ok: true, on: true },
      { ok: true, on: false },
    ]);
  });

  it.each([[[]], [['maybe']], [['on', 'now']]])('refuses %j with its usage', (words) => {
    expect(readAppsCommand(words)).toEqual({
      ok: false,
      problem: 'usage: asha --cloud apps on | asha --cloud apps off',
    });
  });
});

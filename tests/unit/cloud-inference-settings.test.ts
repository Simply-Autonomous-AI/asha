// Cloud Connect 6's switch at the machine (the web plan cloud-connect-inference.md, R38; A18's settings half): the
// file's shape, off unless stored for this binding, and the command's words read against the catalogue's chat models.

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InferenceFiles, InferenceSwitch, readInferenceCommand } from '../../src/daemon/cloud/inference-settings.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { RecordingLogger } from '../helpers/fakes.js';

const HOST = 'h'.repeat(32);
const CHAT = new Set(['qwen-chat', 'gemma-chat']);

describe('asha --cloud inference, its words (R38)', () => {
  it('reads on with models and max, max defaulting to 2, and off', () => {
    expect(readInferenceCommand(['on', 'models=qwen-chat,gemma-chat', 'max=4'], CHAT)).toEqual({
      ok: true,
      on: true,
      models: ['qwen-chat', 'gemma-chat'],
      max: 4,
    });
    expect(readInferenceCommand(['on', 'models=qwen-chat'], CHAT)).toEqual({
      ok: true,
      on: true,
      models: ['qwen-chat'],
      max: 2,
    });
    expect(readInferenceCommand(['on', 'max=1', 'models=gemma-chat'], CHAT)).toMatchObject({ max: 1 });
    expect(readInferenceCommand(['off'], CHAT)).toEqual({ ok: true, on: false });
  });

  it('refuses a model that is not a chat model in the catalogue, naming each', () => {
    expect(readInferenceCommand(['on', 'models=qwen-chat,flux-image,nope'], CHAT)).toEqual({
      ok: false,
      problem: 'not a chat model in the catalogue: flux-image, nope (see the catalogue folder of the harness)',
    });
  });

  it.each(['0', '5', '02', '2.0', '', 'two'])('refuses max=%s', (max) => {
    expect(readInferenceCommand(['on', 'models=qwen-chat', `max=${max}`], CHAT)).toEqual({
      ok: false,
      problem: 'max must be a whole number from 1 to 4',
    });
  });

  it.each([
    [[], 'usage'],
    [['maybe'], 'usage'],
    [['off', 'now'], 'usage'],
    [['on'], 'name the models'],
    [['on', 'models='], 'name the models'],
    [['on', 'models=qwen-chat', 'models=gemma-chat'], 'usage'],
    [['on', 'models=qwen-chat', 'speed=2'], 'usage'],
    [['on', 'models=qwen-chat', 'max'], 'usage'],
    [['on', 'models=qwen-chat,qwen-chat'], 'a model is named twice'],
  ])('refuses %j', (words, start) => {
    const read = readInferenceCommand(words, CHAT);
    expect(read.ok).toBe(false);
    expect((read.ok ? '' : read.problem).slice(0, start.length)).toBe(start);
  });
});

describe('ASHA_HOME/cloud/inference.json (R38)', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asha-inference-settings-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is off with no file, and off when it names another binding', async () => {
    const files = new InferenceFiles(join(dir, 'cloud'));
    expect(await files.state(HOST)).toEqual({ on: false, models: [], max: 0 });
    await files.write({ hostId: 'g'.repeat(32), on: true, models: ['qwen-chat'], max: 2 });
    expect(await files.state(HOST)).toEqual({ on: false, models: [], max: 0 });
    expect(await files.stored(HOST)).toBeUndefined();
  });

  it('is written 0600 in a 0700 folder and read back for its binding', async () => {
    const files = new InferenceFiles(join(dir, 'cloud'));
    await files.write({ hostId: HOST, on: true, models: ['qwen-chat', 'gemma-chat'], max: 3 });
    expect((await stat(join(dir, 'cloud', 'inference.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'cloud'))).mode & 0o777).toBe(0o700);
    expect(await files.state(HOST)).toEqual({ on: true, models: ['qwen-chat', 'gemma-chat'], max: 3 });
    await files.write({ hostId: HOST, on: false, models: [], max: 0 });
    expect(await files.state(HOST)).toEqual({ on: false, models: [], max: 0 });
    expect(JSON.parse(await readFile(join(dir, 'cloud', 'inference.json'), 'utf8'))).toEqual({
      hostId: HOST,
      on: false,
      models: [],
      max: 0,
    });
  });

  it.each([
    ['not JSON', 'nope'],
    ['an extra field', { hostId: HOST, on: true, models: ['m'], max: 2, extra: 1 }],
    ['on with no model', { hostId: HOST, on: true, models: [], max: 2 }],
    ['on with max 0', { hostId: HOST, on: true, models: ['m'], max: 0 }],
    ['max 5', { hostId: HOST, on: true, models: ['m'], max: 5 }],
    ['a model twice', { hostId: HOST, on: true, models: ['m', 'm'], max: 2 }],
    ['an empty model id', { hostId: HOST, on: true, models: [''], max: 2 }],
    ['on as a string', { hostId: HOST, on: 'yes', models: ['m'], max: 2 }],
  ])('refuses a file with %s as corrupt, never reading it as a default', async (_name, value) => {
    const files = new InferenceFiles(dir);
    await writeFile(join(dir, 'inference.json'), typeof value === 'string' ? value : JSON.stringify(value));
    await expect(files.state(HOST)).rejects.toBeInstanceOf(RelayFileCorrupt);
  });
});

describe("the daemon's copy of the switch (R38)", () => {
  const ON = { on: true, models: ['qwen-chat'], max: 2 };
  const OFF = { on: false, models: [], max: 0 };

  it('is off until read, then what the file says for this binding', async () => {
    const logger = new RecordingLogger();
    const read = new InferenceSwitch({ state: () => Promise.resolve(ON) }, logger);
    expect(read.state).toEqual(OFF);
    await read.refresh(HOST);
    expect(read.state).toEqual(ON);
    expect(logger.entries).toEqual([]);
  });

  it('reads a file that is not the command’s as off, and logs it', async () => {
    const logger = new RecordingLogger();
    let stored: () => Promise<typeof ON> = () => Promise.resolve(ON);
    const read = new InferenceSwitch({ state: () => stored() }, logger);
    await read.refresh(HOST);
    stored = () => Promise.reject(new RelayFileCorrupt('inference.json'));
    await read.refresh(HOST);
    expect(read.state).toEqual(OFF);
    expect(logger.events('error')).toEqual(['cloud.inference_settings_unreadable']);
  });
});

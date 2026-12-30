// Cloud Connect 6's switch at the machine, at the command line (the web plan cloud-connect-inference.md, R38, R41; A20's
// server half): `asha --cloud inference on models=… [max=…]` and `off`, bound and unbound, with the catalogue's answer
// injected, and `asha --cloud status`'s inference lines. The real binding store, relay and inference files in a
// temporary ASHA_HOME.

import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cloud, type LoginIo } from '../../src/cli/login.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { InferenceFiles } from '../../src/daemon/cloud/inference-settings.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-30T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
/** The catalogue's chat models, as the fake answers them. */
const CHAT = new Set(['qwen-chat', 'gemma-chat', 'unagreed-chat']);
const MODE_BITS = 0o777;
const PRIVATE_MODE = 0o600;

async function world() {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-inference-cli-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[][] = [];
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    111,
    () => false,
    () => Promise.resolve(false),
  );
  const relay = new RelayFiles(paths.cloudDir);
  const files = new InferenceFiles(paths.cloudDir);
  const io: LoginIo = {
    client: new FakeCloud(),
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay,
    inference: {
      files,
      chatModels: (ids) => {
        asked.push([...ids]);
        return Promise.resolve(new Set(ids.filter((id) => CHAT.has(id))));
      },
    },
  };
  const ctx = {
    env: { ASHA_HOME: home },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    now: () => START,
    sleep: () => Promise.resolve(),
    version: '0.2.9',
    progress: () => undefined,
    pathExists: () => Promise.resolve(false),
    portal: NO_PORTAL.portal,
  } as unknown as Parameters<typeof cloud>[0];
  return { home, paths, out, err, asked, store, relay, files, io, ctx, text: () => out.join('') };
}

async function bindFirst(w: Awaited<ReturnType<typeof world>>): Promise<void> {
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

describe('asha --cloud inference on|off (R38; A20)', () => {
  it('writes exactly {hostId, on, models, max}, 0600, for this binding, and says what it did', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['inference', 'on', 'models=qwen-chat,gemma-chat', 'max=3'], w.io)).resolves.toBe(0);
    const file = join(w.paths.cloudDir, 'inference.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      hostId: HOST_ID,
      on: true,
      models: ['qwen-chat', 'gemma-chat'],
      max: 3,
    });
    expect((await stat(file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    expect(w.asked).toEqual([['qwen-chat', 'gemma-chat']]);
    expect(w.text()).toBe(
      'Remote inference is on for this server: qwen-chat, gemma-chat, at most 3 requests at once.\n' +
        'The daemon reads it within 2 seconds.\n',
    );
    expect(w.err).toEqual([]);
  });

  it('defaults max to 2, and off stores it off and says the sessions close', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['inference', 'on', 'models=qwen-chat'], w.io)).resolves.toBe(0);
    await expect(w.files.stored(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      on: true,
      models: ['qwen-chat'],
      max: 2,
    });
    await expect(cloud(w.ctx, ['inference', 'off'], w.io)).resolves.toBe(0);
    await expect(w.files.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false, models: [], max: 0 });
    expect(w.text()).toContain(
      'Remote inference is off for this server. The daemon closes every inference session within 5 seconds.\n',
    );
  });

  it.each([
    [
      ['inference', 'on', 'models=qwen-chat,nope'],
      '✗ not a chat model in the catalogue: nope (see the catalogue folder of the harness)\n',
    ],
    [['inference', 'on', 'models=qwen-chat', 'max=5'], '✗ max must be a whole number from 1 to 4\n'],
    [
      ['inference', 'on'],
      '✗ name the models: usage: asha --cloud inference on models=<id>[,<id>…] [max=<1-4>] | asha --cloud inference off\n',
    ],
    [
      ['inference', 'maybe'],
      '✗ usage: asha --cloud inference on models=<id>[,<id>…] [max=<1-4>] | asha --cloud inference off\n',
    ],
  ])('refuses %j with exit code 2, naming it, and writes nothing', async (args, line) => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, args, w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(line);
    await expect(w.files.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('leaves install and licence to the daemon: a chat model not installed or not agreed is stored', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['inference', 'on', 'models=unagreed-chat'], w.io)).resolves.toBe(0);
    await expect(w.files.stored(HOST_ID)).resolves.toMatchObject({ models: ['unagreed-chat'] });
  });

  it('says the host is not bound and exits 1 on an unbound host, writing nothing', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['inference', 'off'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toBe(
      'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n',
    );
    await expect(w.files.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it("names the verb in --cloud's usage line where the command offers it", async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['ring'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '--cloud takes status, all on|off, live on|off, telemetry on [agree]|off or sharing on|off, or inference on models=<id>[,<id>…] [max=<1-4>]|off\n',
    );
  });
});

describe("asha --cloud status's inference lines (R41; A20)", () => {
  it('says remote inference is off, with the command, and that the daemon has not reported', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'relay:          not reported by the daemon yet',
        'inference:      off (asha --cloud inference on models=<id> turns it on)',
        'relayed:        not reported by the daemon yet',
        '',
      ].join('\n'),
    );
  });

  it('prints its models, its max and the requests relayed since the daemon started', async () => {
    const w = await world();
    await bindFirst(w);
    await w.files.write({ hostId: HOST_ID, on: true, models: ['qwen-chat', 'gemma-chat'], max: 3 });
    await w.relay.writeStatus({
      hostId: HOST_ID,
      at: '2026-11-30T12:00:00.000Z',
      state: 'in_session',
      sessions: 1,
      relayed: 17,
    });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain(
      [
        'inference:      on, at most 3 at once: qwen-chat, gemma-chat',
        'relayed:        17 since the daemon started',
        '',
      ].join('\n'),
    );
  });

  it.each([-1, 1.5, '3'])("refuses a daemon status whose relayed count is %j as not the daemon's", async (relayed) => {
    const w = await world();
    await bindFirst(w);
    await writeFile(
      join(w.paths.cloudDir, 'relay-status.json'),
      JSON.stringify({ hostId: HOST_ID, at: '2026-11-30T12:00:00.000Z', state: 'off', sessions: 0, relayed }),
    );
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toContain('relay-status.json is not what asha writes there');
  });

  it('says off once `off` was stored', async () => {
    const w = await world();
    await bindFirst(w);
    await w.files.write({ hostId: HOST_ID, on: false, models: [], max: 0 });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('inference:      off (asha --cloud inference on models=<id> turns it on)\n');
  });

  it('reads a switch stored for another binding as off', async () => {
    const w = await world();
    await bindFirst(w);
    await w.files.write({ hostId: 'x'.repeat(32), on: true, models: ['qwen-chat'], max: 2 });
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('inference:      off (asha --cloud inference on models=<id> turns it on)\n');
  });
});

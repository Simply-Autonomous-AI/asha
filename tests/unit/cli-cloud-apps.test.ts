// An application's launch switch at the command line (docs/plans/applications.md, Version 1, R64; A46): `asha --cloud
// apps on|off`, bound and unbound, and `asha --cloud status`'s `apps` line. The real binding store, relay and apps files
// in a temporary ASHA_HOME, as tests/unit/cli-cloud-inference.test.ts holds the inference switch.

import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cloud, type LoginIo } from '../../src/cli/login.js';
import { AppsFiles } from '../../src/daemon/cloud/apps-settings.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const HOST_ID = BOUND.hostId;
const MODE_BITS = 0o777;
const PRIVATE_MODE = 0o600;

async function world() {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-apps-cli-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    111,
    () => false,
    () => Promise.resolve(false),
  );
  const files = new AppsFiles(paths.cloudDir);
  const io: LoginIo = {
    client: new FakeCloud(),
    store,
    newKey: newHostKey,
    hostName: () => 'lab-mac',
    platform: 'linux x64',
    insideGitTree: () => Promise.resolve(false),
    relay: new RelayFiles(paths.cloudDir),
    apps: files,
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
  return { paths, out, err, store, files, io, ctx, text: () => out.join('') };
}

async function bindFirst(w: Awaited<ReturnType<typeof world>>): Promise<void> {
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
}

describe('asha --cloud apps on|off (R64; A46)', () => {
  it('writes exactly {hostId, on: true}, 0600, for this binding, and says what it did', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['apps', 'on'], w.io)).resolves.toBe(0);
    const file = join(w.paths.cloudDir, 'apps.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ hostId: HOST_ID, on: true });
    expect((await stat(file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    expect(w.text()).toBe('Applications you open in the website may now start their own teams on this server.\n');
    expect(w.err).toEqual([]);
  });

  it('stores off, and says so', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['apps', 'off'], w.io)).resolves.toBe(0);
    await expect(w.files.stored(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, on: false });
    expect(w.text()).toBe(
      'Applications you open in the website can no longer start teams on this server; the daemon reads it at the next request.\n',
    );
  });

  it('says the host is not bound and exits 1 on an unbound host, writing nothing', async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['apps', 'on'], w.io)).resolves.toBe(1);
    expect(w.err.join('')).toBe(
      'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n',
    );
    await expect(w.files.stored(HOST_ID)).resolves.toBeUndefined();
  });

  it('refuses other words with its usage, exit 2', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['apps', 'maybe'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe('✗ usage: asha --cloud apps on | asha --cloud apps off\n');
  });

  it("names the verb in --cloud's usage line where the command offers it", async () => {
    const w = await world();
    await expect(cloud(w.ctx, ['ring'], w.io)).resolves.toBe(2);
    expect(w.err.join('')).toBe(
      '--cloud takes status, all on|off, live on|off, telemetry on|off or sharing on|off, apps on|off\n',
    );
  });
});

describe("asha --cloud status's apps line (R64; A46)", () => {
  it('shows apps: on once stored on, and off with the command otherwise or for another binding', async () => {
    const w = await world();
    await bindFirst(w);
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('apps:           off (asha --cloud apps on turns it on)\n');
    await w.files.write({ hostId: 'x'.repeat(32), on: true });
    w.out.length = 0;
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('apps:           off (asha --cloud apps on turns it on)\n');
    await w.files.write({ hostId: HOST_ID, on: true });
    w.out.length = 0;
    await expect(cloud(w.ctx, ['status'], w.io)).resolves.toBe(0);
    expect(w.text()).toContain('apps:           on\n');
  });
});

describe('PRIVACY.md (R64; A46)', () => {
  it('states the switch: on from --login, off by asha --cloud apps off, the owner only', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', 'PRIVACY.md'), 'utf8').replaceAll(/\s+/g, ' ');
    expect(text).toContain(
      "An application you open in the website, such as Image Generation, may ask your server to start the team it needs. `asha --login` says so with its other notices and leaves this on for the binding it makes; `asha --cloud apps off` stops it, `asha --cloud apps on` allows it again, and `asha --cloud status` shows which. Only a session of the server's owner may ask, never one of a person you share it with;",
    );
  });
  it('states that an attached image and a thumbnail have no file-size limit (the owner, 2026-12-07), and the bounds they do have', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', 'PRIVACY.md'), 'utf8').replaceAll(/\s+/g, ' ');
    expect(text).toContain(
      "which writes the pieces to a private folder under your asha home until it has the whole and then stores it in that application's channel as any file you attach locally, removing the pieces; it has no size limit, but is refused if it would leave the disk with less than 1 GiB free.",
    );
    expect(text).toContain(
      'for a PNG, JPEG, GIF or WebP image of any file size and at most 268,435,456 pixels, a JPEG thumbnail',
    );
    expect(text).not.toMatch(/at most (8|50) MB|keeps it only in its memory/);
  });
});

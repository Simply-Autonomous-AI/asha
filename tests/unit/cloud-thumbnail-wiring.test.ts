// The thumbnail hooks the daemon gives Cloud Connect 4's uploader (web plan cloud-connect-artifacts R42, A3; licence-agreement
// R11, A11; debt D274): no image is staged, inspected or built, and no container started, in a home whose licence
// agreement does not hold the thumbnailer's notice at its fingerprint; and none before asha's VM has been readied.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { thumbnailHooks, thumbnailMaker } from '../../src/daemon/cloud/thumbnail-wiring.js';
import { DockerSocketUnknown, type EnsuredImage, type ImageSpec } from '../../src/daemon/container-runtime/index.js';
import type { StagedImage } from '../../src/daemon/images/index.js';
import { LicenceAgreementInvalid, writeLicenceAgreement } from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import type { CommandRunner, StreamOptions } from '../../src/daemon/process/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** `bytes` as the runner is given a file: a stream of chunks of at most `size` bytes. */
async function* chunks(bytes: Buffer, size = Math.max(1, bytes.length)): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield await Promise.resolve(bytes.subarray(at, at + size));
}
const DIGEST = `sha256:${'a'.repeat(64)}`;
const TAG = `asha-image-thumbnailer:${'a'.repeat(64)}`;
const SOCKET = 'unix:///colima/docker.sock';

let home: string;
let file: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'asha-thumb-wiring-'));
  file = join(home, 'licence-agreement.json');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Everything the hooks reach, recording what was touched. */
function world(options: { readonly socket?: boolean; readonly socketThrows?: Error } = {}) {
  const events: string[] = [];
  const logger = new RecordingLogger();
  const runner: CommandRunner = {
    run: () => {
      throw new Error('no command is run through run');
    },
    stream: (command: string, args: readonly string[], streamOptions: StreamOptions) => {
      events.push(`stream ${command} ${args.join(' ')} ${streamOptions.env?.['DOCKER_HOST'] ?? ''}`);
      return Promise.resolve({ code: 0, stderr: '', stopped: false });
    },
  };
  const hooks = thumbnailHooks({
    agreementFile: file,
    dockerSocket:
      options.socket === false
        ? undefined
        : () => {
            events.push('socket');
            if (options.socketThrows !== undefined) throw options.socketThrows;
            return SOCKET;
          },
    commandRunner: runner,
    images: {
      imagePresent: (repository, digest) => {
        events.push(`present ${repository} ${digest}`);
        return Promise.resolve(true);
      },
      ensureImage: (spec: ImageSpec): Promise<EnsuredImage> => {
        events.push(`ensure ${spec.repository}`);
        return Promise.resolve({ tag: TAG, status: 'built', labels: {} });
      },
    },
    stage: (): Promise<StagedImage> => {
      events.push('stage');
      return Promise.resolve({
        spec: { repository: 'asha-image-thumbnailer', contextDir: '/ctx', sourceDigest: DIGEST } as ImageSpec,
        phasesMs: { sources: 0, digest: 0, materialize: 0 },
        agentPackages: { files: 0, bytes: 0 },
        cleanup: () => {
          events.push('cleanup');
          return Promise.resolve();
        },
      });
    },
    now: () => 0,
    logger,
  });
  return { hooks, events, logger };
}

/** An agreement holding the thumbnailer's notice as it is, or at an older fingerprint. */
async function agree(fingerprint: string = THUMBNAILER_NOTICE.fingerprint): Promise<void> {
  await writeLicenceAgreement(file, {
    agreedAt: '2026-11-29T15:00:00.000Z',
    how: 'flag',
    harnessVersion: '0.2.9',
    licences: [],
    notices: [{ ...THUMBNAILER_NOTICE, fingerprint }],
  });
}

describe('A11, R11: no thumbnail container, image build or inspection without the agreed notice', () => {
  it('a home with no agreement file: no image, and nothing staged, inspected, built or run', async () => {
    const w = world();
    expect(await w.hooks.image()).toBeNull();
    expect(w.events).toEqual([]);
    expect(w.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      ['info', 'cloud.thumbnail_image', { code: 'not_agreed' }],
    ]);
  });

  it('an agreement that holds an older fingerprint of the notice is no agreement to it', async () => {
    await agree('0'.repeat(64));
    const w = world();
    expect(await w.hooks.image()).toBeNull();
    expect(w.events).toEqual([]);
  });

  it("an agreement of models and other packs' notices alone is no agreement to it", async () => {
    await writeLicenceAgreement(file, {
      agreedAt: '2026-11-29T15:00:00.000Z',
      how: 'terminal',
      harnessVersion: '0.2.9',
      licences: [],
      notices: [{ pack: 'image_generation', text: 'a notice', fingerprint: 'f'.repeat(64) }],
    });
    const w = world();
    expect(await w.hooks.image()).toBeNull();
    expect(w.events).toEqual([]);
  });

  it('an agreement file that does not parse is an error the maker logs, never a yes', async () => {
    await writeFile(file, '{"agreements": 7}');
    const w = world();
    await expect(w.hooks.image()).rejects.toThrow(LicenceAgreementInvalid);
    expect(w.events).toEqual([]);
  });

  it('with the notice agreed and the VM readied, the image is the exact digest tag the tree stages', async () => {
    await agree();
    const w = world();
    expect(await w.hooks.image()).toBe(TAG);
    expect(w.events).toEqual(['socket', 'stage', `present asha-image-thumbnailer ${DIGEST}`, 'cleanup']);
  });

  it('with the notice agreed but no VM socket given to the daemon (a test, or a runtime that has none): no image', async () => {
    await agree();
    const w = world({ socket: false });
    expect(await w.hooks.image()).toBeNull();
    expect(w.events).toEqual([]);
  });

  it('with the notice agreed but the VM not yet readied (the socket refuses as unknown): no image, nothing staged', async () => {
    await agree();
    const w = world({ socketThrows: new DockerSocketUnknown() });
    expect(await w.hooks.image()).toBeNull();
    expect(w.events).toEqual(['socket']);
    expect(w.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      ['info', 'cloud.thumbnail_image', { code: 'vm_unknown' }],
    ]);
  });

  it('a socket that fails for any other reason is thrown from the image, nothing staged, never read as no VM', async () => {
    await agree();
    const failure = new Error('colima profile asha: socket file unreadable');
    const w = world({ socketThrows: failure });
    await expect(w.hooks.image()).rejects.toBe(failure);
    expect(w.events).toEqual(['socket']);
    expect(w.logger.entries).toEqual([]);
  });

  it('its runner reaches the VM only through the socket the daemon was given, and is refused without one', async () => {
    const withSocket = world();
    const args = ['run', '--name', 'asha-thumb-0123456789abcdef', TAG, 'png', '80'];
    expect(await withSocket.hooks.runner.run(args, chunks(Buffer.from('x')), 10, 1_000)).toEqual({
      kind: 'exited',
      code: 0,
      stdout: Buffer.alloc(0),
      overflow: false,
    });
    expect(withSocket.events).toEqual([
      'socket',
      `stream docker ${args.join(' ')} ${SOCKET}`,
      `stream docker rm --force asha-thumb-0123456789abcdef ${SOCKET}`,
    ]);
    const without = world({ socket: false });
    await expect(without.hooks.runner.run(args, chunks(Buffer.from('x')), 10, 1_000)).rejects.toThrow(
      DockerSocketUnknown,
    );
    expect(without.events).toEqual([]);
  });
});

describe("the maker over the hooks, the uploader's and the relay's thumbnail read's (applications R124)", () => {
  /** A JPEG of 16 x 8 px as the container prints one: SOI, an SOF0 frame header, EOI. */
  const MADE = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x08, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

  it('runs one container of the image by its tag, named afresh, the file on its input, and gives the JPEG', async () => {
    const runs: { readonly args: readonly string[]; readonly input: string }[] = [];
    const make = thumbnailMaker(
      {
        image: () => Promise.resolve(TAG),
        runner: {
          run: async (args, input) => {
            const got: Uint8Array[] = [];
            for await (const chunk of input) got.push(chunk);
            runs.push({ args, input: Buffer.concat(got).toString('hex') });
            return { kind: 'exited', code: 0, stdout: MADE, overflow: false };
          },
        },
      },
      new RecordingLogger(),
    );
    const made = await make({ id: 'f1', type: 'image/png', size: PNG.length, open: () => chunks(PNG, 5) });
    expect(made).toEqual({ kind: 'made', jpeg: MADE });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.input).toBe(PNG.toString('hex'));
    expect(runs[0]?.args.slice(-4)).toEqual([TAG, 'png', '80', '12']);
    expect(runs[0]?.args[runs[0].args.indexOf('--name') + 1]).toMatch(/^asha-thumb-[0-9a-f]{16}$/);
  });

  it('makes none, logged with its code and no name, while the image has no tag', async () => {
    const logger = new RecordingLogger();
    const make = thumbnailMaker(
      {
        image: () => Promise.resolve(null),
        runner: { run: () => Promise.reject(new Error('no container is run without an image')) },
      },
      logger,
    );
    await expect(make({ id: 'f1', type: 'image/png', size: PNG.length, open: () => chunks(PNG) })).resolves.toEqual({
      kind: 'none',
      code: 'unavailable',
    });
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'cloud.thumbnail_none', fields: { id: 'f1', size: 12, code: 'unavailable' } },
    ]);
  });
});

// docs/plans/archive/coding-agent.md R5, A5: an image's vendored files are downloaded into asha's download cache, checked by
// their pinned sha256 (and npm's sha512 for an npm package) before docker build, and staged into the build context's
// vendor/, so each sha256 enters the image's tag. A file that fails its check stops staging, naming it; a machine that
// is not arm64 is refused, naming its architecture; an image vendoring files staged with no cache is refused. The
// daemon's stop reaches a staging in hand: a download is given up, nothing of it kept in the cache, and the next launch
// downloads again.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { imageTag } from '../../src/daemon/container-runtime/index.js';
import type { ImageDefinition } from '../../src/daemon/definitions/index.js';
import {
  ImageSourceMissing,
  removeStagedTree,
  StagedContexts,
  stageAgentImage,
  streamFile,
} from '../../src/daemon/images/index.js';
import { productionDependencies } from '../../src/daemon/compose.js';
import {
  VendorArchitectureRefused,
  VendorDownloadFailed,
  fetchDownloader,
  VendorFileRefused,
  VendorStagingUnwired,
  type VendorStaging,
} from '../../src/daemon/images/vendor.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { parseImageManifest, type VendorFile } from '../../src/shared/tools.js';
import { RecordingLogger } from '../helpers/fakes.js';

const ARCHIVE = Buffer.from('the opencode archive\n');
const APK = Buffer.from('an apk package\n');
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const sha512 = (b: Buffer): string => createHash('sha512').update(b).digest('base64');
const ARCHIVE_URL = 'https://registry.npmjs.org/opencode-linux-arm64-musl/-/opencode-linux-arm64-musl-1.19.4.tgz';
const APK_URL = 'https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/bash-5.3.9-r1.apk';

const pin = (file: string, url: string, bytes: Buffer, npm: boolean): VendorFile => ({
  name: file,
  version: '1',
  url,
  sha256: sha256(bytes),
  ...(npm ? { sha512: sha512(bytes) } : {}),
  file,
  licence: { id: 'MIT', source: 'https://example.invalid/LICENSE' },
});

const ARCHIVE_PIN = pin('opencode-linux-arm64-musl-1.19.4.tgz', ARCHIVE_URL, ARCHIVE, true);
const APK_PIN = pin('bash-5.3.9-r1.apk', APK_URL, APK, false);

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

describe('staging vendored files (coding-agent R5, A5)', () => {
  let root: string;
  let stagingParent: string;
  let cacheDir: string;
  /** What the fake downloader serves, by URL, and the URLs it was asked for. */
  let served: Map<string, Buffer>;
  let downloads: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'asha-vendor-root-'));
    stagingParent = await mkdtemp(join(tmpdir(), 'asha-vendor-staging-'));
    cacheDir = await mkdtemp(join(tmpdir(), 'asha-vendor-cache-'));
    for (const [path, content] of Object.entries({
      'dist/src/shared/a.js': 'export const a = 1;\n',
      'dist/src/agent-sdk/b.js': 'export const b = 2;\n',
      'dist/images/coding/src/main.js': 'console.log("coding");\n',
      'images/coding/Dockerfile': 'FROM node:22-alpine\nCOPY app /app\n',
      'images/coding/image.json': '{"tools": []}\n',
      'dist/agent-packages/package.json': '{"name":"demo","dependencies":{}}',
      'dist/agent-packages/package-lock.json': '{"lockfileVersion":3,"packages":{"":{"name":"demo"}}}',
    }))
      await write(root, path, content);
    served = new Map([
      [ARCHIVE_URL, ARCHIVE],
      [APK_URL, APK],
    ]);
    downloads = [];
  });

  const staging = (architecture = 'aarch64'): VendorStaging => ({
    cacheDir,
    architecture,
    download: async (url, dest) => {
      downloads.push(url);
      const bytes = served.get(url);
      if (bytes === undefined) throw new Error(`404 for ${url}`);
      await writeFile(dest, bytes);
    },
  });

  const image = (vendor: VendorFile[]): ImageDefinition => ({
    name: 'coding',
    dir: join(root, 'images', 'coding'),
    repository: 'asha-image-coding',
    manifest: parseImageManifest({ tools: [], vendor }, 'images/coding/image.json'),
  });

  const stage = (vendor: VendorFile[], vendorStaging: VendorStaging | null = staging()) =>
    stageAgentImage({
      root,
      image: image(vendor),
      stagingParent,
      contexts: new StagedContexts(),
      ...(vendorStaging === null ? {} : { vendor: vendorStaging }),
    });

  it('downloads each file into the cache, checks it and stages it into vendor/; a second staging reads the cache', async () => {
    const staged = await stage([ARCHIVE_PIN, APK_PIN]);
    const vendorDir = join(staged.spec.contextDir, 'vendor');
    expect((await readdir(vendorDir)).sort(byCodeUnit)).toEqual([
      'bash-5.3.9-r1.apk',
      'opencode-linux-arm64-musl-1.19.4.tgz',
    ]);
    expect(await readFile(join(vendorDir, APK_PIN.file))).toEqual(APK);
    expect(await readFile(join(cacheDir, ARCHIVE_PIN.sha256, ARCHIVE_PIN.file))).toEqual(ARCHIVE);
    expect(downloads).toEqual([ARCHIVE_URL, APK_URL]);
    await staged.cleanup();
    // The digest's folder removed (as a prune does), so the second staging makes it again, from the cache.
    await removeStagedTree(staged.spec.contextDir);
    const again = await stage([ARCHIVE_PIN, APK_PIN]);
    expect(downloads).toEqual([ARCHIVE_URL, APK_URL]);
    expect(await readFile(join(again.spec.contextDir, 'vendor', APK_PIN.file))).toEqual(APK);
    expect(again.spec.sourceDigest).toBe(staged.spec.sourceDigest);
    await again.cleanup();
  });

  it('refuses a cached opencode archive with one byte changed, naming the file, and leaves no context', async () => {
    await mkdir(join(cacheDir, ARCHIVE_PIN.sha256), { recursive: true });
    const changed = Buffer.from(ARCHIVE);
    changed[0] = (present0(changed) + 1) % 256;
    await writeFile(join(cacheDir, ARCHIVE_PIN.sha256, ARCHIVE_PIN.file), changed);
    const error = await stage([ARCHIVE_PIN, APK_PIN]).catch((e: unknown) => e);
    expect((error as Error).constructor).toBe(VendorFileRefused);
    expect((error as VendorFileRefused).file).toBe('opencode-linux-arm64-musl-1.19.4.tgz');
    expect((error as Error).message).toBe(
      `vendored file opencode-linux-arm64-musl-1.19.4.tgz: the cached copy ${join(cacheDir, ARCHIVE_PIN.sha256, ARCHIVE_PIN.file)}: its sha256 is ${sha256(changed)}, not the pinned ${ARCHIVE_PIN.sha256}; staging stopped before docker build (docs/plans/archive/coding-agent.md R5)`,
    );
    expect(await readdir(stagingParent)).toEqual([]);
  });

  it('refuses a downloaded apk with one byte changed, naming the file, and keeps nothing of it in the cache', async () => {
    const changed = Buffer.from(APK);
    changed[0] = (present0(changed) + 1) % 256;
    served.set(APK_URL, changed);
    const error = await stage([APK_PIN]).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      VendorFileRefused,
      `vendored file bash-5.3.9-r1.apk: the download from ${APK_URL}: its sha256 is ${sha256(changed)}, not the pinned ${APK_PIN.sha256}; staging stopped before docker build (docs/plans/archive/coding-agent.md R5)`,
    ]);
    expect(await readdir(join(cacheDir, APK_PIN.sha256))).toEqual([]);
    expect(await readdir(stagingParent)).toEqual([]);
  });

  it("refuses an npm archive whose sha512 is not npm's pinned value, naming the file", async () => {
    const wrong = { ...ARCHIVE_PIN, sha512: sha512(APK) };
    const error = await stage([wrong]).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      VendorFileRefused,
      `vendored file opencode-linux-arm64-musl-1.19.4.tgz: the download from ${ARCHIVE_URL}: its sha512 is ${sha512(ARCHIVE)}, not npm's pinned ${sha512(APK)}; staging stopped before docker build (docs/plans/archive/coding-agent.md R5)`,
    ]);
  });

  it('refuses a failed download, naming the file', async () => {
    served.delete(APK_URL);
    const error = await stage([APK_PIN]).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      VendorFileRefused,
      `vendored file bash-5.3.9-r1.apk: its download from ${APK_URL} failed: 404 for ${APK_URL}; staging stopped before docker build (docs/plans/archive/coding-agent.md R5)`,
    ]);
  });

  describe("the daemon's stop reaches the staging of vendored files (chat plan, leftover 17; review of the Part 1 fix wave, Important 1)", () => {
    const stopping = new Error('the daemon is stopping');

    /** A file read as `chunks`: `before` runs as each is asked for, `after` once the last has been taken. */
    async function* chunksOf(
      chunks: readonly Buffer[],
      hooks: { readonly before?: () => void; readonly after?: () => void },
    ): AsyncGenerator<Buffer> {
      for (const chunk of chunks) {
        // A read gives the event loop its turn before each chunk.
        await Promise.resolve();
        hooks.before?.();
        yield chunk;
      }
      hooks.after?.();
    }

    /** The files an unfinished staging left under the cache, the staging parent's entries, and the staging's end. */
    const left = async (): Promise<{ cached: string[]; staged: string[] }> => ({
      cached: (await readdir(cacheDir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name),
      staged: await readdir(stagingParent),
    });

    it('a download held open ends with the stop, the reason thrown, nothing of it kept, and the next staging downloads again', async () => {
      const stop = new AbortController();
      const opened = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const holding: VendorStaging = {
        cacheDir,
        architecture: 'aarch64',
        // The held download writes a part of the archive to dest, then waits to be told to give up or to go on (a
        // downloader that is not given the signal can only be let go, as here, and writes the whole archive then).
        download: async (url, dest, signal) => {
          downloads.push(url);
          await writeFile(dest, ARCHIVE.subarray(0, 4));
          opened.resolve(undefined);
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                reject(signal.reason as Error);
              },
              { once: true },
            );
            void release.promise.then(() => {
              resolve();
            });
          });
          await writeFile(dest, ARCHIVE);
        },
      };
      let outcome: { readonly error: unknown } | { readonly staged: true } | undefined;
      const running = stageAgentImage({
        root,
        image: image([ARCHIVE_PIN, APK_PIN]),
        stagingParent,
        contexts: new StagedContexts(),
        vendor: holding,
        signal: stop.signal,
      }).then(
        () => {
          outcome = { staged: true };
        },
        (error: unknown) => {
          outcome = { error };
        },
      );
      await opened.promise;
      stop.abort(stopping);
      try {
        // A few turns, not the download's end: a stop that waits for the whole archive has not reached it.
        await vi.waitFor(
          () => {
            expect(outcome).toBeDefined();
          },
          { timeout: 2_000, interval: 5 },
        );
      } finally {
        release.resolve(undefined);
        await running;
      }
      expect(outcome).toEqual({ error: stopping });
      expect((outcome as { readonly error: unknown }).error).toBe(stopping);
      // The second file was never asked for, and nothing of the first is left: no part, no archive, no context.
      expect(downloads).toEqual([ARCHIVE_URL]);
      expect(await left()).toEqual({ cached: [], staged: [] });
      // The next launch downloads again, both files, and stages them.
      const again = await stage([ARCHIVE_PIN, APK_PIN]);
      expect(downloads).toEqual([ARCHIVE_URL, ARCHIVE_URL, APK_URL]);
      expect(await readFile(join(again.spec.contextDir, 'vendor', ARCHIVE_PIN.file))).toEqual(ARCHIVE);
      await again.cleanup();
    });

    it('a stop that comes as one file is checked and copied asks for no more of them', async () => {
      const stop = new AbortController();
      const cachedFolder = join(cacheDir, ARCHIVE_PIN.sha256);
      await mkdir(cachedFolder, { recursive: true });
      await writeFile(join(cachedFolder, ARCHIVE_PIN.file), ARCHIVE);
      const error = await stageAgentImage({
        root,
        image: image([ARCHIVE_PIN, APK_PIN]),
        stagingParent,
        contexts: new StagedContexts(),
        vendor: staging(),
        signal: stop.signal,
        // The first file's last chunk is read whole and the stop comes after it, so no chunk of it is the one to see
        // the stop: only the check before the second file can, and that file is not downloaded.
        read: (path) =>
          path.startsWith(cachedFolder)
            ? chunksOf([ARCHIVE], {
                after: () => {
                  stop.abort(stopping);
                },
              })
            : streamFile(path),
      }).catch((e: unknown) => e);
      expect(error).toBe(stopping);
      expect(downloads).toEqual([]);
      expect((await left()).staged).toEqual([]);
    });

    it('a stop while a vendored file is being checked reads no further chunk of it', async () => {
      const stop = new AbortController();
      const cachedFolder = join(cacheDir, ARCHIVE_PIN.sha256);
      await mkdir(cachedFolder, { recursive: true });
      await writeFile(join(cachedFolder, ARCHIVE_PIN.file), ARCHIVE);
      let chunks = 0;
      const error = await stageAgentImage({
        root,
        image: image([ARCHIVE_PIN]),
        stagingParent,
        contexts: new StagedContexts(),
        vendor: staging(),
        signal: stop.signal,
        // The cached copy is read as three chunks, the stop coming with the first.
        read: (path) =>
          path.startsWith(cachedFolder)
            ? chunksOf([ARCHIVE.subarray(0, 7), ARCHIVE.subarray(7, 14), ARCHIVE.subarray(14)], {
                before: () => {
                  chunks += 1;
                  stop.abort(stopping);
                },
              })
            : streamFile(path),
      }).catch((e: unknown) => e);
      expect(error).toBe(stopping);
      expect(chunks).toBe(1);
      expect((await left()).staged).toEqual([]);
    });

    it('a stop while the sources are being hashed reads no further file of them', async () => {
      const stop = new AbortController();
      const reads: string[] = [];
      const error = await stageAgentImage({
        root,
        image: image([]),
        stagingParent,
        contexts: new StagedContexts(),
        signal: stop.signal,
        read: (path) => {
          reads.push(path);
          // The stop comes with the first file read: no other source file is read for the digest.
          stop.abort(stopping);
          return streamFile(path);
        },
      }).catch((e: unknown) => e);
      expect(error).toBe(stopping);
      expect(reads).toHaveLength(1);
      expect((await left()).staged).toEqual([]);
    });
  });

  it('gives two pins differing only in a sha256 different image tags', async () => {
    const other = Buffer.from('another apk package\n');
    const a = await stage([APK_PIN]);
    served.set(APK_URL, other);
    const b = await stage([{ ...APK_PIN, sha256: sha256(other) }]);
    expect(imageTag(a.spec)).not.toBe(imageTag(b.spec));
    expect([
      imageTag(a.spec).startsWith('asha-image-coding:'),
      imageTag(b.spec).startsWith('asha-image-coding:'),
    ]).toEqual([true, true]);
    await a.cleanup();
    await b.cleanup();
  });

  it.each(['x86_64', 'amd64'])('refuses staging on %s, naming the architecture, before any download', async (arch) => {
    const error = await stage([APK_PIN], staging(arch)).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      VendorArchitectureRefused,
      `image "coding" vendors files pinned for arm64 alone, and this machine's architecture is ${arch} (docs/plans/archive/coding-agent.md R5)`,
    ]);
    expect(downloads).toEqual([]);
  });

  it('stages on arm64 as macOS names it, too', async () => {
    const staged = await stage([APK_PIN], staging('arm64'));
    expect(await readdir(join(staged.spec.contextDir, 'vendor'))).toEqual(['bash-5.3.9-r1.apk']);
    await staged.cleanup();
  });

  it('refuses an image that vendors files staged with no download cache; one that vendors none needs none', async () => {
    const error = await stage([APK_PIN], null).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      VendorStagingUnwired,
      'image "coding" vendors files, and its staging was given no download cache and downloader (docs/plans/archive/coding-agent.md R5)',
    ]);
    const plain = await stage([], null);
    expect((await readdir(plain.spec.contextDir)).includes('vendor')).toBe(false);
    await plain.cleanup();
  });
});

/** A buffer's first byte, which these fixtures always have. */
function present0(b: Buffer): number {
  const first = b[0];
  if (first === undefined) throw new Error('empty fixture');
  return first;
}

describe("staging an image's own loop configuration (coding-agent R8)", () => {
  it("copies an image's opencode.json to the context's root when it declares loopTools, and refuses one without it", async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-loop-root-'));
    const stagingParent = await mkdtemp(join(tmpdir(), 'asha-loop-staging-'));
    for (const [path, content] of Object.entries({
      'dist/src/shared/a.js': '',
      'dist/src/agent-sdk/b.js': '',
      'dist/images/coding/src/main.js': '',
      'images/coding/Dockerfile': 'FROM node:22-alpine\n',
      'images/coding/image.json': '{}',
      'dist/agent-packages/package.json': '{"name":"demo","dependencies":{}}',
      'dist/agent-packages/package-lock.json': '{"lockfileVersion":3,"packages":{"":{"name":"demo"}}}',
    }))
      await write(root, path, content);
    const image: ImageDefinition = {
      name: 'coding',
      dir: join(root, 'images', 'coding'),
      repository: 'asha-image-coding',
      manifest: parseImageManifest({ tools: [], loopTools: [{ name: 'read', class: 'files' }] }, 'image.json'),
    };
    const missing = await stageAgentImage({ root, image, stagingParent, contexts: new StagedContexts() }).catch(
      (e: unknown) => e,
    );
    expect([(missing as Error).constructor, (missing as Error).message]).toEqual([
      ImageSourceMissing,
      new ImageSourceMissing(join(root, 'images', 'coding', 'opencode.json')).message,
    ]);
    await write(root, 'images/coding/opencode.json', '{"autoupdate":false}\n');
    const staged = await stageAgentImage({ root, image, stagingParent, contexts: new StagedContexts() });
    expect(await readFile(join(staged.spec.contextDir, 'opencode.json'), 'utf8')).toBe('{"autoupdate":false}\n');
    await staged.cleanup();
  });
});

describe("the daemon's download cache and downloader (coding-agent R5, the lead's call of 2026-11-26)", () => {
  it("the composition root gives the cache beside the model store, under the home, and this machine's architecture", () => {
    const home = join(tmpdir(), 'asha-vendor-home');
    const vendor = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger()).vendor;
    expect([vendor?.cacheDir, vendor?.architecture, typeof vendor?.download]).toEqual([
      join(home, 'vendor'),
      process.arch,
      'function',
    ]);
  });

  /** A body of `chunks`; with `hang`, one that sends no more and errors only when `signal` aborts, as fetch's does. */
  const bodyOf = (chunks: readonly Uint8Array[], hang?: AbortSignal): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        if (hang === undefined) controller.close();
        else
          hang.addEventListener('abort', () => {
            controller.error(new Error('aborted'));
          });
      },
    });

  it('writes the answer to dest, following redirects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-vendor-dl-'));
    const calls: [string, RequestInit | undefined][] = [];
    const download = fetchDownloader({
      fetch: (url, init) => {
        calls.push([url as string, init]);
        return Promise.resolve(new Response(bodyOf([APK.subarray(0, 4), APK.subarray(4)])));
      },
      stallTimeoutMs: 1_000,
      maxBytes: 1_000,
    });
    await download(APK_URL, join(dir, 'f'));
    expect(await readFile(join(dir, 'f'))).toEqual(APK);
    expect(calls.map(([url, init]) => [url, init?.redirect])).toEqual([[APK_URL, 'follow']]);
  });

  it("is stopped by the caller's signal, which reaches the fetch, and throws the stop's reason, not a stall", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-vendor-dl-'));
    const dest = join(dir, 'f');
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    const download = fetchDownloader({
      fetch: (_url, init) => {
        const signal = present(init?.signal ?? undefined, 'the signal');
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(APK.subarray(0, 4));
                // Whatever aborts the fetch ends its body with the signal's own reason, as fetch does.
                signal.addEventListener('abort', () => {
                  controller.error(signal.reason);
                });
              },
            }),
          ),
        );
      },
      // Short enough that a download not given the signal ends in its stall within the test, and fails the assertion;
      // long enough that a loaded machine's wait for the first bytes on disk does not reach it first (300 ms did, on 17 December).
      stallTimeoutMs: 3_000,
      maxBytes: 1_000,
    });
    const result = download(APK_URL, dest, stop.signal).catch((e: unknown) => e);
    await vi.waitFor(async () => {
      expect(await readFile(dest)).toEqual(APK.subarray(0, 4));
    });
    stop.abort(reason);
    expect(await result).toBe(reason);
    expect(await readFile(dest)).toEqual(APK.subarray(0, 4));
  }, 15_000);

  describe('its refusals, each naming the URL', () => {
    let dir: string;
    let n = 0;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'asha-vendor-dl-'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const download = (answer: (signal: AbortSignal) => Response | Promise<Response>, maxBytes = 1_000) => {
      n += 1;
      const dest = join(dir, `f-${String(n)}`);
      const result = fetchDownloader({
        fetch: async (_url, init) => answer(present(init?.signal ?? undefined, 'the signal')),
        stallTimeoutMs: 50,
        maxBytes,
      })(APK_URL, dest).catch((e: unknown) => e);
      return { dest, result };
    };

    it('an HTTP error', async () => {
      const status = await download(() => new Response('gone', { status: 404 })).result;
      expect([(status as Error).constructor, (status as Error).message]).toEqual([
        VendorDownloadFailed,
        `${APK_URL}: HTTP 404`,
      ]);
    });

    it('a body past maxBytes, the file holding only what came before it', async () => {
      // On a fake clock that never moves, so the stall bound cannot fire under load (the review of 8c265ff7, R1-REL-001).
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { dest, result } = download(() => new Response(bodyOf([APK, APK])), APK.length + 1);
      expect(((await result) as Error).message).toBe(
        `${APK_URL}: more than ${String(APK.length + 1)} bytes: stopped, nothing past it written`,
      );
      expect(await readFile(dest)).toEqual(APK);
    });

    it('a stall in the body, on a fake clock', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { result } = download((signal) => new Response(bodyOf([APK], signal)));
      await vi.advanceTimersByTimeAsync(49);
      let settled = false;
      void result.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(((await result) as Error).message).toBe(`${APK_URL}: no bytes for 50 ms`);
    });

    it("a stall before the answer's head, on a fake clock", async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { result } = download(
        (signal) =>
          new Promise<Response>((_, reject) => {
            signal.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(((await result) as Error).message).toBe(`${APK_URL}: no bytes for 50 ms`);
    });
  });
});

describe('the image modules under type stripping alone (npm run build, tools/agent-packages/build.mts)', () => {
  // build.mts runs as `node --experimental-strip-types` and imports src/daemon/images/index.ts, so every module it
  // reaches must be erasable syntax: a constructor parameter property made `npm run build` fail with
  // ERR_INVALID_TYPESCRIPT_SYNTAX on 2026-11-26 (vendor.ts, b688c2bd) while typecheck and the unit suite passed.
  it('loads src/daemon/images/index.ts with --experimental-strip-types and the demo tools resolve hook', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        './tools/demos/register.mjs',
        '--input-type=module',
        '-e',
        "await import('./src/daemon/images/index.ts');",
      ],
      { cwd: join(dirname(fileURLToPath(import.meta.url)), '..', '..'), encoding: 'utf8', timeout: 60_000 },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

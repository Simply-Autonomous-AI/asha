// The files an agent image vendors (docs/plans/archive/coding-agent.md R5): each downloaded at build time into asha's download
// cache — never from or into the repository — and checked by its pinned sha256 (and, for an npm package, npm's
// sha512 integrity value) before it is staged into the build context's `vendor/`, so `docker build`, which stays
// `--network=none`, installs only what was checked. A file that fails its check stops staging, naming the file. The
// staged files are part of the context, so every vendored sha256 enters the image's source digest and its tag. The
// pins are for arm64 alone: staging on another architecture is refused, naming it.
//
// The cache's folder and the downloader are injected by the caller (PRINCIPLES §10); a downloaded file is written to a
// temporary name in the cache, checked, and only then renamed into place (§13), so the cache never holds a file that
// failed its check.

import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { join } from 'node:path';

import type { VendorFile } from '../../shared/tools.js';
import type { FileReader } from './index.js';

/** What staging an image's vendored files needs from its caller (coding-agent R5). */
export interface VendorStaging {
  /** asha's download cache for vendored files: each file is kept at `<cacheDir>/<sha256>/<file>` once it is checked. */
  readonly cacheDir: string;
  /** The machine's architecture, as `uname -m` or Docker reports it (`arm64`, `aarch64`, `x86_64`, …). */
  readonly architecture: string;
  /**
   * Downloads `url` to the file `dest`, bounded by the caller; rejects when it cannot. Aborted with `signal` (the
   * daemon's stop), it gives up and rejects with the signal's reason, writing nothing more to `dest`.
   */
  readonly download: (url: string, dest: string, signal?: AbortSignal) => Promise<void>;
}

/** The architectures the pins are for: arm64, as macOS and Docker each name it. */
const ARM64 = new Set(['arm64', 'aarch64']);

/** A vendored file failed its pinned checks: staging stops before `docker build`, naming the file (coding-agent R5). */
export class VendorFileRefused extends Error {
  readonly file: string;
  constructor(file: string, detail: string) {
    super(
      `vendored file ${file}: ${detail}; staging stopped before docker build (docs/plans/archive/coding-agent.md R5)`,
    );
    this.file = file;
    this.name = 'VendorFileRefused';
  }
}

/** An image vendoring files was staged with no download cache given (coding-agent R5): fails loudly, never downloads. */
export class VendorStagingUnwired extends Error {
  readonly image: string;
  constructor(image: string) {
    super(
      `image "${image}" vendors files, and its staging was given no download cache and downloader (docs/plans/archive/coding-agent.md R5)`,
    );
    this.image = image;
    this.name = 'VendorStagingUnwired';
  }
}

/** An image vendoring files was staged on a machine its pins are not for (coding-agent R5). */
export class VendorArchitectureRefused extends Error {
  readonly image: string;
  readonly architecture: string;
  constructor(image: string, architecture: string) {
    super(
      `image "${image}" vendors files pinned for arm64 alone, and this machine's architecture is ${architecture} (docs/plans/archive/coding-agent.md R5)`,
    );
    this.image = image;
    this.architecture = architecture;
    this.name = 'VendorArchitectureRefused';
  }
}

/** The sha256 (hex) and sha512 (base64) of a file, read once as a stream; a stop ends the reading at its next chunk. */
async function digestsOf(
  path: string,
  read: FileReader,
  signal: AbortSignal | undefined,
): Promise<{ sha256: string; sha512: string }> {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  for await (const chunk of read(path)) {
    signal?.throwIfAborted();
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return { sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
}

/** Why `path` is not the pinned `file`, or undefined when its sha256 (and sha512, when pinned) match. */
async function mismatch(
  path: string,
  file: VendorFile,
  read: FileReader,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const got = await digestsOf(path, read, signal);
  if (got.sha256 !== file.sha256) return `its sha256 is ${got.sha256}, not the pinned ${file.sha256}`;
  if (file.sha512 !== undefined && got.sha512 !== file.sha512)
    return `its sha512 is ${got.sha512}, not npm's pinned ${file.sha512}`;
  return undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The checked copy of `file` in the cache: the cached one when it is there and still matches its pins, else a fresh
 * download, checked before it is renamed into place. Throws VendorFileRefused naming the file when either fails, and the
 * stop's reason when `signal` aborts first: the download in hand is given up and its temporary file removed, so the cache
 * holds only files that passed their checks and the next launch downloads the file again.
 */
async function cachedFile(
  file: VendorFile,
  staging: VendorStaging,
  read: FileReader,
  signal: AbortSignal | undefined,
): Promise<string> {
  const folder = join(staging.cacheDir, file.sha256);
  const cached = join(folder, file.file);
  if (await exists(cached)) {
    const problem = await mismatch(cached, file, read, signal);
    if (problem !== undefined) throw new VendorFileRefused(file.file, `the cached copy ${cached}: ${problem}`);
    return cached;
  }
  await mkdir(folder, { recursive: true });
  const part = join(folder, `.${file.file}.${randomBytes(6).toString('hex')}.part`);
  try {
    try {
      await staging.download(file.url, part, signal);
    } catch (error) {
      // A download given up because of the stop is not a refused file: the reason is the stop's.
      signal?.throwIfAborted();
      throw new VendorFileRefused(
        file.file,
        `its download from ${file.url} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const problem = await mismatch(part, file, read, signal);
    if (problem !== undefined) throw new VendorFileRefused(file.file, `the download from ${file.url}: ${problem}`);
    await rename(part, cached);
    return cached;
  } finally {
    await rm(part, { force: true });
  }
}

/**
 * Stages `files` into `<contextDir>/vendor/`, each from the download cache after its checks (coding-agent R5).
 * Refuses, before any file is read, an architecture other than arm64; then each file in order, the first that fails
 * its checks stopping staging. `signal` (the daemon's stop) is checked before each file, while a file is downloaded and
 * while it is checked: the stop's reason is thrown, and no file begun after it is asked for.
 */
export async function stageVendorFiles(
  image: string,
  files: readonly VendorFile[],
  contextDir: string,
  staging: VendorStaging,
  read: FileReader,
  signal?: AbortSignal,
): Promise<void> {
  if (files.length === 0) return;
  if (!ARM64.has(staging.architecture)) throw new VendorArchitectureRefused(image, staging.architecture);
  const vendorDir = join(contextDir, 'vendor');
  await mkdir(vendorDir, { recursive: true });
  for (const file of files) {
    signal?.throwIfAborted();
    const cached = await cachedFile(file, staging, read, signal);
    await copyFile(cached, join(vendorDir, file.file));
  }
}

/**
 * The most bytes one vendored file may be: the largest of the 18 pinned (opencode's archive, 77,692,561 bytes, read
 * 2026-11-26) with room for a later pin; a body past it is stopped before it is written, so no answer fills the disk.
 */
export const VENDOR_FILE_MAX_BYTES = 256 * 1024 * 1024;

/** A download's failure: its URL and why (an HTTP status, a stall, a body past VENDOR_FILE_MAX_BYTES, the network). */
export class VendorDownloadFailed extends Error {
  constructor(url: string, detail: string) {
    super(`${url}: ${detail}`);
    this.name = 'VendorDownloadFailed';
  }
}

/**
 * The downloader the daemon stages vendored files with (coding-agent R5, the lead's implementation call of
 * 2026-11-26): `fetch` with redirects followed, aborted when no byte arrives for `stallTimeoutMs`, writing to `dest`,
 * which must not exist (the caller's run-unique temporary path), stopped past `maxBytes` (VENDOR_FILE_MAX_BYTES), and
 * stopped by the caller's `signal` with the signal's reason (joined with the stall's own controller).
 */
export function fetchDownloader(props: {
  readonly fetch: typeof fetch;
  readonly stallTimeoutMs: number;
  readonly maxBytes: number;
}): VendorStaging['download'] {
  return async (url, dest, signal) => {
    const controller = new AbortController();
    const stall = { happened: false };
    const onStall = (): void => {
      stall.happened = true;
      controller.abort();
    };
    let timer = setTimeout(onStall, props.stallTimeoutMs);
    try {
      const response = await props.fetch(url, {
        signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
        redirect: 'follow',
      });
      if (!response.ok || response.body === null)
        throw new VendorDownloadFailed(url, `HTTP ${String(response.status)}`);
      const out = createWriteStream(dest, { flags: 'wx', flush: true });
      const written = finished(out);
      // Awaited below; until then a write's failure is held, not an unhandled rejection.
      written.catch(() => undefined);
      let received = 0;
      try {
        for await (const chunk of response.body as ReadableStream<Uint8Array>) {
          clearTimeout(timer);
          timer = setTimeout(onStall, props.stallTimeoutMs);
          received += chunk.byteLength;
          if (received > props.maxBytes)
            throw new VendorDownloadFailed(
              url,
              `more than ${String(props.maxBytes)} bytes: stopped, nothing past it written`,
            );
          // A failed stream never drains: the wait ends with its failure instead.
          if (!out.write(chunk)) await Promise.race([once(out, 'drain'), written]);
        }
      } finally {
        out.end();
        await written;
      }
    } catch (error) {
      if (stall.happened) throw new VendorDownloadFailed(url, `no bytes for ${String(props.stallTimeoutMs)} ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}
